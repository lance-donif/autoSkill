"""Exercise nested case folders and local diagnostics against the running dashboard."""
import io
from pathlib import Path

import openpyxl
from dashboard_case_menu import pick_case_action
from dashboard_revision_fixture import change_project_and_wait_for_ui
from playwright.sync_api import expect
from test_load_dashboard import DashboardWorkspace

from autoskill import projects


class FeatureDashboardTests(DashboardWorkspace):
    def create_folder(self, name, parent=None):
        self.page.get_by_role("button", name="新建文件夹", exact=True).first.click()
        dialog = self.page.get_by_role("dialog", name="新建文件夹", exact=True)
        dialog.get_by_label("文件夹名称", exact=True).fill(name)
        if parent:
            dialog.get_by_label("上级文件夹", exact=True).select_option(parent)
        with self.page.expect_response(lambda response: response.request.method == "POST" and response.url.endswith("/folders")) as response:
            dialog.get_by_role("button", name="创建文件夹", exact=True).click()
        self.assertEqual(response.value.status, 200, response.value.text())
        expect(dialog).not_to_be_visible()
        tree = self.client.get(f"/api/projects/{self.pid}/folders").json()
        created = next(folder["id"] for folder in tree["folders"] if folder["name"] == name)
        expect(self.page.locator(f'button[data-folder-id="{created}"]')).to_be_attached()
        return created

    def test_nested_folders_move_and_recursive_excel_export_survive_reload(self):
        original = self.client.get(f"/api/projects/{self.pid}/cases/TC-CHECK").json()
        self.open("cases?range=all")
        parent = self.create_folder("订单测试")
        child = self.create_folder("接口回归", parent)
        pick_case_action(self.page, "TC-CHECK", "移动到文件夹")
        dialog = self.page.get_by_role("dialog", name="移动用例", exact=True)
        dialog.get_by_label(f"「{self.pid}」目标文件夹", exact=True).select_option(child)
        dialog.get_by_role("button", name="移动用例", exact=True).click()
        expect(dialog).not_to_be_visible()
        tree = self.client.get(f"/api/projects/{self.pid}/folders").json()
        self.assertEqual(tree["assignments"]["TC-CHECK"], child)
        self.assertEqual(next(folder["parent_id"] for folder in tree["folders"] if folder["id"] == child), parent)
        pick_case_action(self.page, "TC-SLOW", "移动到文件夹")
        dialog.get_by_label(f"「{self.pid}」目标文件夹", exact=True).select_option(label="不放入文件夹")
        dialog.get_by_role("button", name="移动用例", exact=True).click()
        expect(dialog).not_to_be_visible()
        self.page.set_viewport_size({"width": 390, "height": 844})
        self.page.reload()
        folders = self.page.get_by_role("navigation", name="页面压测验收文件夹")
        expect(folders.get_by_text("根目录", exact=True)).to_have_count(0)
        expect(self.page.get_by_role("row").filter(has_text="TC-SLOW")).to_be_visible()
        child_button = folders.get_by_role("button", name="接口回归，1 条用例", exact=True)
        expect(child_button).to_be_hidden()
        expand = folders.get_by_role("button", name="展开订单测试", exact=True)
        expand.focus()
        expand.press("Enter")
        expect(child_button).to_be_visible()
        collapse_all = folders.get_by_role("button", name="收起全部用例", exact=True)
        collapse_all.press("Space")
        expect(child_button).to_be_hidden()
        folders.get_by_role("button", name="展开全部用例", exact=True).press("Space")
        expect(child_button).to_be_visible()
        search = self.page.get_by_role("searchbox", name="搜索用例")
        expect(self.page.get_by_role("columnheader", name="菜单名", exact=True)).to_have_count(0)
        search.fill("订单测试/接口回归")
        row = self.page.get_by_role("row").filter(has_text="TC-CHECK")
        case_cell = row.get_by_role("cell").filter(has_text="TC-CHECK")
        expect(case_cell).to_be_visible()
        expect(case_cell).not_to_contain_text("订单测试")
        expect(case_cell).not_to_contain_text("接口回归")
        expect(self.page.get_by_role("checkbox", name="选择 TC-SLOW", exact=True)).to_have_count(0)
        title = row.get_by_role("button", name="接口会话校验", exact=True)
        scroll_y = title.evaluate("node => { node.scrollIntoView({block: 'nearest', inline: 'nearest'}); return window.scrollY; }")
        title.click()
        details = self.page.get_by_role("dialog", name="接口会话校验", exact=True)
        expect(details.get_by_role("heading", name="请求", exact=True)).to_be_visible()
        expect(details).not_to_contain_text("所在目录")
        expect(details.locator(".state-details")).to_have_count(0)
        expect(details.locator(".drawer-foot button")).to_have_text(["关闭", "运行这条用例"])
        expect(details.get_by_role("button", name="运行这条用例", exact=True)).to_be_enabled()
        original_title = title.element_handle()
        change_project_and_wait_for_ui(self, self.pid)
        self.assertTrue(original_title.evaluate("node => node.isConnected"))
        details.get_by_role("button", name="关闭", exact=True).last.click()
        self.assertTrue(original_title.evaluate("node => node === document.activeElement"))
        self.assertEqual(self.page.evaluate("window.scrollY"), scroll_y)
        expect(search).to_have_value("订单测试/接口回归")
        search.fill("")
        self.page.get_by_role("button", name="接口回归，1 条用例", exact=True).click()
        expect(self.page.get_by_text("接口会话校验", exact=True)).to_be_visible()
        expect(self.page.get_by_text("可取消慢请求", exact=True)).not_to_be_visible()
        self.evidence("nested-folders.png")
        self.assertEqual(self.client.get(f"/api/projects/{self.pid}/cases/TC-CHECK").json(), original)
        self.page.get_by_role("button", name="订单测试，0 条用例", exact=True).click()
        with self.page.expect_download() as downloaded:
            self.page.get_by_role("link", name="导出文件夹 Excel", exact=True).click()
        workbook = openpyxl.load_workbook(io.BytesIO(Path(downloaded.value.path()).read_bytes()))
        self.addCleanup(workbook.close)
        mapped = list(workbook["编号映射"].values)
        self.assertEqual({row[1] for row in mapped[1:]}, {"TC-CHECK"})
        self.page.get_by_role("button", name="项目更多操作", exact=True).click()
        with self.page.expect_download() as downloaded_all:
            self.page.get_by_role("menuitem", name="导出测试用例", exact=True).click()
        all_book = openpyxl.load_workbook(io.BytesIO(Path(downloaded_all.value.path()).read_bytes()))
        self.addCleanup(all_book.close)
        all_mapped = list(all_book["编号映射"].values)
        self.assertEqual({row[1] for row in all_mapped[1:]}, {"TC-BEGIN", "TC-CHECK", "TC-SLOW", "TC-CHANGING", "TC-UI"})

    def test_diagnostics_run_real_checks_and_show_missing_runtime_honestly(self):
        self.open("diagnostics")
        self.page.get_by_role("button", name="检查运行环境", exact=True).click()
        expect(self.page.get_by_role("table", name="Python 依赖状态", exact=True)).to_be_visible(timeout=15000)
        expect(self.page.get_by_role("table", name="Python 依赖状态", exact=True)).to_contain_text("playwright")
        self.page.get_by_label("选择执行器", exact=True).select_option("ai-eval")
        self.page.get_by_role("button", name="检查执行器", exact=True).click()
        table = self.page.get_by_role("table", name="执行器检查结果", exact=True)
        expect(table).to_contain_text("ai-eval", timeout=15000)
        expect(table).to_contain_text("可用")
        self.page.get_by_role("button", name="校验离线包文件", exact=True).click()
        expect(self.page.get_by_role("alert").filter(has_text="运行时清单")).to_be_visible(timeout=15000)
        expect(self.page.get_by_role("button", name="校验离线包文件", exact=True)).to_be_enabled()
        self.evidence("diagnostics.png")

    def test_knowledge_documents_search_edit_and_upload_use_real_files(self):
        self.open("project-materials?project=" + self.pid)
        self.page.get_by_role("button", name="新建文档", exact=True).click()
        reader = self.page.get_by_role("region", name="知识文件")
        reader.get_by_label("文件名", exact=True).fill("订单/退款规则.md")
        reader.get_by_label("内容", exact=True).fill("退款按原支付渠道退回。")
        reader.get_by_role("button", name="保存", exact=True).click()
        expect(reader.get_by_label("内容", exact=True)).not_to_be_visible()
        knowledge = projects.path(self.pid) / "knowledge/订单/退款规则.md"
        self.assertEqual(knowledge.read_text(), "退款按原支付渠道退回。")
        tree = self.page.get_by_role("navigation", name="知识目录")
        entry = tree.get_by_role("button", name="退款规则.md", exact=True)
        expect(entry).to_be_visible()
        with self.page.expect_response(lambda response: "/knowledge-search?" in response.url) as search:
            self.page.get_by_role("searchbox", name="搜索知识", exact=True).fill("原支付渠道")
        self.assertEqual(search.value.status, 200, search.value.text())
        self.assertEqual([item["path"] for item in search.value.json()["matches"]], ["订单/退款规则.md"])
        expect(tree.get_by_role("button", name="index.md", exact=True)).to_have_count(0)
        entry.click()
        reader.get_by_role("button", name="编辑", exact=True).click()
        expect(reader.get_by_label("内容", exact=True)).to_have_value("退款按原支付渠道退回。")
        reader.get_by_label("内容", exact=True).fill("退款按原支付渠道退回，保留订单号。")
        reader.get_by_role("button", name="保存", exact=True).click()
        expect(reader.get_by_label("内容", exact=True)).not_to_be_visible()
        self.assertEqual(knowledge.read_text(), "退款按原支付渠道退回，保留订单号。")
        self.page.get_by_role("button", name="上传资料", exact=True).click()
        payload = b"\x00raw-file\xff"
        with self.page.expect_response(lambda result: "/knowledge/raw?" in result.url) as uploaded:
            self.page.get_by_label("资料文件", exact=True).set_input_files(
                {"name": "attachment.bin", "mimeType": "application/octet-stream", "buffer": payload})
        self.assertEqual(uploaded.value.status, 200, uploaded.value.text())
        self.assertEqual((projects.path(self.pid) / "knowledge/raw/attachment.bin").read_bytes(), payload)
        expect(reader.get_by_role("heading", name="raw/attachment.bin", exact=True)).to_be_visible()
        with self.page.expect_download() as received:
            reader.get_by_role("link", name="下载", exact=True).click()
        self.assertEqual(Path(received.value.path()).read_bytes(), payload)
        self.evidence("project-materials.png")
