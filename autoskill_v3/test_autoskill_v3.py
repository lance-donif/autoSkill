"""Automated unit and integration tests for autoSkill v3."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from autoskill_v3.core import (
    StateDB,
    case,
    export_bundle,
    import_bundle,
    init_project_files,
    lint_case_file,
    lint_spec_depth,
    load_project_config,
    write_spec_and_excel,
)


class AutoSkillV3Tests(unittest.TestCase):
    def test_crud_depth_linter_blocks_shallow_spec(self):
        shallow = {"module": "orders", "type": "crud", "cases": [{"id": "TC-001", "title": "创建订单"}]}
        warnings = lint_spec_depth(shallow)
        self.assertTrue(warnings and "missing scenarios" in warnings[0])

    def test_ast_case_linter_catches_hardcoded_url_and_missing_meta(self):
        with tempfile.TemporaryDirectory() as td:
            bad = Path(td) / "tc_bad.py"
            bad.write_text('def test_bad(ctx):\n    ctx.page.goto("https://example.com/a")\n    assert True\n', encoding="utf-8")
            errs = lint_case_file(bad)
            joined = "\n".join(errs)
            self.assertIn("hardcoded URL", joined)
            self.assertIn("trivial 'assert True'", joined)
            self.assertIn("missing metadata", joined)

    def test_ast_case_linter_accepts_typed_decorator(self):
        with tempfile.TemporaryDirectory() as td:
            good = Path(td) / "tc_good.py"
            good.write_text(
                'from autoskill_v3.core import case\n'
                '@case("TC-001", "orders", "P0", "Create order", "Order created")\n'
                'def test_tc_001(ctx):\n'
                '    ctx.page.goto(ctx.ui_url("/orders"))\n'
                '    assert ctx.page.title() != ""\n',
                encoding="utf-8",
            )
            self.assertEqual(lint_case_file(good), [])

    def test_case_decorator_validates_priority(self):
        with self.assertRaises(ValueError):
            case("TC-1", "m", "P9", "t", "e")

    def test_init_spec_db_and_sync_roundtrip(self):
        with tempfile.TemporaryDirectory() as td:
            pdir = Path(td) / "proj"
            init_project_files(pdir, "demo", "https://ui.example.com", "https://api.example.com")
            (pdir / ".env.local").write_text("ADMIN_PASS=s3cr3t\n", encoding="utf-8")
            cfg = load_project_config(pdir)
            self.assertEqual(cfg.secrets["ADMIN_PASS"], "s3cr3t")

            spec_res = write_spec_and_excel(pdir, "demo", {
                "module": "auth", "type": "general",
                "cases": [{"id": "TC-001", "title": "Login", "steps": "Open", "expected": "OK"}],
            })
            self.assertTrue(spec_res["ok"])
            self.assertTrue(Path(spec_res["excel_path"]).exists())

            db = StateDB(pdir / ".autoskill" / "state.db")
            db.record_run(
                run_id="run-1", project_id="demo", env_name="default",
                started_at="2026-12-04T00:00:00Z", finished_at="2026-12-04T00:00:01Z",
                duration_ms=1000,
                results=[{"case_id": "TC-001", "title": "Login", "module": "auth", "priority": "P0", "status": "pass", "duration_ms": 100, "message": "OK"}],
            )
            ov = db.get_overview("demo", "default")
            self.assertEqual(ov["summary"]["pass_count"], 1)
            db.close()

            bundle = Path(td) / "out.zip"
            exp = export_bundle(pdir, bundle)
            self.assertTrue(exp["ok"])

            pdir2 = Path(td) / "proj2"
            imp = import_bundle(pdir2, bundle)
            self.assertTrue(imp["ok"])
            self.assertFalse((pdir2 / ".env.local").exists())


if __name__ == "__main__":
    unittest.main()
