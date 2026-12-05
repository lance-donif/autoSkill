"""High-level semantic QA CLI facade hiding low-level agent-browser syntax.

Automatically inherits project, environment, account, TLS, and headed settings
configured in the dashboard/project store while enforcing mechanical guardrails.
"""
from __future__ import annotations

from contextlib import suppress
from typing import Any

from . import paths, projects
from .recorder import screenshots, session
from .replay import ir


def _normalize_target(raw: str) -> str:
    """Turn bare human labels into explicit text= selectors while keeping CSS/@ref/key=val intact."""
    val = (raw or "").strip()
    if not val:
        raise session.RecordError("目标不能为空")
    if val.startswith(("@", "#", ".", "/", "[")) or "=" in val:
        return val
    if val.lower() in ("body", "html", "main", "article", "form", "table", "h1", "h2", "h3", "button", "input", "a"):
        return val
    if any(ord(c) > 127 for c in val) or " " in val:
        return f"text={val}"
    return val


def start(project_id: str, *, plan_case: str | None = None, no_login: bool = False) -> dict[str, Any]:
    """Start a guided QA recording using saved project & UI settings."""
    meta = projects.meta(project_id)
    config = projects.config(project_id)
    active_env = projects.environment_of(config) or {}
    env_login = active_env.get("login_required", config.get("login_required", True))
    login = not no_login and bool(env_login)
    res = session.start(project_id, login=login, plan_case=plan_case)
    binfo = paths.browser_info()
    res["settings_synced"] = {
        "environment": active_env.get("id", "default"),
        "base_url": active_env.get("base_url") or config.get("base_url") or meta.get("start_url", ""),
        "insecure_tls": ir.ignore_https_errors(config),
        "login_enabled": login,
        "headed": paths.headed(),
        "browser_mode": binfo["mode"],
        "browser_using": binfo["using"],
        "viewport": "1920x1080",
    }
    return res


def _qa_call(fn):
    try:
        return fn()
    except session.RecordError as error:
        text = str(error)
        if "autoskill record start" in text:
            raise session.RecordError(
                text.replace("autoskill record start", "autoskill qa start"),
                code=getattr(error, "code", "validation_error"),
                details=getattr(error, "details", {}),
            ) from error
        raise


def find(terms: list[str]) -> dict[str, Any]:
    """Find unvisited-first candidate links matching keywords on the current page."""
    return _qa_call(lambda: session.browser(["links", *terms], include_snapshot=False))


def probe(terms: list[str]) -> dict[str, Any]:
    """Fast read-only check for target phrases; sets mechanical guard against asserting on missed pages."""
    return _qa_call(lambda: session.browser(["probe", *terms], include_snapshot=False))


def act(
    *,
    click: str | None = None,
    fill: str | None = None,
    value: str | None = None,
    press: str | None = None,
    open_url: str | None = None,
    include_snapshot: bool = False,
) -> dict[str, Any]:
    """Execute one high-level semantic browser action without dumping full DOM snapshots by default."""
    chosen = sum(1 for item in (click, fill, press, open_url) if item is not None)
    if chosen != 1:
        raise session.RecordError("qa act 每次只接受一个动作：--click、--fill、--press 或 --open")
    if click is not None:
        return _qa_call(lambda: session.browser(["click", _normalize_target(click)], include_snapshot=include_snapshot))
    if fill is not None:
        if value is None:
            raise session.RecordError("qa act --fill 需要配合 --value 使用")
        return _qa_call(lambda: session.browser(["fill", _normalize_target(fill), value], include_snapshot=include_snapshot))
    if press is not None:
        return _qa_call(lambda: session.browser(["press", press.strip()], include_snapshot=include_snapshot))
    return _qa_call(lambda: session.browser(["open", open_url or ""], include_snapshot=include_snapshot))


def verify(
    *,
    contains: str | list[str],
    target: str = "body",
    screenshot: str | None = None,
) -> dict[str, Any]:
    """Assert one or more expected phrases (blocked on probe-missed pages), scroll diagram into view, and screenshot."""
    from .recorder import agent as rec_agent
    from .replay.ui import StepError

    resolved_target = _normalize_target(target) if target else "body"
    shot_target = _normalize_target(screenshot) if screenshot is not None else None
    if shot_target and screenshots.target([shot_target])[0] is None:
        raise session.RecordError("截图需要元素选择器，请用 css= 指定目标")
    phrases = [contains] if isinstance(contains, str) else list(contains)
    rec_before = session.current(required=False) if shot_target else None
    checks = []
    outcome: dict[str, Any] = {"passed": True}
    try:
        for phrase in phrases:
            outcome = _qa_call(lambda phrase=phrase: session.check("contains", resolved_target, phrase))
            checks.append({"phrase": phrase, "passed": bool(outcome.get("passed"))})
            if not outcome.get("passed"):
                break
        outcome["checks"] = checks
        if shot_target and outcome.get("passed"):
            with suppress(session.RecordError, rec_agent.AgentError, StepError):
                session.browser(["scrollintoview", shot_target], include_snapshot=False)
            shot = session.browser(["screenshot", shot_target], include_snapshot=False)
            proof = shot.get("result", shot)
            if not proof.get("path"):
                raise session.RecordError("浏览器未返回截图证据")
            outcome["screenshot"] = proof
            verified = {key: proof[key] for key in ("path", "width", "height", "scale", "element_box", "doc") if key in proof}
            size = proof.get("size", 0)
            outcome["screenshot_verified"] = {**verified, "target": shot_target, "bytes": size, "non_empty": size > 0}
            if proof.get("reference"):
                session.retain_screenshot(shot_target, proof)
    except Exception:
        if rec_before is not None:
            session.rollback_verification(rec_before)
        raise
    return outcome


def finish(
    *,
    title: str,
    module: str = "",
    category: str = "",
    plan_case: str | None = None,
    wait: bool = False,
) -> dict[str, Any]:
    """Finish recording, compact dead-end steps, queue cold-start replay, and optionally wait."""
    summary = _qa_call(lambda: session.stop(title=title, module=module, category=category, plan_case=plan_case))
    if wait and summary.get("run_ids"):
        run_id = summary["run_ids"][-1]
        from .cli import run_status

        summary["run_status"] = run_status(run_id, wait=180, brief=True, ensure_report=True)
    return summary
