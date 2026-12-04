"""Build a self-contained offline ZIP package for autoSkill v3 (Windows x64 / Linux x64)."""
from __future__ import annotations

import argparse
import os
import platform
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def build_bundle(target: str, out_zip: Path, include_runtime: bool = True) -> Path:
    staging = ROOT / ".build_v3" / target
    if staging.exists():
        shutil.rmtree(staging)
    staging.mkdir(parents=True, exist_ok=True)

    # Copy v3 core files, plugin, preview, package.json, cordis.patch.yml, README
    for rel in ("autoskill_v3", "plugin", "preview"):
        shutil.copytree(ROOT / rel, staging / rel, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    for rel in ("README.md", "package.json", "cordis.patch.yml", "pyproject.toml"):
        if (ROOT / rel).exists():
            shutil.copy2(ROOT / rel, staging / rel)

    if include_runtime:
        vendor_py_dir = staging / "autoskill_v3" / "vendor" / target / "python"
        vendor_py_dir.mkdir(parents=True, exist_ok=True)
        # Copy current interpreter venv/prefix or install into bundled site-packages
        if target.startswith("windows") and platform.system() == "Windows":
            shutil.copytree(Path(sys.base_prefix), vendor_py_dir, dirs_exist_ok=True, ignore=shutil.ignore_patterns("__pycache__"))
            py_exe = vendor_py_dir / "python.exe"
        else:
            subprocess.run([sys.executable, "-m", "venv", "--copies", str(vendor_py_dir)], check=True)
            py_exe = vendor_py_dir / ("Scripts/python.exe" if target.startswith("windows") else "bin/python3")

        subprocess.run(
            [str(py_exe), "-m", "pip", "install", "--no-cache-dir",
             "httpx", "locust", "numpy", "onnxruntime", "openpyxl", "pillow", "playwright", "starlette", "uvicorn"],
            check=True,
        )
        # Bundle Chromium browser into vendor/<target>/browsers
        browsers_dir = staging / "autoskill_v3" / "vendor" / target / "browsers"
        env = os.environ.copy()
        env["PLAYWRIGHT_BROWSERS_PATH"] = str(browsers_dir)
        subprocess.run([str(py_exe), "-m", "playwright", "install", "chromium"], env=env, check=True)

    out_zip.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for f in sorted(staging.rglob("*")):
            if f.is_file():
                zf.write(f, arcname=f.relative_to(staging).as_posix())
    return out_zip


def main() -> int:
    parser = argparse.ArgumentParser(description="Build standalone autoSkill v3 offline bundle")
    parser.add_argument("--target", choices=["windows-x64", "linux-x64"], required=True)
    parser.add_argument("-o", "--output", required=True)
    parser.add_argument("--no-runtime", action="store_true", help="Package source/assets only (for CI dry-run)")
    args = parser.parse_args()
    out = build_bundle(args.target, Path(args.output).resolve(), include_runtime=not args.no_runtime)
    print(f"Built offline bundle: {out} ({out.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
