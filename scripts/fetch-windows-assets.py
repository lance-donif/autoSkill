"""Maintainer-only: download the Windows x64 runtime pieces from their official sources.

Run on a connected machine. End users never run this; the offline package that
build-windows-bundle.py assembles from these assets needs no network at all.
Every archive lands in its own directory and its SHA-256 is recorded.
"""
from __future__ import annotations

import argparse
import json
import urllib.request
from pathlib import Path

from offline_assets import AGENT_BROWSER, PYTHON, PYTHON_BUILD, ROOT, fetch, fetch_locked_wheels, fetch_python

CFT_INDEX = "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--assets", type=Path, required=True, help="new directory outside the repository")
    parser.add_argument("--chrome-version", help="Chrome for Testing version; default: current Stable")
    args = parser.parse_args()
    assets = args.assets.resolve()
    if assets.is_relative_to(ROOT):
        raise SystemExit("Keep assets outside the repository")
    assets.mkdir(parents=True, exist_ok=True)

    version = args.chrome_version
    if not version:
        with urllib.request.urlopen(CFT_INDEX, timeout=60) as response:
            version = json.load(response)["channels"]["Stable"]["version"]
    base = f"https://storage.googleapis.com/chrome-for-testing-public/{version}/win64"
    sources = {
        "python": fetch_python(assets, "x86_64-pc-windows-msvc"),
        "chrome": fetch(f"{base}/chrome-win64.zip", assets / "chrome" / "chrome.zip"),
        "chromedriver": fetch(f"{base}/chromedriver-win64.zip", assets / "chromedriver" / "chromedriver.zip"),
        "agent_browser": fetch(
            f"https://registry.npmjs.org/agent-browser/-/agent-browser-{AGENT_BROWSER}.tgz",
            assets / "agent-browser" / "agent-browser.tgz",
        ),
        "agent_browser_native": fetch(
            f"https://registry.npmjs.org/@agent-browser/cli-win32-x64-msvc/-/cli-win32-x64-msvc-{AGENT_BROWSER}.tgz",
            assets / "agent-browser" / "agent-browser-native.tgz",
        ),
    }
    lock_sha, wheels = fetch_locked_wheels(assets, "win32", "amd64", ("win_amd64",))
    manifest = {
        "target": "windows-x64",
        "python_version": PYTHON,
        "python_build": PYTHON_BUILD,
        "chrome_version": version,
        "agent_browser_version": AGENT_BROWSER,
        "sources": sources,
        "uv_lock_sha256": lock_sha,
        "wheels": wheels,
    }
    (assets / "download-sources.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    total = sum(s["bytes"] for s in sources.values()) + sum(w["bytes"] for w in manifest["wheels"])
    print(json.dumps({"assets": str(assets), "chrome": version, "wheels": len(manifest["wheels"]), "total_mb": round(total / 1e6, 1)}))


if __name__ == "__main__":
    main()
