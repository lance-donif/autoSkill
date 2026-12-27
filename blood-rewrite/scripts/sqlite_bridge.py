#!/usr/bin/env python3
"""Minimal SQLite persistence bridge for autoskill_server using database-schema.sql.

Usage:
  sqlite_bridge.py load <db_path>
  sqlite_bridge.py save <db_path> <state_json_path>
"""
import json
import sqlite3
import sys
import time
from pathlib import Path

SCHEMA_PATH = Path(__file__).resolve().parent.parent / "schema" / "database-schema.sql"

EXTRA_SCHEMA = """
CREATE TABLE IF NOT EXISTS knowledge (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS recordings (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  steps_json TEXT NOT NULL DEFAULT '[]',
  generated_script TEXT NOT NULL DEFAULT ''
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS project_environments (
  project_id TEXT PRIMARY KEY,
  active_environment_id TEXT NOT NULL DEFAULT '',
  environments_json TEXT NOT NULL DEFAULT '[]'
) WITHOUT ROWID;
"""


def connect(db_path: str) -> sqlite3.Connection:
    p = Path(db_path)
    p.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(p), timeout=10.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA foreign_keys=OFF;")
    if SCHEMA_PATH.exists():
        conn.executescript(SCHEMA_PATH.read_text(encoding="utf-8"))
    conn.executescript(EXTRA_SCHEMA)
    return conn


def load_state(db_path: str) -> dict:
    conn = connect(db_path)
    try:
        envs_map = {}
        for row in conn.execute("SELECT project_id, active_environment_id, environments_json FROM project_environments"):
            envs_map[row["project_id"]] = {
                "active_environment_id": row["active_environment_id"],
                "environments": json.loads(row["environments_json"] or "[]"),
            }

        projects = []
        for row in conn.execute("SELECT id, name, base_url FROM projects ORDER BY id"):
            ev = envs_map.get(row["id"], {})
            projects.append({
                "id": row["id"],
                "name": row["name"],
                "base_url": row["base_url"] or "",
                "environments": ev.get("environments", []),
                "active_environment_id": ev.get("active_environment_id", ""),
            })

        defs_map = {}
        for row in conn.execute("SELECT project_id, case_id, payload FROM case_definitions"):
            defs_map[(row["project_id"], row["case_id"])] = json.loads(row["payload"] or "{}")

        cases = []
        for row in conn.execute("SELECT project_id, case_id, title, kind FROM cases ORDER BY project_id, case_id"):
            d = defs_map.get((row["project_id"], row["case_id"]), {})
            cases.append({
                "id": row["case_id"],
                "project_id": row["project_id"],
                "title": row["title"],
                "kind": row["kind"],
                "oracle_status": int(d.get("oracle_status", 0)),
                "json_checks": int(d.get("json_checks", 0)),
                "side_effects": int(d.get("side_effects", 0)),
            })

        runs = []
        for row in conn.execute("SELECT id, project_id, case_ids, status, reason FROM runs ORDER BY id"):
            cids = json.loads(row["case_ids"] or "[]")
            runs.append({
                "id": row["id"],
                "project_id": row["project_id"],
                "case_id": cids[0] if cids else "",
                "status": row["status"],
                "reason": row["reason"] or "",
            })

        deliveries = []
        for row in conn.execute("SELECT id, state, receipt, reason FROM host_outbox ORDER BY id"):
            deliveries.append({
                "id": row["id"],
                "state": row["state"],
                "receipt": row["receipt"] or "",
                "reason": row["reason"] or "",
            })

        knowledge = [
            {"id": row["id"], "content": row["content"]}
            for row in conn.execute("SELECT id, content FROM knowledge ORDER BY id")
        ]

        recordings = []
        for row in conn.execute("SELECT id, project_id, case_id, title, status, steps_json, generated_script FROM recordings ORDER BY id"):
            recordings.append({
                "id": row["id"],
                "project_id": row["project_id"],
                "case_id": row["case_id"],
                "title": row["title"],
                "status": row["status"],
                "steps": json.loads(row["steps_json"] or "[]"),
                "generated_script": row["generated_script"] or "",
            })

        tasks = []
        for row in conn.execute("SELECT id, project_id, title, case_ids, enabled, rule, next_due FROM tasks ORDER BY id"):
            tasks.append({
                "id": row["id"],
                "project_id": row["project_id"],
                "title": row["title"],
                "case_ids": json.loads(row["case_ids"] or "[]"),
                "enabled": bool(row["enabled"]),
                "rule_text": row["rule"] or "",
                "next_due": row["next_due"] or "",
                "revision": 1,
            })

        return {
            "projects": projects,
            "cases": cases,
            "runs": runs,
            "deliveries": deliveries,
            "knowledge": knowledge,
            "recordings": recordings,
            "tasks": tasks,
        }
    finally:
        conn.close()


def save_state(db_path: str, state_json_path: str) -> None:
    raw = Path(state_json_path).read_text(encoding="utf-8")
    state = json.loads(raw)
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    conn = connect(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("DELETE FROM project_environments")
        conn.execute("DELETE FROM case_definitions")
        conn.execute("DELETE FROM cases")
        conn.execute("DELETE FROM runs")
        conn.execute("DELETE FROM host_outbox")
        conn.execute("DELETE FROM projects")
        conn.execute("DELETE FROM knowledge")
        conn.execute("DELETE FROM recordings")
        conn.execute("DELETE FROM tasks")

        for p in state.get("projects", []):
            conn.execute(
                "INSERT INTO projects (id, name, category, base_url, created_at, updated_at) VALUES (?, ?, '', ?, ?, ?)",
                (p["id"], p["name"], p.get("base_url", ""), now, now),
            )
            conn.execute(
                "INSERT INTO project_environments (project_id, active_environment_id, environments_json) VALUES (?, ?, ?)",
                (p["id"], p.get("active_environment_id", ""), json.dumps(p.get("environments", []), ensure_ascii=False)),
            )

        for idx, c in enumerate(state.get("cases", [])):
            conn.execute(
                "INSERT INTO cases (project_id, case_id, kind, title, created_at) VALUES (?, ?, ?, ?, ?)",
                (c.get("project_id", ""), c["id"], c.get("kind", "ui"), c.get("title", ""), now),
            )
            payload = json.dumps({
                "oracle_status": int(c.get("oracle_status", 0)),
                "json_checks": int(c.get("json_checks", 0)),
                "side_effects": int(c.get("side_effects", 0)),
            })
            conn.execute(
                "INSERT INTO case_definitions (project_id, case_id, position, kind, payload) VALUES (?, ?, ?, ?, ?)",
                (c.get("project_id", ""), c["id"], idx, c.get("kind", "ui"), payload),
            )

        for r in state.get("runs", []):
            cid = r.get("case_id", "")
            conn.execute(
                "INSERT INTO runs (id, project_id, engine, case_ids, status, reason, created_at) VALUES (?, ?, 'blood', ?, ?, ?, ?)",
                (r["id"], r.get("project_id", ""), json.dumps([cid] if cid else []), r.get("status", "queued"), r.get("reason", ""), now),
            )

        for d in state.get("deliveries", []):
            conn.execute(
                "INSERT INTO host_outbox (id, task_id, occurrence_id, host, payload, state, receipt, reason, created_at, updated_at) VALUES (?, '', ?, 'blood', '{}', ?, ?, ?, ?, ?)",
                (d["id"], d["id"], d.get("state", "pending"), d.get("receipt", ""), d.get("reason", ""), now, now),
            )

        for k in state.get("knowledge", []):
            conn.execute("INSERT INTO knowledge (id, content) VALUES (?, ?)", (k["id"], k.get("content", "")))

        for rec in state.get("recordings", []):
            conn.execute(
                "INSERT INTO recordings (id, project_id, case_id, title, status, steps_json, generated_script) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    rec["id"], rec.get("project_id", ""), rec.get("case_id", ""),
                    rec.get("title", ""), rec.get("status", "recording"),
                    json.dumps(rec.get("steps", []), ensure_ascii=False),
                    rec.get("generated_script", ""),
                ),
            )

        for t in state.get("tasks", []):
            conn.execute(
                "INSERT INTO tasks (id, project_id, title, engine, case_ids, rule, enabled, next_due, created_at, updated_at) VALUES (?, ?, ?, 'blood', ?, ?, ?, ?, ?, ?)",
                (
                    t["id"], t.get("project_id", ""), t.get("title", ""),
                    json.dumps(t.get("case_ids", []), ensure_ascii=False),
                    t.get("rule_text", ""),
                    1 if t.get("enabled", True) else 0,
                    t.get("next_due", ""),
                    now, now,
                ),
            )

        conn.execute("UPDATE state_revision SET revision = revision + 1 WHERE id = 1")
        conn.execute("COMMIT")
    except Exception:
        conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


def main() -> int:
    if len(sys.argv) < 3:
        sys.stderr.write("usage: sqlite_bridge.py <load|save> <db_path> [state_json_path]\n")
        return 2
    cmd = sys.argv[1]
    db_path = sys.argv[2]
    if cmd == "load":
        sys.stdout.write(json.dumps(load_state(db_path), ensure_ascii=False))
        return 0
    if cmd == "save" and len(sys.argv) >= 4:
        save_state(db_path, sys.argv[3])
        return 0
    sys.stderr.write("invalid arguments\n")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
