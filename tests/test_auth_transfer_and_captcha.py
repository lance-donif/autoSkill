"""Tests for headed/insecure_tls raw browser launch, ONNX captcha action, and cross-origin auth transfer."""
from __future__ import annotations

import base64
import io
import json
import os
import subprocess
import sys
import tempfile
import textwrap
import threading
import types
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "skills" / "autoskill" / "app"
if str(APP) not in sys.path:
    sys.path.insert(0, str(APP))

from autoskill import captcha, db, paths, projects, sessions
from autoskill.replay import api, codegen, ir, playwright_driver
from autoskill.server import app as server_app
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

    def test_raw_browser_mode_file_restarts_mismatched_daemon_and_cleans_on_close(self):
        from starlette.testclient import TestClient

        app = create_app(start_worker=False)
        client = TestClient(app, base_url="http://127.0.0.1:8787")
        mode_file = paths.browser_control() / "mode-sess.mode.json"

        # Missing mode file with an existing headless PID must close and relaunch headed.
        with (
            mock.patch.object(paths, "headed", return_value=True),
            mock.patch("autoskill.recorder.agent._controller_pid", side_effect=[111, 222]),
            mock.patch("autoskill.recorder.agent.call", side_effect=[None, {"url": "http://127.0.0.1/"}]) as call_mock,
        ):
            resp = client.post(
                "/api/browser/raw",
                json={"args": ["open", "http://127.0.0.1/"], "session": "mode-sess", "headed": True},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(call_mock.call_count, 2)
        self.assertEqual(call_mock.call_args_list[0].args[1], ["close"])
        self.assertEqual(call_mock.call_args_list[1].args[1], ["open", "http://127.0.0.1/"])
        self.assertIn("--headed", call_mock.call_args_list[1].kwargs["launch"])
        saved_mode = json.loads(mode_file.read_text(encoding="utf-8"))
        self.assertEqual(saved_mode, {"pid": 222, "headed": True, "insecure_tls": False})

        # Matching PID and mode reuses the running daemon without closing or relaunching.
        with (
            mock.patch("autoskill.recorder.agent._controller_pid", return_value=222),
            mock.patch("autoskill.recorder.agent.call", return_value={"snapshot": "ok"}) as reuse_mock,
        ):
            resp_reuse = client.post(
                "/api/browser/raw",
                json={"args": ["snapshot", "-i"], "session": "mode-sess", "headed": True},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp_reuse.status_code, 200)
        reuse_mock.assert_called_once_with("mode-sess", ["snapshot", "-i"], launch=None, stdin_text=None, timeout=60.0)

        # Requesting insecure_tls=True on a daemon started with insecure_tls=False restarts it.
        with (
            mock.patch("autoskill.recorder.agent._controller_pid", side_effect=[222, 333]),
            mock.patch("autoskill.recorder.agent.call", side_effect=[None, {"url": "https://10.0.0.1/"}]) as tls_mock,
        ):
            resp_tls = client.post(
                "/api/browser/raw",
                json={"args": ["open", "https://10.0.0.1/"], "session": "mode-sess", "headed": False, "insecure_tls": True},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp_tls.status_code, 200)
        self.assertEqual(tls_mock.call_args_list[0].args[1], ["close"])
        self.assertEqual(tls_mock.call_count, 2)
        self.assertIn("--headed", tls_mock.call_args_list[1].kwargs["launch"])
        self.assertIn("--ignore-https-errors", tls_mock.call_args_list[1].kwargs["launch"])
        self.assertEqual(json.loads(mode_file.read_text(encoding="utf-8")), {"pid": 333, "headed": True, "insecure_tls": True})

        # Daily commands cannot downgrade TLS or replace the tracked headed browser.
        for command in (["snapshot", "-i"], ["navigate", "https://10.0.0.1/home"]):
            with (
                self.subTest(command=command),
                mock.patch.object(paths, "headed", return_value=False),
                mock.patch("autoskill.recorder.agent._controller_pid", return_value=333),
                mock.patch("autoskill.recorder.agent.call", return_value={"snapshot": "current page"}) as active_mock,
            ):
                response = client.post(
                    "/api/browser/raw",
                    json={"args": command, "session": "mode-sess", "headed": False, "insecure_tls": False},
                    headers={"X-Autoskill-Host": "dsh"},
                )
                self.assertEqual(response.status_code, 200)
                active_mock.assert_called_once_with("mode-sess", command, launch=None, stdin_text=None, timeout=60.0)
                self.assertEqual(json.loads(mode_file.read_text(encoding="utf-8")), {"pid": 333, "headed": True, "insecure_tls": True})

        # Explicit close removes the mode file.
        with mock.patch("autoskill.recorder.agent.call", return_value={"closed": True}):
            resp_close = client.post(
                "/api/browser/raw",
                json={"args": ["close"], "session": "mode-sess"},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp_close.status_code, 200)
        self.assertFalse(mode_file.exists())

    def test_raw_browser_inherits_project_tls_only_for_matching_origin_or_explicit_project(self):
        from starlette.testclient import TestClient

        project = projects.create("TLS App", "https://app.example:8443/login")
        projects.update(project["id"], ignore_https_errors=True, allowed_origins=["https://sso.example:9443"])
        client = TestClient(create_app(start_worker=False), base_url="http://127.0.0.1:8787")
        cases = [
            ({"args": ["open", "https://app.example:8443/#/login"]}, True),
            ({"args": ["navigate", "https://sso.example:9443/app"]}, True),
            ({"args": ["open", "https://app.example:9443/"]}, False),
            ({"args": ["open", "https://other.example:8443/"]}, False),
            ({"args": ["open", "http://app.example:8443/"]}, False),
            ({"args": ["snapshot", "-i"]}, False),
            ({"args": ["snapshot", "-i"], "project_id": project["id"]}, True),
        ]
        for body, insecure in cases:
            with (
                self.subTest(body=body),
                mock.patch("autoskill.recorder.agent._controller_pid", side_effect=[None, 444]),
                mock.patch("autoskill.recorder.agent.call", return_value={"ok": True}) as call_mock,
            ):
                response = client.post(
                    "/api/browser/raw", json={**body, "session": "project-tls", "headed": True},
                    headers={"X-Autoskill-Host": "dsh"},
                )
                self.assertEqual(response.status_code, 200)
                self.assertEqual("--ignore-https-errors" in call_mock.call_args.kwargs["launch"], insecure)
                self.assertEqual(server_app._read_browser_mode("project-tls")["insecure_tls"], insecure)
        projects.update(project["id"], ignore_https_errors=False)
        self.assertFalse(server_app._project_wants_insecure_tls(["open", "https://app.example:8443/"], None))
        self.assertFalse(server_app._project_wants_insecure_tls(["snapshot"], project["id"]))

    def test_intranet_tls_defaults_and_explicit_project_policy(self):
        for host in ("10.0.0.1", "172.16.141.30", "172.31.255.255", "192.168.1.1", "127.0.0.1",
                     "localhost", "portal", "portal.local", "portal.internal", "portal.lan", "[::1]", "[fd00::1]",
                     "[::ffff:192.168.0.1]"):
            with self.subTest(host=host):
                config = {"base_url": f"https://{host}:5030/login"}
                self.assertTrue(ir.ignore_https_errors(config))
                self.assertFalse(ir.ignore_https_errors({**config, "ignore_https_errors": False}))
                self.assertTrue(server_app._project_wants_insecure_tls(["goto", config["base_url"]], None))
                with mock.patch("httpx.Client") as client:
                    api.new_client(config)
                    self.assertFalse(client.call_args.kwargs["verify"])
        for url in ("https://8.8.8.8", "https://172.15.1.1", "https://172.32.1.1", "https://example.com",
                    "https://portal.local.example.com", "https://[2606:4700:4700::1111]", "https://0.0.0.0", "about:blank",
                    "http://192.168.1.1"):
            with self.subTest(url=url):
                self.assertFalse(ir.ignore_https_errors({"base_url": url}))
                self.assertTrue(ir.ignore_https_errors({"base_url": url, "ignore_https_errors": True}))
        project = projects.create("Explicit TLS", "https://172.16.141.30:5030")
        self.assertTrue(projects.get(project["id"])["ignore_https_errors"])
        projects.update(project["id"], ignore_https_errors=False)
        self.assertFalse(server_app._project_wants_insecure_tls(["open", "https://172.16.141.30:5030/login"], None))
        self.assertFalse(projects.get(project["id"])["ignore_https_errors"])

    def test_exported_scripts_keep_tls_defaults_and_explicit_overrides(self):
        from autoskill import builder

        case = builder.ui_case("TC-001", "TLS", {"start_url": "/", "actions": [], "assertions": [{"assertion": "url_contains", "expected": "/"}]})
        for engine in ("playwright", "selenium"):
            for policy in (None, False, True):
                with self.subTest(engine=engine, policy=policy):
                    config = {} if policy is None else {"ignore_https_errors": policy}
                    source = codegen.script([case], "https://192.168.1.1", engine, config=config)
                    compile(source, "exported-script", "exec")
                    expected = f"ignore_https_errors({config!r}, BASE_URL)"
                    self.assertIn(expected, source)
                    self.assertIn("import ipaddress", source)

    def test_browser_errors_and_screenshot_results_direct_to_text_observation(self):
        from starlette.testclient import TestClient

        client = TestClient(create_app(start_worker=False), base_url="http://127.0.0.1:8787")
        headers = {"X-Autoskill-Host": "dsh"}
        with mock.patch("autoskill.recorder.agent.call") as call:
            response = client.post("/api/browser/raw", json={"args": ["screenshot", "1341", "481", "115", "36"]}, headers=headers)
            self.assertEqual(response.status_code, 400)
            self.assertIn("不接受坐标裁剪", response.json()["error"])
            call.assert_not_called()
        with (
            mock.patch("autoskill.recorder.agent._controller_pid", return_value=None),
            mock.patch("autoskill.recorder.agent.call", return_value={"path": "evidence.png"}),
        ):
            response = client.post("/api/browser/raw", json={"args": ["screenshot", "evidence.png"]}, headers=headers)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["data"]["path"], "evidence.png")
            self.assertIn("不要调用 read_image", response.json()["data"]["usage"])
        for message, hint in (("Unknown command: evaluate", "eval"), ("Unknown ref: e14", "snapshot -i"),
                              ("Element is covered by dialog", "保持原会话"),
                              ("Evaluation error: Illegal return statement", "(() => { ... })()")):
            with self.subTest(message=message):
                response = server_app._browser_error_response(ValueError(message))
                text = json.loads(response.body)["error"]
                self.assertTrue(text.startswith(message))
                self.assertIn(hint, text)

    def test_raw_browser_stale_pid_does_not_inherit_previous_mode(self):
        from starlette.testclient import TestClient

        server_app._write_browser_mode("stale", 111, True, True)
        client = TestClient(create_app(start_worker=False), base_url="http://127.0.0.1:8787")
        with (
            mock.patch("autoskill.recorder.agent._controller_pid", side_effect=[222, 333]),
            mock.patch("autoskill.recorder.agent.call", return_value={"snapshot": "ok"}) as call_mock,
        ):
            response = client.post(
                "/api/browser/raw", json={"args": ["snapshot"], "session": "stale", "headed": False},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(call_mock.call_args_list[0].args[1], ["close"])
        self.assertNotIn("--headed", call_mock.call_args.kwargs["launch"])
        self.assertNotIn("--ignore-https-errors", call_mock.call_args.kwargs["launch"])
        self.assertEqual(server_app._read_browser_mode("stale"), {"pid": 333, "headed": False, "insecure_tls": False})

    def test_captcha_model_sets_single_thread_onnx_options_and_isolated_solver(self):
        created_options = []

        class FakeSessionOptions:
            def __init__(self):
                self.log_severity_level = None
                self.intra_op_num_threads = None
                self.inter_op_num_threads = None
                created_options.append(self)

        fake_ort = types.SimpleNamespace(
            SessionOptions=FakeSessionOptions,
            InferenceSession=lambda _path, _opts, providers=None: ("fake-session", providers),
        )

        old_loaded = captcha._loaded
        captcha._loaded = None
        try:
            with mock.patch.dict(sys.modules, {"onnxruntime": fake_ort}):
                captcha._model()
        finally:
            captcha._loaded = old_loaded
        self.assertEqual(len(created_options), 1)
        self.assertEqual(created_options[0].intra_op_num_threads, 1)
        self.assertEqual(created_options[0].inter_op_num_threads, 1)

        sample_png = b"\x89PNG\r\n\x1a\nfakepngbytes"
        fake_ok = mock.MagicMock(returncode=0, stdout='{"text": "K7P2"}\n', stderr="")
        with mock.patch("autoskill.server.app.subprocess.run", return_value=fake_ok) as run_mock:
            solved = server_app._solve_captcha_isolated(sample_png, timeout=60.0)
        self.assertEqual(solved, "K7P2")
        cmd = run_mock.call_args.args[0]
        self.assertEqual(cmd[:4], [sys.executable, "-m", "autoskill", "captcha"])
        self.assertEqual(run_mock.call_args.kwargs["timeout"], 20.0)
        self.assertEqual(run_mock.call_args.kwargs["stdin"], subprocess.DEVNULL)
        self.assertEqual(run_mock.call_args.kwargs["env"]["AUTOSKILL_BRIDGE"], "off")
        self.assertIn(str(paths.APP), run_mock.call_args.kwargs["env"]["PYTHONPATH"].split(os.pathsep))

        fake_plain = mock.MagicMock(returncode=0, stdout="9Q4M\n", stderr="")
        with mock.patch("autoskill.server.app.subprocess.run", return_value=fake_plain):
            self.assertEqual(server_app._solve_captcha_isolated(sample_png, timeout=10.0), "9Q4M")

        import subprocess as sp

        with (
            mock.patch("autoskill.server.app.subprocess.run", side_effect=sp.TimeoutExpired(cmd="captcha", timeout=10.0)),
            self.assertRaisesRegex(ValueError, "超时"),
        ):
            server_app._solve_captcha_isolated(sample_png, timeout=10.0)

    @unittest.skipUnless(sys.platform == "win32", "Windows CRT stdin pipe regression")
    def test_captcha_solver_with_parent_blocked_on_host_stdin(self):
        from PIL import Image, ImageDraw, ImageFont

        picture = Image.new("RGB", (160, 55), "white")
        ImageDraw.Draw(picture).text((5, 5), "AB79", font=ImageFont.load_default(size=36), fill="black")
        buffer = io.BytesIO()
        picture.save(buffer, format="PNG")
        png = Path(self._tmp.name) / "pipe-captcha.png"
        png.write_bytes(buffer.getvalue())
        expected = captcha.solve(buffer.getvalue())
        script = textwrap.dedent(f"""
            import json
            import os
            import threading
            import time
            from pathlib import Path
            from autoskill.server.app import _solve_captcha_isolated

            threading.Thread(target=os.read, args=(0, 1), daemon=True).start()
            time.sleep(0.2)
            text = _solve_captcha_isolated(Path({str(png)!r}).read_bytes(), timeout=10)
            print(json.dumps({{"text": text}}), flush=True)
        """)
        output = Path(self._tmp.name) / "pipe-output.txt"
        with output.open("w+b") as stream, subprocess.Popen(
            [sys.executable, "-c", script], stdin=subprocess.PIPE, stdout=stream, stderr=stream,
            env=paths.child_env({"AUTOSKILL_HOST_PIPE": "1", "AUTOSKILL_BRIDGE": "on"}),
            creationflags=subprocess.CREATE_NO_WINDOW,
        ) as process:
            try:
                returncode = process.wait(timeout=30)
            finally:
                process.stdin.close()
                if process.poll() is None:
                    process.kill()
                process.wait(timeout=10)
        result = output.read_text(encoding="utf-8")
        self.assertEqual(returncode, 0, result)
        self.assertEqual(json.loads(result)["text"], expected)

    def test_raw_captcha_normalizes_refs_and_discovers_image_before_container_screenshot(self):
        from starlette.testclient import TestClient

        client = TestClient(create_app(start_worker=False), base_url="http://127.0.0.1:8787")
        png = b"captcha-image"
        data_url = "data:image/png;base64," + base64.b64encode(png).decode("ascii")
        for target in ("e14", "@e14", "#captcha-container"):
            for discovered in (True, False):
                with self.subTest(target=target, discovered=discovered):
                    calls = []

                    def fake_call(_session, args, *, calls=calls, discovered=discovered, target=target, **kwargs):
                        calls.append(args)
                        if args[0] == "eval":
                            if "const el = document.querySelector(" in kwargs["stdin_text"]:
                                return {"result": {"kind": "other"}}
                            return {"result": {"found": discovered, "dataUrl": data_url if discovered else ""}}
                        if args[0] == "screenshot":
                            self.assertFalse(discovered)
                            self.assertEqual(args[1], "#captcha-container" if target.startswith("#") else "@e14")
                            Path(args[2]).write_bytes(png)
                            return {}
                        self.assertEqual(args, ["fill", "@e15", "AB79"])
                        return {}

                    with (
                        mock.patch("autoskill.recorder.agent.call", side_effect=fake_call),
                        mock.patch("autoskill.server.app._solve_captcha_isolated", return_value="AB79") as solve_mock,
                    ):
                        response = client.post(
                            "/api/browser/raw", json={"args": ["captcha", target, "e15"], "session": "bare-ref"},
                            headers={"X-Autoskill-Host": "dsh"},
                        )
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(response.json()["data"], {"text": "AB79", "filled": "@e15"})
                    self.assertEqual(calls[0][0], "eval")
                    solve_mock.assert_called_once_with(png, timeout=60.0)

    def test_raw_captcha_action_solves_and_fills_input(self):
        from starlette.testclient import TestClient

        app = create_app(start_worker=False)
        client = TestClient(app, base_url="http://127.0.0.1:8787")
        sample_png = b"\x89PNG\r\n\x1a\nfakepngbytes"
        data_url = "data:image/png;base64," + base64.b64encode(sample_png).decode("ascii")

        def fake_call(_session, args, **kwargs):
            self.assertLessEqual(kwargs["timeout"], 15.0)
            if args[:2] == ["eval", "--stdin"]:
                return {"result": json.dumps({"kind": "image", "dataUrl": data_url})}
            if args[0] == "fill":
                return {"filled": True}
            raise AssertionError(f"unexpected args: {args}")

        with (
            mock.patch("autoskill.recorder.agent.call", side_effect=fake_call) as call_mock,
            mock.patch("autoskill.server.app._solve_captcha_isolated", return_value="AB79") as solve_mock,
        ):
            resp = client.post(
                "/api/browser/raw",
                json={"args": ["captcha", "#captcha-img", "#captcha-input"], "session": "cap-sess", "timeout": 60},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json(), {"ok": True, "data": {"text": "AB79", "filled": "#captcha-input"}})
        solve_mock.assert_called_once_with(sample_png, timeout=60.0)
        self.assertEqual(call_mock.call_count, 2)
        self.assertEqual(call_mock.call_args_list[1].args[1], ["fill", "#captcha-input", "AB79"])

        # Same ref for image and input (e.g. ["captcha", "@e223", "@e223"]) skips screenshot and auto-discovers DOM image.
        def same_ref_call(_session, args, **_kwargs):
            if args[:2] == ["eval", "--stdin"]:
                return {"result": json.dumps({"found": True, "dataUrl": data_url, "selector": "img.code", "inputSelector": "#code"})}
            if args == ["fill", "@e223", "Z4K2"]:
                return {"filled": True}
            raise AssertionError(f"unexpected args: {args}")

        with (
            mock.patch("autoskill.recorder.agent.call", side_effect=same_ref_call) as same_ref_mock,
            mock.patch("autoskill.server.app._solve_captcha_isolated", return_value="Z4K2") as solve_same,
        ):
            resp_same = client.post(
                "/api/browser/raw",
                json={"args": ["captcha", "e223", "@e223"], "session": "cap-sess"},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp_same.status_code, 200)
        self.assertEqual(resp_same.json(), {"ok": True, "data": {"text": "Z4K2", "filled": "@e223"}})
        solve_same.assert_called_once_with(sample_png, timeout=60.0)
        self.assertEqual(same_ref_mock.call_count, 2)

    def test_raw_captcha_auto_discovery_tainted_zero_arg_and_input_selector(self):
        from starlette.testclient import TestClient

        app = create_app(start_worker=False)
        client = TestClient(app, base_url="http://127.0.0.1:8787")
        sample_png = b"\x89PNG\r\n\x1a\nfakepngbytes"
        data_url = "data:image/png;base64," + base64.b64encode(sample_png).decode("ascii")

        # Non-selector Chinese label with cross-origin tainted canvas falls back to screenshot on discovered CSS selector.
        def tainted_call(_session, args, **_kwargs):
            if args[:2] == ["eval", "--stdin"]:
                return {"result": json.dumps({"found": True, "dataUrl": "", "tainted": True, "selector": "#vcode-img", "inputSelector": "#vcode-in"})}
            if args[0] == "screenshot" and args[1] == "#vcode-img":
                Path(args[2]).write_bytes(sample_png)
                return {"path": args[2]}
            if args == ["fill", "@e223", "M8N3"]:
                return {"filled": True}
            raise AssertionError(f"unexpected args: {args}")

        with (
            mock.patch("autoskill.recorder.agent.call", side_effect=tainted_call),
            mock.patch("autoskill.server.app._solve_captcha_isolated", return_value="M8N3"),
        ):
            resp_tainted = client.post(
                "/api/browser/raw",
                json={"args": ["captcha", "验证码", "@e223"], "session": "cap-sess"},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp_tainted.status_code, 200)
        self.assertEqual(resp_tainted.json(), {"ok": True, "data": {"text": "M8N3", "filled": "@e223"}})

        # Zero-arg ["captcha"] auto-discovers both image and input selector and fills it.
        def zero_arg_call(_session, args, **_kwargs):
            if args[:2] == ["eval", "--stdin"]:
                return {"result": json.dumps({"found": True, "dataUrl": data_url, "selector": "#vcode-img", "inputSelector": "#vcode-in"})}
            if args == ["fill", "#vcode-in", "Q9W8"]:
                return {"filled": True}
            raise AssertionError(f"unexpected args: {args}")

        with (
            mock.patch("autoskill.recorder.agent.call", side_effect=zero_arg_call),
            mock.patch("autoskill.server.app._solve_captcha_isolated", return_value="Q9W8"),
        ):
            resp_zero = client.post(
                "/api/browser/raw",
                json={"args": ["captcha"], "session": "cap-sess"},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp_zero.status_code, 200)
        self.assertEqual(resp_zero.json(), {"ok": True, "data": {"text": "Q9W8", "filled": "#vcode-in"}})

        # Passing an <input> CSS selector as img_target triggers auto-discovery instead of screenshotting the input.
        eval_calls = 0

        def input_selector_call(_session, args, **_kwargs):
            nonlocal eval_calls
            if args[:2] == ["eval", "--stdin"]:
                eval_calls += 1
                if eval_calls == 1:
                    return {"result": json.dumps({"kind": "input"})}
                return {"result": json.dumps({"found": True, "dataUrl": data_url, "selector": "#vcode-img", "inputSelector": "#captcha-input"})}
            raise AssertionError(f"unexpected args: {args}")

        with (
            mock.patch("autoskill.recorder.agent.call", side_effect=input_selector_call),
            mock.patch("autoskill.server.app._solve_captcha_isolated", return_value="P5R6"),
        ):
            resp_inp = client.post(
                "/api/browser/raw",
                json={"args": ["captcha", "#captcha-input"], "session": "cap-sess"},
                headers={"X-Autoskill-Host": "dsh"},
            )
        self.assertEqual(resp_inp.status_code, 200)
        self.assertEqual(resp_inp.json(), {"ok": True, "data": {"text": "P5R6"}})
        self.assertEqual(eval_calls, 2)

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
        self.assertTrue(body["data"]["target_reached"])
        self.assertEqual(body["data"]["requested_url"], "http://10.0.0.2:9090/app")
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

        eval_calls = 0

        def denied_call(session, args, **kwargs):
            if args == ["get", "url"] and eval_calls:
                return {"url": "http://10.0.0.2:9090/no_permission"}
            return fake_call(session, args, **kwargs)

        with (
            mock.patch("autoskill.recorder.agent.call", side_effect=denied_call),
            mock.patch("playwright.sync_api.sync_playwright", return_value=fake_pw_cm),
        ):
            denied = client.post(
                "/api/browser/raw", json={"args": ["auth-transfer", "http://10.0.0.2:9090/app"], "session": "xfer-sess"},
                headers={"X-Autoskill-Host": "dsh"},
            ).json()
        self.assertTrue(denied["ok"])
        self.assertFalse(denied["data"]["target_reached"])
        self.assertIn("核对目标业务页和权限", denied["data"]["next"])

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
