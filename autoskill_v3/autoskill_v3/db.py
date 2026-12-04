"""SQLite WAL database with write-time pre-aggregation for fast isomorphic reads."""
from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


SCHEMA_SQL = """
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;

CREATE TABLE IF NOT EXISTS projects (
    project_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    env_name TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    total_cases INTEGER NOT NULL,
    pass_count INTEGER NOT NULL,
    fail_count INTEGER NOT NULL,
    blocked_count INTEGER NOT NULL,
    not_run_count INTEGER NOT NULL,
    flaky_count INTEGER NOT NULL,
    unverified_count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS case_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    env_name TEXT NOT NULL,
    case_id TEXT NOT NULL,
    title TEXT NOT NULL,
    module TEXT NOT NULL,
    priority TEXT NOT NULL,
    status TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    message TEXT NOT NULL,
    evidence_path TEXT NOT NULL,
    executed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_case_results_run ON case_results(run_id);

-- Pre-aggregated table 1: latest state per (project, env, case)
CREATE TABLE IF NOT EXISTS case_latest_state (
    project_id TEXT NOT NULL,
    env_name TEXT NOT NULL,
    case_id TEXT NOT NULL,
    title TEXT NOT NULL,
    module TEXT NOT NULL,
    priority TEXT NOT NULL,
    status TEXT NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL,
    last_run_id TEXT NOT NULL,
    message TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project_id, env_name, case_id)
);

CREATE INDEX IF NOT EXISTS idx_latest_proj_env ON case_latest_state(project_id, env_name, status);

-- Pre-aggregated table 2: daily summary metrics
CREATE TABLE IF NOT EXISTS daily_project_metrics (
    project_id TEXT NOT NULL,
    env_name TEXT NOT NULL,
    stat_date TEXT NOT NULL,
    run_count INTEGER NOT NULL DEFAULT 0,
    pass_count INTEGER NOT NULL DEFAULT 0,
    fail_count INTEGER NOT NULL DEFAULT 0,
    blocked_count INTEGER NOT NULL DEFAULT 0,
    avg_duration_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, env_name, stat_date)
);

CREATE TABLE IF NOT EXISTS bugs (
    bug_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    env_name TEXT NOT NULL,
    case_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    title TEXT NOT NULL,
    expected TEXT NOT NULL,
    actual TEXT NOT NULL,
    evidence_path TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL
);
"""


class StateDB:
    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA_SQL)

    def close(self) -> None:
        self.conn.close()

    def record_run(
        self,
        *,
        run_id: str,
        project_id: str,
        env_name: str,
        started_at: str,
        finished_at: str,
        duration_ms: int,
        results: list[dict[str, Any]],
    ) -> None:
        counts = {k: 0 for k in ("pass", "fail", "blocked", "not_run", "flaky", "unverified")}
        for r in results:
            st = r["status"].lower()
            if st in counts:
                counts[st] += 1
            else:
                counts["fail"] += 1

        stat_date = finished_at[:10]
        with self.conn:
            self.conn.execute(
                "INSERT OR REPLACE INTO projects(project_id, name, updated_at) VALUES (?, ?, ?)",
                (project_id, project_id, finished_at),
            )
            self.conn.execute(
                """INSERT INTO runs(
                    run_id, project_id, env_name, started_at, finished_at, duration_ms,
                    total_cases, pass_count, fail_count, blocked_count, not_run_count, flaky_count, unverified_count
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    run_id, project_id, env_name, started_at, finished_at, duration_ms,
                    len(results), counts["pass"], counts["fail"], counts["blocked"],
                    counts["not_run"], counts["flaky"], counts["unverified"],
                ),
            )
            for r in results:
                self.conn.execute(
                    """INSERT INTO case_results(
                        run_id, project_id, env_name, case_id, title, module, priority,
                        status, duration_ms, message, evidence_path, executed_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        run_id, project_id, env_name, r["case_id"], r.get("title", r["case_id"]),
                        r.get("module", "General"), r.get("priority", "P1"), r["status"],
                        int(r.get("duration_ms", 0)), r.get("message", ""), r.get("evidence_path", ""),
                        finished_at,
                    ),
                )
                self.conn.execute(
                    """INSERT OR REPLACE INTO case_latest_state(
                        project_id, env_name, case_id, title, module, priority, status,
                        verified, duration_ms, last_run_id, message, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        project_id, env_name, r["case_id"], r.get("title", r["case_id"]),
                        r.get("module", "General"), r.get("priority", "P1"), r["status"],
                        1 if r["status"] == "pass" else 0,
                        int(r.get("duration_ms", 0)), run_id, r.get("message", ""), finished_at,
                    ),
                )
                if r["status"] in ("fail", "blocked"):
                    bug_id = f"BUG-{r['case_id']}-{run_id[-6:]}"
                    self.conn.execute(
                        """INSERT OR REPLACE INTO bugs(
                            bug_id, project_id, env_name, case_id, run_id, title,
                            expected, actual, evidence_path, status, created_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)""",
                        (
                            bug_id, project_id, env_name, r["case_id"], run_id,
                            r.get("title", r["case_id"]), r.get("expected", ""),
                            r.get("message", ""), r.get("evidence_path", ""), finished_at,
                        ),
                    )
            self.conn.execute(
                """INSERT INTO daily_project_metrics(
                    project_id, env_name, stat_date, run_count, pass_count, fail_count, blocked_count, avg_duration_ms
                ) VALUES (?, ?, ?, 1, ?, ?, ?, ?)
                ON CONFLICT(project_id, env_name, stat_date) DO UPDATE SET
                    run_count = run_count + 1,
                    pass_count = pass_count + excluded.pass_count,
                    fail_count = fail_count + excluded.fail_count,
                    blocked_count = blocked_count + excluded.blocked_count,
                    avg_duration_ms = (avg_duration_ms * run_count + excluded.avg_duration_ms) / (run_count + 1)
                """,
                (project_id, env_name, stat_date, counts["pass"], counts["fail"], counts["blocked"], duration_ms),
            )

    def get_overview(self, project_id: str | None = None, env_name: str | None = None) -> dict[str, Any]:
        where = []
        params: list[Any] = []
        if project_id:
            where.append("project_id = ?")
            params.append(project_id)
        if env_name:
            where.append("env_name = ?")
            params.append(env_name)
        clause = f"WHERE {' AND '.join(where)}" if where else ""
        row = self.conn.execute(
            f"""SELECT
                COUNT(*) AS total,
                SUM(CASE WHEN status='pass' THEN 1 ELSE 0 END) AS pass_count,
                SUM(CASE WHEN status='fail' THEN 1 ELSE 0 END) AS fail_count,
                SUM(CASE WHEN status='blocked' THEN 1 ELSE 0 END) AS blocked_count,
                SUM(CASE WHEN verified=1 THEN 1 ELSE 0 END) AS verified_count
            FROM case_latest_state {clause}""",
            params,
        ).fetchone()
        recent_runs = [
            dict(r)
            for r in self.conn.execute(
                f"SELECT * FROM runs {clause} ORDER BY finished_at DESC LIMIT 10", params
            ).fetchall()
        ]
        daily = [
            dict(r)
            for r in self.conn.execute(
                f"SELECT * FROM daily_project_metrics {clause} ORDER BY stat_date DESC LIMIT 14", params
            ).fetchall()
        ]
        return {"summary": dict(row) if row else {}, "recent_runs": recent_runs, "daily_metrics": daily}

    def list_cases_paginated(
        self, project_id: str | None = None, env_name: str | None = None,
        status: str | None = None, page: int = 1, page_size: int = 20
    ) -> dict[str, Any]:
        where, params = [], []
        if project_id:
            where.append("project_id = ?")
            params.append(project_id)
        if env_name:
            where.append("env_name = ?")
            params.append(env_name)
        if status:
            where.append("status = ?")
            params.append(status)
        clause = f"WHERE {' AND '.join(where)}" if where else ""
        total = self.conn.execute(f"SELECT COUNT(*) FROM case_latest_state {clause}", params).fetchone()[0]
        offset = (max(1, page) - 1) * page_size
        rows = [
            dict(r)
            for r in self.conn.execute(
                f"SELECT * FROM case_latest_state {clause} ORDER BY case_id LIMIT ? OFFSET ?",
                [*params, page_size, offset],
            ).fetchall()
        ]
        return {"total": total, "page": page, "page_size": page_size, "items": rows}

    def list_runs_paginated(self, project_id: str | None = None, page: int = 1, page_size: int = 20) -> dict[str, Any]:
        where, params = ([], [])
        if project_id:
            where.append("project_id = ?")
            params.append(project_id)
        clause = f"WHERE {' AND '.join(where)}" if where else ""
        total = self.conn.execute(f"SELECT COUNT(*) FROM runs {clause}", params).fetchone()[0]
        offset = (max(1, page) - 1) * page_size
        rows = [
            dict(r)
            for r in self.conn.execute(
                f"SELECT * FROM runs {clause} ORDER BY finished_at DESC LIMIT ? OFFSET ?",
                [*params, page_size, offset],
            ).fetchall()
        ]
        return {"total": total, "page": page, "page_size": page_size, "items": rows}

    def list_bugs(self, project_id: str | None = None) -> list[dict[str, Any]]:
        if project_id:
            rows = self.conn.execute("SELECT * FROM bugs WHERE project_id = ? ORDER BY created_at DESC", (project_id,)).fetchall()
        else:
            rows = self.conn.execute("SELECT * FROM bugs ORDER BY created_at DESC").fetchall()
        return [dict(r) for r in rows]
