"""Project memory starter files (flows.md), FTS5 search and one-shot resolve_context."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "skills/autoskill/app"
sys.path.insert(0, str(APP))

from autoskill import context_service, knowledge, projects


class ProjectMemoryContextTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.environment = patch.dict(
            os.environ,
            {
                "AUTOSKILL_WORKSPACE": str(self.root / "workspace"),
                "AUTOSKILL_BRIDGE": "off",
                "AUTOSKILL_CASE_SKILL": str(self.root / "sheet"),
                "AUTOSKILL_INPUT_MAP": "",
                "AUTOSKILL_CALLER_CWD": "",
                "AUTOSKILL_RUNTIME_CONTEXT": "",
            },
        )
        self.environment.start()
        self.addCleanup(self.environment.stop)

    def test_flows_starter_created_and_searchable_via_fts5(self):
        project = projects.create("电商主站", "https://happycoding.xyz", project_id="shop")
        folder = projects.path(project["id"]) / "knowledge"
        flows_file = folder / "flows.md"
        index_file = folder / "index.md"
        self.assertTrue(flows_file.is_file())
        self.assertEqual(flows_file.read_text(encoding="utf-8"), knowledge.STARTER_FILES["flows.md"])
        self.assertIn("- [业务流与上下游依赖](flows.md)", index_file.read_text(encoding="utf-8"))

        flows_rev = context_service.read_knowledge(project["id"], "knowledge/flows.md", length=1)["content_revision"]
        knowledge.write(
            project["id"],
            "flows.md",
            "# 业务流与上下游依赖\n\n"
            "- 模块入口与核心页面：/orders -> /checkout\n"
            "- 上游造数 -> 下游消费链与前置用例（TC-*）：TC-API-001 造订单 -> TC-UI-002 财务核销\n"
            "- 跨项目依赖与环境/账号约定：依赖风控中心放行\n",
            expected_hash=flows_rev,
        )
        matches = knowledge.search(project["id"], "财务核销")["matches"]
        self.assertEqual([item["path"] for item in matches], ["flows.md"])
        self.assertIn("TC-UI-002", matches[0]["excerpt"])

    def test_resolve_context_matches_by_id_url_env_name_and_lists_unmatched(self):
        shop = projects.create("Happy Coding", "https://happycoding.xyz", project_id="happy-coding")
        projects.update(
            shop["id"],
            environments=[
                {"id": "staging", "name": "预发", "base_url": "https://staging.happycoding.xyz", "is_default": False},
            ],
        )
        admin = projects.create("运营后台", "https://admin.example.com/dashboard", project_id="ops-admin")

        by_id = context_service.resolve_context("happy-coding")
        self.assertTrue(by_id["matched"])
        self.assertEqual(by_id["matched_by"], "id")
        self.assertEqual(by_id["project"]["id"], shop["id"])

        by_subpath = context_service.resolve_context("https://happycoding.xyz/pricing?plan=pro")
        self.assertTrue(by_subpath["matched"])
        self.assertEqual(by_subpath["matched_by"], "url")
        self.assertEqual(by_subpath["project"]["id"], shop["id"])

        by_www = context_service.resolve_context("https://www.happycoding.xyz/docs")
        self.assertTrue(by_www["matched"])
        self.assertEqual(by_www["matched_by"], "url")
        self.assertEqual(by_www["project"]["id"], shop["id"])

        by_env = context_service.resolve_context("https://staging.happycoding.xyz/orders/123")
        self.assertTrue(by_env["matched"])
        self.assertEqual(by_env["matched_by"], "url")
        self.assertEqual(by_env["project"]["id"], shop["id"])

        by_name = context_service.resolve_context("happy coding")
        self.assertTrue(by_name["matched"])
        self.assertEqual(by_name["matched_by"], "name")
        self.assertEqual(by_name["project"]["id"], shop["id"])

        unmatched = context_service.resolve_context("https://unknown.invalid/login")
        self.assertFalse(unmatched["matched"])
        self.assertEqual(unmatched["query"], "https://unknown.invalid/login")
        self.assertEqual({item["id"] for item in unmatched["projects"]}, {shop["id"], admin["id"]})
        for item in unmatched["projects"]:
            self.assertEqual(set(item), {"id", "name", "base_url", "start_url"})
        self.assertTrue(unmatched["next_steps"])
        self.assertIn("autoskill project create", unmatched["next_steps"][0])

        with self.assertRaisesRegex(ValueError, "项目 missing 不存在"):
            context_service.resolve_context("missing")

    def test_context_skips_empty_starters_orders_by_priority_and_previews_1500_chars(self):
        project = projects.create("记忆测试", "https://memory.example.com", project_id="mem-proj")
        pid = project["id"]
        folder = projects.path(pid) / "knowledge"
        (folder / "empty-stub.md").write_text("# 仅标题占位\n\n", encoding="utf-8")

        initial = context_service.context(pid)
        self.assertEqual(initial["knowledge"], [])

        long_flows = "# 业务流与上下游依赖\n\n" + ("上游创建工单后进入审批流。" * 150)
        quirks_text = "# 系统坑点\n\n保存按钮需要等待异步校验完成。" + ("细节记录。" * 120)
        routes_text = "# 页面路径\n\n/orders 订单列表\n"
        extra_text = "# 补充规则\n\n仅工作日可提交。\n"

        knowledge.write(pid, "zeta.md", extra_text)
        for name, text in (("quirks.md", quirks_text), ("routes.md", routes_text), ("flows.md", long_flows)):
            rev = context_service.read_knowledge(pid, f"knowledge/{name}", length=1)["content_revision"]
            knowledge.write(pid, name, text, expected_hash=rev)

        loaded = context_service.context(pid)
        files = [item["file"] for item in loaded["knowledge"]]
        self.assertEqual(
            files,
            ["knowledge/flows.md", "knowledge/routes.md", "knowledge/quirks.md", "knowledge/zeta.md"],
        )

        flows_entry = loaded["knowledge"][0]
        self.assertTrue(flows_entry["content_loaded"])
        self.assertEqual(len(flows_entry["content"]), 1500)
        self.assertTrue(flows_entry["truncated"])

        quirks_entry = loaded["knowledge"][2]
        self.assertGreater(len(quirks_entry["content"]), 400)
        self.assertEqual(quirks_entry["content"], quirks_text)
        self.assertFalse(quirks_entry["truncated"])


if __name__ == "__main__":
    unittest.main()
