"""Regression tests for dashboard query caching, tamper invalidation, and SSE shutdown."""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skills/autoskill/app"))

from starlette.testclient import TestClient

from autoskill import builder, case_plans, db, execution_inputs, projects, runner, task_reports, task_state
from autoskill.server.app import create_app
from autoskill.server.state_events import StateEvents


class _OkHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        return

    def do_GET(self):
        payload = b'{"ok":true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


class DashboardPerfTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.env = patch.dict(os.environ, {"AUTOSKILL_WORKSPACE": self.tmp.name, "AUTOSKILL_HEADED": "0", "AUTOSKILL_BRIDGE": "off"})
        self.env.start()
        self.addCleanup(self.env.stop)
        self.site = ThreadingHTTPServer(("127.0.0.1", 0), _OkHandler)
        threading.Thread(target=self.site.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
        self.addCleanup(self.site.server_close)
        self.addCleanup(self.site.shutdown)
        db.init()
        self.pid = projects.create("Perf fixture", f"http://127.0.0.1:{self.site.server_port}", project_id="perf-proj")["id"]
        self.case = builder.api_case("API-001", "Health check", "GET", "/health", {"status": 200, "json_equals": {"/ok": True}})
        projects.save_cases(self.pid, [self.case])

    def _run_case(self) -> dict:
        run = runner.create(self.pid, [self.case["id"]])
        finished = runner.execute(run["id"])
        self.assertEqual(finished["status"], "Pass")
        return db.one("SELECT * FROM runs WHERE id = ?", (run["id"],))

    def test_cached_endpoints_preserve_schema_and_invalidate_on_attempt_tamper(self):
        run = self._run_case()
        app = create_app(8787, start_worker=False)
        with TestClient(app, base_url="http://127.0.0.1:8787", client=("127.0.0.1", 50000)) as client:
            for _ in range(2):
                summary = client.get("/api/summary")
                self.assertEqual(summary.status_code, 200)
                self.assertEqual(summary.headers.get("cache-control"), "no-store")
                sdata = summary.json()
                self.assertEqual(sdata["runs"]["passed"], 1)
                self.assertEqual(sdata["results"]["passed"], 1)

                dashboard = client.get("/api/dashboard")
                self.assertEqual(dashboard.status_code, 200)
                ddata = dashboard.json()
                self.assertIn("summary", ddata)
                self.assertIn("recent", ddata)
                self.assertIn("failures", ddata)
                self.assertEqual(ddata["recent"]["total"], 1)

                runs_resp = client.get("/api/runs")
                self.assertEqual(runs_resp.status_code, 200)
                rdata = runs_resp.json()
                self.assertEqual(rdata["total"], 1)
                self.assertEqual(rdata["items"][0]["state"]["outcome"], "pass")

                results_resp = client.get("/api/results")
                self.assertEqual(results_resp.status_code, 200)
                res_data = results_resp.json()
                self.assertEqual(res_data["total"], 1)
                self.assertEqual(res_data["items"][0]["state"]["evidence"], "valid")
                self.assertEqual(res_data["items"][0]["state"]["outcome"], "pass")

            # Tamper the attempt receipt on disk and verify immediate cache invalidation.
            attempts_dir = Path(self.tmp.name) / ".local" / "runs" / run["id"] / "attempts"
            receipt_file = next(attempts_dir.glob("*.json"))
            payload = json.loads(receipt_file.read_bytes())
            payload["tampered"] = True
            receipt_file.write_text(json.dumps(payload), encoding="utf-8")

            after_results = client.get("/api/results").json()
            self.assertEqual(after_results["items"][0]["state"]["evidence"], "invalid")
            self.assertEqual(after_results["items"][0]["state"]["outcome"], "fail")

            after_summary = client.get("/api/summary").json()
            self.assertEqual(after_summary["results"]["passed"], 0)
            self.assertEqual(after_summary["results"]["failed"], 1)

    def test_source_object_cache_invalidates_on_tamper(self):
        run = self._run_case()
        row = db.one("SELECT * FROM results WHERE run_id = ? AND prerequisite = 0", (run["id"],))
        self.assertTrue(execution_inputs.result_evidence(run, row, self.case))
        self.assertTrue(execution_inputs.result_evidence(run, row, self.case))

        manifest = execution_inputs.load(run)
        first_ref = next(iter(manifest["sources"]["files"].values()))
        obj_file = Path(self.tmp.name) / ".local" / "execution-inputs" / "objects" / first_ref["sha256"]
        obj_file.write_bytes(obj_file.read_bytes() + b"tamper")

        self.assertFalse(execution_inputs.result_evidence(run, row, self.case))

    def test_report_cache_invalidates_on_artifact_tamper(self):
        run = self._run_case()
        report_id = "run_" + run["id"]
        built = task_reports.for_run(run["id"])
        self.assertEqual(built["status"], "ready")

        # Warm the process-level report check cache.
        self.assertEqual(task_state.report(report_id)["status"], "ready")
        self.assertEqual(task_state.report(report_id)["status"], "ready")

        markdown_file = Path(built["markdown"])
        markdown_file.write_text("# tampered\n", encoding="utf-8")

        self.assertEqual(task_state.report(report_id)["status"], "failed")

    def test_case_plan_cache_invalidates_on_evidence_tamper(self):
        initial = case_plans.get(self.pid)
        row = {
            "id": "PLAN-001", "title": "Health check", "module": "ops", "type": "接口", "priority": "P1",
            "preconditions": "service running", "steps": "1. GET /health", "expected": "1. ok is true",
            "author": "qa", "description": "verify health", "requirement_ids": [],
        }
        saved = case_plans.save(self.pid, row, expected_revision=initial["revision"])
        linked = case_plans.link(self.pid, "PLAN-001", "API-001", expected_revision=saved["revision"])
        self.assertEqual(linked["rows"][0]["status"], "NotRun")
        with patch("autoskill.server.jobs.ensure_worker", return_value={"status": "test"}):
            run = case_plans.run(self.pid, ["PLAN-001"])
        self.assertEqual(runner.execute(run["id"])["status"], "Pass")

        # Warm case_plans.get cache and verify schema.
        first = case_plans.get(self.pid)
        second = case_plans.get(self.pid)
        self.assertEqual(first["rows"][0]["status"], "Pass")
        self.assertEqual(second["rows"][0]["status"], "Pass")
        self.assertEqual(first["revision"], second["revision"])

        # Tamper the attempt receipt on disk; case_plans.get must detect it immediately.
        attempts_dir = Path(self.tmp.name) / ".local" / "runs" / run["id"] / "attempts"
        receipt_file = next(attempts_dir.glob("*.json"))
        receipt_file.write_text('{"tampered":true}', encoding="utf-8")

        after = case_plans.get(self.pid)
        self.assertNotEqual(after["rows"][0]["status"], "Pass")

    def test_state_events_close_terminates_active_stream(self):
        async def exercise():
            stream = StateEvents()
            iterator = stream.messages()
            first = await asyncio.wait_for(anext(iterator), timeout=5)
            self.assertIn("event: revision", first)
            await stream.close()
            with self.assertRaises(StopAsyncIteration):
                await asyncio.wait_for(anext(iterator), timeout=2)
            self.assertIsNone(stream._watcher)

        asyncio.run(exercise())


if __name__ == "__main__":
    unittest.main()
