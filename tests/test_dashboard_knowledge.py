"""Use Chromium and the actual dashboard to edit and search project Markdown."""
from dashboard_revision_fixture import change_project_and_wait_for_ui
from playwright.sync_api import expect
from test_load_dashboard import DashboardWorkspace

from autoskill import projects


class DashboardKnowledgeTests(DashboardWorkspace):
    def setUp(self):
        super().setUp()
        self.knowledge = projects.path(self.pid) / "knowledge"
        self.knowledge.mkdir(exist_ok=True)
        (self.knowledge / "index.md").write_text(
            "# 项目索引\n\n- [巡检路径](routes.md)\n\n<img src=\"https://example.invalid/forbidden.png\">\n",
            encoding="utf-8",
        )
        (self.knowledge / "routes.md").write_text("# 巡检路径\n\n业务监控页面点击订单。\n", encoding="utf-8")
        (self.knowledge / "test-data-rules.md").write_text("# test-data-rules\n\n仅存环境变量名称。\n", encoding="utf-8")
        (self.knowledge / "raw").mkdir(exist_ok=True)
        (self.knowledge / "raw" / "接口.txt").write_text("原始接口资料", encoding="utf-8")

    def open_knowledge(self):
        self.open("project-materials")
        expect(self.page.locator("#view h1")).to_have_text("知识库")
        return self.page.get_by_role("navigation", name="知识目录"), self.page.get_by_role("region", name="知识文件")

    def test_tree_links_instant_search_and_raw_read_only(self):
        tree, reader = self.open_knowledge()
        expect(reader.get_by_role("heading", name="项目索引", exact=True)).to_be_visible()
        expect(reader.locator("img")).to_have_count(0)
        reader.get_by_role("link", name="巡检路径", exact=True).click()
        expect(reader.get_by_role("heading", name="巡检路径", exact=True)).to_be_visible()
        expect(tree.get_by_role("button", name="巡检路径", exact=True)).to_have_attribute("aria-current", "true")

        search = self.page.get_by_role("searchbox", name="搜索知识")
        search.fill("业务监控页面")
        expect(tree.get_by_role("button", name="巡检路径", exact=True)).to_be_visible()
        expect(tree.get_by_role("button", name="项目索引", exact=True)).to_have_count(0)
        expect(search).to_be_focused()
        search.fill("")
        tree.get_by_role("button", name="测试数据规则", exact=True).click()
        expect(reader.get_by_role("heading", name="测试数据规则", exact=True)).to_be_visible()
        expect(reader.locator(".knowledge-preview")).not_to_contain_text("test-data-rules")
        expect(reader.locator(".knowledge-preview")).to_contain_text("仅存环境变量名称。")
        tree.get_by_text("原始资料", exact=True).click()
        tree.get_by_role("button", name="接口.txt", exact=True).click()
        expect(reader).to_contain_text("原始接口资料")
        expect(reader.get_by_role("button", name="编辑", exact=True)).to_have_count(0)
        expect(reader.get_by_role("link", name="下载", exact=True)).to_be_visible()

    def test_cas_conflict_keeps_draft_and_focus_then_reloads_actual_file(self):
        tree, reader = self.open_knowledge()
        target = tree.get_by_role("button", name="巡检路径", exact=True)
        target.click()
        reader.get_by_role("button", name="编辑", exact=True).click()
        text = reader.get_by_role("textbox", name="内容", exact=True)
        text.fill("# 我的巡检草稿")
        text.focus()
        handle = text.element_handle()
        path = self.knowledge / "routes.md"
        path.write_text("# 同事刚保存的版本", encoding="utf-8")
        change_project_and_wait_for_ui(self, self.pid)
        self.assertTrue(handle.evaluate("input => input === document.activeElement && input.isConnected"))
        expect(text).to_have_value("# 我的巡检草稿")

        reader.get_by_role("button", name="保存", exact=True).click()
        expect(reader.get_by_role("alert")).to_contain_text("知识文件已变化")
        expect(text).to_have_value("# 我的巡检草稿")
        self.assertEqual(path.read_text(encoding="utf-8"), "# 同事刚保存的版本")

        self.page.once("dialog", lambda dialog: dialog.accept())
        reader.get_by_role("button", name="取消", exact=True).click()
        target.click()
        expect(reader.get_by_role("heading", name="同事刚保存的版本", exact=True)).to_be_visible()
        reader.get_by_role("button", name="编辑", exact=True).click()
        text.fill("# 合并后的巡检路径")
        reader.get_by_role("button", name="保存", exact=True).click()
        expect(reader.get_by_role("heading", name="合并后的巡检路径", exact=True)).to_be_visible()
        self.assertEqual(path.read_text(encoding="utf-8"), "# 合并后的巡检路径")

        inventory = self.client.get(f"/api/project-materials/{self.pid}").json()
        revision = next(item["sha256"] for item in inventory["items"] if item["name"] == "routes.md")
        blocked = self.client.put(f"/api/project-materials/{self.pid}/knowledge",
                                  params={"expected_workspace": inventory["workspace_identity"] + ":stale"},
                                  json={"file": "routes.md", "content": "不应写入", "expected_hash": revision})
        self.assertEqual(blocked.json()["code"], "data_changed")
        self.assertEqual(path.read_text(encoding="utf-8"), "# 合并后的巡检路径")
