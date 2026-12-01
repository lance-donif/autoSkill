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

from autoskill import candidate_publication, cli, command_input, db, execution_inputs, paths, platform_accounts, projects, runner, sessions
from autoskill.recorder import session as rec_session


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


if __name__ == "__main__":
    unittest.main()
