"""Fetch verified runtime archives and wheels for a native offline build."""
from __future__ import annotations

import hashlib
import json
import platform
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PYTHON, PYTHON_BUILD = "3.12.10", "20250529"
AGENT_BROWSER = "0.43.0"


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def fetch(url: str, target: Path) -> dict:
    target.parent.mkdir(parents=True, exist_ok=True)
    source = target.with_name(target.name + ".source.json")
    try:
        cached = json.loads(source.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        cached = None
    if isinstance(cached, dict) and cached.get("url") == url and target.is_file() and cached.get("sha256") == sha256(target):
        return {"file": target.name, "url": url, "bytes": target.stat().st_size, "sha256": cached["sha256"]}
    partial = target.with_name(target.name + ".part")
    with urllib.request.urlopen(url, timeout=120) as response, partial.open("wb") as out:
        while block := response.read(1 << 20):
            out.write(block)
    result = {"file": target.name, "url": url, "bytes": partial.stat().st_size, "sha256": sha256(partial)}
    partial.replace(target)
    source_partial = source.with_name(source.name + ".part")
    source_partial.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    source_partial.replace(source)
    return result


def fetch_python(assets: Path, triple: str) -> dict:
    name = f"cpython-{PYTHON}+{PYTHON_BUILD}-{triple}-install_only_stripped.tar.gz"
    url = f"https://github.com/astral-sh/python-build-standalone/releases/download/{PYTHON_BUILD}/{name}"
    item = fetch(url, assets / "python" / "python.tar.gz")
    with urllib.request.urlopen(url + ".sha256", timeout=60) as response:
        expected = response.read().decode("ascii").split()[0]
    if item["sha256"] != expected:
        raise ValueError("Python archive does not match upstream SHA-256")
    return item


def fetch_locked_wheels(assets: Path, system: str, machine: str, tags: tuple[str, ...]) -> tuple[str, list[dict]]:
    # pip applies requirement markers for its interpreter even when --platform limits wheel tags.
    if (sys.platform, platform.machine().lower(), sys.version_info[:2]) != (system, machine, (3, 12)):
        raise ValueError(f"Use native CPython 3.12 on {system}/{machine} to select matching locked wheels")
    lock = ROOT / "uv.lock"
    digest = sha256(lock)
    wheels = assets / "wheels"
    wheels.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="locked-wheels-", dir=assets) as temporary:
        staging = Path(temporary)
        requirements = staging / "requirements.txt"
        subprocess.run(["uv", "export", "--locked", "--no-dev", "--no-emit-project", "--no-python-downloads",
                        "--format", "requirements-txt", "--output-file", str(requirements)], cwd=ROOT, check=True,
                       stdout=subprocess.DEVNULL)
        command = [sys.executable, "-m", "pip", "download", "--disable-pip-version-check", "--quiet",
                   "--require-hashes", "--no-deps", "--only-binary=:all:", "--implementation", "cp", "--python-version", PYTHON,
                   "--dest", str(staging), "-r", str(requirements)]
        for tag in tags:
            command.extend(("--platform", tag))
        subprocess.run(command, check=True)
        if sha256(lock) != digest:
            raise ValueError("The dependency lock changed during the asset download")
        inventory = []
        for wheel in sorted(staging.glob("*.whl")):
            inventory.append({"file": wheel.name, "bytes": wheel.stat().st_size, "sha256": sha256(wheel)})
            wheel.replace(wheels / wheel.name)
    if not inventory:
        raise ValueError("No wheels matched the offline target")
    return digest, inventory
