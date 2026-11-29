"""Native Linux / UOS diagnostics and explicit, offline browser configuration."""
from __future__ import annotations

import argparse
import json
import os
import platform
import re
import shutil
import subprocess
import sys
from pathlib import Path

from . import maintenance, paths
from .core import store
from .locking import named_lock


def system_info() -> dict:
    try:
        release = platform.freedesktop_os_release() if sys.platform == "linux" else {}
    except OSError:
        release = {}
    libc, version = platform.libc_ver()
    return {"system": sys.platform, "machine": platform.machine(), "target": paths.runtime_target(),
            "distribution": release.get("PRETTY_NAME", platform.system()),
            "distribution_id": release.get("ID", ""), "libc": libc, "libc_version": version,
            "uos": release.get("ID", "").lower() in ("uos", "deepin") or "uos" in release.get("NAME", "").lower(),
            "uos_hardware_verified": False}


def runtime_problems(info: dict | None = None) -> list[str]:
    info = info or system_info()
    problems = []
    if info["target"] not in ("windows-x64", "linux-x64", "linux-arm64"):
        problems.append("没有这个系统 / CPU 的运行时：" + info["target"])
    if info["system"] == "linux":
        version = tuple(int(p) for p in re.findall(r"\d+", info["libc_version"])[:2])
        if info["libc"] != "glibc" or version < (2, 28):
            problems.append("Linux / UOS 需要 glibc >= 2.28；不支持 musl，不能替换或升级系统 glibc 来硬装")
    return problems


def binary_status(binary: str | None) -> dict:
    if not binary:
        return {"ok": False, "error": "没有找到可执行文件"}
    try:
        done = subprocess.run([binary, "--version"], capture_output=True, text=True, timeout=12,
                              env=paths.child_env(), errors="replace", check=False)
        output = (done.stdout + done.stderr).strip()
        result = {"ok": done.returncode == 0, "path": binary, "version": output[:500]}
        match = re.search(r"(?:Chrome(?: for Testing|Driver)?|Chromium)\s+(\d+)\.", output, re.IGNORECASE)
        if match:
            result["major"] = int(match[1])
        if not result["ok"]:
            result["error"] = output[:500] or f"退出码 {done.returncode}"
        return result
    except (OSError, subprocess.TimeoutExpired) as error:
        return {"ok": False, "path": binary, "error": str(error)[:500]}


def configure(chrome: str | None = None) -> dict:
    """Select a compatible local Chromium for Playwright without installing anything."""
    info = system_info()
    problems = runtime_problems(info)
    if problems:
        return {"ok": False, "platform": info, "problems": problems}
    explicit_chrome = chrome or os.environ.get("AUTOSKILL_CHROMIUM")
    previous_explicit, _ = paths._configured_binary("chrome", "AUTOSKILL_CHROMIUM", explicit_only=True)
    candidates = [explicit_chrome or paths.chrome(bundled=True)]
    if not explicit_chrome:
        candidates.extend(shutil.which(name) for name in ("chromium", "chromium-browser", "google-chrome"))
    attempted = []
    for index, browser in enumerate(dict.fromkeys(candidates)):
        check = binary_status(browser)
        attempted.append(check)
        if not check["ok"]:
            continue
        path = Path(check["path"]).absolute()
        value = path.relative_to(paths.VENDOR).as_posix() if path.is_relative_to(paths.VENDOR) else str(path)
        file = paths.runtime_settings_file()
        settings = {"chrome": value, "browser_selection": "explicit" if index == 0 and (explicit_chrome or previous_explicit) else "detected"}
        with maintenance.access(paths.workspace()), named_lock("runtime-settings", paths.runtime_target()):
            store.write(file, settings)
        return {"ok": True, "platform": info, "browser": check,
                "settings": str(file), "next": "autoskill/autoskill doctor --launch，然后在 DSH 安装解压根目录"}
    return {"ok": False, "platform": info, "attempts": attempted,
            "hint": "UOS 可运行 sh setup-linux.sh --chromium /绝对路径/chromium。具体缺失库见 attempts。"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chromium")
    parser.add_argument("--launch", action="store_true", help="also launch Playwright on a local fixture")
    args = parser.parse_args()
    result = configure(args.chromium)
    if args.launch and result["ok"]:
        from .cli import doctor
        result["doctor"] = doctor(True)
        result["ok"] = result["doctor"]["ok"]
    print(json.dumps(result, ensure_ascii=False, indent=2))  # noqa: T201  # The command emits its JSON result.
    return 0 if result["ok"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
