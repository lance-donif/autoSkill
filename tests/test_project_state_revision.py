"""Project reads refresh real file changes without creating state-revision feedback."""
import json
import os
import sys
import tempfile
import time
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skills/autoskill/app"))

from fastapi.testclient import TestClient

from autoskill import builder, db, projects, share
from autoskill.server.app import create_app


class ProjectStateRevisionTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        environment = patch.dict(os.environ, {"AUTOSKILL_WORKSPACE": temporary.name, "AUTOSKILL_HEADED": "0", "AUTOSKILL_BRIDGE": "off"})
        environment.start()
        self.addCleanup(environment.stop)
        self.pid = projects.create("项目状态", "http://project-state.example", project_id="project-state")["id"]
        case = builder.api_case("TC-API-001", "原始用例", "GET", "/business", {"status": 200, "json_equals": {"/accepted": True}})
        projects.save_cases(self.pid, [case])
        self.client = TestClient(create_app(start_worker=False), base_url="http://127.0.0.1:8787")
        self.addCleanup(self.client.close)

    def revision(self):
        return self.client.get("/api/state-revision").json()["revision"]

    def facts(self):
        return {"projects": db.rows("SELECT rowid,* FROM projects ORDER BY id"),
                "cases": db.rows("SELECT rowid,* FROM cases ORDER BY project_id,case_id")}

    def assert_stable_reads(self):
        before, revision = self.facts(), self.revision()
        for _ in range(4):
            time.sleep(0.003)
            response = self.client.get("/api/projects")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(self.facts(), before)
            self.assertEqual(self.revision(), revision)

    def test_repeated_project_gets_preserve_facts_revision_and_case_row_identity(self):
        self.assert_stable_reads()
        original = self.revision()
        projects.update(self.pid, name="真实变更")
        self.assertNotEqual(self.revision(), original)
        self.assertEqual(db.one("SELECT name FROM projects WHERE id=?", (self.pid,))["name"], "真实变更")
        self.assert_stable_reads()

    def test_project_documents_keep_the_same_settings_after_editing_an_export(self):
        projects.set_auth(self.pid, {"api_case": "TC-API-001"})
        projects.update(self.pid, name="保存的项目名称", base_url="http://stored-settings.example", timeout_seconds=27)
        committed = self.revision()
        folder = projects.path(self.pid)
        config = projects.config(self.pid)
        (folder / "project.json").write_text('{"name":"旧副本"}', encoding="utf-8")
        (folder / "qa-config.json").write_text('{"base_url":"http://stale-export.example"}', encoding="utf-8")
        (folder / "auth.json").write_text("{}", encoding="utf-8")
        self.assertEqual(projects.get(self.pid)["name"], "保存的项目名称")
        self.assertEqual(projects.config(self.pid), config)
        self.assertEqual(projects.auth(self.pid), {"api_case": "TC-API-001"})
        self.assertEqual(self.revision(), committed)
        with tempfile.TemporaryDirectory() as temporary:
            packed = share.pack([self.pid], str(Path(temporary) / "project.zip"))
            with zipfile.ZipFile(packed["file"]) as archive:
                self.assertEqual(json.loads(archive.read(f"projects/{self.pid}/qa-config.json")), config)
                self.assertEqual(json.loads(archive.read(f"projects/{self.pid}/auth.json")), projects.auth(self.pid))

    def test_project_setting_update_rolls_back_metadata_config_and_index_together(self):
        before = self.facts()
        saved = projects.get(self.pid)
        with (patch("autoskill.projects._write_document_exports", side_effect=OSError("fixture export error")),
              self.assertRaisesRegex(OSError, "fixture export error")):
            projects.update(self.pid, name="未完成的项目名称", base_url="http://rollback-settings.example")
        self.assertEqual(self.facts(), before)
        self.assertEqual(projects.get(self.pid), saved)

    def test_external_assertion_edit_changes_public_revision_without_rewriting_index_facts(self):
        before, revision = self.facts(), self.revision()
        stored_revision = db.one("SELECT revision FROM state_revision WHERE id=1")["revision"]
        for file in (projects.path(self.pid) / "testcases").glob("*.json"):
            value = json.loads(file.read_text())
            definitions = value if isinstance(value, list) else [value]
            case = next((item for item in definitions if item.get("id") == "TC-API-001"), None)
            if case:
                case["assertions"]["json_equals"]["/accepted"] = False
                file.write_text(json.dumps(value, ensure_ascii=False))
                break
        else:
            self.fail("The fixture case must have an authoritative file to edit")
        self.assertEqual(self.client.get("/api/projects").status_code, 200)
        self.assertEqual(self.facts(), before)
        self.assertEqual(db.one("SELECT revision FROM state_revision WHERE id=1")["revision"], stored_revision)
        self.assertNotEqual(self.revision(), revision)
        self.assertFalse(projects.case(self.pid, "TC-API-001")["assertions"]["json_equals"]["/accepted"])
        self.assert_stable_reads()

    def test_reindex_keeps_archive_time_and_detects_actual_case_edits_and_removal(self):
        first = self.revision()
        case = projects.case(self.pid, "TC-API-001")
        case["title"] = "新用例标题"
        projects.save_cases(self.pid, [case])
        self.assertNotEqual(self.revision(), first)
        self.assertEqual(db.one("SELECT title FROM cases WHERE project_id=?", (self.pid,))["title"], "新用例标题")
        self.assert_stable_reads()
        case = projects.case(self.pid, "TC-API-001")
        case["lifecycle"] = "archived"
        projects.save_cases(self.pid, [case])
        archived = db.one("SELECT * FROM cases WHERE project_id=?", (self.pid,))
        self.assertEqual(archived["lifecycle"], "archived")
        self.assertIsNotNone(archived["archived_at"])
        self.assert_stable_reads()
        revision = self.revision()
        files = (projects.path(self.pid) / "testcases").glob("*.json")
        for file in files:
            value = json.loads(file.read_text())
            definitions = value if isinstance(value, list) else [value]
            if any(item.get("id") == "TC-API-001" for item in definitions):
                remaining = [item for item in definitions if item.get("id") != "TC-API-001"]
                file.write_text(json.dumps(remaining))
                break
        else:
            self.fail("The fixture case must have an authoritative file to remove")
        self.assertEqual(self.client.get("/api/projects").status_code, 200)
        self.assertNotEqual(self.revision(), revision)
        self.assertEqual(db.rows("SELECT * FROM cases WHERE project_id=?", (self.pid,)), [])
        self.assert_stable_reads()
