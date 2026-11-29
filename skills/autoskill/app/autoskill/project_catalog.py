"""Authoritative project metadata, configuration and login definitions."""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import NamedTuple

from . import db, paths

DATABASE_VERSION = 2
ID = re.compile(r"[a-z0-9][a-z0-9-]{0,47}")
FILES = ("project.json", "qa-config.json", "auth.json")


class Documents(NamedTuple):
    metadata: dict
    config: dict
    auth: dict


def from_folder(folder: Path) -> Documents:
    values = []
    for name in FILES:
        file = folder / name
        try:
            value = json.loads(file.read_text(encoding="utf-8"))
        except FileNotFoundError:
            if name != "auth.json":
                raise
            value = {}
        if not isinstance(value, dict):
            raise ValueError(f"{file} 必须是 JSON 对象")
        values.append(value)
    return Documents(*values)


def _has_data_root() -> bool:
    return db.database_path().is_file() or (paths.workspace() / "projects").is_dir()


def check_id(project_id: str) -> None:
    if not ID.fullmatch(project_id or ""):
        raise ValueError("项目标识只能使用小写字母、数字和短横线")


def _read(connection, project_id: str) -> Documents:
    row = connection.execute("SELECT metadata,config,auth FROM project_documents WHERE project_id=?", (project_id,)).fetchone()
    if row is None:
        raise ValueError(f"项目 {project_id} 不存在")
    return Documents(*(json.loads(value) for value in row))


def read(project_id: str, connection=None) -> Documents:
    check_id(project_id)
    if connection is not None:
        return _read(connection, project_id)
    if not _has_data_root():
        raise ValueError(f"项目 {project_id} 不存在")
    with db.storage(DATABASE_VERSION) as connection:
        return _read(connection, project_id)


def _exists(connection, project_id: str) -> bool:
    return connection.execute("SELECT 1 FROM project_documents WHERE project_id=?", (project_id,)).fetchone() is not None


def exists(project_id: str, connection=None) -> bool:
    check_id(project_id)
    if connection is not None:
        return _exists(connection, project_id)
    if not _has_data_root():
        return False
    with db.storage(DATABASE_VERSION) as connection:
        return _exists(connection, project_id)


def _summaries(connection) -> list[dict]:
    return [dict(row) for row in connection.execute(
        "SELECT p.id,p.name,p.base_url,d.config FROM project_documents d JOIN projects p ON p.id=d.project_id ORDER BY p.id")]


def summaries(connection=None) -> list[dict]:
    if connection is not None:
        return _summaries(connection)
    if not _has_data_root():
        return []
    with db.storage(DATABASE_VERSION) as connection:
        return _summaries(connection)


def count() -> int:
    if not _has_data_root():
        return 0
    with db.storage(DATABASE_VERSION) as connection:
        return connection.execute("SELECT COUNT(*) FROM project_documents").fetchone()[0]


def put(connection, project_id: str, documents: Documents) -> None:
    metadata, config, _auth = documents
    stamp = db.now()
    connection.execute(
        "INSERT INTO projects (id,name,category,base_url,created_at,updated_at) VALUES(?,?,?,?,?,?) "
        "ON CONFLICT(id) DO UPDATE SET name=excluded.name,category=excluded.category, "
        "base_url=excluded.base_url,updated_at=excluded.updated_at WHERE "
        "projects.name IS NOT excluded.name OR projects.category IS NOT excluded.category OR projects.base_url IS NOT excluded.base_url",
        (project_id, metadata.get("name") or project_id, metadata.get("category", ""), config.get("base_url", ""),
         metadata.get("created_at") or stamp, stamp),
    )
    payloads = [json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")) for value in documents]
    connection.execute(
        "INSERT INTO project_documents(project_id,metadata,config,auth) VALUES(?,?,?,?) "
        "ON CONFLICT(project_id) DO UPDATE SET metadata=excluded.metadata,config=excluded.config,auth=excluded.auth WHERE "
        "project_documents.metadata IS NOT excluded.metadata OR project_documents.config IS NOT excluded.config "
        "OR project_documents.auth IS NOT excluded.auth",
        (project_id, *payloads),
    )


def migrate(connection) -> None:
    root = paths.workspace() / "projects"
    if not root.is_dir():
        return
    for folder in sorted(root.iterdir()):
        if ID.fullmatch(folder.name) and (folder / "project.json").is_file():
            try:
                documents = from_folder(folder)
            except (OSError, ValueError) as error:
                raise ValueError(f"无法迁移项目 {folder.name} 的配置：{error}") from error
            put(connection, folder.name, documents)
