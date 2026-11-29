"""Maintainer-only: fetch pinned native Linux runtimes and glibc >= 2.28 wheels."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from offline_assets import AGENT_BROWSER, PYTHON, PYTHON_BUILD, ROOT, fetch, fetch_locked_wheels, fetch_python


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--assets", type=Path, required=True)
    parser.add_argument("--arch", choices=("x64", "arm64"), required=True)
    parser.add_argument("--chrome-version", default="157.0.8103.78")
    args = parser.parse_args()
    assets = args.assets.resolve()
    if assets.is_relative_to(ROOT):
        raise ValueError("Keep assets outside the repository")
    machine = "aarch64" if args.arch == "arm64" else "x86_64"
    cft = "linux-arm64" if args.arch == "arm64" else "linux64"
    base = f"https://storage.googleapis.com/chrome-for-testing-public/{args.chrome_version}/{cft}"
    sources = {
        "python": fetch_python(assets, f"{machine}-unknown-linux-gnu"),
        "chrome": fetch(base + f"/chrome-{cft}.zip", assets / "chrome" / "chrome.zip"),
        "chromedriver": fetch(base + f"/chromedriver-{cft}.zip", assets / "chromedriver" / "chromedriver.zip"),
        "agent_browser": fetch(f"https://registry.npmjs.org/agent-browser/-/agent-browser-{AGENT_BROWSER}.tgz",
                               assets / "agent-browser" / "agent-browser.tgz"),
        "agent_browser_native": fetch(
            f"https://registry.npmjs.org/@agent-browser/cli-linux-{args.arch}-gnu/-/cli-linux-{args.arch}-gnu-{AGENT_BROWSER}.tgz",
            assets / "agent-browser" / "agent-browser-native.tgz"),
    }
    tags = (f"manylinux_2_28_{machine}", f"manylinux2014_{machine}", f"manylinux_2_17_{machine}")
    lock_sha, wheels = fetch_locked_wheels(assets, "linux", machine, tags)
    data = {"target": "linux-" + args.arch, "python_version": PYTHON, "python_build": PYTHON_BUILD,
            "chrome_version": args.chrome_version, "agent_browser_version": AGENT_BROWSER, "sources": sources,
            "uv_lock_sha256": lock_sha, "wheels": wheels}
    (assets / "download-sources.json").write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"assets": str(assets), "target": data["target"], "wheels": len(data["wheels"])}))


if __name__ == "__main__":
    main()
