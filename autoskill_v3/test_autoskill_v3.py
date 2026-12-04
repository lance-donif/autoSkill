"""Unit and integration tests for autoSkill v3: core, host surface, run registry and scheduler."""
from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from starlette.testclient import TestClient

from autoskill_v3.core import (
    StateDB,
    case,
    export_bundle,
    import_bundle,
    init_project_files,
    lint_case_file,
    lint_spec_depth,
    load_project_config,
    write_spec_and_excel,
)
from autoskill_v3.engine import create_app
from autoskill_v3.host import BrowserService, HostBridge, RunRegistry, Scheduler, launch_chromium


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class CoreTests(unittest.TestCase):
    def test_crud_depth_linter_blocks_shallow_spec(self):
        shallow = {"module": "orders", "type": "crud", "cases": [{"id": "TC-001", "title": "创建订单"}]}
        warnings = lint_spec_depth(shallow)
        self.assertTrue(warnings and "missing scenarios" in warnings[0])

    def test_ast_case_linter_catches_hardcoded_url_and_missing_meta(self):
        with tempfile.TemporaryDirectory() as td:
            bad = Path(td) / "tc_bad.py"
            bad.write_text('def test_bad(ctx):\n    ctx.page.goto("https://example.com/a")\n    assert True\n', encoding="utf-8")
            errs = lint_case_file(bad)
            joined = "\n".join(errs)
            self.assertIn("hardcoded URL", joined)
            self.assertIn("trivial 'assert True'", joined)
            self.assertIn("missing metadata", joined)

    def test_ast_case_linter_accepts_typed_decorator(self):
        with tempfile.TemporaryDirectory() as td:
            good = Path(td) / "tc_good.py"
            good.write_text(
                'from autoskill_v3.core import case\n'
                '@case("TC-001", "orders", "P0", "Create order", "Order created")\n'
                'def test_tc_001(ctx):\n'
                '    ctx.page.goto(ctx.ui_url("/orders"))\n'
                '    assert ctx.page.title() != ""\n',
                encoding="utf-8",
            )
            self.assertEqual(lint_case_file(good), [])

    def test_case_decorator_validates_priority(self):
        with self.assertRaises(ValueError):
            case("TC-1", "m", "P9", "t", "e")

    def test_specs_are_deterministic_json_without_pyyaml(self):
        with tempfile.TemporaryDirectory() as td:
            pdir = Path(td) / "proj"
            init_project_files(pdir, "demo", "https://ui.example.com")
            write_spec_and_excel(pdir, "demo", {"module": "auth", "cases": [{"id": "TC-001", "title": "Login"}]})
            raw = (pdir / "specs" / "auth.yaml").read_text(encoding="utf-8")
            self.assertEqual(json.loads(raw)["module"], "auth")
            self.assertTrue(raw.lstrip().startswith("{"))

    def test_legacy_yaml_config_still_loads(self):
        from autoskill_v3.core import _load_yaml_or_json

        self.assertEqual(_load_yaml_or_json('{"a": 1}'), {"a": 1})
        self.assertEqual(_load_yaml_or_json(""), {})
        try:
            import yaml  # noqa: F401
        except ImportError:
            with self.assertRaises(ValueError):
                _load_yaml_or_json("project: demo\n")
        else:
            self.assertEqual(_load_yaml_or_json("project: demo\n"), {"project": "demo"})

    def test_init_spec_db_and_sync_roundtrip(self):
        with tempfile.TemporaryDirectory() as td:
            pdir = Path(td) / "proj"
            init_project_files(pdir, "demo", "https://ui.example.com", "https://api.example.com")
            (pdir / ".env.local").write_text("ADMIN_PASS=s3cr3t\n", encoding="utf-8")
            cfg = load_project_config(pdir)
            self.assertEqual(cfg.secrets["ADMIN_PASS"], "s3cr3t")

            spec_res = write_spec_and_excel(pdir, "demo", {
                "module": "auth", "type": "general",
                "cases": [{"id": "TC-001", "title": "Login", "steps": "Open", "expected": "OK"}],
            })
            self.assertTrue(spec_res["ok"])
            self.assertTrue(Path(spec_res["excel_path"]).exists())

            db = StateDB(pdir / ".autoskill" / "state.db")
            db.record_run(
                run_id="run-1", project_id="demo", env_name="default",
                started_at="2026-12-04T00:00:00Z", finished_at="2026-12-04T00:00:01Z",
                duration_ms=1000,
                results=[{"case_id": "TC-001", "title": "Login", "module": "auth", "priority": "P0", "status": "pass", "duration_ms": 100, "message": "OK"}],
            )
            ov = db.get_overview("demo", "default")
            self.assertEqual(ov["summary"]["pass_count"], 1)
            db.close()

            bundle = Path(td) / "out.zip"
            exp = export_bundle(pdir, bundle)
            self.assertTrue(exp["ok"])

            pdir2 = Path(td) / "proj2"
            imp = import_bundle(pdir2, bundle)
            self.assertTrue(imp["ok"])
            self.assertFalse((pdir2 / ".env.local").exists())


class ScheduleTests(unittest.TestCase):
    def test_schedule_gets_a_due_time_and_can_be_disabled(self):
        with tempfile.TemporaryDirectory() as td:
            db = StateDB(Path(td) / "state.db")
            created = db.add_schedule("demo", "default", 30, "verified")
            self.assertTrue(created["enabled"])
            self.assertGreater(created["next_run_at"], _now())
            self.assertEqual(db.due_schedules(_now()), [])
            self.assertEqual(len(db.due_schedules((datetime.now(timezone.utc) + timedelta(hours=2)).isoformat())), 1)
            self.assertTrue(db.set_schedule_enabled(created["schedule_id"], False))
            self.assertEqual(db.due_schedules((datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()), [])
            later = (datetime.now(timezone.utc) + timedelta(minutes=30)).isoformat()
            db.mark_schedule_dispatched(created["schedule_id"], _now(), later)
            self.assertEqual(db.get_schedule(created["schedule_id"])["next_run_at"], later)
            db.close()

    def test_legacy_rows_without_next_run_get_a_real_due_time(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "state.db"
            db = StateDB(path)
            db.conn.execute(
                "INSERT INTO schedules(schedule_id, project_id, env_name, interval_min, scope, enabled, last_run_at, created_at) VALUES (?,?,?,?,?,1,'',?)",
                ("sch-legacy", "demo", "default", 45, "verified", "2026-01-01T00:00:00+00:00"),
            )
            db.conn.commit()
            db.close()
            reopened = StateDB(path)
            self.assertEqual(reopened.get_schedule("sch-legacy")["next_run_at"], "2026-01-01T00:45:00+00:00")
            reopened.close()

    def test_scheduler_tick_dispatches_a_due_schedule_once(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            db = StateDB(root / ".autoskill" / "state.db")
            db.add_schedule("demo", "default", 60, "verified", first_run_at="2020-01-01T00:00:00+00:00")
            db.close()
            started: list[dict] = []

            def start_run(**kwargs):
                started.append(kwargs)
                return {"run_id": "run-x"}

            scheduler = Scheduler(root, start_run, tick_seconds=1)
            scheduler.tick()
            scheduler.tick()
            self.assertEqual(len(started), 1)
            self.assertEqual(started[0]["trigger_source"], "schedule")
            self.assertEqual(scheduler.describe()["dispatched"], 1)
            again = StateDB(root / ".autoskill" / "state.db")
            self.assertGreater(again.list_schedules(None)[0]["next_run_at"], _now())
            again.close()


class RunRegistryTests(unittest.TestCase):
    def test_state_transitions_and_report_receipt(self):
        with tempfile.TemporaryDirectory() as td:
            registry = RunRegistry(Path(td))
            registry.save("run-1", state="queued", trigger_source="dsh", trigger_ref="s1", request_id="req-1",
                          env_name="default", scope="all", created_at=_now())
            self.assertEqual(registry.get("run-1")["state"], "queued")
            self.assertEqual(registry.by_request_id("req-1")["run_id"], "run-1")
            self.assertEqual(registry.inflight(), ["run-1"])
            registry.save("run-1", state="running", started_at=_now())
            self.assertFalse(registry.cancel_requested("run-1"))
            registry.save("run-1", cancel_requested=1)
            self.assertTrue(registry.cancel_requested("run-1"))
            registry.save("run-1", state="completed", finished_at=_now(),
                          report={"run_id": "run-1", "status": "ready", "files": {}})
            self.assertEqual(registry.inflight(), [])
            self.assertEqual(registry.get("run-1")["report"]["status"], "ready")
            registry.close()

    def test_unfinished_runs_are_reported_as_interrupted_after_a_restart(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            first = RunRegistry(root)
            first.save("run-2", state="running", trigger_source="dsh", created_at=_now())
            first.close()
            second = RunRegistry(root)
            self.assertEqual(second.get("run-2")["state"], "interrupted")
            second.close()


class HostSurfaceTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name) / "data"
        self.root.mkdir(parents=True)
        # Entering the client runs startup/shutdown, so the scheduler starts and every handle is closed.
        self._client_ctx = TestClient(create_app(self.root, port=8799))
        self.client = self._client_ctx.__enter__()

    def tearDown(self):
        self._client_ctx.__exit__(None, None, None)
        self._tmp.cleanup()

    def test_uninitialized_root_reports_honestly(self):
        state = self.client.get("/api/host/state").json()
        self.assertFalse(state["initialized"])
        self.assertIsNone(state["project"])
        self.assertEqual(state["cases"]["total"], 0)
        self.assertIn("scheduler", state["schedules"])
        rejected = self.client.post("/api/host/runs", json={"scope": "all"})
        self.assertEqual(rejected.status_code, 400)
        self.assertEqual(rejected.json()["code"], "run_rejected")

    def test_init_cases_specs_and_schedules_roundtrip(self):
        created = self.client.post("/api/host/project/init", json={"name": "Demo", "url": "https://ui.example.test"}).json()
        self.assertTrue(created["ok"])
        self.assertEqual(created["project"]["name"], "Demo")

        (self.root / "cases" / "draft").mkdir(parents=True, exist_ok=True)
        (self.root / "cases" / "draft" / "tc_001.py").write_text(
            'from autoskill_v3.core import case\n'
            '@case("TC-001", "首页", "P0", "首页加载", "标题包含 Demo")\n'
            'def test_tc_001(ctx):\n'
            '    ctx.page.goto(ctx.ui_url("/"))\n'
            '    assert ctx.page.title()\n',
            encoding="utf-8",
        )
        cases = self.client.get("/api/host/cases?scope=all").json()
        self.assertEqual(cases["counts"]["draft"], 1)
        function = cases["files"][0]["functions"][0]
        self.assertEqual((function["case_id"], function["module"], function["priority"]), ("TC-001", "首页", "P0"))
        self.assertEqual(cases["files"][0]["lint"], [])

        written = self.client.post("/api/host/specs", json={"spec": {"module": "首页", "cases": [{"id": "TC-001", "title": "首页加载"}]}}).json()
        self.assertTrue(written["ok"])
        self.assertTrue(Path(written["excel_path"]).exists())
        self.assertEqual(self.client.get("/api/host/specs").json()["items"][0]["case_count"], 1)

        schedule = self.client.post("/api/host/schedules", json={"interval_min": 30, "scope": "verified"}).json()
        self.assertTrue(schedule["ok"])
        self.assertEqual(len(self.client.get("/api/host/schedules").json()["items"]), 1)
        disabled = self.client.patch(f"/api/host/schedules/{schedule['schedule_id']}", json={"enabled": False})
        self.assertEqual(disabled.json()["enabled"], 0)
        self.assertTrue(self.client.delete(f"/api/host/schedules/{schedule['schedule_id']}").json()["deleted"])
        self.assertEqual(self.client.get("/api/host/schedules").json()["items"], [])

    def test_run_ids_are_deduplicated_and_unknown_runs_are_404(self):
        self.client.post("/api/host/project/init", json={"name": "Demo", "url": "https://ui.example.test"})
        # Replace the cold-start runner: this test checks bookkeeping, not a real browser run.
        def fake_execute(bridge, run_id):
            bridge.registry.save(run_id, state="running", started_at=_now())
            bridge.registry.save(run_id, state="completed", finished_at=_now())

        with patch.object(HostBridge, "_execute", fake_execute):
            first = self.client.post("/api/host/runs", json={"scope": "all", "request_id": "req-1"}).json()
            second = self.client.post("/api/host/runs", json={"scope": "all", "request_id": "req-1"}).json()
            for _ in range(50):
                if not self.client.get("/api/host/state").json()["inflight"]:
                    break
        self.assertEqual(first["run_id"], second["run_id"])
        self.assertEqual(first["trigger"]["source"], "dsh")
        self.assertEqual(self.client.get(f"/api/host/runs/{first['run_id']}").json()["state"], "completed")
        self.assertEqual(self.client.get("/api/host/runs/nope").status_code, 404)
        self.assertEqual(self.client.post("/api/host/runs/nope/cancel").status_code, 404)
        self.assertEqual(self.client.get("/api/host/runs/nope/report").status_code, 404)

    def test_validation_errors_are_structured(self):
        self.assertEqual(self.client.get("/api/host/cases?scope=bogus").json()["code"], "validation_error")
        self.assertEqual(self.client.post("/api/host/project/init", json={"name": "x"}).json()["code"], "validation_error")
        self.assertEqual(self.client.post("/api/host/specs", json={"spec": "nope"}).json()["code"], "validation_error")
        self.assertEqual(self.client.patch("/api/host/schedules/nope", json={"enabled": True}).status_code, 404)
        self.assertEqual(self.client.post("/api/host/browser/raw", json={"args": []}).json()["code"], "validation_error")
        self.assertEqual(self.client.post("/api/host/browser/raw", json={"args": ["nonsense"]}).json()["code"], "validation_error")
        self.assertEqual(self.client.get("/api/host/runs/run-x/report/pdf").json()["code"], "validation_error")
        self.assertEqual(self.client.get("/api/host/runs/run-x/report/markdown").status_code, 404)
        self.assertEqual(self.client.get("/api/overview").status_code, 200)
        self.assertEqual(self.client.get("/api/status").json()["name"], "autoSkill")

    def test_browser_rejects_unknown_commands_without_launching(self):
        service = BrowserService(self.root)
        with self.assertRaises(Exception) as caught:
            service.run({"args": ["definitely-not-a-command"], "session": "t"})
        self.assertEqual(getattr(caught.exception, "code", ""), "validation_error")
        self.assertEqual(service._sessions, {})

    def test_launch_chromium_reports_a_clear_error_when_no_binary_exists(self):
        class FakeType:
            def launch(self, **kwargs):
                raise RuntimeError("Executable doesn't exist at /missing/chrome")

        class FakePlaywright:
            chromium = FakeType()

        with self.assertRaises(Exception) as caught:
            launch_chromium(FakePlaywright(), headed=False)
        self.assertEqual(getattr(caught.exception, "code", ""), "browser_unavailable")
        self.assertIn("playwright install chromium", str(caught.exception))


class BundlePruneTests(unittest.TestCase):
    """The offline bundle must stay small: prune the runtime and refuse to ship a regrown package."""

    @classmethod
    def setUpClass(cls):
        import importlib.util

        script = Path(__file__).resolve().parent.parent / "scripts" / "build_offline_bundle.py"
        if not script.exists():
            raise unittest.SkipTest("build script is not part of this package")
        spec = importlib.util.spec_from_file_location("build_offline_bundle", script)
        cls.bundle = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.bundle)

    def test_prune_python_removes_waste_and_keeps_the_runtime(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for rel in ("Doc/html", "Lib/test", "Lib/idlelib", "Lib/ensurepip", "Lib/tkinter", "tcl/tcl8.6", "include",
                        "Lib/site-packages/pip", "Lib/site-packages/sympy", "Lib/site-packages/numpy",
                        "Lib/site-packages/numpy/__pycache__", "Scripts"):
                (root / rel).mkdir(parents=True, exist_ok=True)
                (root / rel / "payload.bin").write_bytes(b"x" * 1024)
            (root / "python.exe").write_bytes(b"runtime")
            (root / "python-3.12.10-amd64.exe").write_bytes(b"y" * 4096)
            self.bundle.prune_python(root, windows=True)
            for gone in ("Doc", "Lib/test", "Lib/idlelib", "Lib/ensurepip", "Lib/tkinter", "tcl", "include",
                         "Lib/site-packages/pip", "Scripts", "python-3.12.10-amd64.exe",
                         "Lib/site-packages/numpy/__pycache__"):
                self.assertFalse((root / gone).exists(), f"{gone} should have been pruned")
            for kept in ("python.exe", "Lib/site-packages/numpy/payload.bin", "Lib/site-packages/sympy/payload.bin"):
                self.assertTrue((root / kept).exists(), f"{kept} must survive")

    def test_clear_site_packages_drops_build_machine_packages(self):
        with tempfile.TemporaryDirectory() as td:
            site = Path(td) / "Lib" / "site-packages"
            for name in ("sympy", "pywin32", "numpy"):
                (site / name).mkdir(parents=True)
                (site / name / "payload.bin").write_bytes(b"x" * 512)
            self.bundle.clear_site_packages(Path(td))
            self.assertEqual(list(site.iterdir()), [])

    def test_prune_browsers_keeps_full_chromium_only(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for name in ("chromium-1234", "chromium_headless_shell-1234", "ffmpeg-1011", "winldd-1007"):
                (root / name).mkdir()
                (root / name / "binary").write_bytes(b"x" * 512)
            self.bundle.prune_browsers(root)
            self.assertEqual(sorted(item.name for item in root.iterdir()), ["chromium-1234", "winldd-1007"])

    def test_report_bundle_rejects_a_regrown_package(self):
        import zipfile

        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "bundle.zip"
            with zipfile.ZipFile(path, "w") as zf:
                zf.writestr("autoskill_v3/vendor/windows-x64/browsers/chromium_headless_shell-1234/chrome", "x")
            with zipfile.ZipFile(path) as zf:
                with self.assertRaises(RuntimeError):
                    self.bundle.report_bundle(zf, path)
            self.assertGreater(self.bundle.BUNDLE_BUDGET_MB, 300)
            self.assertLess(self.bundle.BUNDLE_BUDGET_MB, 1024)


if __name__ == "__main__":
    unittest.main()
