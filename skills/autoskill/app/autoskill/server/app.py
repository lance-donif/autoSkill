"""HTTP API for the local dashboard and intranet execution center."""
from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response

from .. import (
    __version__,
    bridge,
    data_preferences,
    data_store,
    db,
    deletion,
    demo,
    execution_inputs,
    paths,
    projects,
    runner,
    runtime_log,
    secrets,
    sessions,
    task_context,
    task_reports,
    task_state,
)
from ..replay import ir
from . import jobs, metrics, metrics_cache, scheduler
from .case_editing import register as register_case_editing
from .case_folders import register as register_case_folders
from .case_plans import register as register_case_plans
from .data import register as register_data
from .diagnostics import register as register_diagnostics
from .execution_requests import register as register_execution_requests
from .host_context import register as register_host_context
from .http import DashboardApp
from .http_cache import etag_matches
from .load_testing import register as register_load_testing
from .project_materials import register as register_project_materials
from .project_settings import register as register_project_settings
from .project_settings import session_summary_for_project
from .runs import register as register_runs
from .runs import result_view as result_view
from .state_events import register as register_state_events
from .sync import register as register_sync
from .ui_assets import mount_ui

LOCAL_HOSTS = ("127.0.0.1", "localhost", "::1")
# Windows may map .js to text/plain in the registry; browsers then refuse ES modules.
import mimetypes  # noqa: E402

for _type, _ext in (("text/javascript", ".js"), ("text/css", ".css"), ("image/svg+xml", ".svg")):
    mimetypes.add_type(_type, _ext)


def scope_of(request: Request) -> metrics.Scope:
    q = request.query_params
    return metrics.Scope.parse(q.get("projects"), q.get("start"), q.get("end"), cycle=q.get("cycle", "current"),
                               **{key: q.get(key) for key in ("phase", "outcome", "business", "performance", "quality", "evidence", "report", "delivery")})


def page(request: Request, default_limit: int = 50) -> tuple[int, int]:
    q = request.query_params
    return max(1, min(200, int(q.get("limit", default_limit)))), max(0, int(q.get("offset", 0)))


def case_view(project_id: str, case: dict) -> dict:
    """A case as the dashboard shows it: readable steps, never raw secrets (they are references already)."""
    view = {k: case.get(k) for k in ("id", "kind", "title", "module", "priority", "risk", "revision", "expected")}
    view.update(project_id=project_id, depends_on=projects.depends_on(case), replayable=ir.is_replayable(case),
                category=case.get("extensions", {}).get("category", ""), sync=case.get("extensions", {}).get("sync"))
    scope = metrics.Scope(projects=[project_id])
    with metrics.snapshot(scope) as snapshot:
        connection = snapshot["connection"]
        latest = connection.execute("SELECT r.* FROM results r JOIN runs u ON u.id=r.run_id WHERE r.project_id=? AND r.case_id=? "
                                    "AND r.prerequisite=0 AND u.trigger!='login' AND u.family!='load' AND " + metrics._cycle(scope, "u") +
                                    " ORDER BY r.id DESC LIMIT 1", (project_id, case["id"])).fetchone()
        state = task_state.current_result(project_id, case, dict(latest), connection=connection) if latest else None
    current = bool(state and state["current"])
    view.update(state=state, last_state=state, current=current, current_status=metrics.history_status(state) if current else None,
                last_status=latest["status"] if latest else None)
    if case["kind"] == "ui":
        automation = case.get("extensions", {}).get("automation") or {}
        project_info = projects.get(project_id)
        active_env = project_info.get("environment") or {}
        base_url = active_env.get("base_url") or project_info.get("base_url") or ""
        raw_start = automation.get("start_url") or ""
        view["start_url"] = ir.absolute_url(raw_start, base_url) if raw_start and base_url and "{{" not in raw_start else raw_start
        steps = []
        for s in [*automation.get("actions", []), *automation.get("assertions", [])]:
            is_check = "assertion" in s
            text = s.get("name") or ir.describe(s)
            action = s.get("action")
            kind = "check" if is_check else ("nav" if action in ("goto", "reload", "tab_new", "tab_switch", "tab_close", "tab_sync") else "action")
            label = "断言" if is_check else ir.ACTION_NAMES.get(action, action or "操作")
            detail = text[len(label) + 1:] if not is_check and text.startswith(label + " ") else text
            steps.append({"text": text, "check": is_check, "kind": kind, "label": label, "detail": detail,
                          "locators": [ir.describe_locator(locator) for locator in ir.locators(s)]})
        view["steps"] = steps
    else:
        view["request"] = {k: case.get(k) for k in ("method", "path", "headers", "params", "json", "form") if case.get(k) is not None}
        view["assertions"] = case.get("assertions")
        view["extract"] = case.get("extensions", {}).get("extract", {})
        view["traffic"] = case.get("extensions", {}).get("traffic", "business")
    return view


def demo_site(port: int = 8790):
    """Serve the bundled Ticket Desk site from this process so the example project works on first click."""
    import importlib.util

    spec = importlib.util.spec_from_file_location("ticket_desk", paths.SKILL / "examples" / "ticket-desk" / "server.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    try:
        server = module.make_server(port)
    except OSError:
        runtime_log.warn("app", "demo_site.port_busy", meta={"port": port})
        return None  # already running (or the port is taken): use what is there
    threading.Thread(target=server.serve_forever, daemon=True, name="ticket-desk").start()
    return server


def _warm_metrics() -> None:
    try:
        metrics.runs(metrics.Scope())
        metrics.summary(metrics.Scope())
    except Exception as error:  # noqa: BLE001  # warm-up is optional; requests verify on demand
        runtime_log.warn("app", "metrics.warmup_failed", exc=error)


def create_app(port: int = 8787, start_worker: bool = True, *, role: str = "dev") -> DashboardApp:
    if role not in ("dev", "center"):
        raise ValueError("仪表盘角色需要是 dev 或 center")
    data_store.ensure_initialized()
    db.init()
    worker = jobs.Worker()
    state: dict = {"demo_site": None}

    @contextlib.asynccontextmanager
    async def lifespan(app: DashboardApp):
        runtime_log.info("app", "server.start", ensure_local=True, meta={"port": port, "role": role, "version": __version__})
        jobs.sweep()
        if any(p.get("id") == demo.PROJECT_ID and p.get("base_url") == demo.DEFAULT_URL for p in projects.list_all()):
            state["demo_site"] = demo_site()  # the example project needs its site
        if start_worker:
            worker.start()
            bridge.announce(port)
            # Verify history once in the background so the first page view reuses the evidence projection.
            threading.Thread(target=_warm_metrics, daemon=True, name="metrics-warmup").start()
        try:
            yield
        finally:
            if getattr(app.state, "state_events", None) is not None:
                await app.state.state_events.close()
            metrics_cache.close(paths.workspace())
            bridge.withdraw()
            worker.close()
            if state["demo_site"]:
                state["demo_site"].shutdown()
            runtime_log.info("app", "server.stop", meta={"port": port, "role": role})

    app = DashboardApp(lifespan=lifespan)
    app.state.role = role

    _register_http_handlers(app, port)
    _register_overview_routes(app)
    register_state_events(app)
    _register_project_routes(app, state)
    _register_download_routes(app)
    _register_settings_routes(app)
    register_runs(app)
    _register_deletion_routes(app)
    _register_task_report_routes(app)
    _register_schedule_routes(app)
    _register_context_routes(app)
    _register_host_routes(app)
    register_host_context(app)
    register_project_settings(app)
    register_sync(app)
    register_execution_requests(app)
    register_data(app)
    register_project_materials(app)
    register_case_folders(app)
    register_case_plans(app)
    register_case_editing(app)
    register_load_testing(app)
    register_diagnostics(app)
    _register_unknown_route(app)

    app.state.ui_revision = mount_ui(app, paths.APP / "ui")
    return app


def _http_origin(value: str) -> tuple[str, str, int] | None:
    try:
        parsed = urlsplit(value)
        if (parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username is not None
                or parsed.path or parsed.query or parsed.fragment or any(character.isspace() for character in value)):
            return None
        port = parsed.port
    except ValueError:
        return None
    return parsed.scheme, parsed.hostname, port if port is not None else (443 if parsed.scheme == "https" else 80)


def _needs_http_log(path: str, status: int, started: float, *, exc: Exception | None = None) -> bool:
    if exc is not None or status >= 500:
        return True
    if 400 <= status < 500:
        return not (status == 404 and not path.startswith("/api/"))
    return runtime_log.elapsed_ms(started) >= 2000 and path not in ("/api/events", "/api/bridge", "/api/browser/raw") and not path.endswith("/download")


def _log_http(method: str, path: str, status: int, started: float, *, error_code=None, error_msg=None, exc: Exception | None = None) -> None:
    ms = runtime_log.elapsed_ms(started)
    req = f"{method} {path}"
    if exc is not None or status >= 500:
        runtime_log.error("http", "http.5xx", exc=exc, req=req, status=status, ms=ms, code=error_code, err=error_msg)
        return
    if 400 <= status < 500:
        if status == 404 and not path.startswith("/api/"):
            return
        runtime_log.warn("http", "http.4xx", req=req, status=status, ms=ms, code=error_code, err=error_msg)
        return
    if ms >= 2000 and path not in ("/api/events", "/api/bridge", "/api/browser/raw") and not path.endswith("/download"):
        runtime_log.warn("http", "http.slow", req=req, status=status, ms=ms)


class _RequestGuardMiddleware:
    """Pure ASGI request guard avoiding BaseHTTPMiddleware stream wrapping on SSE routes."""

    def __init__(self, asgi_app, *, dashboard: DashboardApp, port: int) -> None:
        self.asgi_app = asgi_app
        self.dashboard = dashboard
        self.port = port

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] != "http":
            await self.asgi_app(scope, receive, send)
            return
        started = time.monotonic()
        request = Request(scope, receive)
        authority = request.headers.get("host", "")
        request_origin = _http_origin(f"{request.url.scheme}://{authority}")
        if request_origin is None:
            await JSONResponse({"detail": "请求地址无效"}, status_code=400)(scope, receive, send)
            return
        role = self.dashboard.state.role
        path = request.url.path
        if role == "dev" and request_origin[1] not in LOCAL_HOSTS:
            await JSONResponse({"detail": "仅允许本机访问"}, status_code=403)(scope, receive, send)
            return
        if (role == "center" and path.rstrip("/") in ("/api/bridge", "/api/browser/raw")
                and (request_origin[1] not in LOCAL_HOSTS or request.client is None or request.client.host not in LOCAL_HOSTS)):
            await JSONResponse({"detail": "代为执行功能仅允许本机调用"}, status_code=403)(scope, receive, send)
            return
        if request.method not in ("GET", "HEAD", "OPTIONS"):
            origin = request.headers.get("origin")
            allowed = {request_origin} if role == "center" else {("http", host, self.port) for host in LOCAL_HOSTS}
            if (origin and _http_origin(origin) not in allowed) or request.headers.get("sec-fetch-site") == "cross-site":
                await JSONResponse({"detail": "拒绝跨站请求"}, status_code=403)(scope, receive, send)
                return
        try:
            session_id = _identity_header(request, "x-autoskill-session")
            _identity_header(request, "x-autoskill-host-session")
        except ValueError as error:
            await JSONResponse({"detail": str(error), "code": "validation_error"}, status_code=400)(scope, receive, send)
            return

        status_code = 200
        is_api = path.startswith("/api/")

        async def send_with_headers(message) -> None:
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = int(message["status"])
                if is_api:
                    headers = [(k, v) for k, v in message.get("headers", []) if k.lower() != b"cache-control"]
                    headers.append((b"cache-control", b"no-store"))
                    message = {**message, "headers": headers}
            await send(message)

        with task_context.use_session(session_id):
            try:
                await self.asgi_app(scope, receive, send_with_headers)
            except Exception as error:
                await asyncio.to_thread(
                    _log_http, request.method, path, 500, started,
                    error_code=getattr(request.state, "error_code", None),
                    error_msg=getattr(request.state, "error_msg", None), exc=error,
                )
                raise
        if _needs_http_log(path, status_code, started):
            await asyncio.to_thread(
                _log_http, request.method, path, status_code, started,
                error_code=getattr(request.state, "error_code", None),
                error_msg=getattr(request.state, "error_msg", None),
            )


def _register_http_handlers(app: DashboardApp, port: int) -> None:
    """Register http handlers in their original order."""
    app.add_middleware(_RequestGuardMiddleware, dashboard=app, port=port)

    @app.exception_handler(ValueError)
    async def bad_request(request: Request, error: ValueError):
        code = getattr(error, "code", "validation_error")
        status = 400
        path = request.url.path
        structured_route = path.startswith("/api/failure-context/") or path.endswith("/diagnostic-context")
        if structured_route and code in ("revision_conflict", "idempotency_conflict", "source_revision_conflict", "cursor_expired"):
            status = 409
        elif structured_route and code in ("not_found", "knowledge_not_found"):
            status = 404
        request.state.error_code = code
        request.state.error_msg = str(error)[:200]
        payload = {"detail": str(error), "error": str(error), "code": code,
                   "details": getattr(error, "details", {})}
        if isinstance(error, execution_inputs.MissingVariablesError):
            payload["missing_variables"] = error.missing_variables
            payload["by_case"] = error.by_case
        return JSONResponse(payload, status_code=status)


def _identity_header(request: Request, name: str) -> str | None:
    """Decode explicit UTF-8 transport without imposing ASCII limits on session identities."""
    encoded = request.headers.get(name + "-b64")
    if encoded is None:
        return request.headers.get(name)
    try:
        return base64.b64decode(encoded + "=" * (-len(encoded) % 4), altchars=b"-_", validate=True).decode("utf-8")
    except (ValueError, UnicodeError) as error:
        raise ValueError("会话标识的 Base64 UTF-8 编码无效") from error


def _raw_browser_launch(headed: bool | None, insecure_tls: bool = False) -> list[str]:
    """Build agent-browser launch flags for /api/browser/raw with optional headed and TLS overrides."""
    from ..recorder import agent

    use_headed = paths.headed() if headed is None else headed
    launch = agent.launch_args([], insecure_tls=insecure_tls, browser=paths.chrome())
    filtered: list[str] = []
    skip_next = False
    for index, item in enumerate(launch):
        if skip_next:
            skip_next = False
            continue
        if item == "--headed":
            continue
        if item == "--args" and index + 1 < len(launch):
            raw_args = [line for line in launch[index + 1].splitlines() if line and line != "--start-maximized"]
            if use_headed:
                raw_args.append("--start-maximized")
            filtered.extend(["--args", "\n".join(raw_args)])
            skip_next = True
            continue
        filtered.append(item)
    if use_headed:
        filtered = ["--headed", *filtered]
    return filtered


def _browser_mode_file(browser_session: str) -> Path:
    return paths.browser_control() / f"{browser_session}.mode.json"


def _read_browser_mode(browser_session: str) -> dict | None:
    try:
        data = json.loads(_browser_mode_file(browser_session).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _clear_browser_mode(browser_session: str) -> None:
    with contextlib.suppress(OSError):
        _browser_mode_file(browser_session).unlink(missing_ok=True)


def _write_browser_mode(browser_session: str, pid: int | None, headed: bool, insecure_tls: bool) -> None:
    if pid is None:
        _clear_browser_mode(browser_session)
        return
    mode_file = _browser_mode_file(browser_session)
    with contextlib.suppress(OSError):
        mode_file.parent.mkdir(parents=True, exist_ok=True)
        mode_file.write_text(
            json.dumps({"pid": pid, "headed": bool(headed), "insecure_tls": bool(insecure_tls)}),
            encoding="utf-8",
        )


def _needs_browser_restart(existing_pid: int, mode: dict | None, insecure_tls: bool) -> bool:
    if mode is None:
        return True
    if mode.get("pid") != existing_pid:
        return True
    if not isinstance(mode.get("headed"), bool):
        return True
    return bool(insecure_tls and not bool(mode.get("insecure_tls")))


def _project_wants_insecure_tls(args: list[str], project_id: str | None) -> bool:
    if project_id:
        config = projects.config(project_id)
        target = args[1] if args[0] in ("open", "navigate", "goto") and len(args) > 1 else None
        return ir.ignore_https_errors(projects.with_environment(config, projects.environment_of(config)), target)
    if args[0] not in ("open", "navigate", "goto") or len(args) < 2:
        return False
    if urlsplit(args[1]).scheme not in ("http", "https"):
        return False
    origin = ir.origin_of(args[1])
    for project in projects.list_all():
        if origin in {project.get("base_url"), *project.get("allowed_origins", [])}:
            return ir.ignore_https_errors(projects.config(project["id"]), args[1])
    return ir.ignore_https_errors({}, args[1])


def _eval_result(value):
    return value.get("result") if isinstance(value, dict) else value


def _browser_error_response(error: Exception) -> JSONResponse:
    text = str(error)
    if text.startswith("Unknown command:"):
        text += '；使用 open/navigate、snapshot -i/-c、click、fill、press、wait、eval、get url、tab list；不要猜命令。'
    elif "Unknown ref" in text or "covered by" in text:
        text += '；先 snapshot -i 更新引用并检查弹窗，保持原会话，不关闭重开浏览器。'
    elif "Illegal return statement" in text:
        text += '；eval --stdin 传完整表达式，多语句使用 (() => { ... })()。'
    return JSONResponse({"ok": False, "code": "browser_error", "error": text, "detail": text}, status_code=400)


def _solve_captcha_isolated(png_bytes: bytes, timeout: float = 20.0) -> str:
    """Solve a captcha image in a short-lived subprocess so ONNX never stalls the server process."""
    run_timeout = max(1.0, min(float(timeout), 20.0))
    env = paths.child_env({"AUTOSKILL_BRIDGE": "off"})
    app_dir = str(paths.APP)
    existing_py = env.get("PYTHONPATH", "")
    if app_dir not in existing_py.split(os.pathsep):
        env["PYTHONPATH"] = f"{app_dir}{os.pathsep}{existing_py}" if existing_py else app_dir
    with tempfile.TemporaryDirectory() as tmp_dir:
        tmp_png = Path(tmp_dir) / "captcha.png"
        tmp_png.write_bytes(png_bytes)
        try:
            proc = subprocess.run(
                [sys.executable, "-m", "autoskill", "captcha", str(tmp_png)],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=env,
                timeout=run_timeout,
                check=False,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except subprocess.TimeoutExpired:
            raise ValueError("验证码识别超时") from None
    stdout = (proc.stdout or "").strip()
    stderr = (proc.stderr or "").strip()
    parsed = None
    if stdout:
        with contextlib.suppress(ValueError):
            parsed = json.loads(stdout)
    if isinstance(parsed, dict):
        if proc.returncode == 0 and isinstance(parsed.get("text"), str) and parsed["text"].strip():
            return parsed["text"].strip()
        if parsed.get("error"):
            raise ValueError(str(parsed["error"]))
    if proc.returncode == 0 and stdout:
        line = stdout.splitlines()[-1].strip()
        if line:
            return line
    raise ValueError((stderr or stdout or f"验证码识别失败（退出码 {proc.returncode}）")[:300])


def _decode_data_url_png(value: object) -> bytes:
    if isinstance(value, str) and "," in value and value.startswith("data:image/"):
        with contextlib.suppress(ValueError):
            return base64.b64decode(value.split(",", 1)[1])
    return b""


def _looks_like_css_selector(target: str) -> bool:
    if not target or target.startswith("@"):
        return False
    return bool(re.search(r"[#.\[\]>:+~=\s]", target)) or target.lower() in ("img", "canvas")


def _screenshot_captcha_target(browser_session: str, target: str, timeout: float) -> bytes:
    from ..recorder import agent

    with tempfile.TemporaryDirectory() as tmp_dir:
        tmp_png = Path(tmp_dir) / "captcha.png"
        with contextlib.suppress(agent.AgentError):
            agent.call(browser_session, ["screenshot", target, str(tmp_png)], timeout=timeout)
        if tmp_png.is_file():
            return tmp_png.read_bytes()
    return b""


def _capture_explicit_css_captcha(browser_session: str, selector: str, timeout: float) -> tuple[bytes, bool]:
    """Inspect a CSS selector target and extract PNG via canvas; returns (png_bytes, is_input)."""
    from ..recorder import agent

    selector_json = json.dumps(selector)
    inspect_js = (
        "(() => {"
        f" const el = document.querySelector({selector_json});"
        " if (!el) return JSON.stringify({kind: 'missing'});"
        " const tag = (el.tagName || '').toUpperCase();"
        " if (tag === 'INPUT' || tag === 'TEXTAREA') return JSON.stringify({kind: 'input'});"
        " if (tag !== 'IMG' && tag !== 'CANVAS') return JSON.stringify({kind: 'other'});"
        " try {"
        "   if (tag === 'CANVAS') return JSON.stringify({kind: 'image', dataUrl: el.toDataURL('image/png')});"
        "   const w = el.naturalWidth || el.width || el.clientWidth;"
        "   const h = el.naturalHeight || el.height || el.clientHeight;"
        "   if (!w || !h) return JSON.stringify({kind: 'empty'});"
        "   const c = document.createElement('canvas');"
        "   c.width = w; c.height = h;"
        "   c.getContext('2d').drawImage(el, 0, 0, w, h);"
        "   return JSON.stringify({kind: 'image', dataUrl: c.toDataURL('image/png')});"
        " } catch (_e) { return JSON.stringify({kind: 'tainted'}); }"
        "})()"
    )
    try:
        raw = _eval_result(agent.call(browser_session, ["eval", "--stdin"], stdin_text=inspect_js, timeout=timeout))
    except agent.AgentError:
        return b"", False
    if isinstance(raw, str) and raw.startswith("data:image/"):
        return _decode_data_url_png(raw), False
    info = {}
    if isinstance(raw, str) and raw:
        with contextlib.suppress(ValueError):
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                info = parsed
    elif isinstance(raw, dict):
        info = raw
    kind = info.get("kind")
    if kind == "input":
        return b"", True
    if kind == "image":
        png = _decode_data_url_png(info.get("dataUrl"))
        if png:
            return png, False
    if kind == "tainted":
        return _screenshot_captcha_target(browser_session, selector, timeout), False
    return b"", False


_CAPTCHA_DISCOVER_JS = """(() => {
  const kw = /captcha|验证码|code|verify|kaptcha|checkcode|vcode|yzm|authcode|imgcode/i;
  const esc = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
  const cssPath = (el) => {
    if (!el || el.nodeType !== 1) return '';
    if (el.id && document.querySelectorAll('#' + esc(el.id)).length === 1) return '#' + esc(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && parts.length < 6) {
      if (cur.id && document.querySelectorAll('#' + esc(cur.id)).length === 1) {
        parts.unshift('#' + esc(cur.id));
        break;
      }
      const tag = cur.tagName.toLowerCase();
      let idx = 1;
      let sib = cur.previousElementSibling;
      while (sib) { if (sib.tagName === cur.tagName) idx += 1; sib = sib.previousElementSibling; }
      parts.unshift(tag + ':nth-of-type(' + idx + ')');
      cur = cur.parentElement;
    }
    const sel = parts.join(' > ');
    try { return (sel && document.querySelector(sel) === el) ? sel : ''; } catch (_e) { return ''; }
  };
  const isVisible = (el, minW, minH, maxW, maxH) => {
    const r = el.getBoundingClientRect();
    if (!r || r.width < minW || r.height < minH || r.width > maxW || r.height > maxH) return false;
    const st = window.getComputedStyle(el);
    if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0) return false;
    if (el.tagName === 'IMG' && (!el.complete || el.naturalWidth === 0)) return false;
    return true;
  };
  let captchaInput = null;
  for (const inp of document.querySelectorAll('input')) {
    const t = (inp.type || 'text').toLowerCase();
    if (['hidden', 'submit', 'button', 'checkbox', 'radio', 'password', 'file'].includes(t)) continue;
    if (!isVisible(inp, 30, 14, 600, 120)) continue;
    const labelText = inp.id ? ((document.querySelector('label[for="' + esc(inp.id) + '"]') || {}).textContent || '') : '';
    const text = [inp.placeholder, inp.name, inp.id, inp.className, inp.getAttribute('aria-label'), labelText].join(' ');
    if (kw.test(text)) { captchaInput = inp; break; }
  }
  const nearSet = new Set();
  if (captchaInput) {
    let box = captchaInput.parentElement;
    for (let depth = 0; box && depth < 4; depth += 1, box = box.parentElement) {
      for (const el of box.querySelectorAll('img, canvas')) nearSet.add(el);
      if (nearSet.size > 0) break;
    }
  }
  let best = null;
  let bestScore = 0;
  for (const el of document.querySelectorAll('img, canvas')) {
    if (!isVisible(el, 20, 12, 600, 250)) continue;
    const r = el.getBoundingClientRect();
    const src = el.tagName === 'IMG' ? (el.getAttribute('src') || '') : '';
    const hay = [el.alt, el.title, el.className, el.id, el.getAttribute('name'), el.getAttribute('aria-label'), src].join(' ');
    let score = 0;
    if (kw.test(hay)) score += 100;
    if (nearSet.has(el)) score += 80;
    if (el.tagName === 'CANVAS') score += 40;
    if (el.tagName === 'IMG' && /^(data:image\\/|blob:)/i.test(src)) score += 35;
    const ratio = r.width / Math.max(1, r.height);
    if (ratio >= 1.2 && ratio <= 6.0 && r.width <= 320 && r.height <= 120) score += 20;
    if (score > bestScore) { bestScore = score; best = el; }
  }
  const inputSelector = captchaInput ? cssPath(captchaInput) : '';
  if (!best || bestScore < 35) return JSON.stringify({found: false, inputSelector});
  let dataUrl = '';
  let tainted = false;
  try {
    if (best.tagName === 'CANVAS') {
      dataUrl = best.toDataURL('image/png');
    } else {
      const r = best.getBoundingClientRect();
      const w = best.naturalWidth || best.width || Math.round(r.width);
      const h = best.naturalHeight || best.height || Math.round(r.height);
      if (w > 0 && h > 0) {
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(best, 0, 0, w, h);
        dataUrl = c.toDataURL('image/png');
      }
    }
  } catch (_e) {
    tainted = true;
  }
  return JSON.stringify({found: true, dataUrl, tainted, selector: cssPath(best), inputSelector});
})()"""


def _auto_discover_captcha(browser_session: str, timeout: float) -> tuple[bytes, str]:
    """Locate a visible captcha image/canvas in DOM, extract PNG bytes, and return optional input selector."""
    from ..recorder import agent

    raw = _eval_result(agent.call(browser_session, ["eval", "--stdin"], stdin_text=_CAPTCHA_DISCOVER_JS, timeout=timeout))
    if isinstance(raw, str) and raw.startswith("data:image/"):
        return _decode_data_url_png(raw), ""
    info = {}
    if isinstance(raw, str) and raw:
        with contextlib.suppress(ValueError):
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                info = parsed
    elif isinstance(raw, dict):
        info = raw
    input_selector = str(info.get("inputSelector") or "")
    if not info.get("found"):
        return b"", input_selector
    png_bytes = _decode_data_url_png(info.get("dataUrl"))
    if not png_bytes and info.get("selector"):
        png_bytes = _screenshot_captcha_target(browser_session, str(info["selector"]), timeout)
    return png_bytes, input_selector


def _capture_captcha_image(browser_session: str, img_target: str, input_target: str, timeout: float) -> tuple[bytes, str]:
    """Capture captcha PNG bytes from an explicit target or fall back to DOM auto-discovery."""
    from ..recorder import agent

    use_auto = not img_target or img_target.lower() == "auto" or (bool(input_target) and img_target == input_target)
    fallback_target = ""
    if not use_auto:
        if img_target.startswith("@"):
            fallback_target = img_target
        elif _looks_like_css_selector(img_target):
            png_bytes, is_input = _capture_explicit_css_captcha(browser_session, img_target, timeout)
            if png_bytes:
                return png_bytes, ""
            if not is_input:
                fallback_target = img_target
    try:
        png_bytes, auto_input = _auto_discover_captcha(browser_session, timeout)
    except agent.AgentError:
        if not fallback_target:
            raise
        png_bytes, auto_input = b"", ""
    if not png_bytes and fallback_target:
        png_bytes = _screenshot_captcha_target(browser_session, fallback_target, timeout)
    return png_bytes, auto_input


def _raw_browser_captcha(browser_session: str, args: list[str], timeout: float):
    """Capture a captcha element from the live browser session, solve via isolated ONNX, and optionally fill."""
    from ..recorder import agent

    if len(args) not in (1, 2, 3):
        raise ValueError("captcha 命令格式：[\"captcha\"]、[\"captcha\", \"<图片目标|auto>\"] 或 [\"captcha\", \"<图片目标|auto>\", \"<输入框目标>\"]")
    img_target = args[1].strip() if len(args) >= 2 else ""
    input_target = args[2].strip() if len(args) == 3 else ""
    img_target = re.sub(r"^e(\d+)$", r"@e\1", img_target)
    input_target = re.sub(r"^e(\d+)$", r"@e\1", input_target)
    step_timeout = min(timeout, 15.0)
    try:
        png_bytes, auto_input = _capture_captcha_image(browser_session, img_target, input_target, step_timeout)
    except agent.AgentError as error:
        return _browser_error_response(error)
    if not png_bytes:
        message = f"未能截取验证码图片：{img_target or 'auto'}"
        return JSONResponse({"ok": False, "code": "browser_error", "error": message, "detail": message}, status_code=400)
    recognized = _solve_captcha_isolated(png_bytes, timeout=timeout)
    fill_target = input_target if len(args) == 3 else (auto_input if len(args) == 1 else "")
    if fill_target:
        try:
            agent.call(browser_session, ["fill", fill_target, recognized], timeout=step_timeout)
        except agent.AgentError as error:
            return _browser_error_response(error)
    data = {"text": recognized, **({"filled": fill_target} if fill_target else {})}
    return {"ok": True, "data": data}


def _origin_of(url: str) -> tuple[str, str]:
    parsed = urlsplit(str(url or "").strip())
    if parsed.scheme not in ("http", "https") or not parsed.netloc or not parsed.hostname:
        return "", ""
    return f"{parsed.scheme}://{parsed.netloc}", parsed.hostname


def _capture_origin_state(browser_session: str, timeout: float) -> tuple[str, dict, dict]:
    from ..recorder import agent

    raw_url = agent.call(browser_session, ["get", "url"], timeout=timeout)
    from_url = raw_url.get("url", "") if isinstance(raw_url, dict) else (raw_url if isinstance(raw_url, str) else "")
    from_origin, _ = _origin_of(from_url)

    storage_expr = (
        "JSON.stringify({"
        "local: Object.fromEntries(Object.entries(localStorage)), "
        "session: Object.fromEntries(Object.entries(sessionStorage))"
        "})"
    )
    raw_storage = _eval_result(agent.call(browser_session, ["eval", storage_expr], timeout=timeout))
    parsed_storage = json.loads(raw_storage) if isinstance(raw_storage, str) and raw_storage else {}
    local_a = parsed_storage.get("local") if isinstance(parsed_storage, dict) and isinstance(parsed_storage.get("local"), dict) else {}
    session_a = parsed_storage.get("session") if isinstance(parsed_storage, dict) and isinstance(parsed_storage.get("session"), dict) else {}

    raw_state: dict = {"cookies": [], "origins": []}
    with tempfile.TemporaryDirectory() as tmp_dir:
        tmp_state = Path(tmp_dir) / "state.json"
        agent.call(browser_session, ["state", "save", str(tmp_state)], timeout=timeout)
        if tmp_state.is_file():
            loaded = json.loads(tmp_state.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                raw_state = loaded

    if from_origin and local_a:
        origins = raw_state.setdefault("origins", [])
        existing_a = next((o for o in origins if isinstance(o, dict) and o.get("origin") == from_origin), None)
        if existing_a is None:
            origins.append({
                "origin": from_origin,
                "localStorage": [{"name": str(k), "value": str(v)} for k, v in local_a.items()],
            })
        else:
            ls_items = existing_a.setdefault("localStorage", [])
            seen = {item.get("name") for item in ls_items if isinstance(item, dict)}
            for k, v in local_a.items():
                if str(k) not in seen:
                    ls_items.append({"name": str(k), "value": str(v)})
    return from_origin, raw_state, session_a


def _inject_cdp_cookies(browser_session: str, cookies: list[dict], timeout: float) -> None:
    from ..recorder import agent

    if not cookies:
        return
    cdp_info = agent.call(browser_session, ["get", "cdp-url"], timeout=timeout) or {}
    cdp_url = cdp_info.get("cdpUrl") if isinstance(cdp_info, dict) else None
    if not cdp_url:
        return
    from playwright.sync_api import sync_playwright

    pw = sync_playwright().start()
    try:
        browser = pw.chromium.connect_over_cdp(cdp_url)
        if browser.contexts:
            browser.contexts[0].add_cookies(cookies)
    finally:
        pw.stop()


def _origin_local_storage(state: dict, origin: str) -> dict[str, str]:
    result: dict[str, str] = {}
    for entry in state.get("origins", []):
        if isinstance(entry, dict) and entry.get("origin") == origin:
            for item in entry.get("localStorage") or []:
                if isinstance(item, dict) and isinstance(item.get("name"), str):
                    result[item["name"]] = str(item.get("value", ""))
    return result


def _raw_browser_auth_transfer(browser_session: str, args: list[str], timeout: float, *, project_id: str | None = None):
    """Clone cookies, localStorage, and sessionStorage from current origin A onto target origin B."""
    from ..recorder import agent

    if len(args) != 2:
        raise ValueError("auth-transfer 命令格式：[\"auth-transfer\", \"<目标地址B>\"]")
    target_url = args[1].strip()
    target_origin, target_host = _origin_of(target_url)
    if not target_origin:
        raise ValueError("auth-transfer 目标地址必须以 http:// 或 https:// 开头")

    try:
        from_origin, raw_state, session_a = _capture_origin_state(browser_session, timeout)
        cloned_state = sessions.clone_state_for_origin(raw_state, target_url, session_storage=session_a)
        target_cookies = [
            c for c in cloned_state.get("cookies", [])
            if isinstance(c, dict) and str(c.get("domain") or "").lstrip(".").lower() == target_host.lower()
        ]
        _inject_cdp_cookies(browser_session, target_cookies, timeout)
        agent.call(browser_session, ["open", target_url], timeout=timeout)
        target_local = _origin_local_storage(cloned_state, target_origin)
        target_session = (cloned_state.get("_session_storage") or {}).get(target_origin) or {}
        if target_local or target_session:
            inject_script = (
                "(() => {"
                f" const ls = {json.dumps(target_local, ensure_ascii=False)};"
                f" const ss = {json.dumps(target_session, ensure_ascii=False)};"
                " for (const [k, v] of Object.entries(ls)) window.localStorage.setItem(k, String(v));"
                " for (const [k, v] of Object.entries(ss)) window.sessionStorage.setItem(k, String(v));"
                " return true;"
                "})()"
            )
            agent.call(browser_session, ["eval", "--stdin"], stdin_text=inject_script, timeout=timeout)
        agent.call(browser_session, ["reload"], timeout=timeout)
        final_url_raw = agent.call(browser_session, ["get", "url"], check=False, timeout=15)
        final_title_raw = agent.call(browser_session, ["get", "title"], check=False, timeout=15)
    except agent.AgentError as error:
        return _browser_error_response(error)

    final_url = (
        final_url_raw.get("url", target_url) if isinstance(final_url_raw, dict)
        else (final_url_raw if isinstance(final_url_raw, str) and final_url_raw else target_url)
    )
    final_title = (
        final_title_raw.get("title", "") if isinstance(final_title_raw, dict)
        else (final_title_raw if isinstance(final_title_raw, str) else "")
    )
    if project_id:
        sessions.save(project_id, ui=cloned_state)
    return {
        "ok": True,
        "data": {
            "from_origin": from_origin,
            "to_origin": target_origin,
            "url": final_url,
            "requested_url": target_url,
            "target_reached": final_url.rstrip("/") == target_url.rstrip("/"),
            "next": "用 snapshot -c 核对目标业务页和权限；注入完成不代表登录成功，不反复注入或重开浏览器。",
            "title": final_title,
            "cookies_copied": len(target_cookies),
            "local_storage_keys": sorted(target_local),
            "session_storage_keys": sorted(target_session),
        },
    }


def _raw_screenshot_args(args: list[str]) -> list[str]:
    if args[0] != "screenshot":
        return args
    from ..recorder import screenshots as rec_screenshots

    if len(args) > 2 and all(re.fullmatch(r"-?\d+(?:\.\d+)?", item) for item in args[1:3]):
        raise ValueError('screenshot 不接受坐标裁剪；看页面用 snapshot -i/-c，验证码用 ["captcha", "auto", "<输入框@ref>"]，截图留证用 ["screenshot", "<路径>"]')
    opts, pos, _ = rec_screenshots.arguments(args[1:])
    sel, _ = rec_screenshots.target(pos)
    if sel and any(o in ("--full", "-f") for o in opts):
        raise ValueError("整页截图不能同时指定元素选择器")
    if sel and "--annotate" in opts:
        raise ValueError("元素截图不支持同时使用 --annotate；标注截图请省略元素选择器")
    if sel and sel.startswith("css="):
        stripped = sel.removeprefix("css=").strip()
        if not stripped:
            raise ValueError("截图需要非空元素选择器")
        if len(pos) == 1 and rec_screenshots.target([stripped])[0] is None:
            raise ValueError("此选择器类似文件名，请显式提供截图输出路径")
        idx = args.index(sel)
        args = [*args[:idx], stripped, *args[idx + 1:]]
    return args


def _parse_browser_raw_request(body: dict, request: Request) -> tuple[list[str], str, str | None, bool | None, bool, str | None, float]:
    from ..recorder import session as rec_session

    is_trusted = request.headers.get("x-autoskill-bridge") == "1" or request.headers.get("x-autoskill-host") == "dsh"
    if not is_trusted or request.headers.get("origin"):
        raise HTTPException(403, "只接受本地受信任宿主或命令行的请求")
    if not isinstance(body, dict):
        raise ValueError("请求体必须是 JSON 对象")
    args = body.get("args")
    if not isinstance(args, list) or not args or not all(isinstance(a, str) for a in args) or not args[0]:
        raise ValueError("args 必须是非空字符串数组")
    args = _raw_screenshot_args(args)
    raw_insecure = body.get("insecure_tls", False)
    if not isinstance(raw_insecure, bool):
        raise ValueError("insecure_tls 必须是布尔值")
    insecure_tls = raw_insecure
    if "--ignore-https-errors" in args:
        insecure_tls = True
        args = [a for a in args if a != "--ignore-https-errors"]
        if not args or not args[0]:
            raise ValueError("args 必须是非空字符串数组")
    if (args[0] != "close" and args[0] in rec_session.DENIED) or any(a.split("=")[0] in rec_session.DENIED_FLAGS for a in args):
        raise ValueError(f"不允许通过 raw 接口执行 {args[0]} 或受限参数")
    raw_session = body.get("session")
    if raw_session is None:
        browser_session = rec_session.session_name()
    elif isinstance(raw_session, str) and re.fullmatch(r"[A-Za-z0-9._-]{1,64}", raw_session):
        browser_session = raw_session
    else:
        raise ValueError("session 名称无效")
    stdin_text = body.get("stdin")
    if stdin_text is not None and not isinstance(stdin_text, str):
        raise ValueError("stdin 必须是字符串")
    headed = body.get("headed")
    if headed is not None and not isinstance(headed, bool):
        raise ValueError("headed 必须是布尔值")
    raw_project_id = body.get("project_id")
    if raw_project_id is not None and (not isinstance(raw_project_id, str) or not raw_project_id.strip()):
        raise ValueError("project_id 必须是非空字符串")
    project_id = raw_project_id.strip() if isinstance(raw_project_id, str) else None
    raw_timeout = body.get("timeout", 60.0)
    if isinstance(raw_timeout, bool) or not isinstance(raw_timeout, (int, float)) or raw_timeout <= 0:
        raise ValueError("timeout 必须是正数")
    return args, browser_session, stdin_text, headed, insecure_tls, project_id, min(120.0, float(raw_timeout))


def _validate_raw_screenshot_target(browser_session: str, args: list[str], *, launch, timeout: float) -> None:
    from ..recorder import agent, screenshots

    if args[0] != "screenshot":
        return
    _, positional, _ = screenshots.arguments(args[1:])
    selector, _ = screenshots.target(positional)
    if not selector or selector.startswith("@"):
        return
    match = agent.call(browser_session, ["get", "count", selector], launch=launch, timeout=timeout)
    count = match.get("count") if isinstance(match, dict) else None
    if count == 0:
        raise agent.AgentError("截图目标不存在，请重新定位")
    if count != 1:
        raise agent.AgentError("截图目标需唯一匹配，请缩小选择范围")


def _execute_browser_raw(body: dict, request: Request):
    """Validate and execute one native agent-browser command for a trusted local caller."""
    from ..recorder import agent

    args, browser_session, stdin_text, headed, insecure_tls, project_id, timeout = _parse_browser_raw_request(body, request)
    if args[0] == "captcha":
        return _raw_browser_captcha(browser_session, args, timeout)
    if args[0] == "auth-transfer":
        return _raw_browser_auth_transfer(browser_session, args, timeout, project_id=project_id)
    want_headed = paths.headed() if headed is None else headed
    effective_headed = want_headed
    launch = None
    existing_pid = None
    effective_insecure = insecure_tls
    if args[0] != "close":
        effective_insecure = insecure_tls or _project_wants_insecure_tls(args, project_id)
        existing_pid = agent._controller_pid(browser_session)
        if existing_pid is None:
            launch = _raw_browser_launch(effective_headed, insecure_tls=effective_insecure)
        else:
            mode = _read_browser_mode(browser_session)
            if mode and mode.get("pid") == existing_pid:
                if isinstance(mode.get("headed"), bool):
                    effective_headed = mode["headed"]
                effective_insecure = effective_insecure or bool(mode.get("insecure_tls"))
            if _needs_browser_restart(existing_pid, mode, effective_insecure):
                agent.call(browser_session, ["close"], check=False, timeout=10)
                _clear_browser_mode(browser_session)
                launch = _raw_browser_launch(effective_headed, insecure_tls=effective_insecure)
    try:
        _validate_raw_screenshot_target(browser_session, args, launch=launch, timeout=timeout)
        result = agent.call(browser_session, args, launch=launch, stdin_text=stdin_text, timeout=timeout)
    except agent.AgentError as error:
        if args[0] == "close":
            _clear_browser_mode(browser_session)
        return _browser_error_response(error)
    if args[0] == "close":
        _clear_browser_mode(browser_session)
    else:
        new_pid = agent._controller_pid(browser_session)
        if launch is not None or new_pid != existing_pid:
            _write_browser_mode(browser_session, new_pid, effective_headed, effective_insecure)
    if (
        args[0] in ("open", "navigate", "goto")
        and effective_headed is not True
        and not any(a.split("=")[0] in ("--viewport", "--viewport-size") for a in args)
    ):
        with contextlib.suppress(agent.AgentError):
            agent.call(browser_session, ["set", "viewport", "1920", "1080"], check=False, timeout=15)
    if (
        args[0] == "snapshot"
        and isinstance(result, dict)
        and isinstance(result.get("snapshot"), str)
        and result["snapshot"]
        and isinstance(result.get("refs"), dict)
    ):
        result = {key: value for key, value in result.items() if key != "refs"}
    if args[0] == "screenshot" and isinstance(result, dict):
        result = {**result, "usage": '截图仅作报告证据；纯文本模型不要调用 read_image。看页面用 snapshot -i/-c，验证码用 ["captcha", "auto", "<输入框@ref>"]。'}
    return {"ok": True, "data": result}


def _register_overview_routes(app: DashboardApp) -> None:
    """Register overview routes in their original order."""
    @app.get("/api/status")
    def status():
        browser = paths.browser_info()
        return {"name": "autoSkill", "version": __version__, "ui_revision": app.state.ui_revision, "projects": projects.count(),
                "runtime": {"bundled": paths.VENDOR.is_dir(), "chrome": bool(browser["using"]),
                            "recorder": bool(paths.agent_browser())},
                "browser": browser,
                "skill_path": str(paths.SKILL), "workspace": str(paths.workspace()), "case_skill": str(paths.case_skill()), "bridge": bridge.enabled(),
                "instance": os.environ.get("AUTOSKILL_INSTANCE_ID"), "role": app.state.role}

    @app.get("/api/state-revision")
    def state_revision(request: Request):
        revision, sequence = task_state.revision_snapshot()
        headers = {"ETag": f'"{revision}"', "X-AutoSkill-State-Sequence": str(sequence)}
        if etag_matches(request.headers.get("if-none-match", ""), headers["ETag"]):
            return Response(status_code=304, headers=headers)
        return JSONResponse({"revision": revision}, headers=headers)

    @app.post("/api/bridge")
    def run_command(body: dict, request: Request):
        """Run one autoskill command for a caller whose own process is sandboxed (see bridge.py).

        Never reachable from a web page: browsers cannot send this header cross-site without a preflight,
        which this service does not answer, and they always send an Origin header on POST.
        """
        if not bridge.enabled():
            raise HTTPException(403, "后台服务关闭了代为执行功能")
        if request.headers.get("x-autoskill-bridge") != "1" or request.headers.get("origin"):
            raise HTTPException(403, "只接受 autoskill 命令行的请求")
        argv = body.get("argv")
        if not isinstance(argv, list) or not argv or not all(isinstance(a, str) for a in argv):
            raise ValueError("argv 无效")
        stdin_text = body.get("stdin") if isinstance(body.get("stdin"), str) else None
        msys_root = body.get("msys_root") if isinstance(body.get("msys_root"), str) else None
        return bridge.execute(argv, stdin_text, msys_root, body.get("headed"), body.get("session_id"), body.get("case_skill"),
                              body.get("caller_cwd"), body.get("attachments"),
                              body.get("host", "generic"), body.get("host_session_id", ""))

    @app.post("/api/browser/raw")
    def run_browser_raw(body: dict, request: Request):
        """Run one native agent-browser command for a trusted local host or CLI caller."""
        return _execute_browser_raw(body, request)

    @app.get("/api/summary")
    def summary(request: Request, tz: int = 480):
        return metrics.summary(scope_of(request), tz)

    @app.get("/api/dashboard")
    def dashboard(request: Request, tz: int = 480, current: bool = False):
        limit, _ = page(request, 6)
        with data_store.selected_workspace() as identity:
            dashboard = metrics.dashboard(scope_of(request), tz, current_only=current, limit=limit)
            dashboard["recent"]["workspace_identity"] = identity
            return dashboard

    @app.get("/api/results")
    def results(request: Request, status: str | None = None, current: bool = False):
        limit, offset = page(request)
        return metrics.results(scope_of(request), status, current, limit, offset)

    @app.get("/api/runs")
    def runs(request: Request, trigger: str | None = None, status: str | None = None, exclude_load: bool = False):
        limit, offset = page(request)
        with data_store.selected_workspace() as identity:
            return {**metrics.runs(scope_of(request), trigger, status, limit, offset, exclude_load=exclude_load),
                    "workspace_identity": identity}

    @app.get("/api/cases")
    def cases(request: Request, kind: str | None = None, added: bool = False):
        with data_store.selected_workspace() as identity:
            return {**metrics.cases(scope_of(request), kind, added), "workspace_identity": identity}


def _register_project_routes(app: DashboardApp, state: dict) -> None:
    """Register project routes in their original order."""
    @app.get("/api/projects")
    def list_projects():
        return projects.list_all()

    @app.post("/api/projects")
    async def create_project(request: Request):
        body = await request.json()
        return await asyncio.to_thread(projects.create, body.get("name", ""), body.get("url", ""), body.get("category", ""))

    @app.post("/api/demo")
    def install_demo():
        state["demo_site"] = state["demo_site"] or demo_site()
        return demo.install()

    @app.get("/api/projects/{project_id}")
    def project(project_id: str):
        info = projects.get(project_id, include_passwords=True, include_shared=True)
        info["session"] = session_summary_for_project(project_id, info)
        info["credentials"] = projects.credentials(project_id)  # plain text: the settings page shows and edits them
        return info

    @app.patch("/api/projects/{project_id}")
    async def update_project(project_id: str, request: Request):
        body = await request.json()
        return await asyncio.to_thread(
            projects.update, project_id, name=body.get("name"), category=body.get("category"),
            base_url=body.get("base_url"), environments=body.get("environments"),
            active_environment_id=body.get("active_environment_id"),
            active_account_id=body.get("active_account_id"),
            allowed_origins=body.get("allowed_origins"), approvals=body.get("approvals"),
            timeout_seconds=body.get("timeout_seconds"),
            page_load_seconds=body.get("page_load_seconds"),
            ignore_https_errors=body.get("ignore_https_errors"),
        )

    @app.delete("/api/projects/{project_id}/session")
    def forget_session(project_id: str, environment_id: str | None = None, account_id: str | None = None):
        projects.path(project_id)
        info = projects.get(project_id)
        env = info.get("environment") or {}
        acc = info.get("account") or {}
        env_id = environment_id if environment_id is not None else str(env.get("id") or "")
        acc_id = account_id if account_id is not None else str(acc.get("id") or "")
        platform_id = str(acc.get("platform_id") or env.get("platform_id") or "")
        cleared = sessions.clear(project_id, platform_id=platform_id, environment_id=env_id, account_id=acc_id)
        if not cleared and (platform_id or acc_id):
            cleared = sessions.clear(project_id)
        return {"cleared": cleared}

    @app.get("/api/projects/{project_id}/cases/{case_id}")
    def case(project_id: str, case_id: str):
        return case_view(project_id, projects.case(project_id, case_id))

    @app.post("/api/projects/{project_id}/cases/submit")
    def submit_case(project_id: str, body: dict):
        from .. import case_submission

        return case_submission.submit(
            project_id,
            body.get("case", body),
            plan_case=body.get("plan"),
            update_case_id=body.get("update"),
            update_expected=bool(body.get("update_expected")),
            headed=body.get("headed"),
            wait_seconds=body.get("wait"),
        )


def _register_download_routes(app: DashboardApp) -> None:
    """Register download routes in their original order."""
    @app.get("/api/projects/{project_id}/postman")
    def postman_file(project_id: str, part: str = "collection"):
        """Download the Postman collection or environment. Secret values are never included."""
        from ..replay import postman

        cases = {c["id"]: c for c in projects.cases(project_id)}
        api_ids = [cid for cid, c in cases.items() if c["kind"] == "api"]
        if not api_ids:
            raise ValueError("项目里还没有接口用例")
        ordered = [cases[cid] for cid, _ in runner.build_plan(api_ids, cases) if cases[cid]["kind"] == "api"]
        info = projects.get(project_id)
        collection, environment = postman.export(info["name"], ordered, info["base_url"])
        chosen = environment if part == "environment" else collection
        name = f"{project_id}.postman_{'environment' if part == 'environment' else 'collection'}.json"
        return Response(json.dumps(chosen, ensure_ascii=False, indent=2), media_type="application/json",
                        headers={"Content-Disposition": f'attachment; filename="{name}"'})

    @app.get("/api/projects/{project_id}/cases/{case_id}/script")
    def script_file(project_id: str, case_id: str, engine: str = "playwright"):
        """Download one UI case as a standalone script, prerequisites included."""
        from ..replay import codegen

        if engine not in codegen.EXPORT_ENGINES:
            raise ValueError("引擎只能是 playwright 或 selenium")
        cases = {c["id"]: c for c in projects.cases(project_id)}
        if case_id not in cases or cases[case_id]["kind"] != "ui" or not ir.is_replayable(cases[case_id]):
            raise ValueError("这条用例没有可导出的页面步骤")
        chain = [cases[cid] for cid, _ in runner.build_plan([case_id], cases) if cases[cid]["kind"] == "ui"]
        source = codegen.script(chain, projects.config(project_id)["base_url"], engine)
        name = f"{case_id.lower()}_{engine}.py"
        return Response(source, media_type="text/x-python; charset=utf-8",
                        headers={"Content-Disposition": f'attachment; filename="{name}"'})

    @app.get("/api/projects/{project_id}/report")
    def report_file(project_id: str, part: str = "excel"):
        """Download the project report: cases, steps, assertions and the latest result of each case."""
        from pathlib import Path

        from .. import reporting

        built = reporting.build(project_id)
        file = Path(built["markdown" if part == "markdown" else "excel"])
        return FileResponse(file, filename=file.name)


def _register_settings_routes(app: DashboardApp) -> None:
    """Register settings routes in their original order."""
    @app.put("/api/secrets/{name}")
    async def put_secret(name: str, request: Request):
        """Store or replace a credential; project settings show it as plain text."""
        value = (await request.json()).get("value")
        if not isinstance(value, str) or not value:
            raise ValueError("请填写凭据内容")
        await asyncio.to_thread(secrets.set_secret, name, value)
        return {"saved": name}

    @app.get("/api/settings")
    def get_settings():
        return data_preferences.read()

    @app.put("/api/settings")
    async def put_settings(request: Request):
        body = await request.json()
        return await asyncio.to_thread(data_preferences.update, body)


def _register_deletion_routes(app: DashboardApp) -> None:
    def delete_selected(delete, items: list, expected_workspace: str | None) -> dict:
        with data_store.selected_workspace(expected_workspace):
            return delete(items)

    @app.delete("/api/projects/{project_id}/cases/{case_id}")
    def delete_case(project_id: str, case_id: str, expected_workspace: str | None = None):
        return delete_selected(deletion.delete_cases, [{"project_id": project_id, "case_id": case_id}], expected_workspace)

    @app.post("/api/cases/delete")
    async def delete_cases(request: Request, expected_workspace: str | None = None):
        body = await request.json()
        if not isinstance(body, dict) or not isinstance(body.get("items"), list):
            raise ValueError("items 必须是包含 project_id、case_id 的数组")
        return await asyncio.to_thread(delete_selected, deletion.delete_cases, body["items"], expected_workspace)

    @app.delete("/api/runs/{run_id}")
    def delete_run(run_id: str, expected_workspace: str | None = None):
        return delete_selected(deletion.delete_runs, [run_id], expected_workspace)

    @app.post("/api/runs/delete")
    async def delete_runs(request: Request, expected_workspace: str | None = None):
        body = await request.json()
        if not isinstance(body, dict) or not isinstance(body.get("run_ids"), list):
            raise ValueError("run_ids 必须是运行标识数组")
        return await asyncio.to_thread(delete_selected, deletion.delete_runs, body["run_ids"], expected_workspace)


def _register_task_report_routes(app: DashboardApp) -> None:
    @app.get("/api/task-reports/{report_id}")
    def task_report_status(report_id: str):
        return task_reports.get(report_id)

    @app.post("/api/task-reports/{report_id}/retry")
    async def task_report_retry(report_id: str):
        return await asyncio.to_thread(task_reports.retry, report_id)

    @app.get("/api/task-reports/{report_id}/excel")
    def task_report_excel(report_id: str):
        file = task_reports.download(report_id)
        return FileResponse(file, filename=file.name, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")

    @app.get("/api/task-reports/{report_id}/markdown")
    def task_report_markdown(report_id: str):
        file = task_reports.download(report_id, format="markdown")
        return FileResponse(file, filename=file.name, media_type="text/markdown; charset=utf-8")

    @app.get("/api/task-reports/{report_id}/bugs")
    def task_report_bugs(report_id: str):
        file = task_reports.download(report_id, "bugs")
        return FileResponse(file, filename=file.name, media_type="text/markdown; charset=utf-8")


def _register_schedule_routes(app: DashboardApp) -> None:
    """Register schedule routes in their original order."""
    @app.get("/api/tasks")
    def tasks(request: Request):
        with data_store.selected_workspace() as identity:
            if request.query_params.get("paged") == "1":
                tasks = scheduler.page(scope_of(request).projects, offset=int(request.query_params.get("offset", 0)),
                                       limit=int(request.query_params.get("limit", 50)), all_items=request.query_params.get("all") == "1")
                return {**tasks, "workspace_identity": identity}
            return [{**task, "workspace_identity": identity} for task in scheduler.list_all(scope_of(request).projects)]

    @app.get("/api/tasks/{task_id}")
    def task(task_id: str):
        return scheduler.get(task_id)

    @app.post("/api/tasks")
    async def create_task(request: Request):
        spec = await request.json()
        spec.setdefault("host", request.headers.get("x-autoskill-host", "generic"))
        spec.setdefault("host_session_id", _identity_header(request, "x-autoskill-host-session") or "")
        return await asyncio.to_thread(lambda: {**scheduler.create(spec), "queue_dispatcher": jobs.ensure_worker()})

    @app.patch("/api/tasks/{task_id}")
    async def update_task(task_id: str, request: Request):
        body = await request.json()

        def apply_update():
            if "enabled" in body and set(body) <= {"enabled", "expected_revision"}:
                result = scheduler.set_enabled(task_id, bool(body["enabled"]), expected_revision=body.get("expected_revision"))
                return {**result, **({"queue_dispatcher": jobs.ensure_worker()} if body["enabled"] else {})}
            return {**scheduler.update(task_id, body), "queue_dispatcher": jobs.ensure_worker()}

        return await asyncio.to_thread(apply_update)

    @app.delete("/api/tasks/{task_id}")
    def delete_task(task_id: str, expected_workspace: str | None = None):
        with data_store.selected_workspace(expected_workspace):
            scheduler.delete(task_id)
        return {"deleted": task_id}

    @app.post("/api/tasks/{task_id}/run")
    async def run_task(task_id: str, request: Request):
        body = await request.json() if await request.body() else {}

        def trigger():
            run = scheduler.run_now(task_id, idempotency_key=body.get("idempotency_key"))
            if run["status"] not in ("Queued", "awaiting_host"):
                raise ValueError(run.get("reason") or "任务没有启动")
            return {"id": run["id"], "status": run["status"], "queue_dispatcher": jobs.ensure_worker(),
                    **({"delivery": run} if run["status"] == "awaiting_host" else {})}

        return await asyncio.to_thread(trigger)


def _reader_options(request: Request) -> dict:
    query = request.query_params
    return {"limit": int(query.get("limit", 50)), "cursor": query.get("cursor"), "all_items": query.get("all") == "1"}


def _register_context_routes(app: DashboardApp) -> None:
    from .. import knowledge as knowledge_files

    @app.get("/api/context/{project_id}")
    def context(project_id: str, request: Request):
        from .. import context_service

        return context_service.context(project_id, **_reader_options(request), knowledge_limit=int(request.query_params.get("knowledge_limit", 5)),
                                       knowledge_cursor=request.query_params.get("knowledge_cursor"))

    @app.get("/api/case-definitions/{project_id}")
    def cases(project_id: str, request: Request):
        from .. import context_service

        filters = {key: request.query_params.get(key) for key in ("kind", "module", "requirement")}
        return context_service.cases(project_id, **_reader_options(request), **filters, query=request.query_params.get("query", ""))

    @app.get("/api/case-definitions/{project_id}/{case_id}")
    def case(project_id: str, case_id: str):
        from .. import case_editing

        return case_editing.get(project_id, case_id)

    @app.get("/api/failure-context/{project_id}")
    def failure(project_id: str, request: Request):
        from .. import failure_context

        query = request.query_params
        identifiers = {key: query.get(key) for key in ("run_id", "execution_attempt_id", "case_id")}
        if not all(identifiers.values()):
            raise ValueError("读取失败上下文需要 run_id、execution_attempt_id 和 case_id")
        return failure_context.read(project_id, **identifiers)

    @app.get("/api/projects/{project_id}/knowledge")
    def knowledge(project_id: str, request: Request):
        from .. import context_service

        return context_service.knowledge(project_id, **_reader_options(request), query=request.query_params.get("query", ""))

    @app.get("/api/projects/{project_id}/knowledge-search")
    def search_knowledge(project_id: str, q: str, limit: int = 50):
        return knowledge_files.search(project_id, q, limit=limit)

    @app.get("/api/projects/{project_id}/knowledge/{path:path}")
    def read_knowledge(project_id: str, path: str, request: Request):
        from .. import context_service

        query = request.query_params
        return context_service.read_knowledge(project_id, "knowledge/" + path, offset=int(query.get("offset", 0)),
                                              length=int(query.get("length", 12000)), content_revision=query.get("revision"),
                                              all_items=query.get("all") == "1")

    @app.put("/api/projects/{project_id}/knowledge/{path:path}")
    def write_knowledge(project_id: str, path: str, body: dict):
        return knowledge_files.write(project_id, path, body.get("content"), body.get("expected_hash"))


def _register_host_routes(app: DashboardApp) -> None:
    @app.get("/api/host/deliveries")
    def pending(host: str = "dsh", offset: int = 0, limit: int = 50):
        return scheduler.pending_deliveries(host, offset=offset, limit=limit)

    @app.post("/api/host/deliveries/{delivery_id}/claim")
    async def claim(delivery_id: str, request: Request):
        body = await request.json()
        return await asyncio.to_thread(scheduler.claim_delivery, delivery_id, body.get("owner", ""), lease_seconds=body.get("lease_seconds", 120))

    @app.post("/api/host/deliveries/{delivery_id}/ack")
    async def ack(delivery_id: str, request: Request):
        body = await request.json()
        return await asyncio.to_thread(scheduler.ack_delivery, delivery_id, body.get("token", ""), body.get("receipt", {}))

    @app.post("/api/host/deliveries/{delivery_id}/resolve")
    async def resolve(delivery_id: str, request: Request):
        body = await request.json()
        return await asyncio.to_thread(scheduler.resolve_delivery, delivery_id, receipt=body.get("receipt"), retry=body.get("retry", False), reason=body.get("reason", ""))

    @app.post("/api/host/deliveries/{delivery_id}/release")
    async def release(delivery_id: str, request: Request):
        body = await request.json()
        return await asyncio.to_thread(scheduler.release_delivery, delivery_id, body.get("token", ""), body.get("reason", ""))


def _register_unknown_route(app: DashboardApp) -> None:
    """Register unknown route in their original order."""
    @app.get("/api/{rest:path}")
    def unknown(rest: str):  # noqa: ARG001  # The callback must bind the route's named rest path parameter.
        raise HTTPException(404, "没有这个接口")


def serve(port: int | None = None, *, role: str | None = None, host: str | None = None) -> None:
    import uvicorn

    role = role or os.environ.get("AUTOSKILL_ROLE") or "dev"
    configured_host = os.environ.get("AUTOSKILL_HOST")
    if configured_host in ("generic", "dsh"):
        configured_host = None  # These values identify callers in the older bridge protocol.
    host = host or configured_host or ("0.0.0.0" if role == "center" else "127.0.0.1")
    port = port if port is not None else int(os.environ.get("AUTOSKILL_PORT") or "8787")
    if not 1 <= port <= 65535:
        raise ValueError("仪表盘端口需要在 1 到 65535 之间")
    app = create_app(port, role=role)
    address = f"[{host}]" if ":" in host else host
    print(f"autoSkill 仪表盘：http://{address}:{port}  （Ctrl+C 停止）", flush=True)  # noqa: T201  # The interactive server prints its startup address.
    if os.environ.get("AUTOSKILL_HOST_PIPE") != "1":
        uvicorn.run(app, host=host, port=port, log_level="warning", timeout_graceful_shutdown=5, proxy_headers=False)
        return
    server = uvicorn.Server(uvicorn.Config(app, host=host, port=port, log_level="warning", timeout_graceful_shutdown=5, proxy_headers=False))

    def wait_for_host() -> None:
        # A closed pipe also handles a host crash. Avoid a buffered stdin lock at interpreter exit.
        with contextlib.suppress(OSError):
            if os.name == "nt":
                import ctypes
                import msvcrt
                from ctypes import wintypes

                from ..win32 import kernel

                handle = msvcrt.get_osfhandle(0)
                available = wintypes.DWORD()
                # A blocking pipe read can deadlock native DLL initialization and new worker threads.
                while kernel.PeekNamedPipe(handle, None, 0, None, ctypes.byref(available), None) and not available.value:
                    time.sleep(0.25)
            else:
                os.read(0, 1)
        server.should_exit = True

    threading.Thread(target=wait_for_host, daemon=True, name="autoskill-host-lifetime").start()
    server.run()
