"""Real browser interruption preserves unknown effects and prevents automatic replay."""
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

from autoskill import builder, failure_context, paths, projects, runner


class CommitTarget(BaseHTTPRequestHandler):
    def do_GET(self):
        body = b'''<!doctype html><form action="/commit" method="post">
<button id="submit">Submit</button></form><output id="state">ready</output>'''
        self._send(body)

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.server.commits += 1
        self._send(b'<!doctype html><output id="state">saved</output>')
        self.server.committed.set()

    def _send(self, body):
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


@unittest.skipUnless(sys.platform == "linux" and paths.agent_browser() and paths.chrome(), "requires Linux and the actual recording browser")
class KnowledgeBrowserTests(unittest.TestCase):
    def test_real_missing_control_before_assertion_has_execution_step_target(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {
                "AUTOSKILL_WORKSPACE": directory, "AUTOSKILL_CASE_SKILL": directory + "/plan", "AUTOSKILL_HEADED": "0"}):
            site = ThreadingHTTPServer(("127.0.0.1", 0), CommitTarget)
            thread = threading.Thread(target=site.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
            thread.start()
            try:
                project = projects.create("操作失败证据", f"http://127.0.0.1:{site.server_port}")["id"]
                case = builder.ui_case("TC-UI-001", "缺失的提交控件", {"start_url": "/", "actions": [
                    {"action": "click", "locators": [{"by": "css", "value": "#absent"}], "timeout_seconds": 0.1}],
                    "assertions": [{"assertion": "text", "locators": [{"by": "css", "value": "#state"}], "expected": "saved"}]})
                projects.save_cases(project, [case])
                run = runner.create(project, [case["id"]])
                result = runner.execute(run["id"])
                self.assertNotEqual(result["status"], "Pass")
                manifest = failure_context.build_manifest(project, [{"run_id": run["id"]}])
                self.assertEqual(len(manifest["diagnostic_targets"]), 1)
                target = manifest["diagnostic_targets"][0]
                self.assertEqual((target["type"], target["pointer"]), ("execution_error", "/outcome/steps/1"))
                context = failure_context.read(project, run_id=run["id"], execution_attempt_id=target["execution_attempt_id"], case_id=case["id"])
                self.assertTrue(all(row["name"] == "全部动作可以完成" for row in context["assertions"]))
                self.assertEqual(context["outcome"]["business_status"], "Unverified")
                self.assertEqual(context["failed_steps"][0]["pointer"], target["pointer"])
                self.assertTrue(context["evidence_refs"])
            finally:
                site.shutdown()
                site.server_close()
                thread.join(timeout=3)


if __name__ == "__main__":
    unittest.main()
