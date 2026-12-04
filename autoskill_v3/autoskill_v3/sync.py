"""Single-ZIP sync export/import between local and cloud isomorphic nodes."""
from __future__ import annotations

import hashlib
import json
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def export_bundle(project_dir: str | Path, out_zip: str | Path) -> dict[str, Any]:
    root = Path(project_dir).resolve()
    out = Path(out_zip).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)

    manifest: dict[str, Any] = {
        "format": "autoskill-v3-sync",
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "files": {},
    }

    include_globs = ["autoskill.yaml", "specs/*.yaml", "cases/verified/*.py"]
    files_to_pack: list[Path] = []
    for pattern in include_globs:
        files_to_pack.extend(sorted(root.glob(pattern)))

    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for f in files_to_pack:
            rel = f.relative_to(root).as_posix()
            if rel == ".env.local":
                continue
            manifest["files"][rel] = _sha256(f)
            zf.write(f, arcname=rel)
        zf.writestr("manifest.json", json.dumps(manifest, indent=2, ensure_ascii=False))

    return {"ok": True, "bundle": str(out), "file_count": len(manifest["files"])}


def import_bundle(project_dir: str | Path, bundle_zip: str | Path, overwrite: bool = False) -> dict[str, Any]:
    root = Path(project_dir).resolve()
    zf_path = Path(bundle_zip).resolve()
    imported: list[str] = []
    conflicts: list[str] = []

    with zipfile.ZipFile(zf_path, "r") as zf:
        manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
        for rel, remote_hash in (manifest.get("files") or {}).items():
            if rel == ".env.local" or ".." in rel:
                continue
            dest = root / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            if dest.exists() and not overwrite:
                if _sha256(dest) != remote_hash:
                    conflicts.append(rel)
                    continue
            dest.write_bytes(zf.read(rel))
            imported.append(rel)

    return {"ok": len(conflicts) == 0, "imported": imported, "conflicts": conflicts}
