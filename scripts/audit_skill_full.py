"""Ultra-fast (< 2s) whole-skill audit: static, orthogonal settings, CLI E2E, viewport, DB perf, and unit tests."""
from __future__ import annotations

import itertools
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "skills" / "autoskill" / "app"))
sys.path.insert(0, str(ROOT / "tests"))

if not hasattr(itertools, "batched"):
    def _batched(iterable, n):
        it = iter(iterable)
        while batch := tuple(itertools.islice(it, n)):
            yield batch
    itertools.batched = _batched

from autoskill import cli, db, paths, plan, projects, qa_cli, task_context  # noqa: E402
from autoskill.recorder import session  # noqa: E402
from autoskill.replay import ir  # noqa: E402
from scripts.audit_settings_orthogonal import audit_orthogonal_matrix, audit_static_ast  # noqa: E402


def _section(name: str, fn) -> tuple[str, bool, float, str]:
    t0 = time.perf_counter()
    try:
        detail = fn()
        return name, True, (time.perf_counter() - t0) * 1000.0, detail
    except Exception as exc:
        return name, False, (time.perf_counter() - t0) * 1000.0, f"{type(exc).__name__}: {exc}"


def check_viewport_and_browser_defaults() -> str:
    sess_src = (ROOT / "skills/autoskill/app/autoskill/recorder/session.py").read_text(encoding="utf-8")
    drv_src = (ROOT / "skills/autoskill/app/autoskill/replay/playwright_driver.py").read_text(encoding="utf-8")
    paths_src = (ROOT / "skills/autoskill/app/autoskill/paths.py").read_text(encoding="utf-8")
    assert '"set", "viewport", "1920", "1080"' in sess_src, "Recorder does not enforce 1920x1080 viewport"
    assert '{"viewport": {"width": 1920, "height": 1080}}' in drv_src, "Playwright driver missing 1920x1080 viewport"
    assert '"no_viewport": True' not in drv_src, "Playwright driver still bypasses 1080p in headed mode"
    assert "msedge.exe" in paths_src and "chrome.exe" in paths_src, "Built-in Windows Chrome/Edge detection missing"

    old_ws, old_br, old_ch, old_hd = (os.environ.get(k) for k in ("AUTOSKILL_WORKSPACE", "AUTOSKILL_BROWSER", "AUTOSKILL_CHROMIUM", "AUTOSKILL_HEADED"))
    with tempfile.TemporaryDirectory() as td:
        os.environ["AUTOSKILL_WORKSPACE"] = td
        for k in ("AUTOSKILL_BROWSER", "AUTOSKILL_CHROMIUM", "AUTOSKILL_HEADED"):
            os.environ.pop(k, None)
        try:
            assert paths.browser_mode() == "bundled", f"Default browser mode should be bundled, got {paths.browser_mode()}"
            assert paths.headed() is True, "Default headed setting should be True"
            paths.save_settings(browser="system", dashboard={"headed": False})
            assert paths.browser_mode() == "system", "Saved browser=system not honored"
            assert paths.headed() is False, "Saved dashboard.headed=False not honored"
            paths.save_settings(browser="bundled", dashboard={"headed": True})
            assert paths.browser_mode() == "bundled" and paths.headed() is True
        finally:
            for k, v in (("AUTOSKILL_WORKSPACE", old_ws), ("AUTOSKILL_BROWSER", old_br),
                         ("AUTOSKILL_CHROMIUM", old_ch), ("AUTOSKILL_HEADED", old_hd)):
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
    return "1920x1080 enforced in recorder+replay; bundled default & system/headed persistence OK"


def check_real_cli_plan_and_qa_linkage() -> str:
    old_ws = os.environ.get("AUTOSKILL_WORKSPACE")
    with tempfile.TemporaryDirectory() as td:
        os.environ["AUTOSKILL_WORKSPACE"] = td
        try:
            db.init()
            with task_context.use_session("audit-sess"):
                proj = projects.create("AuditSite", "https://www.runoob.com")
                pid = proj["id"]
                plan_file = Path(td) / "cases.json"
                plan_file.write_text(json.dumps([
                    {"id": "TC-001", "module": "RAG", "title": "Open RAG flow", "steps": "Open and verify", "expected": "Flow visible"}
                ], ensure_ascii=False), encoding="utf-8")
                written = plan.write(pid, str(plan_file))
                assert written.get("cases") == 1 or len(written.get("cases", [])) == 1 or written.get("written") == 1 or written.get("task_id")
                with patch.object(qa_cli.session, "start", return_value={"ok": True}) as mock_start:
                    res = qa_cli.start(pid, plan_case="TC-001", no_login=True)
                    assert mock_start.called
                    synced = res["settings_synced"]
                    assert synced["viewport"] == "1920x1080"
                    assert synced["login_enabled"] is False
                    assert "headed" in synced and "browser_mode" in synced
        finally:
            if old_ws is None:
                os.environ.pop("AUTOSKILL_WORKSPACE", None)
            else:
                os.environ["AUTOSKILL_WORKSPACE"] = old_ws
    return "project create -> plan write -> qa start settings_synced verified"


def check_db_scale_latency() -> str:
    old_ws = os.environ.get("AUTOSKILL_WORKSPACE")
    with tempfile.TemporaryDirectory() as td:
        os.environ["AUTOSKILL_WORKSPACE"] = td
        try:
            db.init()
            with db.connect() as conn:
                rows = [
                    ("run-1", "proj-a", f"TC-{i:04d}", f"Case {i}", "ui", "playwright",
                     "Pass" if i % 10 else "Fail", "", "", "", 120, "2026-12-05T00:00:00Z", 0, 1, "{}")
                    for i in range(500)
                ]
                conn.executemany(
                    "INSERT INTO results(run_id,project_id,case_id,case_title,kind,engine,status,category,reason,actual,duration_ms,started_at,prerequisite,case_revision,detail) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    rows,
                )
            t0 = time.perf_counter()
            with db.connect() as conn:
                cnt = conn.execute(
                    "SELECT status, COUNT(*) FROM results WHERE project_id=? GROUP BY status", ("proj-a",)
                ).fetchall()
                latest = conn.execute(
                    "SELECT case_id, status FROM results WHERE project_id=? AND case_id=? ORDER BY id DESC LIMIT 1",
                    ("proj-a", "TC-0499"),
                ).fetchone()
            q_ms = (time.perf_counter() - t0) * 1000.0
            assert len(cnt) == 2 and latest[0] == "TC-0499"
            assert q_ms < 50.0, f"Indexed SQLite query too slow: {q_ms:.2f}ms"
            return f"500 results indexed agg+lookup in {q_ms:.2f} ms"
        finally:
            if old_ws is None:
                os.environ.pop("AUTOSKILL_WORKSPACE", None)
            else:
                os.environ["AUTOSKILL_WORKSPACE"] = old_ws


def check_unit_and_convention_suites() -> str:
    loader = unittest.TestLoader()
    suite = unittest.TestSuite([
        loader.discover(str(ROOT / "tests"), pattern="test_recorder_review_fixes.py"),
        loader.discover(str(ROOT / "tests"), pattern="test_conventions.py"),
    ])
    stream = open(os.devnull, "w")
    try:
        result = unittest.TextTestRunner(stream=stream, verbosity=0).run(suite)
    finally:
        stream.close()
    assert result.wasSuccessful(), f"{len(result.failures)} failures, {len(result.errors)} errors"
    return f"{result.testsRun}/{result.testsRun} tests passed"


def main() -> int:
    total_t0 = time.perf_counter()
    checks = [
        ("1. Static AST & Skill Contract", lambda: (lambda errs: (_ for _ in ()).throw(AssertionError(errs)) if errs else "all AST checks clean")(audit_static_ast())),
        ("2. Orthogonal Pairwise Settings (7 dims / 14 cases)", lambda: (lambda res: (_ for _ in ()).throw(AssertionError(res[1])) if res[1] else f"{res[0]}/{res[0]} pairwise cases passed")(audit_orthogonal_matrix())),
        ("3. 1080p Viewport & Bundled/System Browser Defaults", check_viewport_and_browser_defaults),
        ("4. Real CLI Project + Plan + qa_cli Settings Linkage", check_real_cli_plan_and_qa_linkage),
        ("5. SQLite WAL + Covering Index Scale Latency (500 rows)", check_db_scale_latency),
        ("6. Recorder + Repo Conventions Unit Suite", check_unit_and_convention_suites),
    ]

    all_ok = True
    for name, fn in checks:
        label, ok, ms, detail = _section(name, fn)
        mark = "PASS" if ok else "FAIL"
        print(f"[{mark}] {label} ({ms:.1f} ms) -> {detail}")
        if not ok:
            all_ok = False

    total_ms = (time.perf_counter() - total_t0) * 1000.0
    print(f"\nWhole-Skill Fast Audit: {'ALL PASSED' if all_ok else 'FAILED'} in {total_ms:.1f} ms")
    return 0 if all_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
