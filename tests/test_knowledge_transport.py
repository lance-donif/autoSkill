"""Real CLI, bridge and HTTP calls share knowledge revisions and frozen failure evidence."""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from starlette.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "skills/autoskill/app"
sys.path.insert(0, str(APP))

from autoskill import builder, db, paths, projects, runner
from autoskill.server import jobs
from autoskill.server.app import create_app


class FailedBusinessSite(BaseHTTPRequestHandler):
    def do_GET(self):
        body = b'{"approved":false}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        return


class KnowledgeTransportTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.caller = self.root / "caller"
        self.caller.mkdir()
        environment = patch.dict(os.environ, {
            "AUTOSKILL_WORKSPACE": str(self.root / "workspace"), "AUTOSKILL_BRIDGE": "off", "AUTOSKILL_HEADED": "0",
            "AUTOSKILL_CALLER_CWD": "", "AUTOSKILL_INPUT_MAP": "", "AUTOSKILL_RUNTIME_CONTEXT": "", "AUTOSKILL_WORKFLOW_BINDING": "",
            "AUTOSKILL_CASE_SKILL": str(self.root / "sheet"), "AUTOSKILL_QUEUE_IDLE_SECONDS": "0.1", "PYTHONPATH": str(APP),
        })
        environment.start()
        self.addCleanup(environment.stop)
        self.pid = projects.create("知识来源", "http://127.0.0.1:9", project_id="transport-source")["id"]
        self.client = TestClient(create_app(start_worker=False), base_url="http://127.0.0.1:8787")
        self.addCleanup(self.client.close)
        self.dispatchers = set(jobs._dispatchers)
        self.addCleanup(self.wait_dispatcher)

    def wait_dispatcher(self):
        deadline = time.monotonic() + 10
        while (paths.local() / "queue-worker.json").exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        for pid, child in jobs._dispatchers.items():
            if pid not in self.dispatchers:
                child.wait(timeout=max(0.1, deadline - time.monotonic()))

    def command(self, *argv, payload=None):
        result = subprocess.run([sys.executable, "-m", "autoskill", *argv], cwd=self.caller, env=dict(os.environ),
                                input=None if payload is None else json.dumps(payload, ensure_ascii=False), capture_output=True,
                                text=True, encoding="utf-8", check=False, timeout=30)
        self.assertTrue(result.stdout, result.stderr)
        return result.returncode, json.loads(result.stdout)

    def test_failure_context_cli_http_preserve_real_failed_receipt(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), FailedBusinessSite)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        project = projects.create("真实失败", f"http://127.0.0.1:{server.server_port}", project_id="transport-failure")["id"]
        case = builder.api_case("TC-API-001", "应当批准", "GET", "/", {"status": 200, "json_equals": {"/approved": True}})
        projects.save_cases(project, [case])
        run = runner.create(project, [case["id"]])
        self.assertEqual(runner.execute(run["id"])["status"], "Fail")
        row = db.one("SELECT * FROM results WHERE run_id = ?", (run["id"],))
        attempt = json.loads(row["detail"])["attempts"][0]["id"]
        folder = paths.local() / "runs" / run["id"]
        before = {str(file.relative_to(folder)): file.read_bytes() for file in folder.rglob("*") if file.is_file()}
        code, context = self.command("failure-context", project, "--run", run["id"], "--execution-attempt", attempt, "--case", case["id"])
        self.assertEqual(code, 0, context)
        params = {"run_id": run["id"], "execution_attempt_id": attempt, "case_id": case["id"]}
        with patch.object(runner, "execute", side_effect=AssertionError("read attempted execution")):
            response = self.client.get(f"/api/failure-context/{project}", params=params)
        self.assertEqual((response.status_code, response.json()), (200, context))
        self.assertEqual(context["outcome"]["status"], "Fail")
        self.assertTrue(any(assertion.get("passed") is False for assertion in context["assertions"]))
        after = {str(file.relative_to(folder)): file.read_bytes() for file in folder.rglob("*") if file.is_file()}
        self.assertEqual(before, after)
        self.assertEqual(db.one("SELECT * FROM results WHERE id = ?", (row["id"],)), row)
        mismatch = self.client.get(f"/api/failure-context/{self.pid}", params=params)
        self.assertEqual((mismatch.status_code, mismatch.json()["code"]), (400, "evidence_scope_mismatch"))


if __name__ == "__main__":
    unittest.main()
