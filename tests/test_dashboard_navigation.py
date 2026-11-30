"""Real navigation keeps saved routes, readable labels and keyboard context during updates."""
from dashboard_revision_fixture import change_project_and_wait_for_ui
from playwright.sync_api import expect
from test_load_dashboard import DashboardWorkspace

from autoskill import builder, projects, runner

MENU = {"总览": "总览", "用例与设计表": "测试用例", "知识库": "知识库", "执行记录": "执行记录"}


class NavigationDashboardTests(DashboardWorkspace):
    def test_compact_headers_and_case_actions_in_desktop_and_embed(self):
        self.page.set_viewport_size({"width": 1920, "height": 1080})
        for search in ("", "?embed=1"):
            for route in ("cases", "case-plans", "runs", "load-tests", "project-materials", "data"):
                with self.subTest(embed=search, route=route):
                    self.page.goto(self.origin + "/" + search + "#/" + route + "?range=all")
                    expect(self.page.locator("#view .page-head h1")).to_be_visible()
                    expect(self.page.locator("#view > .page-head")).to_have_count(1)
                    scope = self.page.locator("#scope")
                    if route in ("cases", "runs", "load-tests"):
                        expect(scope).to_be_visible()
                    else:
                        expect(scope).to_be_hidden()
                    sections = self.page.locator("#view > .page-head #section-nav.seg")
                    expect(sections).to_have_count(int(route in ("cases", "case-plans", "runs", "load-tests")))
                    measure = self.page.evaluate("""() => {
                        const head = document.querySelector('.page-head');
                        const heading = head.querySelector('h1');
                        const row = heading.getBoundingClientRect();
                        const scope = document.querySelector('#scope').getBoundingClientRect();
                        const compactSide = document.documentElement.dataset.embed === 'true';
                        const sidebarHeight = compactSide ? document.querySelector('#side').getBoundingClientRect().height : 0;
                        return {fixed: sidebarHeight + scope.height, aligned: [...head.querySelectorAll('.seg, .page-actions')]
                            .every(node => Math.abs(node.getBoundingClientRect().top + node.getBoundingClientRect().height / 2
                                - row.top - row.height / 2) <= 3)};
                    }""")
                    self.assertLessEqual(measure["fixed"], 104, measure)
                    self.assertTrue(measure["aligned"], measure)
            self.page.goto(self.origin + "/" + search + "#/cases?range=all")
            row = self.page.locator('tr[data-case$="/TC-BEGIN"]')
            expect(row.get_by_role("cell")).to_have_count(5)
            expect(row.locator(".case-actions button")).to_have_text(["运行", "…"])
            self.assertTrue(row.locator(".case-actions").evaluate("""node => {
                const [run, menu] = [...node.querySelectorAll('button')].map(control => control.getBoundingClientRect());
                return run.right <= menu.left && Math.abs(run.top - menu.top) <= 1;
            }"""))
            row.get_by_role("button", name="更多操作 TC-BEGIN", exact=True).click()
            expect(row.get_by_role("menuitem")).to_have_text(["编辑", "移动到文件夹", "压测", "删除"])
            expect(row.get_by_role("separator")).to_have_count(1)
            self.page.keyboard.press("Escape")
            ui = self.page.locator('tr[data-case$="/TC-UI"]')
            ui.get_by_role("button", name="更多操作 TC-UI", exact=True).click()
            expect(ui.get_by_role("menuitem")).to_have_text(["编辑", "移动到文件夹", "删除"])
            self.page.keyboard.press("Escape")
            if not search:
                ui.locator(".case-title").click()
                drawer = self.page.locator("#layer .drawer")
                expect(drawer).to_be_visible()
                expect(drawer.locator(".steps .tag.nav")).to_have_text(["打开"])
                expect(drawer.locator(".steps li").first).to_contain_text(f"http://127.0.0.1:{self.target.server_port}/")
                expect(drawer.locator(".steps .tag.accent").first).to_have_text("断言")
                self.page.keyboard.press("Escape")

    def test_dev_dashboard_trend_takes_the_whole_row(self):
        self.open("dashboard?range=all")
        expect(self.page.get_by_role("heading", name="执行趋势")).to_be_visible()
        expect(self.page.get_by_role("heading", name="定时任务", exact=True)).to_have_count(0)
        self.assertTrue(self.page.locator(".dash-grid").first.evaluate(
            "node => node.children.length === 1 && node.offsetWidth === node.firstElementChild.offsetWidth"))

    def test_knowledge_anchor_and_dirty_draft_survive_navigation_and_sse(self):
        other = projects.create("独立知识项目", "http://example.test", project_id="other-knowledge")
        endpoint = f"/api/project-materials/{self.pid}/knowledge"
        content = "[退款流程](#退款流程)\n\n" + "正文行\n\n" * 60 + "## 退款流程"
        original = self.client.put(endpoint, json={"file": "Anchor.md", "content": content}).json()
        self.open(f"project-materials?project={self.pid}&file=Anchor.md")
        title = self.page.locator("#knowledge-退款流程")
        expect(title).not_to_be_in_viewport()
        self.page.get_by_role("link", name="退款流程", exact=True).click()
        expect(title).to_be_in_viewport()
        self.assertIn("file=Anchor.md", self.page.url)
        reader = self.page.get_by_role("region", name="知识文件")
        reader.get_by_role("button", name="编辑", exact=True).click()
        draft = reader.get_by_role("textbox", name="内容")
        draft.fill("未保存的草稿")
        self.page.wait_for_function("window.dashboardRevisions.length > 0")
        revision = self.page.evaluate("window.dashboardRevisions.length")
        changed = self.client.put(endpoint, json={"file": "Anchor.md", "content": "另一会话保存", "expected_hash": original["sha256"]})
        self.assertEqual(changed.status_code, 200, changed.text)
        self.page.wait_for_function("count => window.dashboardRevisions.length > count", arg=revision)
        expect(draft).to_have_value("未保存的草稿")
        prompts = []

        def dismiss(dialog):
            prompts.append(dialog.message)
            dialog.dismiss()

        tree = self.page.get_by_role("navigation", name="知识目录")
        cancel = reader.get_by_role("button", name="取消", exact=True)
        choose = self.page.get_by_role("combobox", name="知识库项目")
        self.page.on("dialog", dismiss)
        cancel.click()
        tree.get_by_role("button", name="知识库", exact=True).click()
        choose.select_option(other["id"])
        expect(choose).to_have_value(self.pid)
        expect(draft).to_have_value("未保存的草稿")
        self.page.wait_for_function("location.hash.includes('file=Anchor.md')")
        self.assertEqual(prompts, ["放弃未保存的修改？"] * 3)
        self.page.remove_listener("dialog", dismiss)
        self.page.once("dialog", lambda dialog: dialog.accept())
        cancel.click()
        expect(draft).to_have_count(0)
        replacement = self.client.put(endpoint, json={"file": "Anchor.md", "content": "SSE 刷新后的正文",
                                                       "expected_hash": changed.json()["sha256"]})
        self.assertEqual(replacement.status_code, 200, replacement.text)
        expect(reader).to_contain_text("SSE 刷新后的正文")

    def test_idle_dashboard_uses_events_and_no_revision_polling(self):
        with self.page.expect_request(lambda request: request.url.endswith("/api/events")):
            self.open("dashboard?range=all")
        self.page.wait_for_function("window.dashboardRevisions.length > 0")
        requests = []
        self.page.on("request", lambda request: requests.append(request.url))
        self.page.wait_for_timeout(1250)
        self.assertFalse(any("/api/state-revision" in url for url in requests), requests)
        change_project_and_wait_for_ui(self, self.pid)

    def test_overview_updates_without_remounting_the_focused_trend_control(self):
        run = runner.create(self.pid, ["TC-BEGIN"], headed=False)
        self.assertEqual(runner.execute(run["id"])["status"], "Pass")
        self.open("dashboard?range=all")
        chart = self.page.locator(".chart-svg").element_handle()
        control = self.page.get_by_role("button", name="图表", exact=True)
        control.focus()
        original = control.element_handle()
        change_project_and_wait_for_ui(self, self.pid)
        self.assertTrue(original.evaluate("node => node.isConnected && node === document.activeElement"))
        self.assertTrue(chart.evaluate("node => node.isConnected"))

    def test_navigation_reserves_its_loaded_position_before_startup(self):
        held = []

        def hold_module(route):
            held.append(route)

        self.page.route("**/js/main.js", hold_module)
        measure = """node => {
            const {x, y} = node.getBoundingClientRect();
            return [x, y];
        }"""
        for width, query, compact in ((390, "", True), (1440, "?embed=1&activation=2", True), (1440, "?embed=0&embed=1", False)):
            with self.subTest(width=width, query=query):
                self.page.set_viewport_size({"width": width, "height": 844})
                url = self.origin + "/" + query + "#/dashboard"
                document = self.page
                with self.page.expect_request("**/js/main.js"):
                    if "activation=" in query:
                        self.page.goto(f"http://127.0.0.1:{self.target.server_port}/ui")
                        self.page.evaluate("""url => {
                            const frame = document.createElement('iframe');
                            frame.style.cssText = 'width: 100%; height: 90vh; border: 0';
                            frame.src = url;
                            document.body.replaceChildren(frame);
                        }""", url)
                        document = self.page.frame_locator("iframe")
                    else:
                        self.page.goto(url, wait_until="commit")
                expect(document.locator("#side")).to_have_css("position", "sticky")
                expect(document.locator("#side > *")).to_have_count(0)
                before = document.locator(".main").evaluate(measure)
                held.pop().continue_()
                expect(document.locator("#view h1")).to_have_text("总览")
                self.assertEqual(document.locator(".main").evaluate(measure), before)
                if compact:
                    toggle = document.get_by_role("button", name="功能导航", exact=True)
                    expect(toggle).to_be_visible()
                    self.assertEqual(before[0], 0)
                    self.assertGreaterEqual(before[1], toggle.bounding_box()["height"])
                else:
                    expect(document.get_by_role("navigation", name="主导航")).to_be_visible()
                    self.assertGreater(before[0], 0)
                    self.assertEqual(before[1], 0)

    def test_menu_height_stays_fixed_across_destinations(self):
        measure = """() => ['#side', '#side-panel'].map(selector =>
            document.querySelector(selector).getBoundingClientRect().height)"""
        for width, height, embedded in ((656, 1000, True), (390, 550, False), (225, 700, True)):
            with self.subTest(width=width, height=height, embedded=embedded):
                self.page.set_viewport_size({"width": width, "height": height})
                self.page.goto(self.origin + ("/?embed=1" if embedded else "/") + "#/dashboard")
                expect(self.page.locator("#view h1")).to_have_text("总览")
                toggle = self.page.get_by_role("button", name="功能导航", exact=True)
                toggle.click()
                original = self.page.evaluate(measure)
                self.assertGreater(original[1], 0)
                nav = self.page.get_by_role("navigation", name="主导航")
                for page_name, heading in list(MENU.items())[1:]:
                    nav.get_by_role("link", name=page_name, exact=True).click()
                    expect(self.page.locator("#view h1")).to_have_text(heading)
                    self.assertEqual(self.page.evaluate(measure), [original[0], 0])
                    toggle.click()
                    self.assertEqual(self.page.evaluate(measure), original)

    def test_all_destinations_remain_readable_and_keyboard_reachable_in_host_panels(self):
        for width, embedded in ((390, False), (620, False), (390, True)):
            with self.subTest(width=width, embedded=embedded):
                self.page.set_viewport_size({"width": width, "height": 500})
                self.page.goto("about:blank")
                self.page.goto(self.origin + ("/?embed=1" if embedded else "/") + "#/diagnostics")
                expect(self.page.locator("#view h1")).to_have_text("运行诊断")
                toggle = self.page.get_by_role("button", name="功能导航", exact=True)
                toggle.focus()
                toggle.press("Space")
                expect(toggle).to_have_attribute("aria-expanded", "true")
                nav = self.page.get_by_role("navigation", name="主导航")
                expect(nav.get_by_role("link")).to_have_count(len(MENU))
                for name in MENU:
                    self.page.keyboard.press("Tab")
                    link = nav.get_by_role("link", name=name, exact=True)
                    expect(link).to_be_visible()
                    expect(link).to_be_focused()
                    link.scroll_into_view_if_needed()
                    bounds = link.bounding_box()
                    self.assertGreaterEqual(bounds["x"], 0)
                    self.assertLessEqual(bounds["x"] + bounds["width"], width)
                    self.assertLessEqual(bounds["y"] + bounds["height"], 500)
                self.page.keyboard.press("Tab")
                more = self.page.locator(".side-more > summary")
                expect(more).to_be_focused()
                more.press("Enter")
                self.page.keyboard.press("Tab")
                data = self.page.get_by_role("link", name="数据与同步", exact=True)
                expect(data).to_be_focused()
                focused = data.element_handle()
                change_project_and_wait_for_ui(self, self.pid)
                self.assertTrue(focused.evaluate("node => node.isConnected && node === document.activeElement"))
                self.page.keyboard.press("Escape")
                expect(toggle).to_be_focused()
                expect(toggle).to_have_attribute("aria-expanded", "false")
                toggle.press("Enter")
                self.page.get_by_role("link", name="用例与设计表", exact=True).click()
                expect(self.page.locator("#view h1")).to_have_text("测试用例")
                expect(toggle).to_be_focused()
                expect(toggle).to_have_attribute("aria-expanded", "false")
                expect(self.page.locator(".nav-location")).to_have_text("当前位置：用例与设计表")
                self.assertLessEqual(self.page.evaluate("document.documentElement.scrollWidth"), width)

    def test_bookmarks_keep_parameters_and_only_offer_effective_scope_controls(self):
        query = f"project={self.pid}&projects={self.pid}&range=custom&from=2025-01-01&to=2025-01-05"
        for route in ("project-materials", "diagnostics", "data"):
            with self.subTest(route=route):
                self.open(route + "?" + query)
                expect(self.page.locator("#scope").get_by_role("button", name="筛选项目", exact=True)).to_have_count(0)
                expect(self.page.locator("#scope").get_by_role("button", name="筛选时间范围", exact=True)).to_have_count(0)
                self.assertEqual(self.page.evaluate("location.hash"), "#/" + route + "?" + query)
                active = self.page.locator("#side nav a[aria-current='page']")
                if route in ("data", "project-materials"):
                    expect(active).to_have_attribute("data-page", route)
                else:
                    expect(active).to_have_count(0)
        self.open("schedules?" + query)
        expect(self.page.get_by_role("button", name="筛选项目", exact=True)).to_be_visible()
        expect(self.page.get_by_role("button", name="筛选时间范围", exact=True)).to_have_count(0)
        self.open('case-plans?' + query)
        expect(self.page.locator('#scope')).to_be_hidden()
        options = self.page.locator('.case-plan-options > summary')
        options.focus()
        options.press('Enter')
        expect(self.page.get_by_role('combobox', name='用例表项目', exact=True)).to_have_value(self.pid)
        expect(self.page.get_by_role('button', name='回放设置', exact=True)).to_be_visible()
        self.assertEqual(self.page.evaluate('location.hash'), '#/case-plans?' + query)
        self.open("cases?range=all")
        expect(self.page.get_by_role("button", name="功能导航", exact=True)).not_to_be_visible()
        expect(self.page.get_by_role("button", name="筛选时间范围", exact=True)).to_be_visible()
        links = self.page.get_by_role("navigation", name="主导航").get_by_role("link")
        self.assertEqual(links.evaluate_all("nodes => nodes.map(node => node.getAttribute('aria-label'))"), list(MENU))

    def test_scope_focus_and_date_draft_survive_external_revision(self):
        self.open("cases?range=all")
        project = self.page.get_by_role("button", name="筛选项目", exact=True)
        project.focus()
        change_project_and_wait_for_ui(self, self.pid)
        expect(project).to_be_focused()
        self.page.get_by_role("button", name="筛选时间范围", exact=True).click()
        start = self.page.get_by_label("开始日期", exact=True)
        start.fill("2025-01-07")
        start.focus()
        original = start.element_handle()
        change_project_and_wait_for_ui(self, self.pid)
        expect(start).to_have_value("2025-01-07")
        self.assertTrue(original.evaluate("node => node.isConnected && node === document.activeElement"))

    def test_historical_report_keeps_summary_focus_and_collapsed_evidence_in_real_iframe(self):
        projects.save_cases(self.pid, [builder.api_case("TC-READ", "读取失败证据", "GET", "/slow",
                                                       {"status": 200, "json_equals": {"/ok": False}})])
        historical = runner.create(self.pid, ["TC-READ"], headed=False)
        self.assertEqual(runner.execute(historical["id"])["status"], "Fail")
        destination = self.origin + "/?embed=1#/runs/" + historical["id"] + "?range=all"
        for embedded in (False, True):
            with self.subTest(embedded=embedded):
                if embedded:
                    # A real local host page embeds the dashboard without leaving its old poller alive.
                    self.page.goto(f"http://127.0.0.1:{self.target.server_port}/ui")
                    self.page.set_viewport_size({"width": 700, "height": 700})
                    self.page.set_content('<iframe name="host" style="width:390px;height:500px;border:0" src="' + destination + '"></iframe>')
                    reader = self.page.frame(name="host")
                else:
                    self.page.set_viewport_size({"width": 620, "height": 800})
                    self.page.goto(destination)
                    reader = self.page
                request = reader.locator('summary').filter(has_text="请求与响应详情")
                expect(request).to_be_visible()
                request.click()
                expect(request.locator('..')).not_to_have_attribute('open', '')
                request.press("Tab")
                expect(request).not_to_be_focused()
                self.page.keyboard.press("Shift+Tab")
                expect(request).to_be_focused()
                original = request.element_handle()
                position = reader.evaluate("scrollY")
                with self.page.expect_response(lambda response: response.url.split('?')[0] == self.origin + '/api/runs/' + historical['id']):
                    other = runner.create(self.pid, ["TC-SLOW"], headed=False)
                    self.assertEqual(runner.execute(other["id"])["status"], "Pass")
                expect(reader.locator('#view')).not_to_have_attribute('aria-busy', 'true')
                self.assertTrue(original.evaluate('node => node.isConnected && node === document.activeElement'))
                self.assertFalse(request.locator('..').evaluate('node => node.open'))
                self.assertEqual(reader.evaluate("scrollY"), position)
                self.evidence('historical-report-' + ('iframe390' if embedded else 'width620') + '.png')
                geometry = reader.evaluate("""() => ({width:innerWidth, document:document.documentElement.scrollWidth,
                    overflow:[...document.querySelectorAll('.result-body, .result-body *')].filter(node => {
                        const box = node.getBoundingClientRect(); return box.width && box.right > innerWidth;
                    }).map(node => ({tag:node.tagName, className:node.className, right:node.getBoundingClientRect().right}))})""")
                self.assertLessEqual(geometry['document'], geometry['width'], geometry)
                request.press("Enter")
                self.assertTrue(request.locator('..').evaluate('node => node.open'))


class CenterNavigationTests(DashboardWorkspace):
    role = "center"

    def test_center_navigation_works_before_status_and_keeps_equal_sections(self):
        def hold_status(route):
            self.addCleanup(route.abort)

        self.page.route("**/api/status", hold_status)
        self.open("dashboard?range=all")
        expect(self.page.get_by_role("heading", name="定时任务", exact=True)).to_be_visible()
        main = self.page.get_by_role("navigation", name="主导航")
        expect(main.get_by_role("link")).to_have_text(
            ["总览", "用例与设计表", "知识库", "执行与压测", "定时巡检", "同步与数据"]
        )
        expect(self.page.locator(".side-more")).to_have_count(0)
        main.get_by_role("link", name="用例与设计表", exact=True).click()
        sections = self.page.get_by_role("navigation", name="子页面")
        expect(sections.get_by_role("link", name="用例库", exact=True)).to_have_attribute("aria-current", "page")
        sections.get_by_role("link", name="设计表", exact=True).click()
        expect(self.page.locator("#view h1")).to_have_text("测试用例表")
        expect(main.get_by_role("link", name="用例与设计表", exact=True)).to_have_attribute("aria-current", "page")
        main.get_by_role("link", name="执行与压测", exact=True).click()
        expect(sections.get_by_role("link", name="功能回归记录", exact=True)).to_have_attribute("aria-current", "page")
        sections.get_by_role("link", name="接口压测记录", exact=True).click()
        expect(self.page.locator("#view h1")).to_have_text("压测记录")
        expect(sections.get_by_role("link", name="接口压测记录", exact=True)).to_have_attribute("aria-current", "page")
        expect(main.get_by_role("link", name="执行与压测", exact=True)).to_have_attribute("aria-current", "page")
