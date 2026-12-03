"""Unit tests for declarative case submission, safe self-update, and publication idempotency."""
from __future__ import annotations

import contextlib
import io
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
APP = ROOT / "skills/autoskill/app"
if str(APP) not in sys.path:
    sys.path.insert(0, str(APP))

from autoskill import (
    builder,
    candidate_publication,
    case_submission,
    cli,
    context_service,
    db,
    plan,
    projects,
    runner,
)


class _SubmissionTarget(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/page":
            body = (
                b'<html><body>'
                b'<h1 data-testid="heading">Demo Page</h1>'
                b'<button id="btn" onclick="document.getElementById(\'msg\').textContent=\'5 items\'">Go</button>'
                b'<p id="msg" data-testid="total">0 items</p>'
                b'</body></html>'
            )
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path == "/api/items":
            body = json.dumps({"ok": True, "count": 5}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()

    def log_message(self, *_args):
        return


class CaseSubmissionTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        env = patch.dict(
            os.environ,
            {
                "AUTOSKILL_WORKSPACE": folder.name,
                "AUTOSKILL_SESSION": "case-submit-tests",
                "AUTOSKILL_HEADED": "0",
                "AUTOSKILL_BRIDGE": "off",
            },
        )
        env.start()
        self.addCleanup(env.stop)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _SubmissionTarget)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.base_url = f"http://127.0.0.1:{self.server.server_port}"
        self.project = projects.create("声明式提交", self.base_url, project_id="submit-proj")["id"]

    def test_submission_replay_is_headless_by_default_with_explicit_headed_override(self):
        payload = {"title": "页面检查", "kind": "ui", "start_url": "/page", "actions": [],
                   "assertions": [{"assertion": "visible", "target": "#btn"}]}
        for batch in (False, True):
            for headed in (None, True, False):
                with (
                    self.subTest(batch=batch, headed=headed),
                    patch("autoskill.paths.headed", return_value=True),
                    patch("autoskill.server.jobs.ensure_worker", return_value={"status": "fixture-queued"}),
                ):
                    result = case_submission.submit(self.project, [payload] if batch else payload, headed=headed)
                    run = db.one("SELECT headed FROM runs WHERE id = ?", (result["run_id"],))
                    self.assertEqual(bool(run["headed"]), headed is True)

    def _run_queued(self, receipt: dict) -> list[dict]:
        return [runner.execute(run_id) for run_id in receipt["run_ids"]]

    def test_shorthand_target_normalization(self):
        cases = [
            ("testid=total", {"by": "testid", "value": "total"}),
            ("text=总计", {"by": "text", "value": "总计"}),
            ("label=用户名", {"by": "label", "value": "用户名"}),
            ("placeholder=请输入", {"by": "placeholder", "value": "请输入"}),
            ("xpath=//button[1]", {"by": "xpath", "value": "//button[1]"}),
            ("css=#submit", {"by": "css", "value": "#submit"}),
            ("role=button:充值", {"by": "role", "role": "button", "name": "充值"}),
            ("role=dialog", {"by": "role", "role": "dialog"}),
            ("button=确认", {"by": "role", "role": "button", "name": "确认"}),
            ("heading=标题", {"by": "role", "role": "heading", "name": "标题"}),
            ("#btn.primary", {"by": "css", "value": "#btn.primary"}),
        ]
        for token, expected in cases:
            with self.subTest(token=token):
                self.assertEqual(case_submission.parse_target(token), expected)

        with self.assertRaises(ValueError):
            case_submission.parse_target("   ")

    def test_create_api_case_with_plan_binding_and_compact_receipt(self):
        plan_file = self.folder / "plan.json"
        plan_file.write_text(
            json.dumps(
                [
                    {
                        "id": "TC-001",
                        "module": "商品",
                        "title": "查询商品列表",
                        "type": "接口",
                        "priority": "P0",
                        "preconditions": "服务已启动",
                        "steps": "1. 请求商品列表接口",
                        "expected": "1. 返回 ok=true 且 count=5",
                    }
                ],
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        plan.write(self.project, str(plan_file))

        payload = {
            "title": "查询商品列表",
            "kind": "api",
            "module": "商品",
            "method": "GET",
            "path": "/api/items",
            "expect": {"status": 200, "json_equals": {"/ok": True, "/count": 5}},
        }
        with patch("autoskill.server.jobs.ensure_worker", return_value={"status": "fixture-queued"}):
            receipt = case_submission.submit(self.project, payload, plan_case="TC-001")

        self.assertEqual(receipt["action"], "create")
        self.assertEqual(receipt["case_id"], "TC-API-001")
        self.assertEqual(receipt["revision"], 1)
        self.assertNotIn("candidates", receipt)
        self.assertIn("plan", receipt)
        self.assertEqual(len(receipt["run_ids"]), 1)

        completed = self._run_queued(receipt)
        self.assertEqual(completed[0]["status"], "Pass")
        saved = projects.case(self.project, "TC-API-001")
        self.assertEqual(saved["title"], "查询商品列表")
        self.assertEqual(saved["extensions"]["test_case_document"]["source"]["case_id"], "TC-001")
        pub = candidate_publication.receipt(receipt["run_id"])
        self.assertTrue(pub["complete"])
        self.assertEqual(pub["published_ids"], ["TC-API-001"])

    def test_depends_on_validation_and_auto_login_dependency(self):
        login_case = builder.ui_case(
            "TC-UI-001",
            "用户登录",
            {
                "start_url": "/page",
                "actions": [],
                "assertions": [{"assertion": "text", "locators": [{"by": "testid", "value": "heading"}], "expected": "Demo Page"}],
            },
        )
        projects.save_cases(self.project, [login_case])
        projects.set_auth(self.project, {"ui_case": "TC-UI-001"})

        with self.assertRaisesRegex(ValueError, "前置依赖用例不存在"):
            case_submission.submit(
                self.project,
                {
                    "title": "依赖缺失测试",
                    "kind": "ui",
                    "start_url": "/page",
                    "depends_on": ["TC-UI-999"],
                    "assertions": [{"assertion": "visible", "target": "testid=heading"}],
                },
            )

        with patch("autoskill.server.jobs.ensure_worker", return_value={"status": "fixture-queued"}):
            receipt = case_submission.submit(
                self.project,
                {
                    "title": "自动带登录依赖",
                    "kind": "ui",
                    "start_url": "/page",
                    "actions": [{"action": "click", "target": "button=Go"}],
                    "assertions": [{"assertion": "contains", "target": "testid=total", "expected": "5 items"}],
                },
            )
        staged = candidate_publication.read(receipt["candidate_id"])["cases"][0]
        self.assertEqual(projects.depends_on(staged), ["TC-UI-001"])

        with patch("autoskill.server.jobs.ensure_worker", return_value={"status": "fixture-queued"}):
            no_login_receipt = case_submission.submit(
                self.project,
                {
                    "title": "无需登录页面",
                    "kind": "ui",
                    "no_login": True,
                    "start_url": "/page",
                    "assertions": [{"assertion": "visible", "target": "testid=heading"}],
                },
            )
        staged_no_login = candidate_publication.read(no_login_receipt["candidate_id"])["cases"][0]
        self.assertEqual(projects.depends_on(staged_no_login), [])

        with patch("autoskill.server.jobs.ensure_worker", return_value={"status": "fixture-queued"}):
            login_update = case_submission.submit(
                self.project,
                {
                    "title": "用户登录",
                    "kind": "ui",
                    "start_url": "/page",
                    "assertions": [{"assertion": "text", "target": "heading=Demo Page", "expected": "Demo Page"}],
                },
                update_case_id="TC-UI-001",
            )
        staged_login = candidate_publication.read(login_update["candidate_id"])["cases"][0]
        self.assertEqual(projects.depends_on(staged_login), [])

    def test_update_locator_bumps_revision_and_preserves_identity(self):
        original = builder.ui_case(
            "TC-UI-010",
            "点击更新总数",
            {
                "start_url": "/page",
                "actions": [{"action": "click", "locators": [{"by": "css", "value": "#old-btn"}]}],
                "assertions": [
                    {"assertion": "contains", "locators": [{"by": "css", "value": "#old-msg"}], "expected": "5 items"},
                ],
            },
        )
        original["requirement_ids"] = ["REQ-HIST-1"]
        projects.save_cases(
            self.project,
            [original],
            requirement_records=[{"id": "REQ-HIST-1", "module": "未分组", "title": "历史需求", "source": "fixture"}],
        )
        old_internal_id = projects.case(self.project, "TC-UI-010")["extensions"]["internal_id"]

        with patch("autoskill.server.jobs.ensure_worker", return_value={"status": "fixture-queued"}):
            receipt = case_submission.submit(
                self.project,
                {
                    "title": "点击更新总数",
                    "kind": "ui",
                    "start_url": "/page",
                    "actions": [{"action": "click", "target": "button=Go"}],
                    "assertions": [{"assertion": "contains", "target": "testid=total", "expected": "5 items"}],
                    "requirement_ids": ["REQ-NEW-2"],
                    "update_reason": "修复按钮和提示文案定位器",
                },
                update_case_id="TC-UI-010",
            )

        self.assertEqual(receipt["action"], "update")
        self.assertEqual(receipt["revision"], 2)
        staged = candidate_publication.read(receipt["candidate_id"])["cases"][0]
        self.assertEqual(staged["extensions"]["internal_id"], old_internal_id)
        self.assertEqual(staged["requirement_ids"], ["REQ-HIST-1", "REQ-NEW-2"])
        self.assertEqual(staged["extensions"]["update_reason"], "修复按钮和提示文案定位器")

    def test_update_oracle_guard_blocks_without_flag_and_allows_with_flag(self):
        ui_case = builder.ui_case(
            "TC-UI-020",
            "断言保护测试",
            {
                "start_url": "/page",
                "actions": [{"action": "click", "locators": [{"by": "css", "value": "#btn"}]}],
                "assertions": [
                    {"assertion": "contains", "locators": [{"by": "testid", "value": "total"}], "expected": "5 items"},
                ],
            },
        )
        api_case = builder.api_case(
            "TC-API-020",
            "接口断言保护测试",
            "GET",
            "/api/items",
            {"status": 200, "json_equals": {"/ok": True, "/count": 5}},
        )
        api_case["extensions"]["execution"] = {"api_only": True}
        projects.save_cases(self.project, [ui_case, api_case])

        # Changing expected value without --update-expected must fail.
        with self.assertRaisesRegex(ValueError, "--update-expected"):
            case_submission.submit(
                self.project,
                {
                    "title": "断言保护测试",
                    "kind": "ui",
                    "start_url": "/page",
                    "actions": [{"action": "click", "target": "#btn"}],
                    "assertions": [{"assertion": "contains", "target": "testid=total", "expected": "0 items"}],
                },
                update_case_id="TC-UI-020",
            )

        # Removing an assertion without --update-expected must fail.
        with self.assertRaisesRegex(ValueError, "--update-expected"):
            case_submission.submit(
                self.project,
                {
                    "title": "断言保护测试",
                    "kind": "ui",
                    "start_url": "/page",
                    "actions": [{"action": "click", "target": "#btn"}],
                    "assertions": [],
                },
                update_case_id="TC-UI-020",
            )

        # Changing assertion kind without --update-expected must fail.
        with self.assertRaisesRegex(ValueError, "--update-expected"):
            case_submission.submit(
                self.project,
                {
                    "title": "断言保护测试",
                    "kind": "ui",
                    "start_url": "/page",
                    "actions": [{"action": "click", "target": "#btn"}],
                    "assertions": [{"assertion": "visible", "target": "testid=total"}],
                },
                update_case_id="TC-UI-020",
            )

        # Changing API expected assertion without --update-expected must fail.
        with self.assertRaisesRegex(ValueError, "--update-expected"):
            case_submission.submit(
                self.project,
                {
                    "title": "接口断言保护测试",
                    "kind": "api",
                    "method": "GET",
                    "path": "/api/items",
                    "assertions": {"status": 200, "json_equals": {"/ok": True, "/count": 99}},
                },
                update_case_id="TC-API-020",
            )

        # Passing update_expected=True explicitly permits the change.
        with patch("autoskill.server.jobs.ensure_worker", return_value={"status": "fixture-queued"}):
            allowed = case_submission.submit(
                self.project,
                {
                    "title": "接口断言保护测试",
                    "kind": "api",
                    "method": "GET",
                    "path": "/api/items",
                    "assertions": {"status": 200, "json_equals": {"/ok": True, "/count": 5}},
                },
                update_case_id="TC-API-020",
                update_expected=True,
            )
        self.assertEqual(allowed["action"], "update")
        self.assertEqual(allowed["revision"], 2)

    def test_cold_replay_failure_does_not_publish(self):
        payload = {
            "title": "预期不匹配的接口用例",
            "kind": "api",
            "method": "GET",
            "path": "/api/items",
            "assertions": {"status": 200, "json_equals": {"/ok": True, "/count": 999}},
        }
        with patch("autoskill.server.jobs.ensure_worker", return_value={"status": "fixture-queued"}):
            receipt = case_submission.submit(self.project, payload)
        completed = self._run_queued(receipt)
        self.assertEqual(completed[0]["status"], "Fail")
        self.assertEqual(projects.cases(self.project), [])
        pub = candidate_publication.receipt(receipt["run_id"])
        self.assertTrue(pub["complete"])
        self.assertEqual(pub["published_ids"], [])
        self.assertIn(receipt["case_id"], pub["unpublished"])

    def test_complete_run_is_idempotent(self):
        payload = {
            "title": "幂等发布测试",
            "kind": "api",
            "method": "GET",
            "path": "/api/items",
            "assertions": {"status": 200, "json_equals": {"/ok": True, "/count": 5}},
        }
        with patch("autoskill.server.jobs.ensure_worker", return_value={"status": "fixture-queued"}):
            receipt = case_submission.submit(self.project, payload)
        completed = self._run_queued(receipt)
        self.assertEqual(completed[0]["status"], "Pass")
        first = candidate_publication.receipt(receipt["run_id"])
        self.assertTrue(first["complete"])

        with patch.object(candidate_publication, "publish", side_effect=AssertionError("publish must not re-run")):
            second = candidate_publication.complete_run(completed[0])
        self.assertEqual(second, first)

    def test_cli_case_submit_and_browser_help_and_context_dispatch(self):
        # Verify browser --help lists all supported subcommands.
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), self.assertRaises(SystemExit) as ctx:
            cli.parser().parse_args(["browser", "--help"])
        self.assertEqual(ctx.exception.code, 0)
        help_text = buf.getvalue()
        for subcmd in (
            "open", "snapshot [--all]", "describe", "click", "dblclick", "hover",
            "fill", "type", "select", "check", "uncheck", "press", "reload",
            "scroll", "scrollintoview", "wait", "get", "is", "screenshot",
            "tab", "frame", "shadow", "context", "dialog", "captcha", "batch",
        ):
            self.assertIn(subcmd, help_text)

        # Verify CLI case submit parses and dispatches.
        payload_file = self.folder / "case.json"
        payload_file.write_text(
            json.dumps(
                {
                    "title": "CLI 接口提交",
                    "kind": "api",
                    "method": "GET",
                    "path": "/api/items",
                    "assertions": {"status": 200, "json_equals": {"/ok": True}},
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        args = cli.parser().parse_args(["case", "submit", self.project, "--file", str(payload_file), "--headless"])
        with patch("autoskill.server.jobs.ensure_worker", return_value={"status": "fixture-queued"}):
            result, code = cli.dispatch(args)
        self.assertEqual(code, 0)
        self.assertEqual(result["action"], "create")
        self.assertEqual(result["case_id"], "TC-API-001")

        # Verify _dispatch_context delegates to resolve_context when available.
        ctx_args = cli.parser().parse_args(["context", self.base_url])
        sentinel = {"project": {"id": self.project}, "resolved": True}
        with patch.object(context_service, "resolve_context", create=True, return_value=sentinel) as mock_resolve:
            out, out_code = cli.dispatch(ctx_args)
        self.assertEqual((out_code, out), (0, sentinel))
        mock_resolve.assert_called_once()

    def test_batch_ui_submission_stages_one_candidate_and_one_run(self):
        plan_file = self.folder / "batch-plan.json"
        plan_file.write_text(
            json.dumps(
                [
                    {
                        "id": "TC-001",
                        "module": "演示页",
                        "title": "校验页面标题",
                        "type": "页面",
                        "priority": "P0",
                        "preconditions": "服务已启动",
                        "steps": "1. 打开演示页",
                        "expected": "1. 展示标题 Demo Page",
                    },
                    {
                        "id": "TC-002",
                        "module": "演示页",
                        "title": "点击按钮更新数量",
                        "type": "页面",
                        "priority": "P0",
                        "preconditions": "服务已启动",
                        "steps": "1. 打开演示页并点击 Go 按钮",
                        "expected": "1. 提示文本变为 5 items",
                    },
                ],
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        plan.write(self.project, str(plan_file))

        batch_payload = [
            {
                "plan": "TC-001",
                "title": "校验页面标题",
                "kind": "ui",
                "module": "演示页",
                "start_url": "/page",
                "assertions": [{"assertion": "text", "target": "testid=heading", "expected": "Demo Page"}],
            },
            {
                "plan": "TC-002",
                "title": "点击按钮更新数量",
                "kind": "ui",
                "module": "演示页",
                "start_url": "/page",
                "actions": [{"action": "click", "target": "button=Go"}],
                "assertions": [{"assertion": "contains", "target": "testid=total", "expected": "5 items"}],
            },
        ]
        with patch("autoskill.server.jobs.ensure_worker", return_value={"status": "fixture-queued"}):
            receipt = case_submission.submit_batch(self.project, batch_payload)

        self.assertEqual(receipt["case_ids"], ["TC-UI-001", "TC-UI-002"])
        self.assertEqual(len(receipt["run_ids"]), 1)
        self.assertEqual(receipt["run_id"], receipt["run_ids"][0])
        self.assertEqual(
            [(item["case_id"], item["action"], item["plan"]) for item in receipt["cases"]],
            [("TC-UI-001", "create", "TC-001"), ("TC-UI-002", "create", "TC-002")],
        )
        staged = candidate_publication.read(receipt["candidate_id"])["cases"]
        self.assertEqual([c["id"] for c in staged], ["TC-UI-001", "TC-UI-002"])
        self.assertEqual(staged[0]["extensions"]["test_case_document"]["source"]["case_id"], "TC-001")
        self.assertEqual(staged[1]["extensions"]["test_case_document"]["source"]["case_id"], "TC-002")

    def test_batch_per_item_update_and_oracle_guard(self):
        existing = builder.api_case(
            "TC-API-010",
            "原有接口用例",
            "GET",
            "/api/items",
            {"status": 200, "json_equals": {"/ok": True, "/count": 5}},
        )
        existing["extensions"]["execution"] = {"api_only": True}
        projects.save_cases(self.project, [existing])

        blocked_batch = [
            {
                "title": "新建接口用例",
                "kind": "api",
                "method": "GET",
                "path": "/api/items",
                "assertions": {"status": 200, "json_equals": {"/ok": True}},
            },
            {
                "update": "TC-API-010",
                "title": "原有接口用例",
                "kind": "api",
                "method": "GET",
                "path": "/api/items",
                "assertions": {"status": 200, "json_equals": {"/ok": True, "/count": 99}},
            },
        ]
        with self.assertRaisesRegex(ValueError, "--update-expected"):
            case_submission.submit(self.project, blocked_batch)

        allowed_batch = [
            blocked_batch[0],
            {**blocked_batch[1], "update_expected": True},
        ]
        with patch("autoskill.server.jobs.ensure_worker", return_value={"status": "fixture-queued"}):
            receipt = case_submission.submit(self.project, allowed_batch)

        self.assertEqual(receipt["case_ids"], ["TC-API-011", "TC-API-010"])
        self.assertEqual(
            [(item["case_id"], item["action"], item["revision"]) for item in receipt["cases"]],
            [("TC-API-011", "create", 1), ("TC-API-010", "update", 2)],
        )
        self.assertEqual(len(receipt["run_ids"]), 1)

    def test_batch_partial_pass_publishes_only_passing_subset(self):
        batch_payload = [
            {
                "title": "通过的接口用例",
                "kind": "api",
                "method": "GET",
                "path": "/api/items",
                "assertions": {"status": 200, "json_equals": {"/ok": True, "/count": 5}},
            },
            {
                "title": "失败的接口用例",
                "kind": "api",
                "method": "GET",
                "path": "/api/items",
                "assertions": {"status": 200, "json_equals": {"/ok": True, "/count": 999}},
            },
        ]
        with patch("autoskill.server.jobs.ensure_worker", return_value={"status": "fixture-queued"}):
            receipt = case_submission.submit(self.project, batch_payload)

        self.assertEqual(len(receipt["run_ids"]), 1)
        completed = self._run_queued(receipt)
        self.assertEqual(completed[0]["status"], "Fail")
        pub = candidate_publication.receipt(receipt["run_id"])
        self.assertTrue(pub["complete"])
        self.assertEqual(pub["published_ids"], ["TC-API-001"])
        self.assertIn("TC-API-002", pub["unpublished"])
        self.assertEqual([c["id"] for c in projects.cases(self.project)], ["TC-API-001"])

    def test_cli_case_submit_batch_and_forbids_top_level_plan_or_update(self):
        batch_file = self.folder / "cases-batch.json"
        batch_file.write_text(
            json.dumps(
                [
                    {
                        "title": "CLI 批量一",
                        "kind": "api",
                        "method": "GET",
                        "path": "/api/items",
                        "assertions": {"status": 200, "json_equals": {"/ok": True}},
                    },
                    {
                        "title": "CLI 批量二",
                        "kind": "api",
                        "method": "GET",
                        "path": "/api/items",
                        "assertions": {"status": 200, "json_equals": {"/count": 5}},
                    },
                ],
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        for bad_flags in (["--plan", "TC-001"], ["--update", "TC-API-001"], ["--update-expected"]):
            with self.subTest(bad_flags=bad_flags):
                bad_args = cli.parser().parse_args(
                    ["case", "submit", self.project, "--file", str(batch_file), *bad_flags]
                )
                with self.assertRaisesRegex(ValueError, '"plan"'):
                    cli.dispatch(bad_args)

        empty_file = self.folder / "empty-batch.json"
        empty_file.write_text("[]", encoding="utf-8")
        empty_args = cli.parser().parse_args(["case", "submit", self.project, "--file", str(empty_file)])
        with self.assertRaisesRegex(ValueError, "非空 JSON 数组"):
            cli.dispatch(empty_args)

        ok_args = cli.parser().parse_args(["case", "submit", self.project, "--file", str(batch_file), "--headless"])
        with patch("autoskill.server.jobs.ensure_worker", return_value={"status": "fixture-queued"}):
            result, code = cli.dispatch(ok_args)
        self.assertEqual(code, 0)
        self.assertEqual(result["case_ids"], ["TC-API-001", "TC-API-002"])
        self.assertEqual(len(result["run_ids"]), 1)


if __name__ == "__main__":
    unittest.main()
