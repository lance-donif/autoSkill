"""Build and verify self-contained offline ZIP packages for autoSkill v3."""
from __future__ import annotations

import argparse
import hashlib
import os
import platform
import re
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TARGETS = ("windows-x64", "linux-x64", "linux-arm64")
# Everything a host needs at runtime; `preview/` is a GitHub Pages site and `tests/` stays out of the package.
RUNTIME_DIRS = ("autoskill_v3", "plugin")
RUNTIME_FILES = ("README.md", "package.json", "cordis.patch.yml", "pyproject.toml")
# v2 shipped 308-357 MB; a full Chromium plus the ONNX stack must stay well under this ceiling.
BUNDLE_BUDGET_MB = 700
INTERPRETER_EXE = re.compile(r"^python(w|3(\.\d+)*)?\.exe$", re.IGNORECASE)


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def read_dependencies() -> list[str]:
    """Single source of truth: the offline runtime installs exactly what pyproject declares."""
    text = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
    try:
        import tomllib  # Python 3.11+

        return list(tomllib.loads(text)["project"]["dependencies"])
    except ModuleNotFoundError:
        deps, inside = [], False
        for line in text.splitlines():
            stripped = line.strip()
            if stripped.startswith("dependencies"):
                inside = True
                continue
            if inside:
                if stripped.startswith("]"):
                    break
                if stripped.startswith('"') and stripped.endswith('",'):
                    deps.append(stripped[1:-2])
        if not deps:
            raise RuntimeError("No dependencies found in pyproject.toml")
        return deps


def _remove(path: Path) -> int:
    """Delete a file or tree and report the bytes reclaimed."""
    if not path.exists():
        return 0
    if path.is_file():
        size = path.stat().st_size
        path.unlink()
        return size
    size = sum(f.stat().st_size for f in path.rglob("*") if f.is_file())
    shutil.rmtree(path, ignore_errors=True)
    return size


def clear_site_packages(python_dir: Path) -> int:
    """Drop whatever the build machine already had installed; only our own dependencies belong in the bundle."""
    reclaimed = 0
    for site in list(python_dir.glob("Lib/site-packages")) + list(python_dir.glob("lib/python*/site-packages")):
        for item in site.iterdir():
            reclaimed += _remove(item)
    return reclaimed


def prune_python(python_dir: Path, windows: bool) -> int:
    """Strip what a runtime never needs: docs, tests, tk, installers, caches and packaging tools."""
    reclaimed = 0
    for name in ("Doc", "docs", "include", "tcl", "tk", "share"):
        reclaimed += _remove(python_dir / name)
    for lib in list(python_dir.glob("Lib")) + list(python_dir.glob("lib/python*")):
        for name in ("test", "idlelib", "ensurepip", "tkinter", "turtledemo"):
            reclaimed += _remove(lib / name)
    # The Windows base prefix carries the installer next to the interpreter; keep only the interpreter itself.
    for stray in python_dir.glob("*.exe"):
        if not INTERPRETER_EXE.match(stray.name):
            reclaimed += _remove(stray)
    if windows:
        reclaimed += _remove(python_dir / "Scripts")
    for site in list(python_dir.glob("Lib/site-packages")) + list(python_dir.glob("lib/python*/site-packages")):
        for pattern in ("pip", "pip-*", "setuptools", "setuptools-*", "wheel", "wheel-*"):
            for item in site.glob(pattern):
                reclaimed += _remove(item)
    for cache in list(python_dir.rglob("__pycache__")):
        reclaimed += _remove(cache)
    return reclaimed


def prune_browsers(browsers_dir: Path) -> int:
    """Keep full Chromium only: headless runs through channel=chromium and headed needs the full build."""
    reclaimed = 0
    for pattern in ("chromium_headless_shell-*", "ffmpeg-*"):
        for item in browsers_dir.glob(pattern):
            reclaimed += _remove(item)
    return reclaimed


def build_bundle(target: str, out_zip: Path, include_runtime: bool = True) -> Path:
    if target not in TARGETS:
        raise ValueError(f"Unknown target: {target}")
    staging = ROOT / ".build_v3" / target
    if staging.exists():
        shutil.rmtree(staging)
    staging.mkdir(parents=True, exist_ok=True)

    for rel in RUNTIME_DIRS:
        shutil.copytree(ROOT / rel, staging / rel, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".pytest_cache", "vendor"))
    for rel in RUNTIME_FILES:
        if (ROOT / rel).exists():
            shutil.copy2(ROOT / rel, staging / rel)

    if include_runtime:
        deps = read_dependencies()
        windows = target.startswith("windows")
        vendor_py_dir = staging / "autoskill_v3" / "vendor" / target / "python"
        vendor_py_dir.mkdir(parents=True, exist_ok=True)
        if windows and platform.system() == "Windows":
            shutil.copytree(Path(sys.base_prefix), vendor_py_dir, dirs_exist_ok=True, ignore=shutil.ignore_patterns("__pycache__"))
            # The runner image ships its own packages (sympy, pywin32, pytest...); start from an empty site-packages.
            cleared = clear_site_packages(vendor_py_dir) / 1048576
            print(f"Cleared {cleared:.1f} MB of build-machine packages before installing dependencies")
            py_exe = vendor_py_dir / "python.exe"
        else:
            subprocess.run([sys.executable, "-m", "venv", "--copies", str(vendor_py_dir)], check=True)
            py_exe = vendor_py_dir / ("Scripts/python.exe" if windows else "bin/python3")

        subprocess.run([str(py_exe), "-m", "pip", "install", "--no-cache-dir", *deps], check=True)
        browsers_dir = staging / "autoskill_v3" / "vendor" / target / "browsers"
        env = os.environ.copy()
        env["PLAYWRIGHT_BROWSERS_PATH"] = str(browsers_dir)
        subprocess.run([str(py_exe), "-m", "playwright", "install", "chromium"], env=env, check=True)

        python_mb = prune_python(vendor_py_dir, windows) / 1048576
        browser_mb = prune_browsers(browsers_dir) / 1048576
        print(f"Pruned {python_mb:.1f} MB from the Python runtime and {browser_mb:.1f} MB of unused browsers")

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

    with zipfile.ZipFile(out_zip, "r") as zf:
        bad = zf.testzip()
        if bad is not None:
            raise RuntimeError(f"Corrupt ZIP member: {bad}")
        names = set(zf.namelist())
        required = {"package.json", "plugin/index.mjs", "autoskill_v3/SKILL.md", "autoskill_v3/autoskill_v3/host.py"}
        missing = required - names
        if missing:
            raise RuntimeError(f"Bundle is missing required members: {sorted(missing)}")
        if include_runtime:
            report_bundle(zf, out_zip)
    digest = _sha256(out_zip)
    out_zip.with_suffix(".zip.sha256").write_text(f"{digest}  {out_zip.name}\n", encoding="utf-8")
    shutil.rmtree(staging, ignore_errors=True)
    return out_zip


def report_bundle(zf: zipfile.ZipFile, out_zip: Path) -> None:
    """Print where the bytes went and refuse to ship a bundle that regrew past the budget."""
    groups: dict[str, int] = {}
    for info in zf.infolist():
        parts = info.filename.split("/")
        key = "/".join(parts[:4]) if parts[:2] == ["autoskill_v3", "vendor"] else "/".join(parts[:2])
        groups[key] = groups.get(key, 0) + info.file_size
    size_mb = out_zip.stat().st_size / 1048576
    print(f"Bundle {out_zip.name}: {size_mb:.1f} MB compressed")
    for key, size in sorted(groups.items(), key=lambda item: -item[1])[:8]:
        print(f"  {size / 1048576:8.1f} MB  {key}")
    if size_mb > BUNDLE_BUDGET_MB:
        raise RuntimeError(f"Bundle is {size_mb:.1f} MB, over the {BUNDLE_BUDGET_MB} MB budget; prune the runtime before shipping.")
    banned = [name for name in zf.namelist()
              if "chromium_headless_shell" in name or "/Doc/" in name or "/Lib/test/" in name or "/idlelib/" in name]
    if banned:
        raise RuntimeError(f"Bundle still contains pruned content, e.g. {banned[:3]}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Build standalone autoSkill v3 offline bundle")
    parser.add_argument("--target", choices=list(TARGETS), required=True)
    parser.add_argument("-o", "--output", required=True)
    parser.add_argument("--no-runtime", action="store_true", help="Package source/assets only (for CI dry-run)")
    args = parser.parse_args()
    out = build_bundle(args.target, Path(args.output).resolve(), include_runtime=not args.no_runtime)
    print(f"Built & verified offline bundle: {out} ({out.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
