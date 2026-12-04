"""Verify visible replay scope and honest request receipts with a local browser and server."""
import re

from playwright.sync_api import expect
from test_load_dashboard import DashboardWorkspace

from autoskill import builder, deletion, projects, runner


class RunFlowDashboardTests(DashboardWorkspace):
    def test_second_replay_starts_when_preflight_stops_responding(self):
        def launch():
            self.open("cases?range=all")
            with self.page.expect_response(lambda response: response.request.method == "POST"
                                           and response.url.endswith("/api/runs"), timeout=10000) as started:
                self.page.get_by_role("row").filter(has_text="TC-UI").get_by_role("button", name="运行", exact=True).click()
            response = started.value
            self.assertEqual(response.status, 200, response.text())
            run_id = response.json()["runs"][0]["id"]
            expect(self.page.locator(".run-summary .status").first).to_have_text("通过", timeout=15000)
            return run_id

        first = launch()
        self.page.evaluate("""() => {
            const original = window.fetch;
            window.fetch = (url, options) => url.endsWith('/preflight')
                ? new Promise(() => {}) : original(url, options);
        }""")
        second = launch()
        self.assertNotEqual(first, second)

    def track_starts(self):
        requests = []
        self.page.on("request", lambda request: requests.append(request.post_data_json)
                     if request.method == "POST" and request.url.endswith("/api/runs") else None)
        return requests

    def test_lost_start_response_releases_controls_without_resubmitting(self):
        self.open("cases?range=all")
        requests = self.track_starts()
        self.page.evaluate("""() => {
            const fetch = window.fetch;
            const schedule = window.setTimeout;
            window.setTimeout = (fn, ms, ...args) => schedule(fn, ms === 20000 ? 800 : ms, ...args);
            let first = true;
            window.fetch = async (url, options) => {
                const response = await fetch(url, options);
                if (url !== '/api/runs' || options?.method !== 'POST' || !first) return response;
                first = false;
                response.json = async () => {
                    options.signal.throwIfAborted();
                    return new Promise((_, reject) =>
                        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
                };
                return response;
            };
        }""")
        button = self.page.get_by_role("row").filter(has_text="TC-SLOW").get_by_role("button", name="运行", exact=True)
        button.click()
        receipt = self.page.locator("#launch-receipts")
        expect(receipt).to_contain_text("启动结果未知")
        expect(receipt).to_contain_text("等待响应超时")
        expect(button).to_be_enabled()
        self.assertEqual(len(requests), 1)
        with self.page.expect_response(lambda response: response.url.endswith("/api/runs")
                                       and response.request.method == "POST") as restarted:
            button.click()
        accepted = restarted.value.json()["runs"][0]["id"]
        expect(self.page).to_have_url(re.compile("/runs/" + accepted))
        self.assertEqual(len(requests), 2)

    def test_visible_scope_runs_one_real_case_and_empty_scope_cannot_post(self):
        self.open("cases?range=all")
        requests = self.track_starts()
        search = self.page.get_by_role("searchbox", name="搜索用例", exact=True)
        search.fill("no-such-case")
        expect(self.page.get_by_text("暂无匹配用例", exact=True)).to_be_visible()
        expect(self.page.get_by_role("button", name="运行", exact=True)).to_have_count(0)
        expect(self.page.locator(".select-bar")).to_be_hidden()
        self.assertEqual(requests, [])
        search.fill("可取消慢请求")
        with self.page.expect_response(lambda response: response.request.method == "POST" and response.url.endswith("/api/runs")) as started:
            self.page.get_by_role("row").filter(has_text="TC-SLOW").get_by_role("button", name="运行", exact=True).click()
        receipt = started.value.json()
        self.assertEqual(started.value.status, 200, receipt)
        self.assertEqual(requests[0]["items"], [{"project_id": self.pid, "case_ids": ["TC-SLOW"]}])
        run = receipt["runs"][0]
        expect(self.page).to_have_url(re.compile("/runs/" + run["id"]))
        self.assertEqual(self.client.get("/api/runs/" + run["id"]).json()["total"], 1)
        expect(self.page.locator("#launch-receipts")).to_be_hidden()

    def test_live_failure_opens_and_single_case_rerun_keeps_the_original_task(self):
        case = builder.api_case("TC-LIVE-FAIL", "持续更新的断言失败", "GET", "/slow",
                                {"status": 200, "json_equals": {"/ok": False}}, params={"label": "{{label}}"})
        projects.save_cases(self.pid, [case])
        # Occupy this project's replay slot until the browser has seen the queued target.
        ahead = runner.prepare(self.pid, ["TC-SLOW"], api_only=True)
        with deletion.execution_guard(ahead["id"]):
            runner.enqueue(ahead)
            self.open("runs/" + ahead["id"])
            expect(self.page.locator(".run-summary .status").first).to_have_text("执行中")
            first = runner.create(self.pid, [case["id"]], api_only=True, session_id="live-report", inputs={"label": "fixed"})
            run_id = first["id"]
            self.open("runs/" + run_id)
            expect(self.page.locator(".run-summary")).to_contain_text("排队中")
        result = self.page.locator('[data-case="TC-LIVE-FAIL"]')
        self.assertEqual(runner.execute(run_id)["status"], "Fail")
        head = result.locator(".result-head")
        expect(head).to_have_attribute("aria-expanded", "true")
        expect(result).to_contain_text("字段 /ok")
        head.click()
        with self.page.expect_response(lambda response: response.url.endswith("/api/runs/" + run_id)):
            self.page.evaluate("""async () => {
                const {refresh} = await import(new URL('core.js', document.querySelector('script[type="module"]').src).href);
                refresh();
            }""")
        expect(head).to_have_attribute("aria-expanded", "false")
        self.page.reload()
        expect(head).to_have_attribute("aria-expanded", "true")
        with self.page.expect_response(lambda response: response.request.method == "POST" and response.url.endswith(f"/{run_id}/rerun")) as restarted:
            result.get_by_role("button", name="只重跑这一条", exact=True).click()
        reply = restarted.value
        self.assertEqual(reply.status, 200, reply.text())
        self.assertEqual(reply.request.post_data_json["case_id"], case["id"])
        retry = reply.json()["id"]
        self.assertNotEqual(retry, run_id)
        expect(self.page).to_have_url(re.compile("/runs/" + retry))
        expect(self.page.locator(".run-summary .status").first).to_have_text("不通过", timeout=15000)
        replayed = self.client.get("/api/runs/" + retry).json()
        self.assertEqual((replayed["session_id"], replayed["case_ids"]), ("live-report", [case["id"]]))
        self.assertEqual(replayed["results"][0]["category"], "assertion_failed")

    def test_hidden_selections_can_be_removed_and_folder_failure_never_expands_scope(self):
        self.open("cases?range=all")
        self.page.get_by_role("checkbox", name="选择 TC-SLOW", exact=True).check()
        self.page.get_by_role("searchbox", name="搜索用例", exact=True).fill("接口会话校验")
        self.page.get_by_role("checkbox", name="选择 TC-CHECK", exact=True).check()
        expect(self.page.locator(".select-bar")).to_contain_text("其中 1 条不在当前显示范围")
        self.page.get_by_role("button", name="清除隐藏的 1 条", exact=True).click()
        expect(self.page.get_by_role("button", name="运行所选 1 条", exact=True)).to_be_enabled()
        requests = self.track_starts()
        self.page.route("**/api/projects/*/folders", lambda route: route.fulfill(status=500, json={"detail": "fixture folder unavailable"}))
        self.page.reload()
        expect(self.page.locator("#view")).to_contain_text("文件夹加载失败")
        self.page.get_by_role("checkbox", name="选择「页面压测验收」当前显示的 5 条用例", exact=True).check()
        run_selected = self.page.get_by_role("button", name="运行所选 5 条", exact=True)
        expect(run_selected).to_be_disabled()
        expect(self.page.get_by_role("button", name=re.compile(r"^运行(项目全部|当前显示的)"))).to_have_count(0)
        self.page.unroute("**/api/projects/*/folders")
        self.page.get_by_role("button", name="重试文件夹").click()
        expect(run_selected).to_be_enabled()
        self.assertEqual(requests, [])

    def test_partial_receipt_retries_only_rejected_project_and_preserves_unknown_after_reload(self):
        other = projects.create("另一个项目", f"http://localhost:{self.target.server_port}", project_id="flow-other")
        projects.save_cases(other["id"], [builder.api_case("TC-OTHER", "另一个接口", "GET", "/slow", {"status": 200, "json_equals": {"/ok": True}})])
        self.open("cases?range=all")
        requests = []

        def answer(route):
            if route.request.method != "POST":
                route.continue_()
                return
            requests.append(route.request.post_data_json)
            if len(requests) == 1:
                route.fulfill(json={"runs": [{"id": "fixture-accepted", "project_id": self.pid}],
                                    "skipped": [{"project_id": other["id"], "reason": "fixture explicit rejection"}]})
            else:
                route.fulfill(status=500, json={"detail": "fixture lost response"})

        self.page.route("**/api/runs", answer)
        self.page.get_by_role("checkbox", name="选择 TC-SLOW", exact=True).check()
        self.page.get_by_role("checkbox", name="选择 TC-OTHER", exact=True).check()
        self.page.locator("#scope").get_by_role("button", name="筛选项目", exact=True).click()
        self.page.get_by_role("menuitemcheckbox", name="另一个项目", exact=True).click()
        expect(self.page.locator(".select-bar")).to_contain_text("已选 2 条用例")
        expect(self.page.locator(".select-bar")).to_contain_text("其中 1 条不在当前显示范围")
        self.page.get_by_role("button", name="运行所选 2 条", exact=True).click()
        expect(self.page.locator("#launch-receipts")).to_contain_text("fixture-accepted")
        expect(self.page.locator("#launch-receipts")).to_contain_text("另一个项目：未启动")
        self.page.get_by_role("button", name="只重试未启动的 1 个项目", exact=True).click()
        expect(self.page.locator("#launch-receipts")).to_contain_text("启动结果未知")
        self.assertEqual(requests[1]["items"], [{"project_id": other["id"], "case_ids": ["TC-OTHER"]}])
        self.page.reload()
        expect(self.page.locator("#launch-receipts")).to_contain_text("启动结果未知")
        expect(self.page.get_by_role("button", name="只重试未启动的 1 个项目", exact=True)).to_have_count(0)
        self.assertEqual(len(requests), 2)

    def test_matching_inflight_targets_share_one_real_request(self):
        self.open("cases?range=all")
        requests = self.track_starts()
        self.page.evaluate("""() => {
            const original = window.fetch;
            window.fetch = async (url, options) => {
                const response = await original(url, options);
                if (url === '/api/runs' && options?.method === 'POST') await new Promise(resolve => setTimeout(resolve, 250));
                return response;
            };
        }""")
        self.page.evaluate("""async project => {
            const {startRun} = await import(new URL('ui.js', document.querySelector('script[type="module"]').src).href);
            await Promise.all([
                startRun([{project_id:project,case_ids:['TC-SLOW','TC-CHECK']}]),
                startRun([{project_id:project,case_ids:['TC-CHECK','TC-SLOW']}])
            ]);
        }""", self.pid)
        self.assertEqual(len(requests), 1, requests)
        self.assertEqual(requests[0]["items"][0]["case_ids"], ["TC-CHECK", "TC-SLOW"])

    def test_pending_receipt_becomes_unknown_on_reload_and_settings_link_opens_once(self):
        self.open("cases?range=all&settings=" + self.pid)
        dialog = self.page.get_by_role("dialog", name="项目设置", exact=True)
        expect(dialog).to_be_visible()
        dialog.locator(".drawer-head").get_by_role("button", name="关闭", exact=True).click()
        self.page.evaluate("""async () => {
            const {refresh} = await import(new URL('core.js', document.querySelector('script[type="module"]').src).href);
            refresh();
        }""")
        expect(dialog).to_have_count(0)
        settings = self.client.get("/api/settings").json()
        self.page.evaluate("""([dataId, receipt]) => sessionStorage.setItem('autoskill.launch-receipts.' + dataId, JSON.stringify([receipt]))""",
                           [settings["data_id"], {"id": "pending-fixture", "pending": True, "rows": [{"project_id": self.pid}]}])
        requests = self.track_starts()
        self.page.reload()
        expect(self.page.locator("#launch-receipts")).to_contain_text("启动结果未知")
        expect(self.page.locator("#launch-receipts")).not_to_contain_text("正在启动测试")
        self.assertEqual(requests, [])
