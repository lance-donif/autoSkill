"""Exercise the published Pages assets and the HTML downloads using only a local static server."""
import ast
import base64
import copy
import hashlib
import io
import json
import os
import re
import shutil
import sys
import tempfile
import threading
import unittest
from contextlib import contextmanager
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urljoin
from zipfile import ZipFile

from dashboard_case_menu import pick_case_action
from playwright.sync_api import expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skills/autoskill/app"))
from autoskill.core import store

ROOT = Path(os.environ.get("AUTOSKILL_PAGES_ROOT", Path(__file__).resolve().parents[1]))
WIDTHS = (1360, 390)


class StaticFiles(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


class PagesWorkspace(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        public_url = os.environ.get("AUTOSKILL_PAGES_URL")
        if public_url:
            cls.preview = public_url.rstrip("/") + "/"
        else:
            server = ThreadingHTTPServer(("127.0.0.1", 0), partial(StaticFiles, directory=ROOT))
            cls.addClassCleanup(server.server_close)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            cls.addClassCleanup(server.shutdown)
            cls.preview = f"http://127.0.0.1:{server.server_port}/preview/"
        cls.site_root = urljoin(cls.preview, "../")
        playwright = sync_playwright().start()
        cls.addClassCleanup(playwright.stop)
        cls.browser = playwright.chromium.launch(executable_path=os.environ.get("AUTOSKILL_CHROMIUM"))
        cls.addClassCleanup(cls.browser.close)

    @contextmanager
    def session(self, width, sample=""):
        self.viewport = {"width": width, "height": 860}
        context = self.browser.new_context(viewport=self.viewport)
        self.page = context.new_page()
        self.errors = []
        self.page.on("pageerror", lambda error: self.errors.append(str(error)))

        def guard(route):
            url = route.request.url
            if url.startswith(self.site_root) and "/api/" not in url:
                route.continue_()
            else:
                self.errors.append(f"External or server API request: {url}")
                route.abort()

        context.route("**/*", guard)
        context.tracing.start(screenshots=True, snapshots=True, sources=True)
        with tempfile.TemporaryDirectory() as scratch:
            self.scratch = Path(scratch)
            output = os.environ.get("AUTOSKILL_VALIDATION_OUTPUT")
            name = "-".join(filter(None, [self._testMethodName, str(width), sample]))
            self.artifacts = Path(output) / name if output else self.scratch
            self.artifacts.mkdir(parents=True, exist_ok=True)
            try:
                yield
                self.assertEqual(self.errors, [])
            except Exception as error:
                if not output:
                    self.artifacts = Path(tempfile.mkdtemp(prefix=name + "-"))
                    shutil.copytree(self.scratch, self.artifacts, dirs_exist_ok=True)
                self.page.screenshot(path=self.artifacts / "failure.png", timeout=5000)
                context.tracing.stop(path=self.artifacts / "trace.zip")
                error.add_note(f"Pages browser failure artifacts: {self.artifacts}")
                raise
            else:
                context.tracing.stop()
            finally:
                context.close()

    def open(self, fragment):
        self.page.goto(self.preview + "#/" + fragment)

    @contextmanager
    def offline(self, run_id, *, report_selector=".run-summary"):
        with self.page.expect_download() as event:
            self.page.get_by_role("button", name="下载 HTML 报告", exact=True).click()
        target = self.artifacts / (run_id + ".html")
        event.value.save_as(target)
        self.assertGreater(target.stat().st_size, 1000)
        context = self.browser.new_context(viewport=self.viewport, offline=True)
        context.tracing.start(screenshots=True, snapshots=True)
        reader = context.new_page()
        reader.on("pageerror", lambda error: self.errors.append(str(error)))
        reader.on("request", lambda request: self.errors.append(request.url) if request.url.startswith(("http:", "https:")) else None)
        try:
            reader.set_content(target.read_text(encoding="utf-8"))
            expect(reader.locator(report_selector)).to_be_visible()
            assets = reader.locator('script[src], img[src], link[rel="stylesheet"][href]').evaluate_all(
                "nodes => nodes.map(node => node.getAttribute('src') || node.getAttribute('href'))")
            self.assertTrue(all(url.startswith("data:") for url in assets), assets)
            yield reader
        except Exception:
            reader.screenshot(path=self.artifacts / (run_id + "-offline.png"))
            context.tracing.stop(path=self.artifacts / (run_id + "-offline-trace.zip"))
            raise
        else:
            context.tracing.stop()
        finally:
            context.close()


class PagesBrowserTests(PagesWorkspace):
    def drawer(self, project, folder, title):
        self.open(f"cases?range=all&projects={project}")
        self.page.get_by_role("button", name=re.compile("^" + folder + "，")).click()
        self.page.get_by_role("button", name=title, exact=True).click()
        drawer = self.page.get_by_role("dialog", name=title, exact=True)
        expect(drawer.locator(".drawer-foot button")).to_have_text(["关闭", "运行这条用例"])
        expect(drawer.get_by_role("button", name="编辑用例")).to_have_count(0)
        expect(drawer.get_by_role("button", name="删除用例")).to_have_count(0)
        return drawer

    def download_case_materials(self, project):
        self.open(f"project-materials?project={project}")
        expect(self.page.get_by_role("heading", name="知识库", exact=True)).to_be_visible()
        folder = self.scratch / "testcases"
        folder.mkdir(exist_ok=True)
        source = self.page.evaluate("""async project => {
            const index = await (await fetch('/api/project-materials/' + project)).json();
            return Promise.all(index.items.filter(item => item.category === 'testcases').map(async item => ({
                name: item.name, sha256: item.sha256, bytes: [...new Uint8Array(await (await fetch(item.download_url)).arrayBuffer())],
            })));
        }""", project)
        by_name = {item["name"]: item for item in source}
        for name in store.FILES.values():
            item = by_name[name]
            content = bytes(item["bytes"])
            (folder / name).write_bytes(content)
            self.assertEqual(hashlib.sha256(content).hexdigest(), item["sha256"])
        return {case["id"]: case for case in store.load_cases(self.scratch)}

    def material_archive(self, project):
        expect(self.page.get_by_role("heading", name="知识库", exact=True)).to_be_visible()
        result = self.page.evaluate("""async project => {
            const response = await fetch('/api/project-materials/' + project + '/export', {method: 'POST'});
            if (!response.ok) return {error: (await response.json()).detail};
            const receipt = await response.json();
            const data = await fetch(receipt.download_url);
            return {bytes: [...new Uint8Array(await data.arrayBuffer())]};
        }""", project)
        if "error" in result:
            raise ValueError(result["error"])
        return ZipFile(io.BytesIO(bytes(result["bytes"])))

    def test_case_file_downloads_and_archive_follow_edits_until_refresh(self):
        case_id = "ST-API-006"
        with self.session(1360):
            before = self.download_case_materials("stock-room")
            drawer = self.drawer("stock-room", "账户", "登录库存系统")
            drawer.locator(".drawer-foot").get_by_role("button", name="关闭").click()
            pick_case_action(self.page, case_id, "编辑")
            editor = self.page.get_by_role("dialog", name="编辑用例")
            description = "核对本次导出的库存登录用例"
            editor.get_by_label("功能描述", exact=True).fill(description)
            editor.get_by_role("button", name="保存修改", exact=True).click()
            expect(editor).to_be_hidden()
            current = self.download_case_materials("stock-room")
            self.assertEqual(current[case_id]["revision"], before[case_id]["revision"] + 1)
            self.assertEqual(current[case_id]["extensions"]["test_case_document"]["description"], description)
            self.assertEqual({**current, case_id: before[case_id]}, before)

            with self.material_archive("stock-room") as archive:
                for name in store.FILES.values():
                    self.assertEqual(archive.read("testcases/" + name), (self.scratch / "testcases" / name).read_bytes())
                self.assertEqual({case["id"]: case for case in json.loads(archive.read("cases.json"))}, current)

            self.open("cases?range=all&projects=stock-room")
            pick_case_action(self.page, case_id, "删除")
            self.page.get_by_role("alertdialog").get_by_role("button", name="删除用例", exact=True).click()
            expect(self.page.get_by_role("button", name=f"更多操作 {case_id}", exact=True)).to_have_count(0)
            self.assertEqual(self.download_case_materials("stock-room"), {key: case for key, case in current.items() if key != case_id})
            self.page.reload()
            self.assertEqual(self.download_case_materials("stock-room"), before)

    def test_pages_knowledge_saves_and_searches_markdown_offline(self):
        with self.session(390):
            self.open("project-materials?project=runoob")
            self.page.get_by_role("button", name="新建文档", exact=True).click()
            reader = self.page.get_by_role("region", name="知识文件")
            reader.get_by_role("textbox", name="文件名", exact=True).fill("巡检/订单.md")
            reader.get_by_role("textbox", name="内容", exact=True).fill("# 订单巡检\n\n离线核对订单状态。")
            reader.get_by_role("button", name="保存", exact=True).click()
            expect(reader.get_by_role("heading", name="订单巡检", exact=True)).to_be_visible()
            search = self.page.get_by_role("searchbox", name="搜索知识")
            search.fill("核对订单状态")
            tree = self.page.get_by_role("navigation", name="知识目录")
            expect(tree.get_by_role("button")).to_have_text(["订单.md"])
            self.open("dashboard")
            self.open("project-materials?project=runoob&file=%E5%B7%A1%E6%A3%80%2F%E8%AE%A2%E5%8D%95.md")
            expect(reader.get_by_role("heading", name="订单巡检", exact=True)).to_be_visible()

    def test_material_archive_includes_empty_sources_and_rejects_missing_ones(self):
        with self.session(1360):
            missing = False
            filename = ""

            def serve_fixture(route):
                nonlocal filename
                sample = route.fetch().json()
                item = next(item for item in sample["/project-materials/runoob"]["items"] if item["category"] == "knowledge")
                filename = item["name"]
                item.update(bytes=0, sha256=hashlib.sha256(b"").hexdigest())
                path = item["download_url"].removeprefix("/api")
                if missing:
                    del sample[path]
                else:
                    sample[path]["base64"] = ""
                route.fulfill(json=sample)

            self.page.route("**/preview/fixtures.json", serve_fixture)
            cases = self.download_case_materials("runoob")
            with self.material_archive("runoob") as archive:
                self.assertEqual(archive.read("knowledge/" + filename), b"")
                for name in store.FILES.values():
                    self.assertEqual(archive.read("testcases/" + name), (self.scratch / "testcases" / name).read_bytes())
                self.assertEqual({case["id"]: case for case in json.loads(archive.read("cases.json"))}, cases)
            missing = True
            self.page.reload()
            with self.assertRaisesRegex(ValueError, "没有找到文件原件"):
                self.material_archive("runoob")

    def test_case_library_ui_and_api(self):
        for width in WIDTHS:
            with self.subTest(width=width), self.session(width):
                title = "读者从首页进入Python3基础语法章节"
                drawer = self.drawer("runoob", "公开页面", title)
                steps = drawer.locator("ol.steps li .step-text")
                expect(steps).to_have_count(9)
                expect(steps).to_contain_text(["打开", "学习 Python", "/python3/python3-tutorial.html", "#leftcolumn",
                                              "点击 link「Python3 基础语法」", "heading", "编码", "标识符", "Python 保留关键字"])
                for engine in ("Playwright", "Selenium"):
                    with self.page.expect_download() as saved:
                        drawer.get_by_role("link", name=engine + " .py", exact=True).click()
                    self.assertTrue(saved.value.suggested_filename.endswith(".py"))
                    code = saved.value.path().read_text(encoding="utf-8")
                    ast.parse(code)
                    for snippet in (engine.lower(), "TC-UI-004", "/python3/python3-tutorial.html"):
                        self.assertIn(snippet, code)
                drawer.locator(".drawer-foot").get_by_role("button", name="关闭").click()
                expect(self.page.get_by_role("button", name=title, exact=True)).to_be_visible()

                drawer = self.drawer("stock-room", "账户", "登录库存系统")
                expect(drawer.locator(".req-line")).to_contain_text("POST")
                expect(drawer.locator(".req-line")).to_contain_text("/api/login")
                expect(drawer.get_by_text("请求体", exact=True)).to_be_visible()
                expect(drawer.locator("pre").filter(has_text="demo-viewer")).to_be_visible()
                checks = drawer.locator("table").filter(has_text="/role")
                expect(checks.locator("tr")).to_contain_text(["状态码200", "字段 /role\"viewer\""])
                drawer.locator(".drawer-foot").get_by_role("button", name="关闭").click()
                pick_case_action(self.page, "ST-API-006", "编辑")
                editor = self.page.get_by_role("dialog", name="编辑用例")
                expect(editor.get_by_label("功能描述", exact=True)).to_be_visible()
                editor.get_by_label("功能描述", exact=True).fill("核对登录用户的角色")
                editor.get_by_role("button", name="保存修改", exact=True).click()
                expect(editor).to_have_count(0)
                pick_case_action(self.page, "ST-API-006", "编辑")
                expect(editor.get_by_label("功能描述", exact=True)).to_have_value("核对登录用户的角色")
                editor.get_by_role("button", name="取消", exact=True).click()
                pick_case_action(self.page, "ST-API-006", "删除")
                confirm = self.page.get_by_role("alertdialog")
                expect(confirm).to_contain_text("登录库存系统")
                confirm.get_by_role("button", name="删除用例", exact=True).click()
                expect(self.page.get_by_role("button", name="登录库存系统", exact=True)).to_have_count(0)

    def test_keyboard_case_selection_keeps_rows_across_projects(self):
        with self.session(390):
            self.open("cases?range=all")
            first = self.page.get_by_role("region", name="菜鸟教程用例表格")
            second = self.page.get_by_role("region", name="示例库存中心用例表格")
            master = first.locator("thead input")
            one = first.get_by_role("checkbox", name="选择 RN-HOME-PYTHON3", exact=True)
            other = second.get_by_role("checkbox", name="选择 ST-API-006", exact=True)
            expect(self.page.locator("nav.folder-tree")).to_have_count(3)
            originals = [control.element_handle() for control in (one, master, other)]
            one.press("Space")
            expect(one).to_be_focused()
            self.assertTrue(master.evaluate("node => node.indeterminate"))
            other.press("Space")
            bar = self.page.locator(".select-bar")
            expect(bar).to_contain_text("已选 2 条用例 · 2 个项目")
            master.press("Space")
            expect(master).to_be_checked()
            expect(master).to_be_focused()
            expect(first.locator("tr.selected")).to_have_count(3)
            master.press("Space")
            expect(first.locator("tr.selected")).to_have_count(0)
            expect(other).to_be_checked()
            master.press("Space")
            self.assertTrue(all(control.evaluate("node => node.isConnected") for control in originals))

            self.page.get_by_role("searchbox", name="搜索用例").fill("ST-API-006")
            bar.get_by_role("button", name="清除隐藏的 3 条", exact=True).press("Enter")
            expect(bar).to_contain_text("已选 1 条用例")
            clear = bar.get_by_role("button", name="清除", exact=True)
            expect(clear).to_be_focused()
            clear.press("Space")
            expect(other).not_to_be_checked()
            expect(second.locator("thead input")).not_to_be_checked()
            expect(bar).to_be_hidden()
            expect(self.page.get_by_role("group", name="用例类型").get_by_role("button", name="全部", exact=True)).to_be_focused()

    def test_report_toggles_work_while_a_new_revision_is_loading(self):
        with self.session(1360):
            self.open("runs/run-demo-04?range=all")
            rows = self.page.locator(".result")
            head = rows.first.locator(".result-head")
            body = rows.first.locator(".result-body")
            expect(head).to_have_attribute("aria-expanded", "false")
            sibling = rows.nth(1).element_handle()
            self.page.evaluate("""() => {
                const read = window.fetch.bind(window);
                const gate = new Promise(resolve => { window.releaseReport = resolve; });
                window.reportReads = 0;
                window.fetch = async (...args) => {
                    const response = await read(...args);
                    if (new URL(args[0], location.href).pathname === '/api/runs/run-demo-04') {
                        window.reportReads++;
                        await gate;
                    }
                    return response;
                };
            }""")
            head.press("Enter")
            expect(body).to_be_visible()
            head.press("Space")
            expect(body).to_be_hidden()
            self.assertEqual(self.page.evaluate("window.reportReads"), 0)
            self.assertTrue(sibling.evaluate("node => node.isConnected"))

            self.page.evaluate("""async () => {
                const response = await fetch('/api/settings', { method: 'PUT', headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({dashboard: {headed: false}}) });
                if (!response.ok) throw new Error('Failed to update the sample workspace');
            }""")
            expect(self.page.locator("#view")).to_have_attribute("aria-busy", "true")
            head.press("Space")
            expect(body).to_be_visible()
            self.page.evaluate("window.releaseReport()")
            expect(self.page.locator("#view")).not_to_have_attribute("aria-busy", "true")
            expect(head).to_have_attribute("aria-expanded", "true")
            expect(body).to_be_visible()
            expect(head).to_be_focused()
            self.assertEqual(self.page.evaluate("window.reportReads"), 1)

    def open_result(self, run_id, case_id):
        self.open("runs?range=all")
        self.page.locator(f'[data-history-id="run:{run_id}"]').click()
        result = self.page.locator(f'.result[data-case="{case_id}"]')
        head = result.locator(".result-head")
        expect(head).to_be_visible()
        if head.get_attribute("aria-expanded") != "true":
            head.click()
        return result

    def check_ui(self, result, timed_out):
        steps = result.get_by_role("list", name="操作步骤", exact=True).get_by_role("listitem")
        if timed_out:
            expect(steps).to_have_count(2)
            expect(steps.first).to_contain_text("打开")
            expect(steps.first).to_contain_text("失败")
            expect(steps.first).to_contain_text("页面没有在限定时间内加载完成")
            expect(steps.last).to_contain_text("未执行")
            expect(steps.last).to_contain_text("Python3")
        else:
            expect(steps).to_have_count(5)
            expect(steps).to_contain_text(["打开", "学习 Python", "/python3/python3-tutorial.html", "#leftcolumn", "Python3 基础语法"])
            for step in steps.all():
                expect(step).to_contain_text(re.compile("完成|通过"))
            evidence = result.locator(".checks")
            expect(evidence).to_contain_text("Python 保留关键字")

    def check_historical_screenshot(self, result, *, offline=False):
        shot = result.locator(".shot")
        shot.scroll_into_view_if_needed()
        image = shot.locator("img")
        expect(image).to_be_visible()
        image.scroll_into_view_if_needed()
        expect(image).to_be_in_viewport()
        dimensions = image.evaluate("async img => { await img.decode(); return [img.naturalWidth, img.naturalHeight] }")
        self.assertEqual(dimensions, [1920, 11328])
        if offline:
            encoding, data = image.get_attribute("src").split(",", 1)
            self.assertEqual(encoding, "data:image/png;base64")
            digest = hashlib.sha256(base64.b64decode(data, validate=True)).hexdigest()
            self.assertEqual(digest, "7b5077ec9bdc3926e768806ebbf1605920cc2cc0a9580f5af4b481a8d9ac90ed")

    def test_successful_and_timed_out_ui_reports(self):
        for width in WIDTHS:
            for run_id, case, timed_out in [("run-83be44ec7c93", "TC-UI-004", False),
                                            ("run-72801c4e4083", "RN-HOME-PYTHON3", True)]:
                with self.subTest(width=width, run=run_id), self.session(width, run_id):
                    result = self.open_result(run_id, case)
                    self.check_ui(result, timed_out)
                    if not timed_out:
                        self.check_historical_screenshot(result)
                    with self.offline(run_id) as reader:
                        saved = reader.locator(f'.result[data-case="{case}"]')
                        self.check_ui(saved, timed_out)
                        if not timed_out:
                            self.check_historical_screenshot(saved, offline=True)

    def check_failed_api(self, result):
        line = result.locator(".req-line")
        expect(line).to_have_count(1)
        expect(line).to_contain_text("GET")
        expect(line).to_contain_text("https://stock.example.invalid/api/stock")
        expect(line).to_contain_text("HTTP 200")
        self.assertFalse(line.evaluate("node => Boolean(node.closest('details'))"))
        checks = result.locator(".checks")
        self.assertTrue(line.evaluate("(node, checks) => !!(node.compareDocumentPosition(checks) & Node.DOCUMENT_POSITION_FOLLOWING)", checks.element_handle()))
        expect(checks.locator("tbody tr")).to_contain_text(["状态码200200", "字段 /threshold2010"])
        panel = result.locator("details").filter(has=result.page.get_by_text("请求与响应详情", exact=True))
        if not panel.evaluate("node => node.open"):
            panel.locator("summary").click()
        expect(panel).to_contain_text('"threshold": 10')

    def test_failed_api_report(self):
        for width in WIDTHS:
            with self.subTest(width=width), self.session(width):
                run_id = "run-demo-07"
                case = "ST-API-002"
                self.check_failed_api(self.open_result(run_id, case))
                with self.offline(run_id) as reader:
                    self.check_failed_api(reader.locator(f'.result[data-case="{case}"]'))

    def test_environments_and_sync_folders_are_visible_in_the_demo(self):
        for width in WIDTHS:
            with self.subTest(width=width), self.session(width):
                self.open("cases?projects=stock-room")
                switch = self.page.get_by_role("button", name="切换运行环境")
                expect(switch).to_contain_text("开发环境")
                switch.click()
                self.page.get_by_role("menuitemcheckbox").filter(has_text="测试环境").click()
                expect(switch).to_contain_text("测试环境")
                self.open("cases?settings=stock-room")
                drawer = self.page.get_by_role("dialog", name="项目设置")
                expect(drawer.get_by_role("heading", name="运行环境")).to_be_visible()
                expect(drawer.locator('input[aria-label="环境名称"]')).to_have_value("测试环境")
                env_select = drawer.locator('select[aria-label="选择环境"]')
                env_select.select_option(label="开发环境（默认）")
                expect(drawer.locator('input[aria-label="环境名称"]')).to_have_value("开发环境")
                drawer.get_by_role("button", name="关闭", exact=True).click()
                expect(drawer).to_have_count(0)
                self.open("data")
                expect(self.page.get_by_role("heading", name="同步与错误目录")).to_be_visible()
                expect(self.page.get_by_text("release/stock-room.cases.json")).to_be_visible()
                expect(self.page.get_by_text("已导入", exact=True)).to_be_visible()
                self.page.get_by_role("button", name="立即扫描（示例）").click()
                expect(self.page.get_by_text("示例扫描：识别 3 个文件，导入 1 个（演示数据不会变化）")).to_be_visible()

    def import_retry(self):
        self.open("data")
        with self.page.expect_download() as download:
            self.page.get_by_role("button", name="导出全部数据", exact=True).click()
        backup = json.loads(download.value.path().read_text(encoding="utf-8"))
        source = next(run for run in backup["data"]["runs"] if run["id"] == "run-demo-07")
        run = copy.deepcopy(source)
        run_id = "run-e2e-http-attempts"
        case = "ST-API-002"
        row = next(item for item in run["results"] if item["case_id"] == case)
        run.update(id=run_id, results=[row], case_ids=[case], total=1, done=1, passed=0, failed=1)
        row.update(id=9999999, run_id=run_id)
        row["detail"]["attempts"] = [
            {"kind": "target", "status": "Fail", "outcome": "fail", "duration_ms": number * 10,
             "request": {"method": "POST", "url": f"https://stock.example.invalid/attempt/{number}",
                         "headers": {"X-Request": f"request-{number}"}, "json": {"sku": f"input-{number}"}},
             "response": {"status": status, "body": f"recorded-response-{number}", "bytes": number * 10}}
            for number, status in [(1, 503), (2, 409)]
        ]
        backup["data"]["runs"].insert(0, run)
        self.page.locator('input[type="file"]').set_input_files(
            {"name": "e2e-retry.json", "mimeType": "application/json", "buffer": json.dumps(backup).encode()})
        self.page.get_by_role("button", name="恢复备份", exact=True).click()
        self.page.get_by_role("alertdialog").get_by_role("button", name="恢复", exact=True).click()
        expect(self.page.get_by_text("已恢复 e2e-retry.json", exact=True)).to_be_visible()
        return run_id, case

    def check_retry(self, result):
        lines = result.locator(".req-line")
        expect(lines).to_have_count(2)
        panel = result.locator("details").filter(has=result.page.get_by_text("请求与响应详情", exact=True))
        if not panel.evaluate("node => node.open"):
            panel.locator("summary").click()
        exchanges = panel.locator(":scope > div")
        expect(exchanges).to_have_count(2)
        for number, status in [(1, 503), (2, 409)]:
            line = lines.nth(number - 1)
            expect(line).to_be_visible()
            self.assertFalse(line.evaluate("node => Boolean(node.closest('details'))"))
            for value in (f"第 {number} 次", "POST", f"/attempt/{number}", f"HTTP {status}"):
                expect(line).to_contain_text(value)
            fields = exchanges.nth(number - 1)
            for value in (f"第 {number} 次", f"request-{number}", f"input-{number}", f"recorded-response-{number}"):
                expect(fields).to_contain_text(value)
            expect(fields).not_to_contain_text(f"recorded-response-{3 - number}")

    def test_retry_preserves_each_http_exchange(self):
        for width in WIDTHS:
            with self.subTest(width=width), self.session(width):
                run_id, case = self.import_retry()
                self.check_retry(self.open_result(run_id, case))
                with self.offline(run_id) as reader:
                    self.check_retry(reader.locator(f'.result[data-case="{case}"]'))
