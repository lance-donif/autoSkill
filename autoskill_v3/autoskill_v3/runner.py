"""Cold-start Playwright runner for draft/verified UI+API test modules."""
from __future__ import annotations

import importlib.util
import os
import shutil
import time
import traceback
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from playwright.sync_api import sync_playwright

from .config import load_project_config
from .ctx import RunContext
from .db import StateDB
from .spec import export_specs_to_excel


def _load_test_functions(py_file: Path) -> list[tuple[str, Callable[[RunContext], Any]]]:
    spec = importlib.util.spec_from_file_location(f"autoskill_case_{py_file.stem}", py_file)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Cannot load test module {py_file}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    funcs = []
    for name in dir(mod):
        if name.startswith("test_"):
            obj = getattr(mod, name)
            if callable(obj):
                funcs.append((name, obj))
    return funcs


def _discover_case_files(root: Path, scope: str, target_case: str | None = None) -> list[Path]:
    files: list[Path] = []
    dirs = []
    if scope in ("all", "verified"):
        dirs.append(root / "cases" / "verified")
    if scope in ("all", "draft"):
        dirs.append(root / "cases" / "draft")
    for d in dirs:
        if d.exists():
            for f in sorted(d.glob("*.py")):
                if target_case and target_case not in f.stem and target_case != str(f):
                    continue
                files.append(f)
    return files


def run_verify(
    project_dir: str | Path,
    *,
    env_name: str | None = None,
    scope: str = "all",
    target_case: str | None = None,
    promote: bool = True,
    headed: bool = False,
) -> dict[str, Any]:
    root = Path(project_dir).resolve()
    cfg = load_project_config(root)
    env = cfg.get_env(env_name)
    db = StateDB(root / ".autoskill" / "state.db")

    run_id = f"run-{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}-{uuid.uuid4().hex[:6]}"
    started_at = datetime.now(timezone.utc).isoformat()
    t0 = time.perf_counter()

    files = _discover_case_files(root, scope, target_case)
    results: list[dict[str, Any]] = []
    shared_store: dict[str, Any] = {}
    evidence_dir = root / ".autoskill" / "evidence" / run_id
    evidence_dir.mkdir(parents=True, exist_ok=True)

    chromium_path = os.environ.get("AUTOSKILL_CHROMIUM") or "/usr/bin/chromium"

    with sync_playwright() as p:
        launch_kwargs: dict[str, Any] = {"headless": not headed, "args": ["--no-sandbox"]}
        if Path(chromium_path).exists():
            launch_kwargs["executable_path"] = chromium_path
        browser = p.chromium.launch(**launch_kwargs)
        browser_ctx = browser.new_context(
            ignore_https_errors=env.insecure_tls,
            viewport={"width": 1920, "height": 1080},
        )
        page = browser_ctx.new_page()
        page.set_default_timeout(env.timeout_ms)

        for py_file in files:
            is_draft = py_file.parent.name == "draft"
            file_all_passed = True
            try:
                funcs = _load_test_functions(py_file)
            except Exception as exc:
                file_all_passed = False
                results.append({
                    "case_id": py_file.stem,
                    "title": py_file.stem,
                    "module": py_file.stem,
                    "priority": "P1",
                    "status": "blocked",
                    "duration_ms": 0,
                    "message": f"Import error: {exc}",
                    "evidence_path": "",
                })
                continue

            for fn_name, fn in funcs:
                case_id = getattr(fn, "case_id", None) or fn_name.removeprefix("test_").upper()
                title = getattr(fn, "title", None) or fn_name
                module = getattr(fn, "module", None) or py_file.stem
                priority = getattr(fn, "priority", None) or "P1"
                expected = getattr(fn, "expected", "")

                ctx = RunContext(cfg, env, browser_ctx, page, shared_store)
                c0 = time.perf_counter()
                status = "pass"
                message = "OK"
                ev_path = ""
                try:
                    ret = fn(ctx)
                    if isinstance(ret, str) and ret:
                        message = ret
                except AssertionError as exc:
                    status = "fail"
                    file_all_passed = False
                    message = str(exc) or "Assertion failed"
                except Exception as exc:
                    status = "fail"
                    file_all_passed = False
                    message = f"{type(exc).__name__}: {exc}"
                dur_ms = int((time.perf_counter() - c0) * 1000)

                if status != "pass":
                    shot = evidence_dir / f"{case_id}.png"
                    try:
                        page.screenshot(path=str(shot), full_page=False)
                        ev_path = str(shot)
                    except Exception:
                        ev_path = ""

                results.append({
                    "case_id": case_id,
                    "title": title,
                    "module": module,
                    "priority": priority,
                    "expected": expected,
                    "status": status,
                    "duration_ms": dur_ms,
                    "message": message,
                    "evidence_path": ev_path,
                })

            if promote and is_draft and file_all_passed and funcs:
                dest = root / "cases" / "verified" / py_file.name
                shutil.move(str(py_file), str(dest))

        browser.close()

    total_ms = int((time.perf_counter() - t0) * 1000)
    finished_at = datetime.now(timezone.utc).isoformat()
    db.record_run(
        run_id=run_id,
        project_id=cfg.project,
        env_name=env.name,
        started_at=started_at,
        finished_at=finished_at,
        duration_ms=total_ms,
        results=results,
    )

    # Refresh deliverables (Markdown report, Bug list, 14-col Excel)
    report_path, bugs_path = _write_markdown_deliverables(root, cfg.project, env.name, run_id, total_ms, results)
    status_map = {r["case_id"]: {"status": r["status"].capitalize(), "message": r["message"]} for r in results}
    excel_path = export_specs_to_excel(root, cfg.project, status_map=status_map)
    db.close()

    pass_cnt = sum(1 for r in results if r["status"] == "pass")
    fail_cnt = sum(1 for r in results if r["status"] == "fail")
    blk_cnt = sum(1 for r in results if r["status"] == "blocked")
    return {
        "ok": fail_cnt == 0 and blk_cnt == 0,
        "run_id": run_id,
        "project": cfg.project,
        "env": env.name,
        "duration_ms": total_ms,
        "total": len(results),
        "pass": pass_cnt,
        "fail": fail_cnt,
        "blocked": blk_cnt,
        "deliverables": {
            "excel": str(excel_path),
            "report": str(report_path),
            "bugs": str(bugs_path),
        },
        "results": results,
    }


def _write_markdown_deliverables(
    root: Path, project: str, env_name: str, run_id: str, duration_ms: int, results: list[dict[str, Any]]
) -> tuple[Path, Path]:
    deliver_dir = root / "deliverables"
    deliver_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M")
    pass_cnt = sum(1 for r in results if r["status"] == "pass")
    fail_cnt = sum(1 for r in results if r["status"] == "fail")
    blk_cnt = sum(1 for r in results if r["status"] == "blocked")

    lines = [
        f"# 测试报告 - {project} ({env_name})",
        "",
        f"- **批次 ID**: `{run_id}`",
        f"- **总耗时**: {duration_ms / 1000:.2f}s",
        f"- **ISTQB 统计**: 总用例 {len(results)} | 本次执行 {len(results)} | 通过 {pass_cnt} | 失败 {fail_cnt} | 受阻 {blk_cnt} | 未执行 0",
        "",
        "| 用例编号 | 模块 | 优先级 | 标题 | 状态 | 耗时(ms) | 实际结果 |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    for r in results:
        msg = r["message"].replace("\n", " ").replace("|", "/")[:120]
        lines.append(
            f"| {r['case_id']} | {r['module']} | {r['priority']} | {r['title']} | {r['status'].upper()} | {r['duration_ms']} | {msg} |"
        )
    report_path = deliver_dir / f"测试报告-{stamp}.md"
    report_path.write_text("\n".join(lines), encoding="utf-8")

    bugs = [r for r in results if r["status"] in ("fail", "blocked")]
    bug_lines = [f"# Bug 清单 - {project} ({env_name})", ""]
    if not bugs:
        bug_lines.append("本次运行无失败或受阻用例。")
    else:
        for b in bugs:
            bug_lines.extend([
                f"## {b['case_id']} - {b['title']}",
                f"- **状态**: {b['status'].upper()}",
                f"- **预期**: {b.get('expected') or '(见 Spec)'}",
                f"- **实际**: {b['message']}",
                f"- **截图证据**: `{b['evidence_path'] or '无'}`",
                "",
            ])
    bugs_path = deliver_dir / f"Bug清单-{stamp}.md"
    bugs_path.write_text("\n".join(bug_lines), encoding="utf-8")
    return report_path, bugs_path
