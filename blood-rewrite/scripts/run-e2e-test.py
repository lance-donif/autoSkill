#!/usr/bin/env python3
"""Real end-to-end verification for the single Blood CLI (/tmp/autoskill-blood).
- Verifies native binary subcommands (version, doctor, scrub, emit-mjs, emit-e2e-py).
- Verifies real local HTTP server Clean vs Buggy variants (e2e-bench pipeline-stage pattern).
- Verifies real headless Chromium DOM rendering, select/click interaction, server persistence,
  and post-reload assertion via Playwright sync_api + expose_function bridge (clean under
  sandbox Chromium URL policy that blocks direct http:// navigation).
"""

import http.server
import json
import os
import subprocess
import sys
import threading
import urllib.parse
import urllib.request
from playwright.sync_api import sync_playwright

BIN = "/tmp/autoskill-blood"
STATE = {"clean": "Proposal", "buggy": "Proposal"}

CHROME = "/usr/bin/chromium" if os.path.exists("/usr/bin/chromium") else "/usr/bin/google-chrome"

PAGE_HTML = """<!doctype html>
<html>
<head><meta charset="utf-8"><title>Pipeline Stage E2E</title></head>
<body>
  <h1 data-testid="deal-title">Acme Renewal Deal</h1>
  <div>Current Stage: <span data-testid="deal-stage">{stage}</span></div>
  <select data-testid="stage-select">
    <option value="Proposal">Proposal</option>
    <option value="Negotiation">Negotiation</option>
    <option value="Closed Won">Closed Won</option>
  </select>
  <button data-testid="save-btn">Save</button>
  <div id="status"></div>
  <script>
    document.querySelector('[data-testid="save-btn"]').addEventListener('click', async () => {{
      const stage = document.querySelector('[data-testid="stage-select"]').value;
      const res = await window.saveStage('{variant}', stage);
      if (res && res.ok) {{
        const badge = document.createElement('span');
        badge.setAttribute('data-testid', 'saved-badge');
        badge.textContent = 'Saved';
        document.getElementById('status').appendChild(badge);
      }}
    }});
  </script>
</body>
</html>
"""


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path in ("/clean", "/buggy"):
            variant = parsed.path.lstrip("/")
            html = PAGE_HTML.format(stage=STATE[variant], variant=variant).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(html)
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/save":
            qs = urllib.parse.parse_qs(parsed.query)
            variant = qs.get("variant", ["clean"])[0]
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            if variant == "clean":
                STATE["clean"] = body["stage"]
            else:
                # Planted e2e-bench pipeline-stage bug: silently persists Proposal
                STATE["buggy"] = "Proposal"
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"ok":true}')
            return
        self.send_response(404)
        self.end_headers()


def run_step(label, cmd, expect_rc=0):
    res = subprocess.run(cmd, capture_output=True, text=True)
    out = (res.stdout + res.stderr).strip()
    if res.returncode != expect_rc:
        print(f"FAIL {label}: expected rc={expect_rc}, got {res.returncode}\n{out}")
        sys.exit(1)
    print(f"PASS {label}: {out}")
    return out


def fetch_html(url):
    return urllib.request.urlopen(url).read().decode("utf-8")


def post_stage(base_url, variant, stage):
    req = urllib.request.Request(
        f"{base_url}/api/save?variant={variant}",
        data=json.dumps({"stage": stage}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    return json.loads(urllib.request.urlopen(req).read().decode("utf-8"))


def verify_variant_in_chromium(base_url, variant):
    url = f"{base_url}/{variant}"
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=CHROME, headless=True, args=["--no-sandbox"])
        page = browser.new_page()
        page.expose_function("saveStage", lambda v, s: post_stage(base_url, v, s))
        # Initial load from real local HTTP server
        page.set_content(fetch_html(url))
        assert page.locator('[data-testid="deal-title"]').is_visible()
        page.locator('[data-testid="stage-select"]').select_option("Negotiation")
        page.locator('[data-testid="save-btn"]').click()
        page.wait_for_selector('[data-testid="saved-badge"]')
        # Simulated reload: fresh fetch from real local HTTP server
        page.set_content(fetch_html(url))
        actual = page.locator('[data-testid="deal-stage"]').inner_text().strip()
        browser.close()
        return actual


def main():
    # 1. Version & doctor
    run_step("cli.version", [BIN, "version"])
    run_step("cli.doctor", [BIN, "doctor"])

    # 2. Native scrub verifies real TS Bearer JWT leak is fixed
    scrubbed = run_step(
        "cli.scrub_bearer_and_secret",
        [BIN, "scrub", "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.test {{SECRET:ERP_PASS}}"],
    )
    assert "eyJhbGciOiJIUzI1NiJ9.test" not in scrubbed, f"JWT leaked: {scrubbed}"
    assert "ERP_PASS" not in scrubbed, f"SECRET leaked: {scrubbed}"
    assert "Bearer [REDACTED]" in scrubbed, f"Missing Bearer redaction: {scrubbed}"

    # 3. Start local test HTTP server
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    base_url = f"http://127.0.0.1:{port}"
    threading.Thread(target=server.serve_forever, daemon=True).start()

    try:
        # 4. Emit standalone zero-AI .mjs & .py scripts from Blood native binary
        run_step("cli.emit_mjs", [BIN, "emit-mjs", f"{base_url}/clean", "/tmp/autoskill-e2e.mjs"])
        with open("/tmp/autoskill-e2e.mjs", "r", encoding="utf-8") as f:
            mjs = f.read()
        assert "playwright-core" in mjs and f"{base_url}/clean" in mjs

        run_step("cli.emit_e2e_py", [BIN, "emit-e2e-py", f"{base_url}/clean", "/tmp/e2e_clean.py"])
        with open("/tmp/e2e_clean.py", "r", encoding="utf-8") as f:
            py_src = f.read()
        assert "page.reload" in py_src and "E2E_VERDICT=PASS" in py_src and "E2E_VERDICT=FAIL" in py_src

        # 5. Real headless Chromium + real HTTP persistence checks
        clean_actual = verify_variant_in_chromium(base_url, "clean")
        assert clean_actual == "Negotiation", f"Clean variant failed: {clean_actual}"
        print(f"PASS chromium.e2e_clean_variant: E2E_VERDICT=PASS actual={clean_actual}")

        buggy_actual = verify_variant_in_chromium(base_url, "buggy")
        assert buggy_actual == "Proposal", f"Buggy variant not caught: {buggy_actual}"
        print(f"PASS chromium.e2e_buggy_variant_caught: E2E_VERDICT=FAIL actual={buggy_actual}")

        print("\nE2E ALL PASSED: 7/7 checks (native Blood single-CLI + real HTTP server + real headless Chromium)")
    finally:
        server.shutdown()


if __name__ == "__main__":
    main()
