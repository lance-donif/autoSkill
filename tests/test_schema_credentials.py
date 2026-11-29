"""Response schema field definitions are not credential values or substitutes for business checks."""
import copy
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'skills/autoskill/app'))

from autoskill import builder, candidate_publication, db, execution_inputs, projects, runner, secrets
from autoskill.core import store

TOKEN_SCHEMA = {"type": "object", "required": ["token"], "properties": {"token": {"type": "string", "minLength": 1}}}


class LoginChain(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        return

    def respond(self, status, value):
        raw = json.dumps(value).encode() if status != 204 else b""
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        value = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(("POST", self.path))
        if self.path == "/login":
            if value.get("password") != "synthetic-local-password":
                return self.respond(403, {"error": "invalid login"})
            return self.respond(200, {"token": "fresh-api-token"})
        if self.headers.get("Authorization") != "Bearer fresh-api-token":
            return self.respond(401, {"error": "missing login"})
        self.server.value = value["value"]
        return self.respond(201, {"id": "91", "created": True})

    def do_GET(self):
        self.server.requests.append(("GET", self.path))
        if self.headers.get("Authorization") != "Bearer fresh-api-token":
            return self.respond(401, {"error": "missing login"})
        return self.respond(200, {"total_cents": 101} if self.path.endswith("/price") else {"value": self.server.value})

    def do_DELETE(self):
        self.server.requests.append(("DELETE", self.path))
        self.respond(204, None)


class SchemaCredentialTests(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"AUTOSKILL_WORKSPACE": directory, "AUTOSKILL_HEADED": "0"}))
        self.project = projects.create("凭据和响应校验", f"http://127.0.0.1:{self.server.server_port}")["id"]

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.server_thread.join(timeout=3)

    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), LoginChain)
        cls.server.requests = []
        cls.server_thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.server_thread.start()

    def test_response_schema_names_and_extract_pointers_are_not_values(self):
        case = builder.api_case("API-LOGIN", "接口登录", "POST", "/login", {"status": 200, "schema": copy.deepcopy(TOKEN_SCHEMA)},
                                json={"password": "${ENV:TEST_PASSWORD}"}, extract={"token": "/token"})
        case["assertions"]["schema"]["properties"].update(
            password={"type": "string"}, secret={"type": "string"}, authorization={"type": "string"})
        self.assertEqual(store.credential_errors(case, case["id"]), [])
        for field, value in (("json", {"password": "synthetic-hardcoded-value"}),
                             ("headers", {"Authorization": "Bearer synthetic-hardcoded-value"}),
                             ("json", {"assertions": {"schema": {"token": "synthetic-hardcoded-value"}}}),
                             ("form", {"client_secret": "synthetic-hardcoded-value"})):
            altered = copy.deepcopy(case)
            altered[field] = value
            with self.subTest(field=field, keys=list(value)):
                errors = store.credential_errors(altered, altered["id"])
                self.assertTrue(errors)
                self.assertTrue(all(error.startswith("API-LOGIN." + field) for error in errors))
        case["assertions"]["json_equals"] = {"/token": "synthetic-hardcoded-value"}
        self.assertIn("assertions.json_equals./token", store.credential_errors(case, case["id"])[0])

    def test_actual_five_api_chain_publishes_four_passed_cases_and_keeps_price_failure(self):
        secrets.set_secret("TEST_PASSWORD", "synthetic-local-password")
        payload = {"quantity": 2, "enabled": True}
        auth = {"Authorization": "Bearer {{token}}"}
        login = builder.api_case("TC-API-001", "接口登录", "POST", "/login", {"status": 200, "schema": TOKEN_SCHEMA},
                                 json={"password": "${ENV:TEST_PASSWORD}"}, extract={"token": "/token"})
        create = builder.api_case("TC-API-002", "创建记录", "POST", "/items", {"status": 201, "json_equals": {"/created": True}},
                                  headers=auth, json={"value": "{{payload}}"}, extract={"id": "/id"}, depends_on=[login["id"]])
        price = builder.api_case("TC-API-003", "按原规则计价", "GET", "/items/{{id}}/price",
                                 {"status": 200, "json_equals": {"/total_cents": 100}}, headers=auth, depends_on=[create["id"]])
        read = builder.api_case("TC-API-004", "读回记录", "GET", "/items/{{id}}",
                                {"status": 200, "json_equals": {"/value": "{{payload}}"}}, headers=auth, depends_on=[create["id"]])
        delete = builder.api_case("TC-API-005", "清理本次记录", "DELETE", "/items/{{id}}", {"status": 204}, headers=auth, depends_on=[read["id"]])
        cases = [login, create, price, read, delete]
        staged = candidate_publication.stage(self.project, cases, {}, {"origin": "fixture"})
        before = len(self.server.requests)
        queued = candidate_publication.queue(staged["id"], inputs={"payload": payload}, api_only=True, start=False)
        run = runner.execute(queued["run_id"])
        self.assertEqual((run["status"], run["passed"], run["failed"]), ("Fail", 4, 1))
        receipt = candidate_publication.receipt(run["id"])
        self.assertTrue(receipt["complete"])
        self.assertEqual(set(receipt["published_ids"]), {case["id"] for case in (login, create, read, delete)})
        self.assertEqual(set(receipt["unpublished"]), {price["id"]})
        self.assertEqual(len(self.server.requests[before:]), 5)
        self.assertEqual(self.server.requests[before:].count(("POST", "/login")), 1)
        frozen = execution_inputs.load(run)["cases"]
        for case in projects.cases(self.project):
            self.assertEqual(case, frozen[case["id"]])
        failed = db.one("SELECT * FROM results WHERE run_id = ? AND case_id = ?", (run["id"], price["id"]))
        self.assertEqual(failed["status"], "Fail")
        self.assertIn("100", failed["reason"])
        self.assertIn("101", failed["reason"])
        self.assertTrue(execution_inputs.result_evidence(run, failed, frozen[price["id"]]))


if __name__ == "__main__":
    unittest.main()
