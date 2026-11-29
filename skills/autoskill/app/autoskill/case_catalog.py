"""Authoritative case definitions, ordering and reserved identities in SQLite."""
from __future__ import annotations

import json
from pathlib import Path

from . import db, paths, project_catalog
from .core import store
from .replay import ir

DATABASE_VERSION = 3
RESERVED = "deleted-case-ids.json"
EXPORTS = tuple("testcases/" + name for name in store.FILES.values())


def depends_on(item: dict) -> list[str]:
    return list(item.get("extensions", {}).get("depends_on", []))


def _check_project(project_id: str, connection) -> None:
    if not project_catalog.exists(project_id, connection):
        raise ValueError(f"项目 {project_id} 不存在")


def _read(connection, project_id: str) -> list[dict]:
    return [json.loads(row["payload"]) for row in connection.execute(
        "SELECT payload FROM case_definitions WHERE project_id=? ORDER BY kind DESC,position", (project_id,))]


def read(project_id: str, connection=None) -> list[dict]:
    if connection is not None:
        return _read(connection, project_id)
    if not db.database_path().is_file() and not (paths.workspace() / "projects").is_dir():
        project_catalog.check_id(project_id)
        raise ValueError(f"项目 {project_id} 不存在")
    with db.storage(DATABASE_VERSION) as connection:
        _check_project(project_id, connection)
        return _read(connection, project_id)


def case(project_id: str, case_id: str) -> dict:
    with db.storage(DATABASE_VERSION) as connection:
        _check_project(project_id, connection)
        row = connection.execute("SELECT payload FROM case_definitions WHERE project_id=? AND case_id=?",
                                 (project_id, case_id)).fetchone()
    if row is None:
        raise ValueError(f"用例 {case_id} 不存在")
    return json.loads(row["payload"])


def reserved(project_id: str, connection=None) -> list[str]:
    sql = "SELECT case_id FROM deleted_cases WHERE project_id=? ORDER BY case_id"
    if connection is not None:
        return [row["case_id"] for row in connection.execute(sql, (project_id,))]
    with db.storage(DATABASE_VERSION) as connection:
        return [row["case_id"] for row in connection.execute(sql, (project_id,))]


def reserve(connection, project_id: str, identities: list[str]) -> None:
    if identities:
        stamp = db.now()
        connection.executemany("INSERT OR IGNORE INTO deleted_cases(project_id,case_id,deleted_at) VALUES(?,?,?)",
                               ((project_id, identity, stamp) for identity in identities))


def from_folder(folder: Path) -> tuple[list[dict], list[str]]:
    items = []
    for kind, filename in store.FILES.items():
        file = folder / "testcases" / filename
        values = store.read(file)
        if not isinstance(values, list) or any(not isinstance(item, dict) or item.get("kind") != kind for item in values):
            raise ValueError(f"{file} 必须是对应类型的用例数组")
        items.extend(values)
    file = folder / RESERVED
    identities = store.read(file) if file.is_file() else []
    if not isinstance(identities, list) or any(not isinstance(identity, str) for identity in identities):
        raise ValueError(f"{file} 必须是用例编号数组")
    return items, identities


def documents(items: list[dict], identities: list[str]) -> dict:
    result = {f"testcases/{name}": [item for item in items if item["kind"] == kind] for kind, name in store.FILES.items()}
    if identities:
        result[RESERVED] = identities
    return result


def replace(connection, project_id: str, items: list[dict]) -> None:
    known = {row[0] for row in connection.execute("SELECT case_id FROM case_definitions WHERE project_id=?", (project_id,))}
    seen = {item["id"] for item in items}
    if len(seen) != len(items):
        raise ValueError("重复用例ID")
    connection.executemany(
        "INSERT INTO case_definitions(project_id,case_id,kind,position,payload) VALUES(?,?,?,?,?) "
        "ON CONFLICT(project_id,case_id) DO UPDATE SET kind=excluded.kind,position=excluded.position,payload=excluded.payload "
        "WHERE case_definitions.kind IS NOT excluded.kind OR case_definitions.position IS NOT excluded.position "
        "OR case_definitions.payload IS NOT excluded.payload",
        ((project_id, item["id"], item["kind"], position, json.dumps(item, ensure_ascii=False, sort_keys=True, separators=(",", ":")))
         for position, item in enumerate(items)),
    )
    connection.executemany("DELETE FROM case_definitions WHERE project_id=? AND case_id=?",
                           ((project_id, identity) for identity in sorted(known - seen)))
    _update_index(connection, project_id, items)


def migrate(connection) -> None:
    root = paths.workspace() / "projects"
    for entry in project_catalog.summaries(connection):
        project_id = entry["id"]
        try:
            items, identities = from_folder(root / project_id)
            replace(connection, project_id, items)
            reserve(connection, project_id, identities)
        except (OSError, ValueError, KeyError, TypeError) as error:
            raise ValueError(f"无法迁移项目 {project_id} 的用例：{error}") from error


def _update_index(conn, project_id: str, items: list[dict]) -> None:
    stamp = db.now()
    known = {r["case_id"]: r for r in conn.execute("SELECT * FROM cases WHERE project_id = ?", (project_id,))}
    seen = set()
    for item in items:
        seen.add(item["id"])
        old = known.get(item["id"])
        archived = item["lifecycle"] != "active"
        conn.execute(
            "INSERT INTO cases (project_id, case_id, kind, title, module, priority, category, revision, "
            "lifecycle, replayable, depends_on, created_at, archived_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT(project_id,case_id) DO UPDATE SET kind=excluded.kind,title=excluded.title,module=excluded.module,"
            "priority=excluded.priority,category=excluded.category,revision=excluded.revision,lifecycle=excluded.lifecycle,"
            "replayable=excluded.replayable,depends_on=excluded.depends_on,archived_at=excluded.archived_at "
            "WHERE cases.kind IS NOT excluded.kind OR cases.title IS NOT excluded.title OR cases.module IS NOT excluded.module "
            "OR cases.priority IS NOT excluded.priority OR cases.category IS NOT excluded.category OR cases.revision IS NOT excluded.revision "
            "OR cases.lifecycle IS NOT excluded.lifecycle OR cases.replayable IS NOT excluded.replayable OR cases.depends_on IS NOT excluded.depends_on "
            "OR cases.archived_at IS NOT excluded.archived_at",
            (project_id, item["id"], item["kind"], item["title"], item["module"], item["priority"],
             item.get("extensions", {}).get("category", ""), item["revision"], item["lifecycle"],
             int(ir.is_replayable(item)), json.dumps(depends_on(item)),
             old["created_at"] if old else stamp,
             (old["archived_at"] if old and old["archived_at"] else stamp) if archived else None),
        )
    for gone in set(known) - seen:
        conn.execute("DELETE FROM cases WHERE project_id = ? AND case_id = ?", (project_id, gone))
