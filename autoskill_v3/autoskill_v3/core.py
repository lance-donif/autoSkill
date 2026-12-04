"""autoSkill v3 core: config, unified UI+API RunContext, SQLite WAL pre-aggregation, spec/Excel, and ZIP sync."""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import uuid
import zipfile

def _load_yaml_or_json(text: str) -> Any:
    """Specs and configs are written as JSON; real YAML from older versions or hand edits still loads."""
    s = text.strip()
    if not s:
        return {}
    try:
        return json.loads(s)
    except json.JSONDecodeError:
        pass
    try:
        import yaml  # type: ignore
    except ImportError as exc:  # pragma: no cover - only legacy YAML needs PyYAML
        raise ValueError("这个文件是 YAML，但当前环境没有 PyYAML；请把它改成 JSON，或安装 PyYAML。") from exc
    return yaml.safe_load(s) or {}


def _dump_yaml_or_json(data: Any) -> str:
    """Always emit JSON: it is a subset of YAML, so a machine with PyYAML writes byte-identical files to one without."""
    return json.dumps(data, indent=2, ensure_ascii=False)
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any


# --- Config & Secrets ---

@dataclass
class EnvConfig:
    name: str
    ui_base_url: str
    api_base_url: str = ""
    insecure_tls: bool = False
    headless: bool = True
    timeout_ms: int = 10000
    vars: dict[str, Any] = field(default_factory=dict)


@dataclass
class ProjectConfig:
    project: str
    root_dir: Path
    default_env: str = "default"
    environments: dict[str, EnvConfig] = field(default_factory=dict)
    secrets: dict[str, str] = field(default_factory=dict)

    def get_env(self, env_name: str | None = None) -> EnvConfig:
        name = env_name or self.default_env
        if name not in self.environments:
            raise KeyError(f"Environment '{name}' not found. Available: {', '.join(self.environments) or '(none)'}")
        return self.environments[name]


def _load_dotenv(env_file: Path) -> dict[str, str]:
    secrets: dict[str, str] = {}
    if not env_file.exists():
        return secrets
    for line in env_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            secrets[k.strip()] = v.strip().strip('"').strip("'")
    return secrets


def load_project_config(project_dir: str | Path) -> ProjectConfig:
    root = Path(project_dir).resolve()
    cfg_path = root / "autoskill.yaml"
    if not cfg_path.exists():
        raise FileNotFoundError(f"Missing autoskill.yaml in {root}")
    raw = _load_yaml_or_json(cfg_path.read_text(encoding="utf-8")) or {}
    envs: dict[str, EnvConfig] = {}
    for name, d in (raw.get("environments") or {}).items():
        d = d or {}
        envs[name] = EnvConfig(
            name=name,
            ui_base_url=str(d.get("ui_base_url") or "").rstrip("/"),
            api_base_url=str(d.get("api_base_url") or d.get("ui_base_url") or "").rstrip("/"),
            insecure_tls=bool(d.get("insecure_tls", False)),
            headless=bool(d.get("headless", True)),
            timeout_ms=int(d.get("timeout_ms", 10000)),
            vars=dict(d.get("vars") or {}),
        )
    default_env = str(raw.get("default_env") or "default")
    if default_env not in envs and envs:
        default_env = next(iter(envs))
    secrets = _load_dotenv(root / ".env.local")
    for k, v in os.environ.items():
        if k.startswith("AUTOSKILL_SECRET_"):
            secrets[k[17:]] = v
    return ProjectConfig(str(raw.get("project") or root.name), root, default_env, envs, secrets)


def init_project_files(project_dir: str | Path, project_name: str, ui_url: str, api_url: str = "", insecure_tls: bool = False) -> Path:
    root = Path(project_dir).resolve()
    for sub in ("specs", "cases/draft", "cases/verified", "bugs", ".autoskill/evidence"):
        (root / sub).mkdir(parents=True, exist_ok=True)
    cfg_path = root / "autoskill.yaml"
    if not cfg_path.exists():
        data = {
            "project": project_name,
            "default_env": "default",
            "environments": {
                "default": {
                    "ui_base_url": ui_url.rstrip("/"),
                    "api_base_url": (api_url or ui_url).rstrip("/"),
                    "insecure_tls": insecure_tls,
                    "headless": True,
                    "timeout_ms": 15000,
                    "vars": {},
                }
            },
        }
        cfg_path.write_text(_dump_yaml_or_json(data), encoding="utf-8")
    return cfg_path


# --- Unified UI + API RunContext ---

class RunContext:
    def __init__(self, project: ProjectConfig, env: EnvConfig, browser_context: Any, page: Any, shared_store: dict[str, Any]) -> None:
        self.project = project
        self.env = env
        self.browser_context = browser_context
        self.page = page
        self.api: Any = browser_context.request
        self._shared = shared_store
        self.rand = uuid.uuid4().hex[:8]

    def ui_url(self, path: str = "") -> str:
        if path.startswith(("http://", "https://")):
            return path
        return self.env.ui_base_url if not path else f"{self.env.ui_base_url}/{path.lstrip('/')}"

    def api_url(self, path: str = "") -> str:
        if path.startswith(("http://", "https://")):
            return path
        return self.env.api_base_url if not path else f"{self.env.api_base_url}/{path.lstrip('/')}"

    def var(self, key: str, default: Any = None) -> Any:
        return self.env.vars.get(key, default)

    def secret(self, key: str) -> str:
        if key not in self.project.secrets:
            raise KeyError(f"Missing secret '{key}' in .env.local or AUTOSKILL_SECRET_{key}")
        return self.project.secrets[key]

    def share(self, key: str, value: Any) -> None:
        self._shared[key] = value

    def get(self, key: str) -> Any:
        if key not in self._shared:
            raise KeyError(f"Missing shared variable '{key}'")
        return self._shared[key]

    def inject_cookie(self, name: str, value: str, domain: str | None = None, path: str = "/") -> None:
        cookie: dict[str, Any] = {"name": name, "value": value, "path": path}
        cookie["domain" if domain else "url"] = domain or (self.env.ui_base_url or "http://localhost")
        self.browser_context.add_cookies([cookie])

    def solve_captcha(self, selector_or_path: str) -> str:
        from .addons import solve_captcha as _solve
        p = Path(selector_or_path)
        if p.exists():
            return _solve(p)["text"]
        img_bytes = self.page.locator(selector_or_path).first.screenshot()
        return _solve(img_bytes)["text"]


# --- SQLite WAL Pre-aggregated StateDB ---

SCHEMA_SQL = """
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS projects (project_id TEXT PRIMARY KEY, name TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, env_name TEXT NOT NULL,
    started_at TEXT NOT NULL, finished_at TEXT NOT NULL, duration_ms INTEGER NOT NULL,
    total_cases INTEGER NOT NULL, pass_count INTEGER NOT NULL, fail_count INTEGER NOT NULL,
    blocked_count INTEGER NOT NULL, not_run_count INTEGER NOT NULL, flaky_count INTEGER NOT NULL, unverified_count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS case_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, project_id TEXT NOT NULL, env_name TEXT NOT NULL,
    case_id TEXT NOT NULL, title TEXT NOT NULL, module TEXT NOT NULL, priority TEXT NOT NULL,
    status TEXT NOT NULL, duration_ms INTEGER NOT NULL, message TEXT NOT NULL, evidence_path TEXT NOT NULL, executed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_case_results_run ON case_results(run_id);
CREATE TABLE IF NOT EXISTS case_latest_state (
    project_id TEXT NOT NULL, env_name TEXT NOT NULL, case_id TEXT NOT NULL, title TEXT NOT NULL,
    module TEXT NOT NULL, priority TEXT NOT NULL, status TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL, last_run_id TEXT NOT NULL, message TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (project_id, env_name, case_id)
);
CREATE INDEX IF NOT EXISTS idx_latest_proj_env ON case_latest_state(project_id, env_name, status);
CREATE TABLE IF NOT EXISTS daily_project_metrics (
    project_id TEXT NOT NULL, env_name TEXT NOT NULL, stat_date TEXT NOT NULL,
    run_count INTEGER NOT NULL DEFAULT 0, pass_count INTEGER NOT NULL DEFAULT 0,
    fail_count INTEGER NOT NULL DEFAULT 0, blocked_count INTEGER NOT NULL DEFAULT 0, avg_duration_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, env_name, stat_date)
);
CREATE TABLE IF NOT EXISTS load_runs (
    load_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, env_name TEXT NOT NULL,
    engine TEXT NOT NULL, url TEXT NOT NULL, users INTEGER NOT NULL, duration_s INTEGER NOT NULL,
    requests INTEGER NOT NULL, failures INTEGER NOT NULL, rps REAL NOT NULL,
    p50_ms REAL NOT NULL, p95_ms REAL NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS schedules (
    schedule_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, env_name TEXT NOT NULL,
    interval_min INTEGER NOT NULL, scope TEXT NOT NULL DEFAULT 'verified',
    enabled INTEGER NOT NULL DEFAULT 1, last_run_at TEXT NOT NULL DEFAULT '',
    next_run_at TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bugs (
    bug_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, env_name TEXT NOT NULL, case_id TEXT NOT NULL,
    run_id TEXT NOT NULL, title TEXT NOT NULL, expected TEXT NOT NULL, actual TEXT NOT NULL,
    evidence_path TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL
);
"""


class StateDB:
    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA_SQL)
        self._migrate()

    def _migrate(self) -> None:
        """Older databases predate the scheduler columns; add them and give rows without a due time a real one."""
        columns = {row["name"] for row in self.conn.execute("PRAGMA table_info(schedules)")}
        if "next_run_at" not in columns:
            with self.conn:
                self.conn.execute("ALTER TABLE schedules ADD COLUMN next_run_at TEXT NOT NULL DEFAULT ''")
        pending = self.conn.execute("SELECT schedule_id, interval_min, created_at FROM schedules WHERE next_run_at = ''").fetchall()
        if not pending:
            return
        with self.conn:
            for row in pending:
                try:
                    base = datetime.fromisoformat(row["created_at"])
                except (TypeError, ValueError):
                    base = datetime.now(timezone.utc)
                due = (base + timedelta(minutes=max(1, int(row["interval_min"])))).isoformat()
                self.conn.execute("UPDATE schedules SET next_run_at = ? WHERE schedule_id = ?", (due, row["schedule_id"]))

    def close(self) -> None:
        self.conn.close()

    def record_run(self, *, run_id: str, project_id: str, env_name: str, started_at: str, finished_at: str, duration_ms: int, results: list[dict[str, Any]]) -> None:
        counts = {k: 0 for k in ("pass", "fail", "blocked", "not_run", "flaky", "unverified")}
        for r in results:
            st = r["status"].lower()
            counts[st if st in counts else "fail"] += 1
        stat_date = finished_at[:10]
        with self.conn:
            self.conn.execute("INSERT OR REPLACE INTO projects VALUES (?, ?, ?)", (project_id, project_id, finished_at))
            self.conn.execute(
                "INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (run_id, project_id, env_name, started_at, finished_at, duration_ms, len(results),
                 counts["pass"], counts["fail"], counts["blocked"], counts["not_run"], counts["flaky"], counts["unverified"]),
            )
            for r in results:
                self.conn.execute(
                    "INSERT INTO case_results(run_id,project_id,env_name,case_id,title,module,priority,status,duration_ms,message,evidence_path,executed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                    (run_id, project_id, env_name, r["case_id"], r.get("title", r["case_id"]), r.get("module", "General"),
                     r.get("priority", "P1"), r["status"], int(r.get("duration_ms", 0)), r.get("message", ""), r.get("evidence_path", ""), finished_at),
                )
                self.conn.execute(
                    "INSERT OR REPLACE INTO case_latest_state VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                    (project_id, env_name, r["case_id"], r.get("title", r["case_id"]), r.get("module", "General"),
                     r.get("priority", "P1"), r["status"], 1 if r["status"] == "pass" else 0, int(r.get("duration_ms", 0)),
                     run_id, r.get("message", ""), finished_at),
                )
                if r["status"] in ("fail", "blocked"):
                    self.conn.execute(
                        "INSERT OR REPLACE INTO bugs VALUES (?,?,?,?,?,?,?,?,?,'open',?)",
                        (f"BUG-{r['case_id']}-{run_id[-6:]}", project_id, env_name, r["case_id"], run_id,
                         r.get("title", r["case_id"]), r.get("expected", ""), r.get("message", ""), r.get("evidence_path", ""), finished_at),
                    )
            self.conn.execute(
                """INSERT INTO daily_project_metrics VALUES (?,?,?,1,?,?,?,?)
                ON CONFLICT(project_id, env_name, stat_date) DO UPDATE SET
                    run_count=run_count+1, pass_count=pass_count+excluded.pass_count,
                    fail_count=fail_count+excluded.fail_count, blocked_count=blocked_count+excluded.blocked_count,
                    avg_duration_ms=(avg_duration_ms*run_count+excluded.avg_duration_ms)/(run_count+1)""",
                (project_id, env_name, stat_date, counts["pass"], counts["fail"], counts["blocked"], duration_ms),
            )

    def _filter(self, project_id: str | None, env_name: str | None = None, status: str | None = None) -> tuple[str, list[Any]]:
        where, params = [], []
        for col, val in (("project_id", project_id), ("env_name", env_name), ("status", status)):
            if val:
                where.append(f"{col} = ?")
                params.append(val)
        return (f"WHERE {' AND '.join(where)}" if where else ""), params

    def get_overview(self, project_id: str | None = None, env_name: str | None = None) -> dict[str, Any]:
        clause, params = self._filter(project_id, env_name)
        row = self.conn.execute(
            f"SELECT COUNT(*) AS total, SUM(status='pass') AS pass_count, SUM(status='fail') AS fail_count, SUM(status='blocked') AS blocked_count, SUM(verified=1) AS verified_count FROM case_latest_state {clause}",
            params,
        ).fetchone()
        return {
            "summary": dict(row) if row else {},
            "recent_runs": [dict(r) for r in self.conn.execute(f"SELECT * FROM runs {clause} ORDER BY finished_at DESC LIMIT 10", params)],
            "daily_metrics": [dict(r) for r in self.conn.execute(f"SELECT * FROM daily_project_metrics {clause} ORDER BY stat_date DESC LIMIT 14", params)],
        }

    def list_cases_paginated(self, project_id: str | None = None, env_name: str | None = None, status: str | None = None, page: int = 1, page_size: int = 20) -> dict[str, Any]:
        clause, params = self._filter(project_id, env_name, status)
        total = self.conn.execute(f"SELECT COUNT(*) FROM case_latest_state {clause}", params).fetchone()[0]
        rows = [dict(r) for r in self.conn.execute(f"SELECT * FROM case_latest_state {clause} ORDER BY case_id LIMIT ? OFFSET ?", [*params, page_size, (max(1, page) - 1) * page_size])]
        return {"total": total, "page": page, "page_size": page_size, "items": rows}

    def list_runs_paginated(self, project_id: str | None = None, page: int = 1, page_size: int = 20) -> dict[str, Any]:
        clause, params = self._filter(project_id)
        total = self.conn.execute(f"SELECT COUNT(*) FROM runs {clause}", params).fetchone()[0]
        rows = [dict(r) for r in self.conn.execute(f"SELECT * FROM runs {clause} ORDER BY finished_at DESC LIMIT ? OFFSET ?", [*params, page_size, (max(1, page) - 1) * page_size])]
        return {"total": total, "page": page, "page_size": page_size, "items": rows}

    def record_load_run(self, project_id: str, env_name: str, summary: dict[str, Any]) -> None:
        now = datetime.now(timezone.utc).isoformat()
        with self.conn:
            self.conn.execute(
                "INSERT INTO load_runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (summary["load_id"], project_id, env_name, summary["engine"], summary["url"],
                 summary["users"], summary["duration_s"], summary["requests"], summary["failures"],
                 summary["rps"], summary["p50_ms"], summary["p95_ms"], now),
            )

    def list_load_runs(self, project_id: str | None = None) -> list[dict[str, Any]]:
        clause, params = self._filter(project_id)
        return [dict(r) for r in self.conn.execute(f"SELECT * FROM load_runs {clause} ORDER BY created_at DESC LIMIT 50", params)]

    def add_schedule(self, project_id: str, env_name: str, interval_min: int, scope: str = "verified", first_run_at: str | None = None) -> dict[str, Any]:
        sid = f"sch-{uuid.uuid4().hex[:8]}"
        now = datetime.now(timezone.utc)
        interval = max(1, int(interval_min))
        next_run = first_run_at or (now + timedelta(minutes=interval)).isoformat()
        with self.conn:
            self.conn.execute(
                """INSERT INTO schedules(schedule_id, project_id, env_name, interval_min, scope, enabled, last_run_at, next_run_at, created_at)
                   VALUES (?,?,?,?,?,1,'',?,?)""",
                (sid, project_id, env_name, interval, scope, next_run, now.isoformat()),
            )
        return {"schedule_id": sid, "project_id": project_id, "env_name": env_name, "interval_min": interval,
                "scope": scope, "enabled": True, "last_run_at": "", "next_run_at": next_run}

    def get_schedule(self, schedule_id: str) -> dict[str, Any] | None:
        row = self.conn.execute("SELECT * FROM schedules WHERE schedule_id = ?", (schedule_id,)).fetchone()
        return dict(row) if row else None

    def set_schedule_enabled(self, schedule_id: str, enabled: bool) -> bool:
        with self.conn:
            cursor = self.conn.execute("UPDATE schedules SET enabled = ? WHERE schedule_id = ?", (1 if enabled else 0, schedule_id))
        return cursor.rowcount > 0

    def due_schedules(self, now_iso: str) -> list[dict[str, Any]]:
        """Enabled schedules whose next run time has arrived; an empty next_run_at counts as due."""
        rows = self.conn.execute(
            "SELECT * FROM schedules WHERE enabled = 1 AND (next_run_at = '' OR next_run_at <= ?) ORDER BY next_run_at",
            (now_iso,),
        ).fetchall()
        return [dict(row) for row in rows]

    def mark_schedule_dispatched(self, schedule_id: str, last_run_at: str, next_run_at: str) -> None:
        with self.conn:
            self.conn.execute(
                "UPDATE schedules SET last_run_at = ?, next_run_at = ? WHERE schedule_id = ?",
                (last_run_at, next_run_at, schedule_id),
            )

    def list_schedules(self, project_id: str | None = None) -> list[dict[str, Any]]:
        clause, params = self._filter(project_id)
        return [dict(r) for r in self.conn.execute(f"SELECT * FROM schedules {clause} ORDER BY created_at DESC", params)]

    def delete_schedule(self, schedule_id: str) -> None:
        with self.conn:
            self.conn.execute("DELETE FROM schedules WHERE schedule_id = ?", (schedule_id,))

    def list_bugs(self, project_id: str | None = None) -> list[dict[str, Any]]:
        clause, params = self._filter(project_id)
        return [dict(r) for r in self.conn.execute(f"SELECT * FROM bugs {clause} ORDER BY created_at DESC", params)]


# --- Spec, CRUD Depth Linter & 14-Column Excel ---

CRUD_REQUIRED_OPS = {
    "create": ("create", "新增", "创建", "添加", "提交"),
    "read": ("read", "query", "list", "detail", "查询", "列表", "详情", "读取", "查看"),
    "update": ("update", "edit", "modify", "编辑", "修改", "更新"),
    "delete": ("delete", "remove", "删除", "移除"),
    "validation": ("validation", "invalid", "empty", "required", "校验", "必填", "格式", "异常", "错误"),
    "duplicate": ("duplicate", "conflict", "repeat", "重复", "冲突"),
    "permission": ("permission", "auth", "role", "unauthorized", "权限", "越权", "未登录", "禁用"),
}
EXCEL_COLUMNS = ["用例编号", "所属模块", "优先级", "用例标题", "前置条件", "测试步骤", "预期结果", "测试类型", "关联接口/路径", "上下游依赖", "状态", "实际结果", "所属需求", "唯一ID"]


def lint_spec_depth(spec: dict[str, Any]) -> list[str]:
    cases = spec.get("cases") or []
    if not cases:
        return ["Spec contains 0 cases."]
    if str(spec.get("type") or "general").lower() == "crud":
        text = " ".join(f"{c.get('title', '')} {c.get('steps', '')} {c.get('tags', '')}".lower() for c in cases)
        missing = [op for op, kws in CRUD_REQUIRED_OPS.items() if not any(kw in text for kw in kws)]
        if missing:
            return [f"CRUD module '{spec.get('module', 'unknown')}' missing scenarios: {', '.join(missing)}"]
    return []


def stable_case_uid(project: str, case_id: str) -> str:
    return hashlib.sha256(f"{project}:{case_id}".encode()).hexdigest()[:16]


def write_spec_and_excel(project_dir: str | Path, project_name: str, spec_data: dict[str, Any], strict: bool = False) -> dict[str, Any]:
    root = Path(project_dir).resolve()
    (root / "specs").mkdir(parents=True, exist_ok=True)
    module = str(spec_data.get("module") or "default")
    cases = spec_data.get("cases") or []
    for idx, c in enumerate(cases, 1):
        c.setdefault("id", f"TC-{idx:03d}")
        c.setdefault("module", module)
        c.setdefault("priority", "P1")
        c.setdefault("uid", stable_case_uid(project_name, c["id"]))
    warnings = lint_spec_depth(spec_data)
    if strict and warnings:
        return {"ok": False, "warnings": warnings}
    safe = "".join(ch if ch.isalnum() or ch in ("-", "_") else "_" for ch in module).strip("_") or "spec"
    spec_path = root / "specs" / f"{safe}.yaml"
    spec_path.write_text(_dump_yaml_or_json(spec_data), encoding="utf-8")
    excel_path = export_specs_to_excel(root, project_name)
    return {"ok": True, "spec_path": str(spec_path), "excel_path": str(excel_path), "case_count": len(cases), "warnings": warnings}


def export_specs_to_excel(project_dir: str | Path, project_name: str, status_map: dict[str, dict[str, str]] | None = None) -> Path:
    root = Path(project_dir).resolve()
    (root / "deliverables").mkdir(parents=True, exist_ok=True)
    import openpyxl
    from openpyxl.styles import Font, PatternFill
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "功能测试用例"
    ws.append(EXCEL_COLUMNS)
    fill, font = PatternFill("solid", fgColor="1F4E78"), Font(bold=True, color="FFFFFF")
    for idx in range(1, len(EXCEL_COLUMNS) + 1):
        ws.cell(row=1, column=idx).fill = fill
        ws.cell(row=1, column=idx).font = font
    status_map = status_map or {}
    for sf in sorted((root / "specs").glob("*.yaml")):
        data = _load_yaml_or_json(sf.read_text(encoding="utf-8")) or {}
        req = str(data.get("requirement") or data.get("module") or "")
        for c in data.get("cases") or []:
            cid = str(c.get("id", ""))
            st = status_map.get(cid, {})
            ws.append([cid, c.get("module", data.get("module", "")), c.get("priority", "P1"), c.get("title", ""),
                       c.get("preconditions", ""), c.get("steps", ""), c.get("expected", ""), c.get("kind", "UI+API"),
                       c.get("url", ""), c.get("depends_on", ""), st.get("status", "NotRun"), st.get("message", ""),
                       req, c.get("uid", stable_case_uid(project_name, cid))])
    out = root / "deliverables" / "功能测试用例.xlsx"
    wb.save(out)
    return out


# --- Single-ZIP Sync ---

def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def export_bundle(project_dir: str | Path, out_zip: str | Path) -> dict[str, Any]:
    root, out = Path(project_dir).resolve(), Path(out_zip).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    manifest: dict[str, Any] = {"format": "autoskill-v3-sync", "exported_at": datetime.now(timezone.utc).isoformat(), "files": {}}
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for pat in ("autoskill.yaml", "specs/*.yaml", "cases/verified/*.py"):
            for f in sorted(root.glob(pat)):
                rel = f.relative_to(root).as_posix()
                if rel != ".env.local":
                    manifest["files"][rel] = _sha256(f)
                    zf.write(f, arcname=rel)
        zf.writestr("manifest.json", json.dumps(manifest, indent=2, ensure_ascii=False))
    return {"ok": True, "bundle": str(out), "file_count": len(manifest["files"])}


def import_bundle(project_dir: str | Path, bundle_zip: str | Path, overwrite: bool = False) -> dict[str, Any]:
    root = Path(project_dir).resolve()
    imported, conflicts = [], []
    with zipfile.ZipFile(Path(bundle_zip).resolve(), "r") as zf:
        manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
        for rel, rhash in (manifest.get("files") or {}).items():
            if rel == ".env.local" or ".." in rel:
                continue
            dest = root / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            if dest.exists() and not overwrite and _sha256(dest) != rhash:
                conflicts.append(rel)
                continue
            dest.write_bytes(zf.read(rel))
            imported.append(rel)
    return {"ok": len(conflicts) == 0, "imported": imported, "conflicts": conflicts}


# --- Mechanical Case Linter & Typed Metadata Decorator ---

def case(case_id: str, module: str, priority: str = "P1", title: str = "", expected: str = ""):
    """Typed decorator for test_<id>(ctx) functions."""
    if priority not in ("P0", "P1", "P2"):
        raise ValueError(f"Invalid priority '{priority}'; must be P0, P1, or P2")
    def decorator(fn):
        fn.case_id = case_id
        fn.module = module
        fn.priority = priority
        fn.title = title or fn.__name__
        fn.expected = expected
        return fn
    return decorator


def lint_case_file(py_file: str | Path) -> list[str]:
    """AST-based mechanical linter replacing prose rules for test files."""
    import ast
    path = Path(py_file)
    src = path.read_text(encoding="utf-8")
    errors: list[str] = []
    try:
        tree = ast.parse(src, filename=str(path))
    except SyntaxError as exc:
        return [f"{path.name}: SyntaxError: {exc}"]

    test_fns = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name.startswith("test_")]
    if not test_fns:
        errors.append(f"{path.name}: no test_*(ctx) function found")

    assigned_attrs: dict[str, set[str]] = {fn.name: set() for fn in test_fns}
    for node in ast.walk(tree):
        # 1. Forbid hardcoded http:// or https:// strings inside test files
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            if node.value.startswith(("http://", "https://")):
                errors.append(f"{path.name}:{node.lineno}: hardcoded URL '{node.value[:40]}'; use ctx.ui_url()/ctx.api_url()")
        # 2. Forbid bare except:
        if isinstance(node, ast.ExceptHandler) and node.type is None:
            errors.append(f"{path.name}:{node.lineno}: bare 'except:' forbidden")
        # 3. Forbid trivial 'assert True'
        if isinstance(node, ast.Assert) and isinstance(node.test, ast.Constant) and node.test.value is True:
            errors.append(f"{path.name}:{node.lineno}: trivial 'assert True' forbidden")
        # 4. Track fn.attr = ... assignments
        if isinstance(node, ast.Assign):
            for tgt in node.targets:
                if isinstance(tgt, ast.Attribute) and isinstance(tgt.value, ast.Name) and tgt.value.id in assigned_attrs:
                    assigned_attrs[tgt.value.id].add(tgt.attr)

    required_meta = {"case_id", "module", "priority", "title", "expected"}
    for fn in test_fns:
        if not fn.args.args or fn.args.args[0].arg != "ctx":
            errors.append(f"{path.name}:{fn.lineno}: {fn.name} must take 'ctx' as first argument")
        has_case_dec = any(
            isinstance(d, ast.Call) and isinstance(d.func, ast.Name) and d.func.id == "case"
            for d in fn.decorator_list
        )
        if not has_case_dec:
            missing = required_meta - assigned_attrs[fn.name]
            if missing:
                errors.append(f"{path.name}:{fn.lineno}: {fn.name} missing metadata {sorted(missing)} (or @case decorator)")
    return errors


def lint_project_cases(project_dir: str | Path) -> dict[str, Any]:
    root = Path(project_dir).resolve()
    all_errors: list[str] = []
    checked = 0
    for sub in ("cases/draft", "cases/verified"):
        d = root / sub
        if d.exists():
            for f in sorted(d.glob("*.py")):
                checked += 1
                all_errors.extend(lint_case_file(f))
    return {"ok": len(all_errors) == 0, "checked_files": checked, "errors": all_errors}
