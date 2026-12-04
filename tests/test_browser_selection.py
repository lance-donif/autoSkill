"""Linux setup detects a working browser without overriding the user's browser preference."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skills/autoskill/app"))
from autoskill import cli, paths, platforms
from autoskill.replay.playwright_driver import PlaywrightDriver


@unittest.skipUnless(sys.platform == "linux", "Linux setup selection")
class BrowserSelectionTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.vendor = self.root / "vendor"
        self.bundled = self.binary("vendor/chrome/chrome-linux64/chrome")
        self.driver = self.binary("vendor/chromedriver/chromedriver-linux64/chromedriver")
        self.system = self.binary("system/chrome")
        for context in (patch.dict(os.environ, {"AUTOSKILL_WORKSPACE": str(self.root / "workspace")}, clear=True),
                        patch.object(paths, "VENDOR", self.vendor), patch.object(paths, "runtime_target", return_value="linux-x64"),
                        patch.object(paths, "system_chrome", return_value=self.system),
                        patch.object(platforms, "runtime_problems", return_value=[]),
                        patch.object(platforms, "binary_status", side_effect=lambda path: {"ok": True, "path": path})):
            self.enterContext(context)

    def binary(self, name):
        file = self.root / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text("fixture: never executed", encoding="utf-8")
        file.chmod(0o755)
        return str(file)

    def test_default_setup_prefers_bundled_and_keeps_explicit_system_choice(self):
        self.assertTrue(platforms.configure()["ok"])
        self.assertEqual(paths.chrome(), self.bundled)
        paths.save_settings(browser="system")
        self.assertEqual(paths.chrome(), self.system)
        self.assertEqual(paths.chrome(bundled=True), self.bundled)

    def test_detected_browser_is_still_the_fallback_when_system_chrome_is_missing(self):
        self.assertTrue(platforms.configure()["ok"])
        paths.save_settings(browser="system")
        with patch.object(paths, "system_chrome", return_value=None):
            self.assertEqual(paths.chrome(), self.bundled)

    def test_new_workspaces_default_to_the_packaged_browser(self):
        self.assertEqual(paths.browser_info()["mode"], "bundled")
        self.assertEqual(paths.chrome(), self.bundled)

    def test_disabling_system_chrome_uses_package_after_paths_change(self):
        settings = paths.runtime_settings_file()
        settings.parent.mkdir(parents=True)
        settings.write_text(json.dumps({"chrome": str(self.root / "old-install/chrome.exe"),
                                        "browser_selection": "detected"}), encoding="utf-8")
        paths.save_settings(browser="bundled")
        self.assertEqual(paths.chrome(), self.bundled)
        self.assertEqual(paths.browser_info()["using"], self.bundled)
        self.assertTrue(platforms.configure()["ok"])
        paths.save_settings(browser="system")
        self.assertEqual(paths.chrome(), self.system)

    def test_missing_packaged_chrome_is_reported_without_launching_playwright_cache(self):
        paths.save_settings(browser="bundled")
        with (patch.dict(os.environ, {"PLAYWRIGHT_BROWSERS_PATH": str(self.root / "empty-playwright-cache")}),
              self.assertRaisesRegex(ValueError, "找不到随包浏览器.*doctor --launch")):
            PlaywrightDriver({"_execution_runtime": {"browser": None, "fallback_browser": None}}, headless=True)

    def test_doctor_checks_the_selected_browser_when_playwright_prefers_system_chrome(self):
        self.assertTrue(platforms.configure()["ok"])
        paths.save_settings(browser="system")
        with (patch("importlib.util.find_spec", return_value=True),
              patch.object(paths, "agent_browser", return_value="agent-browser"),
              patch.object(platforms, "binary_status", return_value={"ok": True}) as probe,
              patch.object(cli, "launch_check", return_value={"playwright": "ok"})):
            report = cli.doctor(launch=True)
        self.assertEqual(report["chrome"], self.system)
        self.assertEqual([call.args for call in probe.call_args_list], [(self.system,), ("agent-browser",)])
        self.assertTrue(report["modules"]["starlette"])
        self.assertNotIn("fastapi", report["modules"])
        self.assertTrue(report["ok"], report)

    def test_explicit_setup_choice_survives_system_mode_and_repeated_setup(self):
        self.assertTrue(platforms.configure(self.bundled)["ok"])
        paths.save_settings(browser="system")
        self.assertEqual(paths.chrome(), self.bundled)
        self.assertTrue(platforms.configure()["ok"])
        self.assertEqual(paths.chrome(), self.bundled)
        with patch.dict(os.environ, {"AUTOSKILL_CHROMIUM": self.system}):
            self.assertEqual(paths.chrome(), self.system)

    def test_legacy_default_setup_no_longer_masks_system_chrome(self):
        settings = {"chrome": "chrome/chrome-linux64/chrome", "chromedriver": self.driver}
        (self.vendor / "runtime-settings.json").write_text(json.dumps(settings), encoding="utf-8")
        paths.save_settings(browser="system")
        self.assertEqual(paths.chrome(), self.system)
        self.assertEqual(paths.chrome(bundled=True), self.bundled)

    def test_legacy_external_configuration_remains_an_explicit_override(self):
        custom = self.binary("custom/chromium")
        settings = {"chrome": custom, "chromedriver": self.driver}
        (self.vendor / "runtime-settings.json").write_text(json.dumps(settings), encoding="utf-8")
        self.assertEqual(paths.chrome(), custom)
        self.assertTrue(platforms.configure()["ok"])
        self.assertEqual(paths.chrome(), custom)
