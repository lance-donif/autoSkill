"""Regression tests for recording round-trip reduction, hotspot fixes, and scoped login/completion bugs."""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "skills" / "autoskill" / "app"
if str(APP) not in sys.path:
    sys.path.insert(0, str(APP))

from autoskill import candidate_publication, cli, command_input, db, execution_inputs, paths, plan, platform_accounts, projects, runner, sessions
from autoskill.recorder import context as rec_context
from autoskill.recorder import session as rec_session
from autoskill.replay import playwright_driver
from autoskill.server.app import create_app


class RecordingPerformanceFixesTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self._old_ws = os.environ.get("AUTOSKILL_WORKSPACE")
        os.environ["AUTOSKILL_WORKSPACE"] = self._tmp.name
        db.init()

    def tearDown(self):
        candidate_publication._completion_backoff.clear()
        execution_inputs._binary_hash.cache_clear()
        if self._old_ws is None:
            os.environ.pop("AUTOSKILL_WORKSPACE", None)
        else:
            os.environ["AUTOSKILL_WORKSPACE"] = self._old_ws
        self._tmp.cleanup()

    def test_db_init_fast_path_skips_reinitialize_and_detects_new_table(self):
        with mock.patch.object(db, "_initialize", wraps=db._initialize) as spy:
            db.init()
            self.assertEqual(spy.call_count, 0)
            with db.connect() as conn:
                conn.execute("CREATE TABLE IF NOT EXISTS custom_extra (id TEXT PRIMARY KEY)")
            db.init()
            self.assertEqual(spy.call_count, 1)
            db.init()
            self.assertEqual(spy.call_count, 1)

    def test_binary_hash_persists_across_lru_cache_clear(self):
        sample = Path(self._tmp.name) / "fake-chrome.bin"
        sample.write_bytes(b"chrome-binary-payload-12345")
        first = execution_inputs._binary(str(sample))
        self.assertIsNotNone(first)
        execution_inputs._binary_hash.cache_clear()
        with mock.patch("hashlib.file_digest", side_effect=AssertionError("should use disk cache")):
            second = execution_inputs._binary(str(sample))
        self.assertEqual(first["sha256"], second["sha256"])

    def test_complete_run_exception_isolated_and_backed_off(self):
        project = projects.create("Backoff App", "http://127.0.0.1:9999")
        run_id = db.new_id("run")
        db.execute(
            "INSERT INTO runs(id, project_id, engine, trigger, status, created_at, finished_at) VALUES(?, ?, 'playwright', 'manual', 'Pass', ?, ?)",
            (run_id, project["id"], db.now(), db.now()),
        )
        candidate_id = candidate_publication.identity(project["id"], {"test": "backoff"})
        cand_dir = candidate_publication._root() / candidate_id
        cand_dir.mkdir(parents=True, exist_ok=True)
        (cand_dir / "candidate.json").write_text(
            json.dumps({"id": candidate_id, "project_id": project["id"], "cases": [], "batches": [
                {"id": "validation-1", "run_ids": [run_id], "publication": {"complete": False}}
            ]}),
            encoding="utf-8",
        )
        run = db.one("SELECT * FROM runs WHERE id = ?", (run_id,))
        self.assertEqual([r["id"] for r in candidate_publication.pending_completions()], [run_id])
        with mock.patch.object(candidate_publication, "complete_run", side_effect=OSError("disk locked")):
            runner.sync_plan(run)
        self.assertIn("disk locked", run.get("publication_error", ""))
        self.assertEqual(candidate_publication.pending_completions(), [])
        candidate_publication.clear_completion_failure(run_id)
        self.assertEqual([r["id"] for r in candidate_publication.pending_completions()], [run_id])

    def test_bind_run_deduplicates_plan_sync(self):
        folder = Path(self._tmp.name) / "plan-folder"
        folder.mkdir(parents=True, exist_ok=True)
        fake_bindings = [
            ("TC-001", {"id": "TC-UI-001", "kind": "ui"}, folder),
            ("TC-002", {"id": "TC-UI-002", "kind": "ui"}, folder),
        ]
        run = {"id": "run-abc", "project_id": "demo"}
        with (mock.patch.object(candidate_publication, "design_bindings", return_value=fake_bindings),
              mock.patch("autoskill.plan.bind_execution", return_value={"ok": True}) as bind_mock,
              mock.patch("autoskill.plan.sync", return_value={"updated": 2}) as sync_mock):
            candidate_publication.bind_run(run, candidate_id="candidate-1")
        self.assertEqual(bind_mock.call_count, 2)
        for call in bind_mock.call_args_list:
            self.assertFalse(call.kwargs.get("sync", True))
        self.assertEqual(sync_mock.call_count, 1)

    def test_record_start_loads_scoped_session_and_reuses_until_expired(self):
        project = projects.create("Scoped App", "http://127.0.0.1:9999")
        platform = platform_accounts.upsert_platform("corp-sso", {"name": "CorpSSO", "base_url": "http://127.0.0.1:9999"})
        account = platform_accounts.upsert_account("acc-admin", {"platform_id": platform["id"], "label": "Admin", "username": "u", "password": "p"})
        projects.update(
            project["id"],
            environments=[{"id": "env1", "name": "Test", "base_url": "http://127.0.0.1:9999",
                           "platform_id": platform["id"], "login_required": True,
                           "account_ids": [account["id"]],
                           "default_account_id": account["id"], "is_default": True}],
            active_environment="env1",
        )
        projects.set_auth(project["id"], {"ui_case": "TC-LOGIN-001"})
        sessions.save(
            project["id"],
            ui={"cookies": [{"name": "sid", "value": "scoped-token"}]},
            platform_id=platform["id"],
            environment_id="env1",
            account_id=account["id"],
        )
        config = projects.config(project["id"])
        loaded = rec_session._load_scoped_ui(project["id"], config)
        self.assertEqual(loaded, {"cookies": [{"name": "sid", "value": "scoped-token"}]})
        self.assertEqual(sessions.load(project["id"]), {})

        opened_states: list[str] = []

        def fake_open(rec, cfg, url, state_file):
            opened_states.append(state_file.read_text(encoding="utf-8") if state_file else "")
            return {"url": url, "password": False, "slow": False, "seconds": 0.1}

        with (mock.patch.object(rec_session, "_open_recording", side_effect=fake_open),
              mock.patch.object(rec_session, "_observe_tabs", return_value=None),
              mock.patch.object(rec_session, "_settled_snapshot", return_value="@e1 button"),
              mock.patch.object(rec_session, "_page_state", return_value={"url": "http://127.0.0.1:9999/", "password": False}),
              mock.patch.object(rec_session.PageProbe, "title", return_value="Home"),
              mock.patch.object(rec_session, "_run_managed_login") as login_mock):
            result = rec_session.start(project["id"])
        self.assertEqual(login_mock.call_count, 0)
        self.assertIn("复用", result["login"])
        self.assertEqual(json.loads(opened_states[0]), {"cookies": [{"name": "sid", "value": "scoped-token"}]})

    def test_browser_batch_runs_mixed_steps_single_snapshot_and_stops_on_check_fail(self):
        project = projects.create("Batch App", "http://127.0.0.1:9999")
        rec = {
            "project_id": project["id"], "session_id": "", "started_at": db.now(), "start_url": "/",
            "steps": [], "refs": {}, "secrets": [], "used_login": False, "as_login": False,
            "setup_cases": [], "rand": "abc123", "plan_at_start": None, "headed": False,
            "tab_map": {"native-1": "t1"}, "live_tabs": ["native-1"], "active_tab": "native-1",
            "next_tab": 2, "tab_info": [{"id": "t1", "active": True, "url": "http://127.0.0.1:9999/", "title": "App"}],
        }
        rec_session._save(rec)
        with (mock.patch.object(rec_session, "_sync_tabs", return_value=None),
              mock.patch.object(rec_session, "_browser_action", return_value=({"action": "click", "locators": []}, None, None)) as act_mock,
              mock.patch.object(rec_session, "_observe_tabs", return_value=None),
              mock.patch.object(rec_session, "_check_live", side_effect=[
                  {"passed": True, "expected": "ok", "actual": "ok"},
                  {"passed": False, "expected": "done", "actual": "pending"},
              ]),
              mock.patch.object(rec_session, "snapshot", return_value="@e1 button") as snap_mock):
            payload, code = rec_session.browser_batch([
                {"action": "click", "target": "role=button:Save"},
                {"check": "url_contains", "expected": "ok"},
                {"check": "url_contains", "expected": "done"},
                {"action": "click", "target": "role=button:NeverReached"},
            ])
        self.assertEqual(code, 1)
        self.assertEqual(act_mock.call_count, 1)
        self.assertEqual(snap_mock.call_count, 1)
        self.assertEqual(payload["completed_count"], 3)
        self.assertEqual(payload["failed_index"], 2)
        self.assertFalse(payload["passed"])
        self.assertEqual(payload["url"], "http://127.0.0.1:9999/")

    def test_bridge_rewrites_browser_batch_file_to_stdin(self):
        steps_file = Path(self._tmp.name) / "steps.json"
        steps_file.write_text(json.dumps([{"action": "click", "target": "role=button:OK"}]), encoding="utf-8")
        argv = ["browser", "batch", "--file", str(steps_file)]
        args = cli.parser().parse_args(argv)
        forwarded, stdin_text, attachments = command_input.for_bridge(args, argv)
        self.assertEqual(attachments, [])
        self.assertEqual(json.loads(stdin_text), [{"action": "click", "target": "role=button:OK"}])
        self.assertIn("-", forwarded)

    def test_run_status_wait_finished_and_timeout(self):
        project = projects.create("Wait App", "http://127.0.0.1:9999")
        done_id = db.new_id("run")
        live_id = db.new_id("run")
        db.execute(
            "INSERT INTO runs(id, project_id, engine, trigger, status, created_at, finished_at) VALUES(?, ?, 'playwright', 'manual', 'Pass', ?, ?)",
            (done_id, project["id"], db.now(), db.now()),
        )
        db.execute(
            "INSERT INTO runs(id, project_id, engine, trigger, status, created_at) VALUES(?, ?, 'playwright', 'manual', 'Queued', ?)",
            (live_id, project["id"], db.now()),
        )
        done_args = cli.parser().parse_args(["run-status", done_id, "--brief", "--wait", "5"])
        done_res, done_code = cli._dispatch_run_status(done_args)
        self.assertEqual(done_code, 0)
        self.assertEqual(done_res["status"], "Pass")
        self.assertNotIn("timed_out", done_res)

        live_args = cli.parser().parse_args(["run-status", live_id, "--brief", "--wait", "0.1"])
        live_res, live_code = cli._dispatch_run_status(live_args)
        self.assertEqual(live_code, 0)
        self.assertTrue(live_res.get("timed_out"))

    def test_scroll_target_into_view_called_before_driver_and_attached_actions(self):
        fake_node = mock.MagicMock()
        fake_node.evaluate.return_value = True
        driver = playwright_driver.PlaywrightDriver.__new__(playwright_driver.PlaywrightDriver)
        driver._one = mock.MagicMock(return_value=fake_node)
        driver.act({"by": "css", "value": "#btn"}, "click", None)
        fake_node.evaluate.assert_called_once_with(playwright_driver.SCROLL_INTO_VIEW_JS)
        fake_node.click.assert_called_once_with()
        fake_node.dispose.assert_called_once_with()

        attached_node = mock.MagicMock()
        attached_node.evaluate.return_value = False
        attached = rec_context.AttachedPage("sess", {})
        attached.element = mock.MagicMock(return_value=attached_node)
        attached.act({"by": "css", "value": "#field"}, "fill", "hello")
        attached_node.evaluate.assert_called_once_with(playwright_driver.SCROLL_INTO_VIEW_JS)
        attached_node.fill.assert_called_once_with("hello")
        attached_node.dispose.assert_called_once_with()

    def test_scroll_target_into_view_fixed_header_and_blocking_modal_real_chromium(self):
        if not paths.chrome():
            self.skipTest("Chromium not available")
        import threading
        from http.server import BaseHTTPRequestHandler, HTTPServer

        from playwright.sync_api import Error as PlaywrightError

        html = """<!doctype html><html><head><style>
          body { margin: 0; height: 2200px; }
          header { position: fixed; top: 0; left: 0; right: 0; height: 90px; background: #222; z-index: 100; }
          #target { position: absolute; top: 400px; left: 40px; height: 36px; width: 120px; }
          #modal { display: none; position: fixed; inset: 0; background: rgba(0,0,0,0.6); z-index: 999; }
        </style></head><body>
          <header>Fixed Header</header>
          <button id="target" onclick="window.__clicked = (window.__clicked || 0) + 1">Hit</button>
          <div id="modal">Blocking Modal</div>
        </body></html>"""

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.end_headers()
                self.wfile.write(html.encode("utf-8"))

            def log_message(self, *_args):
                return

        server = HTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        driver = playwright_driver.PlaywrightDriver({"allowed_origins": [f"http://127.0.0.1:{port}"], "timeout_seconds": 1.2}, headless=True)
        try:
            driver.reset()
            driver.goto(f"http://127.0.0.1:{port}/")
            # Scroll so #target sits directly underneath the 90px fixed header.
            driver.page.evaluate("window.scrollTo(0, 380)")
            driver.act({"by": "css", "value": "#target"}, "click", None)
            self.assertEqual(driver.page.evaluate("window.__clicked"), 1)
            # Show a real blocking modal; actionability check must still fail without force=True.
            driver.page.evaluate("document.getElementById('modal').style.display = 'block'")
            with self.assertRaises(PlaywrightError):
                driver.act({"by": "css", "value": "#target"}, "click", None)
        finally:
            driver.close()
            server.shutdown()
            server.server_close()

    def test_scoped_act_wraps_playwright_error_and_browser_batch_returns_snapshot(self):
        from playwright.sync_api import TimeoutError as PlaywrightTimeoutError

        project = projects.create("Scoped Err App", "http://127.0.0.1:9999")
        rec = {
            "project_id": project["id"], "session_id": "", "started_at": db.now(), "start_url": "/",
            "steps": [], "refs": {}, "secrets": [], "used_login": False, "as_login": False,
            "setup_cases": [], "rand": "abc123", "plan_at_start": None, "headed": False,
            "tab_map": {"native-1": "t1"}, "live_tabs": ["native-1"], "active_tab": "native-1",
            "next_tab": 2, "tab_info": [{"id": "t1", "active": True, "url": "http://127.0.0.1:9999/", "title": "App"}],
        }
        rec_session._save(rec)
        err = PlaywrightTimeoutError("ElementHandle.click: Timeout 20000ms exceeded.\n<header> subtree intercepts pointer events\nextra detail")
        fake_attached = mock.MagicMock()
        fake_attached.__enter__.return_value = fake_attached
        fake_attached.act.side_effect = err
        with (mock.patch.object(rec_session, "_sync_tabs", return_value=None),
              mock.patch.object(rec_session, "_target", return_value={"tag": "button", "role": "button", "name": "Save", "locators": [{"by": "role", "role": "button", "name": "Save"}]}),
              mock.patch.object(rec_session, "AttachedPage", return_value=fake_attached),
              mock.patch.object(rec_session, "_observe_tabs", return_value=None),
              mock.patch.object(rec_session, "snapshot", return_value="@e1 button Save")):
            payload, code = rec_session.browser_batch([{"action": "click", "target": "role=button:Save"}])
        self.assertEqual(code, 2)
        self.assertEqual(payload["failed_index"], 0)
        self.assertEqual(payload["snapshot"], "@e1 button Save")
        self.assertIn("遮挡", payload["error"])
        self.assertIn("滚动", payload["error"])

    def test_targeted_step_retries_once_after_outside_viewport_error(self):
        rec = {"context": [], "refs": {}, "tab_map": {"t": "t1"}, "active_tab": "t"}
        found = {"tag": "button", "role": "button", "name": "Next", "locators": [{"by": "css", "value": "#next"}]}
        with (mock.patch.object(rec_session, "_target", return_value=found),
              mock.patch.object(rec_session, "_dispatch", side_effect=[rec_session.agent.AgentError("Element is outside the viewport"), None]) as dispatch_mock,
              mock.patch.object(rec_session.agent, "call", return_value=None) as call_mock):
            step, change = rec_session._targeted_step(rec, "click", ["@e9"], ["click", "@e9"])
        self.assertEqual(step["action"], "click")
        self.assertIsNone(change)
        self.assertEqual(dispatch_mock.call_count, 2)
        call_mock.assert_called_once_with(rec_session.session_name(), ["scrollintoview", "@e9"], check=False)

    def test_error_messages_include_scroll_commands_and_expected_hint(self):
        rec = {"project_id": "demo", "steps": [], "refs": {}}
        with self.assertRaisesRegex(rec_session.RecordError, r"scroll scrollintoview"):
            rec_session._browser_action(rec, "unknowncmd", [], ["unknowncmd"], {})
        with (mock.patch.object(rec_session, "_assertion_locators", return_value=[{"by": "css", "value": "#msg"}]),
              self.assertRaisesRegex(rec_session.RecordError, r"expected.*visible")):
            rec_session._check_with_rec(rec, "contains", "#msg", None)

    def test_empty_steps_plan_binding_refreshes_on_first_step_only(self):
        project = projects.create("Plan Option B", "http://127.0.0.1:9999")
        source = Path(self._tmp.name) / "design.json"
        source.write_text('[{"id":"PLAN-001","title":"Demo Case","steps":"1. click","expected":"1. ok"}]', encoding="utf-8")
        rec = {"project_id": project["id"], "plan_at_start": None, "steps": []}
        # Plan created after start while no steps have been recorded yet.
        plan.write(project["id"], str(source))
        rec_session._record(rec, {"action": "reload"})
        self.assertIsNotNone(rec["plan_at_start"])
        self.assertIsNone(rec_session._plan_design(rec, "PLAN-001"))

        # Plan created after steps were already recorded must not bind.
        rec_late = {"project_id": project["id"], "plan_at_start": None, "steps": [{"action": "reload"}]}
        rec_session._record(rec_late, {"action": "reload"})
        self.assertIsNone(rec_late["plan_at_start"])
        note = rec_session._plan_design(rec_late, "PLAN-001")
        self.assertIn("开始录制时还没有设计表", note or "")

    def test_api_browser_raw_security_and_forwarding(self):
        from starlette.testclient import TestClient

        app = create_app(start_worker=False)
        client = TestClient(app, base_url="http://127.0.0.1:8787")
        # Reject untrusted callers without header.
        r_no_hdr = client.post("/api/browser/raw", json={"args": ["snapshot", "-i"]})
        self.assertEqual(r_no_hdr.status_code, 403)
        # Reject requests carrying an Origin header even with trusted header.
        r_origin = client.post("/api/browser/raw", json={"args": ["snapshot", "-i"]},
                               headers={"X-Autoskill-Host": "dsh", "Origin": "http://127.0.0.1:8787"})
        self.assertEqual(r_origin.status_code, 403)
        # Reject DENIED commands and DENIED_FLAGS.
        r_denied_cmd = client.post("/api/browser/raw", json={"args": ["install"]}, headers={"X-Autoskill-Host": "dsh"})
        self.assertEqual(r_denied_cmd.status_code, 400)
        r_denied_flag = client.post("/api/browser/raw", json={"args": ["open", "http://example.com", "--proxy=http://bad"]},
                                    headers={"X-Autoskill-Bridge": "1"})
        self.assertEqual(r_denied_flag.status_code, 400)
        # Forward valid command to agent.call on a running browser session.
        raw_mode = paths.browser_control() / "raw-test.mode.json"
        raw_mode.parent.mkdir(parents=True, exist_ok=True)
        raw_mode.write_text(json.dumps({"pid": 12345, "headed": paths.headed(), "insecure_tls": False}), encoding="utf-8")
        with (mock.patch("autoskill.recorder.agent._controller_pid", return_value=12345),
              mock.patch("autoskill.recorder.agent.call", return_value={"snapshot": "@e1 ok"}) as call_mock):
            r_ok = client.post("/api/browser/raw", json={"args": ["snapshot", "-i"], "session": "raw-test", "timeout": 999},
                               headers={"X-Autoskill-Host": "dsh"})
        self.assertEqual(r_ok.status_code, 200)
        self.assertEqual(r_ok.json(), {"ok": True, "data": {"snapshot": "@e1 ok"}})
        call_mock.assert_called_once_with("raw-test", ["snapshot", "-i"], launch=None, stdin_text=None, timeout=120.0)
        # AgentError returns structured 400.
        with mock.patch("autoskill.recorder.agent.call", side_effect=rec_session.agent.AgentError("boom")):
            r_err = client.post("/api/browser/raw", json={"args": ["click", "@e1"]}, headers={"X-Autoskill-Bridge": "1"})
        self.assertEqual(r_err.status_code, 400)
        self.assertEqual(r_err.json()["code"], "browser_error")
        self.assertFalse(r_err.json()["ok"])

    def test_api_browser_raw_strips_redundant_refs_from_snapshot(self):
        from starlette.testclient import TestClient

        app = create_app(start_worker=False)
        client = TestClient(app, base_url="http://127.0.0.1:8787")
        raw_result = {
            "origin": "http://127.0.0.1:8080",
            "snapshot": "- button \"Save\" [ref=e1]",
            "refs": {"e1": {"role": "button", "name": "Save"}},
            "extra": 1,
        }
        with mock.patch("autoskill.recorder.agent.call", return_value=raw_result):
            resp = client.post(
                "/api/browser/raw",
                json={"args": ["snapshot", "-i"], "session": "snap-strip"},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(
            resp.json(),
            {"ok": True, "data": {"origin": "http://127.0.0.1:8080", "snapshot": "- button \"Save\" [ref=e1]", "extra": 1}},
        )
        self.assertIn("refs", raw_result)

        # Non-snapshot commands keep refs untouched.
        with mock.patch("autoskill.recorder.agent.call", return_value={"snapshot": "x", "refs": {"e1": {}}}):
            other = client.post(
                "/api/browser/raw",
                json={"args": ["get", "text"], "session": "snap-strip"},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(other.status_code, 200)
        self.assertIn("refs", other.json()["data"])

    def test_api_browser_raw_open_sets_desktop_viewport_safely(self):
        from starlette.testclient import TestClient

        app = create_app(start_worker=False)
        client = TestClient(app, base_url="http://127.0.0.1:8787")
        vp_mode = paths.browser_control() / "vp-test.mode.json"
        vp_mode.parent.mkdir(parents=True, exist_ok=True)
        vp_mode.write_text(json.dumps({"pid": 12345, "headed": paths.headed(), "insecure_tls": False}), encoding="utf-8")
        with (mock.patch("autoskill.recorder.agent._controller_pid", return_value=12345),
              mock.patch("autoskill.recorder.agent.call", side_effect=[{"url": "http://127.0.0.1:8080/"}, {}]) as call_mock):
            resp = client.post(
                "/api/browser/raw",
                json={"args": ["open", "http://127.0.0.1:8080/"], "session": "vp-test"},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json(), {"ok": True, "data": {"url": "http://127.0.0.1:8080/"}})
        self.assertEqual(call_mock.call_count, 2)
        self.assertEqual(
            call_mock.call_args_list[1],
            mock.call("vp-test", ["set", "viewport", "1920", "1080"], check=False, timeout=15),
        )

        # Viewport failure must not fail a valid open.
        with (mock.patch("autoskill.recorder.agent._controller_pid", return_value=12345),
              mock.patch("autoskill.recorder.agent.call", side_effect=[{"url": "http://127.0.0.1:8080/"}, rec_session.agent.AgentError("vp fail")])):
            resp_safe = client.post(
                "/api/browser/raw",
                json={"args": ["open", "http://127.0.0.1:8080/"], "session": "vp-test"},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp_safe.status_code, 200)
        self.assertEqual(resp_safe.json(), {"ok": True, "data": {"url": "http://127.0.0.1:8080/"}})

        # Explicit viewport flag skips automatic desktop viewport override.
        with (mock.patch("autoskill.recorder.agent._controller_pid", return_value=12345),
              mock.patch("autoskill.recorder.agent.call", return_value={"url": "http://127.0.0.1:8080/"}) as skip_mock):
            resp_custom = client.post(
                "/api/browser/raw",
                json={"args": ["open", "http://127.0.0.1:8080/", "--viewport=390x844"], "session": "vp-test"},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp_custom.status_code, 200)
        self.assertEqual(skip_mock.call_count, 1)

    def test_commands_md_case_submit_example_validates_against_ir(self):
        import re

        from autoskill import case_submission
        from autoskill.replay import ir

        doc = (ROOT / "skills" / "autoskill" / "references" / "commands.md").read_text(encoding="utf-8")
        section = doc.split("## 声明式用例提交", 1)[1].split("\n## ", 1)[0]
        match = re.search(r"```json\s*(\{.*?\})\s*```", section, re.DOTALL)
        self.assertIsNotNone(match, "case submit JSON example not found in commands.md")
        payload = json.loads(match.group(1))
        self.assertIn("start_url", payload)
        self.assertIn("actions", payload)
        self.assertNotIn("steps", payload)
        automation = case_submission._normalize_ui_automation(
            payload,
            {"start_url": "/"},
            {"base_url": "http://127.0.0.1:8080"},
            None,
        )
        ir.validate(automation)
        self.assertEqual(automation["start_url"], "/orders/new")
        self.assertGreaterEqual(len(automation["actions"]), 2)
        self.assertGreaterEqual(len(automation["assertions"]), 2)


if __name__ == "__main__":
    unittest.main()
