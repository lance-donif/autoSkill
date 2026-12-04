"""autoSkill v3 host surface: what a harness needs to drive this data root, expressed in v3's own model.

v3 has one project per data root, a case library (`cases/draft` + `cases/verified`), cold-start runs, three
deliverables per run, load records, schedules and a browser session service. There is no task binding, workflow
phase, delivery outbox or report retry in v3, so this module does not pretend otherwise: every route answers from
state that actually exists, and missing pieces are reported as missing.

Routes (all under `/api/host`):

* `GET  /state`                     one snapshot of the data root
* `POST /project/init`              write `autoskill.yaml`
* `GET  /specs` · `POST /specs`     spec files and the 14-column Excel
* `GET  /cases`                     case inventory parsed with AST (never imported)
* `GET  /case-states`               latest recorded state per case
* `POST /runs` · `GET /runs` · `GET /runs/{id}` · `POST /runs/{id}/cancel`
* `GET  /runs/{id}/report` · `GET /runs/{id}/report/{format}`
* `GET  /bugs` · `GET /load-tests`
* `GET/POST /schedules` · `PATCH/DELETE /schedules/{id}`
* `POST /sync/export`
* `POST /browser/raw` · `GET /browser/sessions`

Errors are always `{"ok": false, "code": ..., "message": ...}` so a host can map them without guessing.
"""
from __future__ import annotations

import ast
import concurrent.futures
import hashlib
import json
import os
import queue
import re
import sqlite3
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

from starlette.responses import FileResponse, JSONResponse
from starlette.routing import Route

RUN_META_SQL = """
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS host_run_meta (
    run_id TEXT PRIMARY KEY, state TEXT NOT NULL, trigger_source TEXT NOT NULL, trigger_ref TEXT NOT NULL DEFAULT '',
    request_id TEXT NOT NULL DEFAULT '', env_name TEXT NOT NULL DEFAULT '', scope TEXT NOT NULL DEFAULT '',
    case_filter TEXT NOT NULL DEFAULT '', headed INTEGER NOT NULL DEFAULT 0, promote INTEGER NOT NULL DEFAULT 1,
    cancel_requested INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', report TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL, started_at TEXT NOT NULL DEFAULT '', finished_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_host_run_request ON host_run_meta(request_id);
"""

REPORT_FORMATS = ("excel", "markdown", "bugs")
REPORT_MEDIA = {
    "excel": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "markdown": "text/markdown; charset=utf-8",
    "bugs": "text/markdown; charset=utf-8",
}
REPORT_FILENAME = {"excel": "功能测试用例.xlsx", "markdown": "测试报告.md", "bugs": "Bug清单.md"}
REPORT_SOURCE = {"excel": "excel", "markdown": "report", "bugs": "bugs"}


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def digest(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, default=str).encode("utf-8")).hexdigest()


def problem(code: str, message: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"ok": False, "code": code, "message": message, "error": message, "detail": message}, status_code=status)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def decode_header(request: Any, name: str) -> str:
    """Hosts send ASCII values plainly and anything else base64url-encoded."""
    raw = request.headers.get(name + "-B64")
    if raw:
        import base64

        try:
            return base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)).decode("utf-8")
        except (ValueError, UnicodeDecodeError):
            return ""
    return request.headers.get(name, "")


def host_identity(request: Any) -> dict[str, str]:
    return {
        "host": request.headers.get("X-Autoskill-Host") or "dsh",
        "host_session_id": decode_header(request, "X-Autoskill-Host-Session"),
    }


# --- browser sessions ---


class BrowserCommandError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


_SNAPSHOT_JS = """() => {
  const selector = 'a[href],button,input,select,textarea,summary,label,[role="button"],[role="link"],[role="tab"],[contenteditable="true"]';
  const rows = [];
  let index = 0;
  document.querySelectorAll(selector).forEach((el) => {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    if (!visible) return;
    index += 1;
    const ref = 'e' + index;
    el.setAttribute('data-autoskill-ref', ref);
    const label = (el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
    rows.push({ ref, tag: el.tagName.toLowerCase(), type: el.getAttribute('type') || '', role: el.getAttribute('role') || '',
      text: label, href: el.getAttribute('href') || '', disabled: !!el.disabled });
  });
  return rows;
}"""

_TEXT_JS = """() => (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').slice(0, 20000)"""

SUPPORTED_COMMANDS = frozenset({
    "open", "navigate", "goto", "snapshot", "click", "fill", "type", "press", "wait", "eval", "get", "text",
    "screenshot", "scroll", "wheel", "select", "check", "uncheck", "hover", "back", "forward", "reload",
    "refresh", "tab", "close", "captcha", "auth-transfer", "sessions",
})


def launch_chromium(playwright: Any, headed: bool = False) -> Any:
    """Launch a usable Chromium: bundled headless shell first, then full chromium, then system channels."""
    attempts: list[dict[str, Any]] = []
    override = os.environ.get("AUTOSKILL_CHROMIUM")
    if override and Path(override).exists():
        attempts.append({"executable_path": override})
    if Path("/usr/bin/chromium").exists():
        attempts.append({"executable_path": "/usr/bin/chromium"})
    if headed:
        attempts += [{}, {"channel": "chromium"}, {"channel": "msedge"}, {"channel": "chrome"}]
    else:
        attempts += [{"channel": "chromium"}, {}, {"channel": "msedge"}, {"channel": "chrome"}]
    errors: list[str] = []
    for extra in attempts:
        try:
            return playwright.chromium.launch(headless=not headed, args=["--no-sandbox"], **extra)
        except Exception as exc:  # noqa: BLE001 - each channel reports its own missing binary
            errors.append(f"{extra or {'default': True}}: {str(exc).splitlines()[0][:160]}")
    raise BrowserCommandError(
        "browser_unavailable",
        "本机没有可用的 Chromium：" + "；".join(errors) + "。可执行 `playwright install chromium` 或设置 AUTOSKILL_CHROMIUM 指向浏览器可执行文件。",
    )


class BrowserSession:
    def __init__(self, name: str, browser: Any, context: Any, page: Any, headed: bool, insecure_tls: bool) -> None:
        self.name = name
        self.browser = browser
        self.context = context
        self.page = page
        self.headed = headed
        self.insecure_tls = insecure_tls
        self.created_at = time.time()


class BrowserService:
    """One worker thread owns Playwright; commands are queued so every call stays on that thread."""

    def __init__(self, workspace: str | Path) -> None:
        self.root = Path(workspace).resolve()
        self.out_dir = self.root / ".local" / "browser"
        self._queue: "queue.Queue[Any]" = queue.Queue()
        self._sessions: dict[str, BrowserSession] = {}
        self._thread: threading.Thread | None = None
        self._guard = threading.Lock()
        self._playwright: Any = None

    def _loop(self) -> None:
        try:
            from playwright.sync_api import sync_playwright

            self._playwright = sync_playwright().start()
        except Exception as exc:  # noqa: BLE001 - reported per call, never at import time
            self._playwright = exc
        while True:
            item = self._queue.get()
            if item is None:
                break
            job, future = item
            try:
                future.set_result(job())
            except BaseException as exc:  # noqa: BLE001 - forwarded to the caller
                future.set_exception(exc)

    def _ensure(self) -> None:
        with self._guard:
            if self._thread is None:
                self._thread = threading.Thread(target=self._loop, name="autoskill-browser", daemon=True)
                self._thread.start()
                for _ in range(200):
                    if self._playwright is not None:
                        break
                    time.sleep(0.05)
            if isinstance(self._playwright, Exception):
                raise BrowserCommandError("browser_unavailable", "Playwright 不可用：" + str(self._playwright))
            if self._playwright is None:
                raise BrowserCommandError("browser_unavailable", "Playwright 启动超时")

    def call(self, job: Callable[[], dict[str, Any]], timeout: float) -> dict[str, Any]:
        self._ensure()
        future: "concurrent.futures.Future[dict[str, Any]]" = concurrent.futures.Future()
        self._queue.put((job, future))
        try:
            return future.result(timeout=timeout)
        except concurrent.futures.TimeoutError:
            raise BrowserCommandError("timeout", f"浏览器命令超过 {timeout:.0f} 秒未返回") from None

    def shutdown(self) -> None:
        if self._thread is not None:
            self._queue.put(None)

    # --- session helpers (worker thread only) ---

    def _session(self, name: str, headed: bool, insecure_tls: bool) -> BrowserSession:
        session = self._sessions.get(name)
        if session and session.insecure_tls != insecure_tls:
            self._close(name)
            session = None
        if session is None:
            browser = launch_chromium(self._playwright, headed)
            context = browser.new_context(ignore_https_errors=insecure_tls, viewport={"width": 1440, "height": 900})
            page = context.new_page()
            session = BrowserSession(name, browser, context, page, headed, insecure_tls)
            self._sessions[name] = session
        return session

    def _close(self, name: str) -> bool:
        session = self._sessions.pop(name, None)
        if not session:
            return False
        for closer in (session.context, session.browser):
            try:
                closer.close()
            except Exception:  # noqa: BLE001 - closing must not mask the original result
                pass
        return True

    def _describe(self) -> list[dict[str, Any]]:
        rows = []
        for session in self._sessions.values():
            page = session.page
            rows.append({
                "name": session.name, "headed": session.headed, "insecure_tls": session.insecure_tls,
                "created_at": datetime.fromtimestamp(session.created_at, timezone.utc).isoformat(),
                "tabs": len(session.context.pages),
                "url": "" if page.is_closed() else page.url,
                "title": "" if page.is_closed() else page.title(),
            })
        return rows

    @staticmethod
    def _target(raw: str) -> str:
        value = str(raw or "").strip()
        if not value:
            raise BrowserCommandError("validation_error", "缺少元素目标（@ref 或 CSS 选择器）")
        return f'[data-autoskill-ref="{value[1:]}"]' if value.startswith("@") else value

    def _page_of(self, session: BrowserSession, index: int | None = None) -> Any:
        pages = session.context.pages
        if not pages:
            session.page = session.context.new_page()
            return session.page
        if index is None:
            return session.page if session.page in pages else pages[-1]
        if index < 0 or index >= len(pages):
            raise BrowserCommandError("validation_error", f"没有第 {index} 个标签页（共 {len(pages)} 个）")
        session.page = pages[index]
        return session.page

    @staticmethod
    def _flags(args: list[str]) -> tuple[list[str], dict[str, Any]]:
        positional: list[str] = []
        flags: dict[str, Any] = {}
        index = 0
        while index < len(args):
            token = args[index]
            if token in ("-i", "--interactive"):
                flags["interactive"] = True
            elif token in ("-c", "--compact", "--content"):
                flags["content"] = True
            elif token in ("--full-page", "--fullpage"):
                flags["full_page"] = True
            elif token == "--stdin":
                flags["stdin"] = True
            elif token in ("-o", "--output", "--path"):
                index += 1
                flags["path"] = args[index] if index < len(args) else ""
            elif token in ("--selector", "--ref", "--element", "--text", "--max", "--timeout"):
                index += 1
                key = {"--ref": "ref", "--element": "selector"}.get(token, token[2:])
                flags[key] = args[index] if index < len(args) else ""
            else:
                positional.append(token)
            index += 1
        return positional, flags

    def run(self, body: dict[str, Any]) -> dict[str, Any]:
        args = body.get("args")
        if not isinstance(args, list) or not args or not all(isinstance(item, str) for item in args):
            raise BrowserCommandError("validation_error", "args 需要是非空字符串数组")
        name = str(body.get("session") or "default")
        headed = bool(body.get("headed", False))
        insecure_tls = bool(body.get("insecure_tls", False))
        timeout = body.get("timeout")
        seconds = float(timeout) if isinstance(timeout, (int, float)) and timeout else 60.0
        if seconds > 1000:  # a millisecond value is accepted too
            seconds = seconds / 1000.0
        command, rest = args[0], [str(item) for item in args[1:]]
        # Reject unknown commands before a browser exists: a typo must not launch Chromium.
        if command not in SUPPORTED_COMMANDS:
            raise BrowserCommandError("validation_error", f"不支持的浏览器命令：{command}")
        positional, flags = self._flags(rest)
        stdin = body.get("stdin")

        def job() -> dict[str, Any]:
            if command == "sessions":
                return {"ok": True, "data": {"sessions": self._describe()}}
            if command == "close":
                return {"ok": True, "data": {"closed": self._close(name), "session": name}}
            session = self._session(name, headed, insecure_tls)
            page = self._page_of(session)
            page.set_default_timeout(min(seconds, 30.0) * 1000)
            data = self._dispatch(session, page, command, positional, flags, stdin)
            data.setdefault("session", name)
            if not page.is_closed():
                data.setdefault("url", page.url)
            return {"ok": True, "data": data}

        return self.call(job, timeout=seconds + 15)

    def _dispatch(self, session: BrowserSession, page: Any, command: str, positional: list[str],
                  flags: dict[str, Any], stdin: Any) -> dict[str, Any]:
        if command in ("open", "navigate", "goto"):
            url = positional[0] if positional else ""
            if not url:
                raise BrowserCommandError("validation_error", "open 需要完整 URL，例如 https://www.runoob.com")
            if not re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", url):
                url = "https://" + url
            response = page.goto(url, wait_until="domcontentloaded", timeout=60000)
            page.wait_for_timeout(800)
            return {"url": page.url, "title": page.title(), "status": response.status if response else None}
        if command == "snapshot":
            return self._snapshot(page, flags)
        if command == "click":
            target = self._target(positional[0] if positional else str(flags.get("ref") or flags.get("selector") or ""))
            page.locator(target).first.click(timeout=15000)
            page.wait_for_timeout(400)
            return {"clicked": positional[0] if positional else flags.get("ref") or flags.get("selector"), "title": page.title()}
        if command in ("fill", "type"):
            if len(positional) < 2:
                raise BrowserCommandError("validation_error", "fill 需要 <目标> <文本>")
            page.locator(self._target(positional[0])).first.fill(positional[1], timeout=15000)
            return {"filled": positional[0]}
        if command == "press":
            if len(positional) >= 2:
                page.locator(self._target(positional[0])).first.press(positional[1], timeout=15000)
                return {"pressed": positional[1], "target": positional[0]}
            key = positional[0] if positional else "Enter"
            page.keyboard.press(key)
            return {"pressed": key}
        if command == "wait":
            if flags.get("text"):
                page.get_by_text(str(flags["text"])).first.wait_for(timeout=15000)
                return {"waited": "text:" + str(flags["text"])}
            if positional and not positional[0].isdigit():
                page.locator(self._target(positional[0])).first.wait_for(timeout=15000)
                return {"waited": positional[0]}
            page.wait_for_timeout(int(positional[0]) if positional else 1000)
            return {"waited_ms": int(positional[0]) if positional else 1000}
        if command == "eval":
            return self._eval(page, positional, flags, stdin)
        if command == "get":
            what = positional[0] if positional else "url"
            if what == "url":
                return {"url": page.url}
            if what == "title":
                return {"title": page.title()}
            if what == "text":
                if len(positional) > 1:
                    return {"text": page.locator(self._target(positional[1])).first.inner_text()}
                return {"text": page.evaluate(_TEXT_JS)}
            raise BrowserCommandError("validation_error", "get 仅支持 url、title、text")
        if command == "text":
            if positional:
                return {"text": page.locator(self._target(positional[0])).first.inner_text()}
            return {"text": page.evaluate(_TEXT_JS)}
        if command == "screenshot":
            return self._screenshot(session, page, positional, flags)
        if command in ("scroll", "wheel"):
            if positional and not positional[0].lstrip("-").isdigit():
                page.locator(self._target(positional[0])).first.scroll_into_view_if_needed(timeout=10000)
                return {"scrolled_to": positional[0]}
            page.mouse.wheel(0, int(positional[0]) if positional else 600)
            return {"scrolled": int(positional[0]) if positional else 600}
        if command == "select":
            if len(positional) < 2:
                raise BrowserCommandError("validation_error", "select 需要 <目标> <值>")
            page.locator(self._target(positional[0])).first.select_option(positional[1], timeout=15000)
            return {"selected": positional[1]}
        if command in ("check", "uncheck"):
            locator = page.locator(self._target(positional[0])).first
            (locator.check if command == "check" else locator.uncheck)(timeout=15000)
            return {command + "ed": positional[0]}
        if command == "hover":
            page.locator(self._target(positional[0])).first.hover(timeout=15000)
            return {"hovered": positional[0]}
        if command == "back":
            page.go_back(wait_until="domcontentloaded")
            return {"url": page.url}
        if command == "forward":
            page.go_forward(wait_until="domcontentloaded")
            return {"url": page.url}
        if command in ("reload", "refresh"):
            page.reload(wait_until="domcontentloaded")
            return {"url": page.url, "title": page.title()}
        if command == "tab":
            return self._tab(session, positional)
        if command == "close":
            return {"closed": self._close(session.name), "session": session.name}
        if command == "captcha":
            return self._captcha(page, positional)
        if command == "auth-transfer":
            return self._auth_transfer(session, page, positional)
        raise BrowserCommandError("validation_error", f"不支持的浏览器命令：{command}")

    def _snapshot(self, page: Any, flags: dict[str, Any]) -> dict[str, Any]:
        if page.is_closed():
            raise BrowserCommandError("browser_closed", "当前标签页已关闭；用 tab list 查看后重新选择")
        elements = page.evaluate(_SNAPSHOT_JS)
        limit = int(flags["max"]) if str(flags.get("max") or "").isdigit() else 200
        rows = elements[:limit]
        lines = []
        for row in rows:
            bits = [f"[{row['ref']}]", row["tag"]]
            if row["type"]:
                bits.append(f"type={row['type']}")
            if row["role"]:
                bits.append(f"role={row['role']}")
            if row["text"]:
                bits.append(json.dumps(row["text"], ensure_ascii=False))
            if row["href"]:
                bits.append(f"href={row['href'][:120]}")
            if row["disabled"]:
                bits.append("disabled")
            lines.append(" ".join(bits))
        data: dict[str, Any] = {"url": page.url, "title": page.title(), "elements_count": len(elements),
                                "returned": len(rows), "elements": rows, "snapshot": "\n".join(lines)}
        if flags.get("content"):
            data["text"] = page.evaluate(_TEXT_JS)
        return data

    def _eval(self, page: Any, positional: list[str], flags: dict[str, Any], stdin: Any) -> dict[str, Any]:
        source = stdin if flags.get("stdin") or stdin else (positional[0] if positional else "")
        if not isinstance(source, str) or not source.strip():
            raise BrowserCommandError("validation_error", "eval 需要 --stdin 表达式或直接给出表达式")
        try:
            value = page.evaluate(source)
        except Exception as exc:  # noqa: BLE001 - retry statement blocks as an IIFE
            message = str(exc)
            if "SyntaxError" not in message and "Unexpected" not in message:
                raise BrowserCommandError("eval_failed", message.splitlines()[0][:400]) from None
            try:
                value = page.evaluate("(() => { " + source + " })()")
            except Exception as inner:  # noqa: BLE001
                raise BrowserCommandError("eval_failed", str(inner).splitlines()[0][:400]) from None
        return {"result": value}

    def _screenshot(self, session: BrowserSession, page: Any, positional: list[str], flags: dict[str, Any]) -> dict[str, Any]:
        target = str(flags.get("path") or (positional[0] if positional else ""))
        if not target:
            self.out_dir.mkdir(parents=True, exist_ok=True)
            target = str(self.out_dir / f"{session.name}-{int(time.time())}.png")
        path = Path(target)
        if not path.is_absolute():
            path = (Path.cwd() / path).resolve()
        path.parent.mkdir(parents=True, exist_ok=True)
        selector = flags.get("selector") or flags.get("ref")
        if selector:
            locator = page.locator(self._target(str(selector))).first
            locator.screenshot(path=str(path))
            box = locator.bounding_box() or {}
            size = {"width": int(box.get("width", 0)), "height": int(box.get("height", 0))}
        else:
            page.screenshot(path=str(path), full_page=bool(flags.get("full_page")))
            viewport = page.viewport_size or {}
            size = {"width": int(viewport.get("width", 0)), "height": int(viewport.get("height", 0))}
        return {"path": str(path), "bytes": path.stat().st_size, **size}

    def _tab(self, session: BrowserSession, positional: list[str]) -> dict[str, Any]:
        action = positional[0] if positional else "list"
        pages = session.context.pages
        if action in ("list", "ls"):
            return {"tabs": [{"index": index, "url": item.url, "title": item.title()} for index, item in enumerate(pages)],
                    "active": pages.index(session.page) if session.page in pages else None}
        if action == "new":
            page = session.context.new_page()
            session.page = page
            if len(positional) > 1:
                page.goto(positional[1], wait_until="domcontentloaded")
            return {"index": len(session.context.pages) - 1, "url": page.url}
        if action in ("select", "switch"):
            page = self._page_of(session, int(positional[1]) if len(positional) > 1 else 0)
            page.bring_to_front()
            return {"index": session.context.pages.index(page), "url": page.url, "title": page.title()}
        if action == "close":
            page = self._page_of(session, int(positional[1]) if len(positional) > 1 else None)
            page.close()
            session.page = session.context.pages[-1] if session.context.pages else session.context.new_page()
            return {"closed": True, "remaining": len(session.context.pages)}
        raise BrowserCommandError("validation_error", "tab 仅支持 list、new、select、close")

    def _captcha(self, page: Any, positional: list[str]) -> dict[str, Any]:
        from .addons import solve_captcha

        image_target = positional[1] if len(positional) > 1 and positional[1] != "auto" else ""
        input_target = positional[2] if len(positional) > 2 else (positional[1] if len(positional) > 1 else "")
        if not image_target:
            found = page.evaluate(
                """() => {
                  const img = Array.from(document.images).find((el) => /captcha|verify|code|vcode/i.test((el.src || '') + ' ' + (el.id || '') + ' ' + (el.className || '')));
                  if (!img) return null;
                  img.setAttribute('data-autoskill-ref', 'captcha');
                  return { src: img.src };
                }"""
            )
            if not found:
                raise BrowserCommandError("captcha_not_found", "页面上没有找到验证码图片；请显式给出图片目标")
            image_target = "@captcha"
        png = page.locator(self._target(image_target)).first.screenshot()
        try:
            text = str(solve_captcha(png).get("text") or "")
        except Exception as exc:  # noqa: BLE001 - a missing model must not look like a page failure
            raise BrowserCommandError("captcha_unavailable", "本地验证码模型不可用：" + str(exc)[:200]) from None
        if input_target:
            page.locator(self._target(input_target)).first.fill(text, timeout=10000)
        return {"text": text, "filled": bool(input_target)}

    def _auth_transfer(self, session: BrowserSession, page: Any, positional: list[str]) -> dict[str, Any]:
        if not positional:
            raise BrowserCommandError("validation_error", "auth-transfer 需要目标地址")
        target = positional[0]
        if not re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", target):
            target = "https://" + target
        state = page.evaluate(
            """() => ({ local: Object.fromEntries(Object.entries(localStorage)), session: Object.fromEntries(Object.entries(sessionStorage))})"""
        )
        cookies = session.context.cookies()
        page.goto(target, wait_until="domcontentloaded")
        if cookies:
            session.context.add_cookies(cookies)
        page.reload(wait_until="domcontentloaded")
        page.evaluate(
            """(state) => {
              for (const [key, value] of Object.entries(state.local || {})) { try { localStorage.setItem(key, value); } catch {} }
              for (const [key, value] of Object.entries(state.session || {})) { try { sessionStorage.setItem(key, value); } catch {} }
            }""",
            state,
        )
        page.reload(wait_until="domcontentloaded")
        return {"url": page.url, "title": page.title(), "cookies": len(cookies),
                "local_keys": len(state.get("local") or {}), "session_keys": len(state.get("session") or {})}


# --- run bookkeeping ---


class RunRegistry:
    """Trigger, state and report receipt for every run this process started, plus the ones it lost."""

    def __init__(self, workspace: str | Path) -> None:
        self.root = Path(workspace).resolve()
        self.folder = self.root / ".local" / "host-state"
        self.folder.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.conn = sqlite3.connect(str(self.folder / "runs.db"), check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(RUN_META_SQL)
        with self.conn:
            # A run that was queued or running when the process died never finished; say so instead of hiding it.
            self.conn.execute(
                "UPDATE host_run_meta SET state = 'interrupted', finished_at = ? WHERE state IN ('queued','running','cancelling')",
                (now_iso(),),
            )

    def close(self) -> None:
        with self.lock:
            self.conn.close()

    def get(self, run_id: str) -> dict[str, Any] | None:
        with self.lock:
            row = self.conn.execute("SELECT * FROM host_run_meta WHERE run_id = ?", (run_id,)).fetchone()
        if not row:
            return None
        value = dict(row)
        value["report"] = json.loads(value["report"]) if value["report"] else None
        return value

    def by_request_id(self, request_id: str) -> dict[str, Any] | None:
        if not request_id:
            return None
        with self.lock:
            row = self.conn.execute("SELECT run_id FROM host_run_meta WHERE request_id = ?", (request_id,)).fetchone()
        return self.get(str(row["run_id"])) if row else None

    def save(self, run_id: str, **fields: Any) -> dict[str, Any]:
        current = self.get(run_id) or {}
        merged = {**current, **fields}
        columns = ("state", "trigger_source", "trigger_ref", "request_id", "env_name", "scope", "case_filter", "headed",
                   "promote", "cancel_requested", "error", "report", "created_at", "started_at", "finished_at")
        values = []
        for name in columns:
            value = merged.get(name)
            if name == "report":
                value = json.dumps(value, ensure_ascii=False) if value else ""
            elif name in ("headed", "promote", "cancel_requested"):
                value = int(bool(value))
            elif value is None:
                value = ""
            values.append(value)
        with self.lock, self.conn:
            self.conn.execute(
                f"INSERT INTO host_run_meta(run_id, {', '.join(columns)}) VALUES ({', '.join(['?'] * (len(columns) + 1))}) "
                "ON CONFLICT(run_id) DO UPDATE SET " + ", ".join(f"{name}=excluded.{name}" for name in columns),
                [run_id, *values],
            )
        return self.get(run_id) or {}

    def cancel_requested(self, run_id: str) -> bool:
        record = self.get(run_id)
        return bool(record and record["cancel_requested"])

    def inflight(self) -> list[str]:
        with self.lock:
            rows = self.conn.execute(
                "SELECT run_id FROM host_run_meta WHERE state IN ('queued','running','cancelling') ORDER BY created_at DESC"
            ).fetchall()
        return [str(row["run_id"]) for row in rows]


# --- scheduler ---


class Scheduler:
    """The dashboard process is the clock: due schedules start a cold-start run through the same path as the host."""

    def __init__(self, workspace: str | Path, start_run: Callable[..., dict[str, Any]], tick_seconds: int = 15) -> None:
        self.root = Path(workspace).resolve()
        self.start_run = start_run
        self.tick_seconds = tick_seconds
        self.stop = threading.Event()
        self.thread: threading.Thread | None = None
        self.last_tick_at = ""
        self.last_error = ""
        self.dispatched = 0

    def start(self) -> None:
        if self.thread is None:
            self.thread = threading.Thread(target=self._loop, name="autoskill-scheduler", daemon=True)
            self.thread.start()

    def shutdown(self) -> None:
        self.stop.set()
        if self.thread is not None:
            self.thread.join(timeout=5)

    def _loop(self) -> None:
        while not self.stop.wait(self.tick_seconds):
            try:
                self.tick()
            except Exception as exc:  # noqa: BLE001 - a bad row must not kill the clock
                self.last_error = str(exc)[:300]

    def tick(self) -> None:
        from .core import StateDB

        self.last_tick_at = now_iso()
        db = StateDB(self.root / ".autoskill" / "state.db")
        try:
            for row in db.due_schedules(self.last_tick_at):
                interval = max(1, int(row["interval_min"]))
                try:
                    due = datetime.fromisoformat(row["next_run_at"]) if row["next_run_at"] else datetime.now(timezone.utc)
                except ValueError:
                    due = datetime.now(timezone.utc)
                next_run = (max(due, datetime.now(timezone.utc)) + timedelta(minutes=interval)).isoformat()
                db.mark_schedule_dispatched(row["schedule_id"], self.last_tick_at, next_run)
                try:
                    self.start_run(env_name=row["env_name"], scope=row["scope"], trigger_source="schedule",
                                   trigger_ref=row["schedule_id"])
                    self.dispatched += 1
                except Exception as exc:  # noqa: BLE001 - one schedule must not block the others
                    self.last_error = f"{row['schedule_id']}: {str(exc)[:200]}"
        finally:
            db.close()

    def describe(self) -> dict[str, Any]:
        return {"running": bool(self.thread and self.thread.is_alive()), "tick_seconds": self.tick_seconds,
                "last_tick_at": self.last_tick_at, "last_error": self.last_error, "dispatched": self.dispatched}


# --- host surface ---


class HostBridge:
    def __init__(self, workspace: str | Path, port: int) -> None:
        self.root = Path(workspace).resolve()
        self.port = port
        self.registry = RunRegistry(self.root)
        self.browser = BrowserService(self.root)
        self.run_lock = threading.Lock()
        self.scheduler = Scheduler(self.root, self.start_run)

    def shutdown(self) -> None:
        self.scheduler.shutdown()
        self.browser.shutdown()
        self.registry.close()

    # -- helpers --

    def _db(self) -> Any:
        from .core import StateDB

        return StateDB(self.root / ".autoskill" / "state.db")

    def _project(self) -> dict[str, Any] | None:
        from .core import load_project_config

        if not (self.root / "autoskill.yaml").exists():
            return None
        try:
            cfg = load_project_config(self.root)
        except Exception:  # noqa: BLE001 - a broken config is reported as uninitialized, not as a crash
            return None
        return {
            "name": cfg.project,
            "default_env": cfg.default_env,
            "environments": [{"name": env.name, "ui_base_url": env.ui_base_url, "api_base_url": env.api_base_url,
                              "insecure_tls": env.insecure_tls, "headless": env.headless, "timeout_ms": env.timeout_ms}
                             for env in cfg.environments.values()],
        }

    def _case_inventory(self, scope: str = "all") -> dict[str, Any]:
        from .core import lint_case_file

        wanted = ["draft", "verified"] if scope in ("all", "") else [scope]
        files: list[dict[str, Any]] = []
        counts = {"draft": 0, "verified": 0}
        for name in ("draft", "verified"):
            folder = self.root / "cases" / name
            if not folder.exists():
                continue
            for path in sorted(folder.glob("*.py")):
                counts[name] += 1
                if name in wanted:
                    files.append(self._describe_case(path, name, lint_case_file(path)))
        return {"scope": scope, "counts": {**counts, "total": counts["draft"] + counts["verified"]}, "files": files}

    @staticmethod
    def _describe_case(path: Path, scope: str, lint: list[str]) -> dict[str, Any]:
        functions: list[dict[str, Any]] = []
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        except SyntaxError as exc:
            return {"file": path.name, "scope": scope, "path": str(path), "functions": [], "lint": [f"SyntaxError: {exc}"]}
        # Metadata comes either from module-level assignments (test_x.case_id = "TC-001")
        # or from the typed decorator (@case("TC-001", "首页", "P0", "标题", "预期")).
        attrs: dict[str, dict[str, str]] = {}
        for node in ast.walk(tree):
            if not isinstance(node, ast.Assign):
                continue
            for target in node.targets:
                if (isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name)
                        and target.value.id.startswith("test_") and isinstance(node.value, ast.Constant)
                        and isinstance(node.value.value, str)):
                    attrs.setdefault(target.value.id, {})[target.attr] = node.value.value
        decorator_args = ("case_id", "module", "priority", "title", "expected")
        for node in tree.body:
            if not isinstance(node, ast.FunctionDef) or not node.name.startswith("test_"):
                continue
            meta = {"name": node.name, "case_id": "", "title": "", "module": "", "priority": "", "expected": ""}
            meta.update({key: value for key, value in attrs.get(node.name, {}).items() if key in meta})
            for decorator in node.decorator_list:
                if not (isinstance(decorator, ast.Call) and isinstance(decorator.func, ast.Name) and decorator.func.id == "case"):
                    continue
                for index, argument in enumerate(decorator.args):
                    if index < len(decorator_args) and isinstance(argument, ast.Constant) and isinstance(argument.value, str):
                        meta[decorator_args[index]] = argument.value
                for keyword in decorator.keywords:
                    if keyword.arg in meta and isinstance(keyword.value, ast.Constant) and isinstance(keyword.value.value, str):
                        meta[keyword.arg] = keyword.value.value
            meta["case_id"] = meta["case_id"] or node.name.removeprefix("test_").upper()
            functions.append(meta)
        return {"file": path.name, "scope": scope, "path": str(path), "functions": functions, "lint": lint}

    def _run_rows(self, limit: int) -> list[dict[str, Any]]:
        db = self._db()
        try:
            rows = db.list_runs_paginated(None, 1, max(1, limit))["items"]
        finally:
            db.close()
        return rows

    def _run_detail(self, run_id: str) -> dict[str, Any] | None:
        db = self._db()
        try:
            run = db.conn.execute("SELECT * FROM runs WHERE run_id = ?", (run_id,)).fetchone()
            results = db.conn.execute("SELECT * FROM case_results WHERE run_id = ? ORDER BY id", (run_id,)).fetchall() if run else []
        finally:
            db.close()
        meta = self.registry.get(run_id) or {}
        trigger = {"source": meta.get("trigger_source") or "cli", "ref": meta.get("trigger_ref") or ""}
        if meta and meta["state"] in ("queued", "running", "cancelling"):
            # The run row may already exist while the runner is still finishing; report progress, not a verdict.
            return {"run_id": run_id, "state": meta["state"], "trigger": trigger, "env_name": meta["env_name"],
                    "scope": meta["scope"], "case": meta["case_filter"] or None, "created_at": meta["created_at"],
                    "started_at": meta["started_at"] or None, "finished_at": None, "error": None, "results": []}
        if not run:
            if not meta:
                return None
            return {"run_id": run_id, "state": meta["state"], "trigger": trigger,
                    "env_name": meta["env_name"], "scope": meta["scope"], "case": meta["case_filter"] or None,
                    "created_at": meta["created_at"], "started_at": meta["started_at"] or None,
                    "finished_at": meta["finished_at"] or None, "error": meta["error"] or None, "results": []}
        value = dict(run)
        return {
            "run_id": run_id, "state": "cancelled" if meta.get("state") == "cancelled" else "completed",
            "trigger": trigger,
            "project_id": value["project_id"], "env_name": value["env_name"], "scope": meta.get("scope") or "all",
            "case": meta.get("case_filter") or None, "started_at": value["started_at"], "finished_at": value["finished_at"],
            "duration_ms": value["duration_ms"], "total_cases": value["total_cases"], "pass_count": value["pass_count"],
            "fail_count": value["fail_count"], "blocked_count": value["blocked_count"],
            "cancelled": meta.get("state") == "cancelled",
            "results": [{"id": str(row["id"]), "case_id": row["case_id"], "title": row["title"], "module": row["module"],
                         "priority": row["priority"], "status": row["status"], "duration_ms": row["duration_ms"],
                         "message": row["message"], "evidence_path": row["evidence_path"], "executed_at": row["executed_at"]}
                        for row in results],
        }

    def _deliverables(self, limit: int = 10) -> list[dict[str, Any]]:
        folder = self.root / "deliverables"
        if not folder.exists():
            return []
        rows = []
        for path in sorted(folder.glob("*"), key=lambda item: item.stat().st_mtime, reverse=True)[:limit]:
            if path.is_file():
                stat = path.stat()
                rows.append({"name": path.name, "path": str(path), "bytes": stat.st_size,
                             "modified_at": datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat()})
        return rows

    # -- runs --

    def start_run(self, *, env_name: str | None = None, scope: str = "all", case: str | None = None,
                  headed: bool = False, promote: bool = True, trigger_source: str = "host", trigger_ref: str = "",
                  request_id: str = "") -> dict[str, Any]:
        from .core import load_project_config

        if not (self.root / "autoskill.yaml").exists():
            raise ValueError(f"数据目录 {self.root} 还没有 autoskill.yaml；先调用 project.init 或运行 autoskill init。")
        cfg = load_project_config(self.root)
        env = cfg.get_env(env_name)
        if scope not in ("all", "draft", "verified"):
            raise ValueError("scope 需要是 all、draft 或 verified")
        if request_id:
            existing = self.registry.by_request_id(request_id)
            if existing:
                return self._run_receipt(existing["run_id"])
        run_id = f"run-{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}-{uuid.uuid4().hex[:6]}"
        self.registry.save(run_id, state="queued", trigger_source=trigger_source, trigger_ref=trigger_ref, request_id=request_id,
                       env_name=env.name, scope=scope, case_filter=case or "", headed=int(headed), promote=int(promote),
                       created_at=now_iso())
        threading.Thread(target=self._execute, args=(run_id,), name="autoskill-run-" + run_id[-6:], daemon=True).start()
        return self._run_receipt(run_id)

    def _run_receipt(self, run_id: str) -> dict[str, Any]:
        meta = self.registry.get(run_id) or {}
        return {"run_id": run_id, "state": meta.get("state") or "unknown", "env_name": meta.get("env_name"),
                "scope": meta.get("scope"), "case": meta.get("case_filter") or None,
                "trigger": {"source": meta.get("trigger_source"), "ref": meta.get("trigger_ref")},
                "created_at": meta.get("created_at"), "started_at": meta.get("started_at") or None,
                "finished_at": meta.get("finished_at") or None, "error": meta.get("error") or None}

    def _execute(self, run_id: str) -> None:
        from .engine import run_verify

        meta = self.registry.get(run_id) or {}
        with self.run_lock:  # one cold-start run at a time: one browser, one SQLite writer
            self.registry.save(run_id, state="running", started_at=now_iso())
            try:
                result = run_verify(
                    self.root,
                    env_name=meta.get("env_name") or None,
                    scope=meta.get("scope") or "all",
                    target_case=meta.get("case_filter") or None,
                    promote=bool(meta.get("promote", 1)),
                    headed=bool(meta.get("headed")),
                    should_cancel=lambda: self.registry.cancel_requested(run_id),
                    run_id=run_id,
                )
            except Exception as exc:  # noqa: BLE001 - a failed run stays a readable receipt
                self.registry.save(run_id, state="failed", error=str(exc)[:500], finished_at=now_iso())
                return
            report = self._report_receipt(run_id, result)
            self.registry.save(run_id, state="cancelled" if result.get("cancelled") else "completed",
                           finished_at=now_iso(), report=report)

    def _report_receipt(self, run_id: str, result: dict[str, Any]) -> dict[str, Any] | None:
        deliverables = result.get("deliverables") or {}
        files: dict[str, Any] = {}
        for fmt, key in REPORT_SOURCE.items():
            raw = deliverables.get(key)
            if not raw:
                continue
            path = Path(str(raw))
            if not path.exists():
                continue
            stat = path.stat()
            files[fmt] = {"path": str(path), "bytes": stat.st_size, "sha256": sha256_file(path),
                          "modified_at": datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat()}
        if len(files) < len(REPORT_FORMATS):
            return None
        return {"run_id": run_id, "status": "ready", "generated_at": now_iso(), "files": files}

    # -- routes --

    async def state(self, request: Any) -> Any:
        project = self._project()
        db = self._db()
        try:
            runs = db.list_runs_paginated(None, 1, 10)["items"]
            bugs = db.list_bugs(None)
            schedules = db.list_schedules(None)
            load_tests = db.list_load_runs(None)[:5]
            overview = db.get_overview(None, None)["summary"]
        finally:
            db.close()
        inflight = [self._run_receipt(run_id) for run_id in self.registry.inflight()]
        payload = {
            "version": 1,
            "workspace": str(self.root),
            "port": self.port,
            "initialized": project is not None,
            "project": project,
            "cases": self._case_inventory("all")["counts"],
            "specs": self._specs(),
            "runs": {"total": len(runs), "items": [{**row, "trigger": (self.registry.get(row["run_id"]) or {}).get("trigger_source") or "cli"}
                                                   for row in runs]},
            "inflight": inflight,
            "bugs": {"open": len(bugs), "items": bugs[:5]},
            "schedules": {"items": schedules, "scheduler": self.scheduler.describe()},
            "load_tests": {"items": load_tests},
            "browser": {"sessions": self._browser_sessions()},
            "deliverables": self._deliverables(),
            "summary": {key: overview.get(key) for key in ("total", "pass_count", "fail_count", "blocked_count", "verified_count")},
        }
        payload["revision"] = digest([payload["initialized"], payload["cases"], payload["runs"]["total"], len(inflight),
                                      payload["bugs"]["open"], len(schedules), payload["browser"]["sessions"]])[:16]
        return JSONResponse(payload)

    def _browser_sessions(self) -> list[dict[str, Any]]:
        try:
            return self.browser.call(lambda: {"sessions": self.browser._describe()}, timeout=20)["sessions"]
        except Exception:  # noqa: BLE001 - the snapshot must not fail because the browser worker is busy
            return []

    def _specs(self) -> list[dict[str, Any]]:
        from .core import _load_yaml_or_json

        folder = self.root / "specs"
        if not folder.exists():
            return []
        rows = []
        for path in sorted(folder.glob("*.yaml")):
            try:
                data = _load_yaml_or_json(path.read_text(encoding="utf-8")) or {}
            except Exception:  # noqa: BLE001 - a broken spec is listed, not fatal
                rows.append({"module": path.stem, "path": str(path), "case_count": 0, "readable": False})
                continue
            rows.append({"module": str(data.get("module") or path.stem), "path": str(path),
                         "case_count": len(data.get("cases") or []), "type": str(data.get("type") or "general"),
                         "requirement": str(data.get("requirement") or "")})
        return rows

    async def project_init(self, request: Any) -> Any:
        from .core import init_project_files

        body = await self._json(request)
        if isinstance(body, JSONResponse):
            return body
        name, url = str(body.get("name") or "").strip(), str(body.get("url") or "").strip()
        if not name or not url:
            return problem("validation_error", "project.init 需要 name 和 url")
        path = init_project_files(self.root, name, url, str(body.get("api_url") or ""), bool(body.get("insecure_tls")))
        return JSONResponse({"ok": True, "config": str(path), "project": self._project()})

    async def specs(self, request: Any) -> Any:
        if request.method == "GET":
            return JSONResponse({"items": self._specs()})
        from .core import write_spec_and_excel

        body = await self._json(request)
        if isinstance(body, JSONResponse):
            return body
        spec = body.get("spec")
        if not isinstance(spec, dict):
            return problem("validation_error", "specs 需要 spec 对象")
        result = write_spec_and_excel(self.root, (self._project() or {}).get("name") or self.root.name, spec, strict=bool(body.get("strict")))
        if not result.get("ok"):
            return problem("spec_rejected", "; ".join(result.get("warnings") or ["spec 未通过深度门禁"]))
        return JSONResponse({"ok": True, **result})

    async def cases(self, request: Any) -> Any:
        scope = request.query_params.get("scope") or "all"
        if scope not in ("all", "draft", "verified"):
            return problem("validation_error", "scope 需要是 all、draft 或 verified")
        return JSONResponse(self._case_inventory(scope))

    async def case_states(self, request: Any) -> Any:
        """Latest recorded state per case (from the pre-aggregated table), not the files on disk."""
        db = self._db()
        try:
            page = db.list_cases_paginated(
                None,
                request.query_params.get("env"),
                request.query_params.get("status"),
                int(request.query_params.get("page", 1)),
                int(request.query_params.get("page_size", 50)),
            )
        finally:
            db.close()
        return JSONResponse(page)

    async def runs(self, request: Any) -> Any:
        if request.method == "GET":
            limit = int(request.query_params.get("limit") or 20)
            return JSONResponse({"items": self._run_rows(limit), "inflight": [self._run_receipt(run_id) for run_id in self.registry.inflight()]})
        body = await self._json(request)
        if isinstance(body, JSONResponse):
            return body
        identity = host_identity(request)
        try:
            receipt = self.start_run(
                env_name=body.get("env") or body.get("env_name"),
                scope=str(body.get("scope") or "all"),
                case=body.get("case"),
                headed=bool(body.get("headed", False)),
                promote=bool(body.get("promote", True)),
                trigger_source=identity["host"] or "host",
                trigger_ref=identity["host_session_id"],
                request_id=str(body.get("request_id") or ""),
            )
        except (ValueError, KeyError, FileNotFoundError) as exc:
            return problem("run_rejected", str(exc))
        return JSONResponse({"ok": True, **receipt})

    async def run_detail(self, request: Any) -> Any:
        detail = self._run_detail(request.path_params["run_id"])
        if not detail:
            return problem("run_not_found", f"没有这个运行：{request.path_params['run_id']}", status=404)
        return JSONResponse(detail)

    async def run_cancel(self, request: Any) -> Any:
        run_id = request.path_params["run_id"]
        meta = self.registry.get(run_id)
        if not meta:
            return problem("run_not_found", f"没有可取消的运行：{run_id}", status=404)
        if meta["state"] in ("queued", "running"):
            state = "cancelling" if meta["state"] == "running" else "cancelled"
            self.registry.save(run_id, state=state, cancel_requested=1, finished_at=now_iso() if state == "cancelled" else "")
            return JSONResponse({"ok": True, "run_id": run_id, "state": state, "cancel_requested": True})
        return JSONResponse({"ok": True, "run_id": run_id, "state": meta["state"], "cancel_requested": False})

    async def report(self, request: Any) -> Any:
        run_id = request.path_params["run_id"]
        meta = self.registry.get(run_id)
        if meta and meta["state"] in ("queued", "running", "cancelling"):
            return JSONResponse({"run_id": run_id, "status": "pending", "state": meta["state"], "files": {}})
        if not meta or not meta.get("report"):
            return problem("report_not_found", f"这个运行没有可下载的报告：{run_id}（报告只在运行完成时生成）", status=404)
        return JSONResponse(meta["report"])

    async def report_download(self, request: Any) -> Any:
        run_id, fmt = request.path_params["run_id"], request.path_params["format"]
        if fmt not in REPORT_FORMATS:
            return problem("validation_error", "报告格式需要是 excel、markdown 或 bugs")
        meta = self.registry.get(run_id)
        entry = ((meta or {}).get("report") or {}).get("files", {}).get(fmt)
        if not entry:
            return problem("report_not_found", f"这个运行没有 {fmt} 报告：{run_id}", status=404)
        path = Path(str(entry["path"]))
        if not path.exists():
            return problem("file_unavailable", f"报告文件已不在磁盘上：{path}", status=404)
        return FileResponse(path, media_type=REPORT_MEDIA[fmt], filename=REPORT_FILENAME[fmt])

    async def bugs(self, request: Any) -> Any:
        db = self._db()
        try:
            rows = db.list_bugs(None)
        finally:
            db.close()
        status = request.query_params.get("status")
        if status:
            rows = [row for row in rows if row.get("status") == status]
        return JSONResponse({"items": rows[: int(request.query_params.get("limit") or 50)], "total": len(rows)})

    async def load_tests(self, request: Any) -> Any:
        db = self._db()
        try:
            rows = db.list_load_runs(None)
        finally:
            db.close()
        return JSONResponse({"items": rows[: int(request.query_params.get("limit") or 20)], "total": len(rows)})

    async def schedules(self, request: Any) -> Any:
        if request.method == "GET":
            db = self._db()
            try:
                rows = db.list_schedules(None)
            finally:
                db.close()
            return JSONResponse({"items": rows, "scheduler": self.scheduler.describe()})
        body = await self._json(request)
        if isinstance(body, JSONResponse):
            return body
        project = self._project()
        if not project:
            return problem("project_not_initialized", "数据目录还没有 autoskill.yaml；先调用 project.init")
        db = self._db()
        try:
            created = db.add_schedule(project["name"], str(body.get("env_name") or project["default_env"]),
                                      int(body.get("interval_min") or 60), str(body.get("scope") or "verified"),
                                      first_run_at=body.get("first_run_at"))
        finally:
            db.close()
        return JSONResponse({"ok": True, **created})

    async def schedule_item(self, request: Any) -> Any:
        schedule_id = request.path_params["schedule_id"]
        db = self._db()
        try:
            existing = db.get_schedule(schedule_id)
            if not existing:
                return problem("schedule_not_found", f"没有这个定时巡检：{schedule_id}", status=404)
            if request.method == "DELETE":
                db.delete_schedule(schedule_id)
                return JSONResponse({"ok": True, "schedule_id": schedule_id, "deleted": True})
            body = await self._json(request)
            if isinstance(body, JSONResponse):
                return body
            if "enabled" not in body:
                return problem("validation_error", "PATCH 需要 enabled")
            db.set_schedule_enabled(schedule_id, bool(body["enabled"]))
            return JSONResponse({"ok": True, **(db.get_schedule(schedule_id) or {})})
        finally:
            db.close()

    async def sync_export(self, request: Any) -> Any:
        from .core import export_bundle

        body = await self._json(request)
        if isinstance(body, JSONResponse):
            return body
        target = str(body.get("output") or "")
        if not target:
            folder = self.root / "deliverables"
            folder.mkdir(parents=True, exist_ok=True)
            target = str(folder / f"autoskill-bundle-{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S')}.zip")
        result = export_bundle(self.root, target)
        path = Path(result["bundle"])
        return JSONResponse({"ok": True, **result, "bytes": path.stat().st_size, "sha256": sha256_file(path)})

    async def browser_raw(self, request: Any) -> Any:
        body = await self._json(request)
        if isinstance(body, JSONResponse):
            return body
        import asyncio

        loop = asyncio.get_running_loop()
        try:
            result = await loop.run_in_executor(None, self.browser.run, body)
        except BrowserCommandError as exc:
            return problem(exc.code, exc.message)
        except Exception as exc:  # noqa: BLE001 - surface a readable browser failure
            return problem("browser_error", str(exc)[:500])
        return JSONResponse(result)

    async def browser_sessions(self, request: Any) -> Any:
        import asyncio

        loop = asyncio.get_running_loop()
        try:
            result = await loop.run_in_executor(None, self.browser.call, lambda: {"sessions": self.browser._describe()}, 20)
        except BrowserCommandError as exc:
            return problem(exc.code, exc.message)
        return JSONResponse(result)

    @staticmethod
    async def _json(request: Any) -> Any:
        try:
            body = await request.json()
        except ValueError:
            return problem("validation_error", "请求体需要是 JSON 对象")
        return body if isinstance(body, dict) else problem("validation_error", "请求体需要是 JSON 对象")

    def routes(self) -> list[Route]:
        return [
            Route("/api/host/state", self.state, methods=["GET"]),
            Route("/api/host/project/init", self.project_init, methods=["POST"]),
            Route("/api/host/specs", self.specs, methods=["GET", "POST"]),
            Route("/api/host/cases", self.cases, methods=["GET"]),
            Route("/api/host/case-states", self.case_states, methods=["GET"]),
            Route("/api/host/runs", self.runs, methods=["GET", "POST"]),
            Route("/api/host/runs/{run_id}", self.run_detail, methods=["GET"]),
            Route("/api/host/runs/{run_id}/cancel", self.run_cancel, methods=["POST"]),
            Route("/api/host/runs/{run_id}/report", self.report, methods=["GET"]),
            Route("/api/host/runs/{run_id}/report/{format}", self.report_download, methods=["GET"]),
            Route("/api/host/bugs", self.bugs, methods=["GET"]),
            Route("/api/host/load-tests", self.load_tests, methods=["GET"]),
            Route("/api/host/schedules", self.schedules, methods=["GET", "POST"]),
            Route("/api/host/schedules/{schedule_id}", self.schedule_item, methods=["PATCH", "DELETE"]),
            Route("/api/host/sync/export", self.sync_export, methods=["POST"]),
            Route("/api/host/browser/raw", self.browser_raw, methods=["POST"]),
            Route("/api/host/browser/sessions", self.browser_sessions, methods=["GET"]),
        ]
