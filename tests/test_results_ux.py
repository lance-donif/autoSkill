"""Chromium fixtures exercise result navigation and fault receipts, without remote services."""
import copy
import json
import unittest
from urllib.parse import parse_qs, urlsplit

import test_html_report as html_fixture
from playwright.sync_api import expect


class ResultsUxTests(unittest.TestCase):
    make_run = staticmethod(html_fixture.HtmlReportTests.make_run)
    setUpClass = classmethod(html_fixture.HtmlReportTests.setUpClass.__func__)
    tearDown = html_fixture.HtmlReportTests.tearDown
    open = html_fixture.HtmlReportTests.open

    def setUp(self):
        html_fixture.HtmlReportTests.setUp(self)
        self.post_count = 0
        self.post_status = 200
        self.post_body = {"id": "run-next", "total": 1, "dropped": 2}
        self.revision = "results-ux-1"
        self.history = self.history_fixture()
        self.next_status = 'Fail'

    def history_fixture(self):
        run = self.make_run()
        exemplar = run["results"][1]
        rows = [{**exemplar, "id": number, "case_id": "duplicate" if number >= 69 else f"case-{number}",
                 "case_title": f"API result {number}", "status": "Fail" if number == 70 else "Pass",
                 "state": {"outcome": "fail" if number == 70 else "pass", "checks": {}},
                 "detail": {"assertions": [{"name": "SLA", "passed": number != 70, "scope": "performance",
                                            "expected": "100 ms", "actual": "250 ms"}]}}
                for number in range(1, 71)]
        return {**run, "id": "api-70", "family": "replay", "total": 70, "done": 70,
                "passed": 69, "failed": 1, "blocked": 0, "results": rows}

    def api(self, path):
        if path == "/api/state-revision":
            return {"revision": self.revision}
        if path == "/api/results":
            row = {**self.history["results"][-1], "run_id": "api-70", "project_name": "History fixture"}
            return {"items": [row], "total": 70}
        if path == "/api/runs/api-70":
            return self.history
        if path == "/api/runs/run-next":
            result = copy.deepcopy(html_fixture.HtmlReportTests.api(self, "/api/runs/run-report"))
            result["id"] = "run-next"
            result["status"] = self.next_status
            return result
        return html_fixture.HtmlReportTests.api(self, path)

    def route(self, request):
        if request.request.method == "POST":
            self.post_count += 1
            request.fulfill(status=self.post_status, content_type="application/json", body=json.dumps(self.post_body))
        else:
            html_fixture.HtmlReportTests.route(self, request)

    def redraw(self):
        self.revision += "x"
        self.page.evaluate("window.dispatchEvent(new Event('focus'))")

    def test_keyboard_result_link_reaches_70th_and_returns_to_filters(self):
        original = "#/runs?view=results&outcome=fail&offset=50&range=all"
        self.page.goto("http://127.0.0.1:8787/" + original)
        link = self.page.get_by_role("link", name="API result 70", exact=True)
        link.focus()
        link.press("Enter")
        target = self.page.locator('[data-result="70"]')
        expect(target.locator(".result-head")).to_be_focused()
        expect(target).to_contain_text("SLA")
        expect(target).to_contain_text("250 ms")
        expect(self.page.locator(".report-summary .status").first).to_have_text("不通过")
        expect(target.locator(".state-details")).to_have_count(0)
        query = parse_qs(urlsplit(self.page.url).fragment.partition("?")[2])
        self.assertEqual(query["case"], ["result:70"])
        self.page.get_by_role("link", name="返回执行记录", exact=True).click()
        expect(self.page).to_have_url("http://127.0.0.1:8787/" + original)
        expect(self.page.get_by_role("link", name="API result 70", exact=True)).to_be_focused()

    def test_later_problem_and_duplicate_legacy_link_are_explicit(self):
        self.page.goto("http://127.0.0.1:8787/#/runs/api-70?case=duplicate")
        expect(self.page.locator(".result-list")).to_contain_text("API result 70")
        expect(self.page.get_by_role("link", name="结果 69", exact=False)).to_be_visible()
        latest = self.page.get_by_role("link", name="结果 70", exact=False)
        latest.click()
        expect(self.page.locator('[data-result="70"] .result-head')).to_be_focused()

    def test_html_export_still_works_when_excel_generation_failed(self):
        self.run["test_report"] = {"status": "failed", "error": "原工作簿校验失败"}
        self.open()
        report = self.page.locator(".report-summary")
        expect(report.get_by_role("link")).to_have_count(1)
        expect(report.get_by_role("link", name="下载错误包 ZIP", exact=True)).to_have_attribute(
            "href", "/api/runs/run-report/error-pack"
        )
        expect(report.get_by_role("button")).to_have_count(1)
        with self.page.expect_download() as download:
            report.get_by_role("button", name="下载 HTML 报告", exact=True).click()
        self.assertIn("Later failed attempt", download.value.path().read_text(encoding="utf-8"))
        self.assertEqual(self.post_count, 0)

    def failed_case(self):
        return self.page.locator(".result[data-result='2']")

    def test_case_rerun_receipt_names_only_the_selected_case_and_new_run(self):
        self.open()
        with self.page.expect_request(lambda request: request.method == "POST" and request.url.endswith("/rerun")) as sent:
            self.failed_case().get_by_role("button", name="只重跑这一条", exact=True).click()
        self.assertEqual(sent.value.post_data_json["case_id"], "TC-001")
        expect(self.page).to_have_url("http://127.0.0.1:8787/#/runs/run-next")
        expect(self.page.locator("#view")).to_contain_text("已使用当前用例定义提交重新运行，运行编号 run-next")
        self.assertEqual(self.post_count, 1)

    def test_redraw_cannot_duplicate_an_inflight_rerun(self):
        pending = []

        def hold(request):
            self.post_count += 1
            pending.append(request)

        self.page.route('**/api/runs/run-report/rerun', hold)
        self.open()
        self.failed_case().get_by_role('button', name='只重跑这一条', exact=True).click()
        expect(self.page.get_by_role('button', name='正在提交…', exact=True)).to_be_disabled()
        self.redraw()
        self.page.get_by_role('button', name='正在提交…', exact=True).dispatch_event('click')
        self.assertEqual(self.post_count, 1)
        pending[0].fulfill(content_type='application/json', body=json.dumps(self.post_body))
        expect(self.page).to_have_url('http://127.0.0.1:8787/#/runs/run-next')
        self.assertEqual(self.post_count, 1)

    def test_candidate_publication_receipt_remains_readable_without_starting_another_run(self):
        self.run["publication"] = {"candidate_id": "candidate-local", "complete": True, "published_ids": [],
                                   "unpublished": {"API-1": "缺少登录凭据"}}
        self.open()
        receipt = self.page.locator('[aria-label="本批候选入库结果"]')
        receipt.get_by_text("查看未入库原因", exact=True).click()
        expect(receipt).to_contain_text("API-1：缺少登录凭据")
        expect(self.page.get_by_role("button", name="按本次候选版本再次验证", exact=True)).to_have_count(0)
        self.assertEqual(self.post_count, 0)
