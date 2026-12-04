"""Build and verify self-contained offline ZIP packages for autoSkill v3."""
from __future__ import annotations

import argparse
import hashlib
import os
import platform
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEPS = [
    "httpx==0.28.1",
    "locust==2.47.0",
    "numpy==2.0.2",
    "onnxruntime==1.19.2",
    "openpyxl==3.1.5",
    "pillow==11.3.0",
    "playwright==1.62.0",
    "starlette==0.46.2",
    "uvicorn==0.34.0",
]


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def build_bundle(target: str, out_zip: Path, include_runtime: bool = True) -> Path:
    staging = ROOT / ".build_v3" / target
    if staging.exists():
        shutil.rmtree(staging)
    staging.mkdir(parents=True, exist_ok=True)

    for rel in ("autoskill_v3", "plugin", "preview"):
        shutil.copytree(ROOT / rel, staging / rel, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".pytest_cache"))
    for rel in ("README.md", "package.json", "cordis.patch.yml", "pyproject.toml"):
        if (ROOT / rel).exists():
            shutil.copy2(ROOT / rel, staging / rel)

    if include_runtime:
        vendor_py_dir = staging / "autoskill_v3" / "vendor" / target / "python"
        vendor_py_dir.mkdir(parents=True, exist_ok=True)
        if target.startswith("windows") and platform.system() == "Windows":
            shutil.copytree(Path(sys.base_prefix), vendor_py_dir, dirs_exist_ok=True, ignore=shutil.ignore_patterns("__pycache__"))
            py_exe = vendor_py_dir / "python.exe"
        else:
            subprocess.run([sys.executable, "-m", "venv", "--copies", str(vendor_py_dir)], check=True)
            py_exe = vendor_py_dir / ("Scripts/python.exe" if target.startswith("windows") else "bin/python3")

        subprocess.run([str(py_exe), "-m", "pip", "install", "--no-cache-dir", *DEPS], check=True)
        browsers_dir = staging / "autoskill_v3" / "vendor" / target / "browsers"
        env = os.environ.copy()
        env["PLAYWRIGHT_BROWSERS_PATH"] = str(browsers_dir)
        subprocess.run([str(py_exe), "-m", "playwright", "install", "chromium"], env=env, check=True)

    # Write SHA256SUMS.txt for bundled source & model files
    sums = []
    for f in sorted(staging.rglob("*")):
        if f.is_file() and "vendor/" not in f.relative_to(staging).as_posix():
            sums.append(f"{_sha256(f)}  {f.relative_to(staging).as_posix()}")
    (staging / "SHA256SUMS.txt").write_text("\n".join(sums) + "\n", encoding="utf-8")

    out_zip.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for f in sorted(staging.rglob("*")):
            if f.is_file() or f.is_symlink():
                arc = f.relative_to(staging).as_posix()
                if f.is_symlink():
                    zi = zipfile.ZipInfo(arc)
                    zi.create_system = 3
                    zi.external_attr = (0o120777 << 16)
                    zf.writestr(zi, os.readlink(f))
                else:
                    zi = zipfile.ZipInfo.from_file(f, arc)
                    zi.external_attr = (f.stat().st_mode & 0xFFFF) << 16
                    zf.writestr(zi, f.read_bytes())

    # Verify ZIP CRC integrity and write external .sha256
    with zipfile.ZipFile(out_zip, "r") as zf:
        bad = zf.testzip()
        if bad is not None:
            raise RuntimeError(f"Corrupt ZIP member: {bad}")
    digest = _sha256(out_zip)
    out_zip.with_suffix(".zip.sha256").write_text(f"{digest}  {out_zip.name}\n", encoding="utf-8")
    shutil.rmtree(staging, ignore_errors=True)
    return out_zip


def main() -> int:
    parser = argparse.ArgumentParser(description="Build standalone autoSkill v3 offline bundle")
    parser.add_argument("--target", choices=["windows-x64", "linux-x64", "linux-arm64"], required=True)
    parser.add_argument("-o", "--output", required=True)
    parser.add_argument("--no-runtime", action="store_true", help="Package source/assets only (for CI dry-run)")
    args = parser.parse_args()
    out = build_bundle(args.target, Path(args.output).resolve(), include_runtime=not args.no_runtime)
    print(f"Built & verified offline bundle: {out} ({out.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
