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

from starlette.testclient import TestClient

from autoskill import builder, db, execution_inputs, projects, share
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

    def test_case_export_edits_are_ignored_and_committed_assertions_change_public_revision(self):
        before, revision = self.facts(), self.revision()
        stored_revision = db.one("SELECT revision FROM state_revision WHERE id=1")["revision"]
        file = projects.path(self.pid) / "testcases/api-cases.json"
        value = json.loads(file.read_text(encoding="utf-8"))
        case = value[0]
        expected = {case["id"]: execution_inputs.content_hash(case)}
        case["assertions"]["json_equals"]["/accepted"] = False
        file.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
        self.assertEqual(self.client.get("/api/projects").status_code, 200)
        self.assertEqual(self.facts(), before)
        self.assertEqual(db.one("SELECT revision FROM state_revision WHERE id=1")["revision"], stored_revision)
        self.assertEqual(self.revision(), revision)
        self.assertTrue(projects.case(self.pid, "TC-API-001")["assertions"]["json_equals"]["/accepted"])
        with tempfile.TemporaryDirectory() as temporary:
            packed = share.pack([self.pid], str(Path(temporary) / "cases.zip"))
            with zipfile.ZipFile(packed["file"]) as archive:
                restored = json.loads(archive.read(f"projects/{self.pid}/testcases/api-cases.json"))
                self.assertTrue(restored[0]["assertions"]["json_equals"]["/accepted"])
        projects.save_cases(self.pid, [case], expected_hashes=expected)
        self.assertEqual(self.facts(), before)
        self.assertNotEqual(self.revision(), revision)
        self.assertFalse(projects.case(self.pid, "TC-API-001")["assertions"]["json_equals"]["/accepted"])
        self.assert_stable_reads()

    def test_cases_keep_archive_time_and_remove_definitions_and_index_together(self):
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
        self.assertFalse(projects.delete_case(self.pid, "TC-API-001")["already_deleted"])
        self.assertEqual(self.client.get("/api/projects").status_code, 200)
        self.assertNotEqual(self.revision(), revision)
        self.assertEqual(db.rows("SELECT * FROM cases WHERE project_id=?", (self.pid,)), [])
        self.assertEqual(projects.cases(self.pid, active_only=False), [])
        self.assertEqual(projects.next_case_id(self.pid, "api"), "TC-API-002")
        self.assert_stable_reads()
