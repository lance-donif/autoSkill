"""Tests for headed/insecure_tls raw browser launch, ONNX captcha action, and cross-origin auth transfer."""
from __future__ import annotations

import base64
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "skills" / "autoskill" / "app"
if str(APP) not in sys.path:
    sys.path.insert(0, str(APP))

from autoskill import db, paths, projects, sessions
from autoskill.replay import playwright_driver
from autoskill.server.app import create_app


class AuthTransferAndCaptchaTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self._old_ws = os.environ.get("AUTOSKILL_WORKSPACE")
        os.environ["AUTOSKILL_WORKSPACE"] = self._tmp.name
        db.init()

    def tearDown(self):
        if self._old_ws is None:
            os.environ.pop("AUTOSKILL_WORKSPACE", None)
        else:
            os.environ["AUTOSKILL_WORKSPACE"] = self._old_ws
        self._tmp.cleanup()

    def test_raw_first_command_set_and_navigate_pass_headed_maximized_and_insecure_tls(self):
        from starlette.testclient import TestClient

        app = create_app(start_worker=False)
        client = TestClient(app, base_url="http://127.0.0.1:8787")

        # First command is `set viewport` with headed=True while global paths.headed() is False.
        with (
            mock.patch.object(paths, "headed", return_value=False),
            mock.patch("autoskill.recorder.agent._controller_pid", return_value=None),
            mock.patch("autoskill.recorder.agent.call", return_value={"ok": True}) as call_mock,
        ):
            resp = client.post(
                "/api/browser/raw",
                json={"args": ["set", "viewport", "1440", "900"], "session": "headed-first", "headed": True, "insecure_tls": True},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp.status_code, 200)
        launch = call_mock.call_args.kwargs["launch"]
        self.assertIsNotNone(launch)
        self.assertIn("--headed", launch)
        self.assertIn("--ignore-https-errors", launch)
        args_idx = launch.index("--args")
        self.assertIn("--start-maximized", launch[args_idx + 1].splitlines())

        # First command is `navigate` with `--ignore-https-errors` in args and headed=True.
        with (
            mock.patch.object(paths, "headed", return_value=False),
            mock.patch("autoskill.recorder.agent._controller_pid", return_value=None),
            mock.patch("autoskill.recorder.agent.call", return_value={"url": "https://10.0.0.1/"}) as nav_mock,
        ):
            resp_nav = client.post(
                "/api/browser/raw",
                json={"args": ["navigate", "https://10.0.0.1/", "--ignore-https-errors"], "session": "nav-first", "headed": True},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp_nav.status_code, 200)
        # Headed navigate must not override viewport to 1920x1080.
        self.assertEqual(nav_mock.call_count, 1)
        sent_args = nav_mock.call_args.args[1]
        self.assertEqual(sent_args, ["navigate", "https://10.0.0.1/"])
        nav_launch = nav_mock.call_args.kwargs["launch"]
        self.assertIn("--headed", nav_launch)
        self.assertIn("--ignore-https-errors", nav_launch)
        nav_args_idx = nav_launch.index("--args")
        self.assertIn("--start-maximized", nav_launch[nav_args_idx + 1].splitlines())

    def test_raw_captcha_action_solves_and_fills_input(self):
        from starlette.testclient import TestClient

        app = create_app(start_worker=False)
        client = TestClient(app, base_url="http://127.0.0.1:8787")
        sample_png = b"\x89PNG\r\n\x1a\nfakepngbytes"

        def fake_call(_session, args, **_kwargs):
            if args[0] == "screenshot":
                Path(args[2]).write_bytes(sample_png)
                return {"path": args[2]}
            if args[0] == "fill":
                return {"filled": True}
            raise AssertionError(f"unexpected args: {args}")

        with (
            mock.patch("autoskill.recorder.agent.call", side_effect=fake_call) as call_mock,
            mock.patch("autoskill.captcha.solve", return_value="AB79") as solve_mock,
        ):
            resp = client.post(
                "/api/browser/raw",
                json={"args": ["captcha", "#captcha-img", "#captcha-input"], "session": "cap-sess"},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json(), {"ok": True, "data": {"text": "AB79", "filled": "#captcha-input"}})
        solve_mock.assert_called_once_with(sample_png)
        self.assertEqual(call_mock.call_count, 2)
        self.assertEqual(call_mock.call_args_list[1].args[1], ["fill", "#captcha-input", "AB79"])

        # Fallback to canvas eval when screenshot does not produce a file.
        data_url = "data:image/png;base64," + base64.b64encode(sample_png).decode("ascii")

        def fallback_call(_session, args, **_kwargs):
            if args[0] == "screenshot":
                return {}
            if args[0] == "eval":
                return {"result": data_url}
            raise AssertionError(f"unexpected args: {args}")

        with (
            mock.patch("autoskill.recorder.agent.call", side_effect=fallback_call),
            mock.patch("autoskill.captcha.solve", return_value="Z4K2") as solve_fallback,
        ):
            resp_fb = client.post(
                "/api/browser/raw",
                json={"args": ["captcha", "#captcha-img"], "session": "cap-sess"},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp_fb.status_code, 200)
        self.assertEqual(resp_fb.json(), {"ok": True, "data": {"text": "Z4K2"}})
        solve_fallback.assert_called_once_with(sample_png)

    def test_clone_state_for_origin_mirrors_cookies_local_and_session_storage(self):
        source_state = {
            "cookies": [
                {
                    "name": "JSESSIONID",
                    "value": "secret-cookie-1",
                    "domain": "10.0.0.1",
                    "path": "/sso",
                    "secure": True,
                    "sameSite": "None",
                },
                {
                    "name": "EXISTING",
                    "value": "keep-target",
                    "domain": "10.0.0.2",
                    "path": "/",
                    "secure": False,
                },
                {
                    "name": "EXISTING",
                    "value": "from-source",
                    "domain": "10.0.0.1",
                    "path": "/",
                    "secure": False,
                },
            ],
            "origins": [
                {
                    "origin": "https://10.0.0.1:8443",
                    "localStorage": [
                        {"name": "token", "value": "jwt-abc"},
                        {"name": "user", "value": "alice"},
                    ],
                },
            ],
            "_session_storage": {
                "https://10.0.0.1:8443": {"sid": "sess-999"},
            },
        }
        cloned = sessions.clone_state_for_origin(
            source_state,
            "http://10.0.0.2:9090/dashboard",
            session_storage={"extra_sid": "live-123"},
        )
        # Original source state must remain untouched.
        self.assertEqual(len(source_state["cookies"]), 3)
        self.assertEqual(len(source_state["origins"]), 1)

        # Target cookies include mirrored JSESSIONID (with http-safe secure=False & sameSite=Lax) and keep EXISTING.
        target_cookies = [c for c in cloned["cookies"] if c["domain"] == "10.0.0.2"]
        by_name = {c["name"]: c for c in target_cookies}
        self.assertIn("JSESSIONID", by_name)
        self.assertEqual(by_name["JSESSIONID"]["value"], "secret-cookie-1")
        self.assertEqual(by_name["JSESSIONID"]["path"], "/")
        self.assertFalse(by_name["JSESSIONID"]["secure"])
        self.assertEqual(by_name["JSESSIONID"]["sameSite"], "Lax")
        self.assertEqual(by_name["EXISTING"]["value"], "keep-target")
        # Source origin cookies remain intact.
        self.assertTrue(any(c["domain"] == "10.0.0.1" and c["name"] == "JSESSIONID" for c in cloned["cookies"]))

        # localStorage mirrored onto target origin while keeping source origin.
        origins_by_url = {o["origin"]: {item["name"]: item["value"] for item in o["localStorage"]} for o in cloned["origins"]}
        self.assertEqual(origins_by_url["https://10.0.0.1:8443"]["token"], "jwt-abc")
        self.assertEqual(origins_by_url["http://10.0.0.2:9090"]["token"], "jwt-abc")
        self.assertEqual(origins_by_url["http://10.0.0.2:9090"]["user"], "alice")

        # sessionStorage mirrored onto target origin with live entries merged.
        self.assertEqual(cloned["_session_storage"]["https://10.0.0.1:8443"]["sid"], "sess-999")
        self.assertEqual(cloned["_session_storage"]["http://10.0.0.2:9090"]["sid"], "sess-999")
        self.assertEqual(cloned["_session_storage"]["http://10.0.0.2:9090"]["extra_sid"], "live-123")

    def test_raw_auth_transfer_returns_sanitized_summary_and_saves_project_session(self):
        from starlette.testclient import TestClient

        project = projects.create("Cross Origin App", "http://10.0.0.2:9090")
        app = create_app(start_worker=False)
        client = TestClient(app, base_url="http://127.0.0.1:8787")
        added_cookies: list[dict] = []

        class FakeContext:
            def add_cookies(self, cookies):
                added_cookies.extend(cookies)

        class FakeBrowser:
            def __init__(self):
                self.contexts = [FakeContext()]

        class FakePW:
            class _Chromium:
                def connect_over_cdp(self, _url):
                    return FakeBrowser()

            chromium = _Chromium()

            def stop(self):
                return None

        state_a = {
            "cookies": [{"name": "auth_cookie", "value": "TOP_SECRET_COOKIE", "domain": "10.0.0.1", "path": "/"}],
            "origins": [{"origin": "http://10.0.0.1:8080", "localStorage": [{"name": "token", "value": "TOP_SECRET_JWT"}]}],
        }
        eval_calls = 0

        def fake_call(_session, args, **_kwargs):
            nonlocal eval_calls
            if args == ["get", "url"]:
                return {"url": "http://10.0.0.1:8080/home"} if eval_calls == 0 else {"url": "http://10.0.0.2:9090/app"}
            if args == ["get", "title"]:
                return {"title": "Target B"}
            if args[0] == "eval" and eval_calls == 0:
                eval_calls += 1
                return {"result": json.dumps({"local": {"token": "TOP_SECRET_JWT"}, "session": {"sid": "TOP_SECRET_SID"}})}
            if args[:2] == ["state", "save"]:
                Path(args[2]).write_text(json.dumps(state_a), encoding="utf-8")
                return {"path": args[2]}
            if args == ["get", "cdp-url"]:
                return {"cdpUrl": "http://127.0.0.1:9222"}
            if args[0] in ("open", "eval", "reload"):
                return {"ok": True}
            raise AssertionError(f"unexpected args: {args}")

        fake_pw_cm = mock.MagicMock()
        fake_pw_cm.start.return_value = FakePW()
        with (
            mock.patch("autoskill.recorder.agent.call", side_effect=fake_call),
            mock.patch("playwright.sync_api.sync_playwright", return_value=fake_pw_cm),
        ):
            resp = client.post(
                "/api/browser/raw",
                json={
                    "args": ["auth-transfer", "http://10.0.0.2:9090/app"],
                    "session": "xfer-sess",
                    "project_id": project["id"],
                },
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["data"]["from_origin"], "http://10.0.0.1:8080")
        self.assertEqual(body["data"]["to_origin"], "http://10.0.0.2:9090")
        self.assertEqual(body["data"]["cookies_copied"], 1)
        self.assertEqual(body["data"]["local_storage_keys"], ["token"])
        self.assertEqual(body["data"]["session_storage_keys"], ["sid"])
        # Response must never leak raw secret values.
        raw_text = json.dumps(body)
        self.assertNotIn("TOP_SECRET_COOKIE", raw_text)
        self.assertNotIn("TOP_SECRET_JWT", raw_text)
        self.assertNotIn("TOP_SECRET_SID", raw_text)
        # CDP received mirrored cookie for 10.0.0.2 and project session was persisted.
        self.assertEqual(len(added_cookies), 1)
        self.assertEqual(added_cookies[0]["domain"], "10.0.0.2")
        saved = sessions.load(project["id"])
        self.assertIn("ui", saved)
        self.assertIn("http://10.0.0.2:9090", saved["ui"]["_session_storage"])

    def test_playwright_driver_dual_port_cross_origin_state_replay_e2e(self):
        if not paths.chrome():
            self.skipTest("Chromium not available")

        html_a = """<!doctype html><html><body>
        <div id="page">Origin A</div>
        <script>
          localStorage.setItem('token', 'token-from-a');
          sessionStorage.setItem('sid', 'sid-from-a');
        </script>
        </body></html>"""

        html_b = """<!doctype html><html><body>
        <div id="status">Origin B</div>
        <script>
          window.__auth = {
            cookie: document.cookie,
            token: localStorage.getItem('token'),
            sid: sessionStorage.getItem('sid'),
          };
        </script>
        </body></html>"""

        class HandlerA(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Set-Cookie", "auth_cookie=cookie-from-a; Path=/")
                self.end_headers()
                self.wfile.write(html_a.encode("utf-8"))

            def log_message(self, *_args):
                return

        class HandlerB(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.end_headers()
                self.wfile.write(html_b.encode("utf-8"))

            def log_message(self, *_args):
                return

        server_a = HTTPServer(("127.0.0.1", 0), HandlerA)
        server_b = HTTPServer(("127.0.0.1", 0), HandlerB)
        base_a = f"http://127.0.0.1:{server_a.server_address[1]}"
        base_b = f"http://127.0.0.1:{server_b.server_address[1]}"
        threading.Thread(target=server_a.serve_forever, daemon=True).start()
        threading.Thread(target=server_b.serve_forever, daemon=True).start()

        driver = playwright_driver.PlaywrightDriver(
            {"base_url": base_a, "allowed_origins": [base_a, base_b], "timeout_seconds": 5},
            headless=True,
        )
        try:
            driver.reset()
            driver.goto(base_a + "/login")
            state = driver.storage_state()
            self.assertIn("_session_storage", state)
            self.assertEqual(state["_session_storage"][base_a]["sid"], "sid-from-a")

            driver.reset(state, target_url=base_b + "/app")
            driver.goto(base_b + "/app")
            observed = driver.page.evaluate("() => window.__auth")
            self.assertIn("auth_cookie=cookie-from-a", observed["cookie"])
            self.assertEqual(observed["token"], "token-from-a")
            self.assertEqual(observed["sid"], "sid-from-a")
        finally:
            driver.close()
            server_a.shutdown()
            server_a.server_close()
            server_b.shutdown()
            server_b.server_close()


if __name__ == "__main__":
    unittest.main()
