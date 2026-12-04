"""One read-only projection of execution, checks, evidence and delivery state.

Stored verdicts remain historical facts. A current projection cannot claim a
pass when the configured steps or their execution records are incomplete.
"""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
import sqlite3
import threading
import time
from collections import Counter, OrderedDict
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from contextvars import ContextVar
from functools import partial, wraps
from pathlib import Path

from . import case_catalog, data_refs, db, execution_inputs, file_changes, paging, paths, project_catalog
from .file_changes import file_stamp as _stamp

CASE_STATUS = {"pass": "Pass", "fail": "Fail", "not_run": "NotRun"}

_lock = threading.RLock()
# The server can observe old runs and arbitrarily many user-supplied files.
# A saturated workspace gets periodic invalidation instead of dropping edits silently.
_WATCHED_ROOTS = 8
_WATCHED_FILES = 4096
_watched: OrderedDict[Path, set[Path] | None] = OrderedDict()
_checks: dict[str, tuple[tuple, bool]] = {}
_CHECK_LIMIT = 100_000
_loaded_checks: set[Path] = set()
_pending_checks: dict[Path, dict[str, tuple]] = {}
_outcomes: dict[str, str] = {}
_pending_outcomes: dict[Path, dict[str, str]] = {}
_report_checks: dict[tuple[str, str], tuple[tuple[tuple, ...], dict]] = {}
_projection = ContextVar("task_state_projection", default=None)


@contextmanager
def projection():
    """Reuse path resolution and parsed artifacts only within one read projection."""
    if _projection.get() is not None:
        yield
        return
    stamps: dict[str, tuple] = {}
    token = _projection.set({"root": paths.workspace(), "paths": {}, "json": {}, "reports": {}, "source_checks": {},
                             "current_projects": set(), "tables": {}, "stamps": stamps})
    try:
        with paths.workspace_snapshot(), execution_inputs.stamp_scope(stamps):
            yield
    finally:
        _projection.reset(token)
        _flush_checks()


def _checks_file(root: Path) -> Path:
    return root / ".local" / "evidence-checks.sqlite"


def _load_checks(root: Path) -> None:
    """Restore verified evidence signatures once per process, then confirm their files in parallel."""
    with _lock:
        if root in _loaded_checks:
            return
        _loaded_checks.add(root)
    file = _checks_file(root)
    if not file.exists():
        return
    try:
        with contextlib.closing(sqlite3.connect(file)) as conn:
            rows = conn.execute("SELECT key, signature FROM checks ORDER BY rowid DESC LIMIT ?", (_CHECK_LIMIT,)).fetchall()
            outcomes = conn.execute("SELECT key, outcome FROM outcomes ORDER BY rowid DESC LIMIT ?", (_CHECK_LIMIT,)).fetchall()
    except sqlite3.Error:
        return
    with _lock:
        for key, outcome in outcomes:
            _outcomes.setdefault(key, outcome)
    restored = {}
    for key, signature in rows:
        with contextlib.suppress(ValueError, TypeError):
            restored[key] = (tuple(tuple(stamp) for stamp in json.loads(signature)), True)
    with _lock:
        for key, value in restored.items():
            _checks.setdefault(key, value)
    table = execution_inputs._stamp_cache.get()
    if table is not None:
        names = list({stamp[0] for signature, _valid in restored.values() for stamp in signature} - table.keys())
        # Windows stat and NTFS change-time queries release the GIL; serial confirmation costs seconds per 10k files.
        with ThreadPoolExecutor(8) as pool:
            table.update(zip(names, pool.map(file_changes.file_stamp, names, chunksize=64)))


def _flush_checks() -> None:
    with _lock:
        pending, outcomes = dict(_pending_checks), dict(_pending_outcomes)
        _pending_checks.clear()
        _pending_outcomes.clear()
    for root in pending.keys() | outcomes.keys():
        try:
            with contextlib.closing(sqlite3.connect(_checks_file(root), timeout=5)) as conn, conn:
                conn.execute("CREATE TABLE IF NOT EXISTS checks(key TEXT PRIMARY KEY, signature TEXT NOT NULL)")
                conn.execute("CREATE TABLE IF NOT EXISTS outcomes(key TEXT PRIMARY KEY, outcome TEXT NOT NULL)")
                conn.executemany("INSERT OR REPLACE INTO checks(key, signature) VALUES(?, ?)",
                                 [(key, json.dumps(signature)) for key, signature in pending.get(root, {}).items()])
                conn.executemany("INSERT OR REPLACE INTO outcomes(key, outcome) VALUES(?, ?)", list(outcomes.get(root, {}).items()))
                for table in ("checks", "outcomes"):
                    conn.execute(f"DELETE FROM {table} WHERE rowid <= (SELECT MAX(rowid) FROM {table}) - ?", (_CHECK_LIMIT,))
        except sqlite3.Error:
            continue  # A lost write only costs a later re-verification.


def _projected(function):
    @wraps(function)
    def read(*args, **kwargs):
        with projection():
            return function(*args, **kwargs)
    return read


def _root() -> Path:
    current = _projection.get()
    return current["root"] if current is not None else paths.workspace()


def _local() -> Path:
    return _root() / ".local"


def _resolve(value) -> Path:
    current = _projection.get()
    if current is None:
        return data_refs.resolve(value)
    key = str(value)
    if key not in current["paths"]:
        current["paths"][key] = data_refs.resolve(value)
    return current["paths"][key]


def _watch(file: Path) -> Path:
    root = _root()
    with _lock:
        files = _watched.setdefault(root, set())
        _watched.move_to_end(root)
        if len(_watched) > _WATCHED_ROOTS:
            _watched.popitem(last=False)
        if files is not None:
            files.add(os.fspath(file))
            if len(files) > _WATCHED_FILES:
                _watched[root] = None
    return file


def _projected_stamp(file: Path) -> tuple:
    return execution_inputs.cached_file_stamp(file)


def observe_stamp(stamps: dict, file: Path) -> tuple:
    """Record metadata before reading, including attempts to read a missing file."""
    name = os.fspath(file)
    if name not in stamps:
        stamps[name] = _projected_stamp(file)
    return stamps[name]


def stamps_unchanged(stamps, *, fresh: bool = False) -> bool:
    reader = _stamp if fresh else _projected_stamp
    return all(reader(stamp[0]) == stamp for stamp in stamps)


def watch_json(file: Path) -> dict:
    """Read an observed artifact and register its metadata for revision polling."""
    _watch(file)
    current = _projection.get()
    key = _projected_stamp(file)
    if current is not None and key in current["json"]:
        return current["json"][key]
    value = json.loads(file.read_bytes())
    result = value if isinstance(value, dict) else {}
    if current is not None:
        current["json"][key] = result
    return result


def _json(value) -> dict:
    if isinstance(value, dict):
        return value
    try:
        decoded = json.loads(value or "{}")
        return decoded if isinstance(decoded, dict) else {}
    except (TypeError, ValueError):
        return {}


def _rows(connection, sql: str, args: tuple = ()) -> list[dict]:
    if connection is None:
        with db.connect() as current:
            return _rows(current, sql, args)
    return [dict(row) for row in connection.execute(sql, args)]


def _has(connection, name: str) -> bool:
    if connection is None:
        return False
    current = _projection.get()
    if current is None:
        return bool(_rows(connection, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)))
    if connection not in current["tables"]:
        current["tables"][connection] = {row["name"] for row in _rows(connection, "SELECT name FROM sqlite_master WHERE type = 'table'")}
    return name in current["tables"][connection]


def _scope(row: dict, connection=None) -> dict:
    scope = {key: row.get(key) for key in ("project_id", "workflow_id", "cycle_id", "run_id", "case_id", "attempt_id")}
    run_id = scope["run_id"]
    if run_id and connection is not None and _has(connection, "workflow_items"):
        found = _rows(connection, "SELECT i.workflow_id,i.cycle_id,i.attempt_id,f.cycle_id current_cycle_id FROM workflow_items i "
                      "JOIN workflow_runtime f ON f.id=i.workflow_id WHERE i.run_id = ? ORDER BY i.sequence DESC LIMIT 1", (run_id,))
        if found:
            scope.update({key: value for key, value in found[0].items() if key != "attempt_id"})
            scope["workflow_attempt_id"] = found[0]["attempt_id"]
            scope["historical"] = scope["cycle_id"] != scope["current_cycle_id"]
    return scope


def _state(lifecycle: str, phase: str, outcome: str, *, scope: dict, reason: str = "", **values) -> dict:
    state = {"lifecycle": lifecycle, "phase": phase, "outcome": outcome,
             "checks": {"business": "unverified", "performance": "not_applicable", "quality": "not_applicable"},
             "evidence": "unverified", "report": "not_generated", "delivery": "not_applicable",
             "scope": scope, "reason": reason or "", **values}
    state["revision"] = paging.revision(state)
    return state


def watch_current(project_id: str) -> None:
    """Observe live definitions separately from immutable execution evidence."""
    current = _projection.get()
    if current is not None:
        if project_id in current["current_projects"]:
            return
        current["current_projects"].add(project_id)
    folder = paths.projects_dir() / project_id
    _watch(paths.local() / "credentials.json")
    for file in (folder, folder / "testcases", folder / "domain" / "HEAD.json"):
        _watch(file)
    for file in folder.glob("*.json"):
        if file.name not in project_catalog.FILES and file.name != case_catalog.RESERVED:
            _watch(file)
    for file in (folder / "testcases").glob("*.json"):
        if file.relative_to(folder).as_posix() not in case_catalog.EXPORTS:
            _watch(file)
    for directory in (folder / "analysis", folder / "sources", folder / "inputs"):
        _watch(directory)
        if directory.is_dir():
            for file in directory.rglob("*"):
                _watch(file)


@_projected
def current_result(project_id: str, case: dict | None, row: dict, *, connection=None) -> dict:
    """Qualify current case validation without rewriting its historical run verdict."""
    historical = result(row, connection=connection)
    watch_current(project_id)
    current = bool(case) and execution_inputs.result_scope_current(project_id, case, row)
    value = {**historical, "current": current, "historical_outcome": historical["outcome"]}
    if not current:
        value.update(outcome="not_run", reason="当前用例、依赖或执行配置已变化；历史执行事实保留")
    value["revision"] = paging.revision({key: item for key, item in value.items() if key != "revision"})
    return value


def _axis(value, *, default: str = "unverified") -> str:
    return {"Pass": "pass", "Fail": "fail", "Unverified": "unverified", "pass": "pass", "fail": "fail"}.get(value, default) if isinstance(value, str) else default


def _object_rows(value) -> list[dict]:
    return [row for row in value if isinstance(row, dict)] if isinstance(value, list) else []


def _aggregate(values: list[str], default: str = "unverified") -> str:
    if "fail" in values:
        return "fail"
    applicable = [value for value in values if value != "not_applicable"]
    if not applicable:
        return default
    return "pass" if all(value == "pass" for value in applicable) else "unverified"


def _save_report_check(key: tuple[str, str], signature: tuple[tuple, ...], validated: dict) -> None:
    if len(signature) > 32:
        return
    with _lock:
        if len(_report_checks) >= 1024 and key not in _report_checks:
            del _report_checks[next(iter(_report_checks))]
        _report_checks[key] = (signature, dict(validated))


def _workflow_runs_intact(validated: dict) -> bool:
    run_ids = validated.get("run_ids") or []
    if not run_ids:
        return True
    for run_id in run_ids:
        row = db.one("SELECT delete_requested FROM runs WHERE id = ?", (run_id,))
        if not row or row["delete_requested"]:
            return False
    return True


@_projected
def report(report_id: str, *, run_row: dict | None = None) -> dict:
    """Verify report artifacts without generating or retrying an export."""
    from . import runner, task_reports

    try:
        if report_id.startswith("run_"):
            run_row = run_row if run_row is not None else db.one("SELECT status,delete_requested FROM runs WHERE id=?", (report_id.removeprefix("run_"),))
            if not run_row or run_row.get("delete_requested"):
                folder = task_reports._folder(report_id)
                _watch(_local() / "task-report-locations" / (report_id + ".json"))
                _watch(folder / "receipt.json")
                return {"report_id": report_id, "status": "skipped", "retryable": False, "reason": "运行已删除或正在删除"}
            if run_row.get("status") not in db.FINISHED:
                folder = task_reports._folder(report_id)
                _watch(_local() / "task-report-locations" / (report_id + ".json"))
                _watch(folder / "receipt.json")
                return {"report_id": report_id, "status": "pending", "retryable": False, "reason": "运行尚未结束"}
        cache_id = (str(_root()), report_id)
        with _lock:
            cached = _report_checks.get(cache_id)
        if cached is not None and stamps_unchanged(cached[0]):
            validated = cached[1]
            if validated.get("kind") != "workflow" or _workflow_runs_intact(validated):
                for stamp in cached[0]:
                    _watch(Path(stamp[0]))
                return dict(validated)
        folder = task_reports._folder(report_id)
        location_index = _local() / "task-report-locations" / (report_id + ".json")
        _watch(location_index)
        _watch(folder / "receipt.json")
        saved = watch_json(folder / "receipt.json")
        if saved.get("report_id") != report_id:
            return {"report_id": report_id, "status": "failed", "retryable": True, "error": "报告收据身份不匹配"}
        files = [_root() / "data-root.json", location_index, folder / "receipt.json"]
        files.extend(_watch(_resolve(saved[key])) for key in ("excel", "markdown", "bugs") if saved.get(key))
        if saved.get("kind") == "design":
            files.extend(_watch(runner.plan_folder(saved[key])) for key in ("delivery_excel", "initial_excel") if saved.get(key))
        signature = tuple(_projected_stamp(file) for file in files)
        current = _projection.get()
        cache_key = (report_id, signature)
        if cache_key not in current["reports"]:
            validated = task_reports._validate(saved)
            current["reports"][cache_key] = validated
            if (validated.get("status") == "ready"
                    and all(len(stamp) == 2 or file_changes.reusable(stamp) for stamp in signature)
                    and stamps_unchanged(signature, fresh=True)):
                _save_report_check(cache_id, signature, validated)
        return dict(current["reports"][cache_key])
    except FileNotFoundError:
        return {"report_id": report_id, "status": "not_generated", "retryable": bool(run_row),
                "retry_url": "/api/task-reports/" + report_id + "/retry"}
    except (OSError, ValueError, KeyError, TypeError):
        return {"report_id": report_id, "status": "failed", "retryable": True, "error": "报告文件或收据无法核验"}


def _save_check(key: str, signature: tuple, valid: bool) -> None:
    if len(signature) > 128:
        return
    with _lock:
        if len(_checks) >= _CHECK_LIMIT and key not in _checks:
            del _checks[next(iter(_checks))]
        _checks[key] = (signature, valid)
        if valid:
            _pending_checks.setdefault(_root(), {})[key] = signature


def _replay_evidence(run: dict, row: dict, detail: dict) -> bool:
    result = {**row, "detail": detail}
    scope = [run.get(field) for field in ("id", "project_id", "input_manifest", "input_hash", "case_ids")]
    key_row = {field: row.get(field) for field in ("id", "run_id", "case_id", "status", "case_content_hash", "input_hash")}
    key_row["detail"] = detail
    key = paging.revision([str(_root()), scope, key_row])
    _load_checks(_root())
    with _lock:
        cached = _checks.get(key)
    if cached and stamps_unchanged(cached[0]):
        return cached[1]
    # Relocated historical references can change their destination through this file.
    mapping = _root() / "data-root.json"
    stamps = {str(mapping): _projected_stamp(mapping)}
    current = _projection.get()
    valid = execution_inputs.result_evidence(run, result, observe=partial(observe_stamp, stamps),
                                             source_checks=current["source_checks"] if current is not None else None)
    for file in stamps:
        _watch(file)
    signature = tuple(stamps.values())
    if not stamps_unchanged(signature, fresh=True):
        return False
    if valid and all(len(stamp) == 2 or file_changes.reusable(stamp) for stamp in signature):
        _save_check(key, signature, valid)
    return valid


def _evidence(run_row: dict, row: dict, detail: dict) -> bool:
    try:
        return _replay_evidence(run_row, row, detail)
    except (OSError, KeyError, ValueError, TypeError):
        return False


def case_outcome(row: dict, detail: dict, *, evidence_valid: bool) -> str:
    """Classify a target case independently of the surrounding task lifecycle."""
    status = str(row.get("status") or "").lower()
    assertions = _object_rows(detail.get("assertions")) + _object_rows(detail.get("performance_assertions"))
    for turn in _object_rows(detail.get("turns")):
        assertions.extend(_object_rows(turn.get("performance_assertions")))
    attempts = _object_rows(detail.get("attempts"))
    if (any(item.get("passed") is False for item in assertions)
            or any(item.get("business_status") == "Fail" or item.get("performance_status") == "Fail" for item in attempts)
            or any(detail.get(key) == "Fail" for key in ("business_status", "performance_status", "quality_status"))):
        return "fail"
    if status in ("notrun", "not_run", "queued", "pending"):
        return "not_run"
    if status in ("blocked", "cancelled", "canceled", "skipped"):
        started = detail.get("target_started")
        if started is None:
            # Older adapters may record a synthetic start time even for skipped prerequisites.
            steps = _object_rows(detail.get("steps"))
            setup = _object_rows(detail.get("setup_cases"))
            started = bool(len(steps) > len(setup) or detail.get("request")
                           or detail.get("response") or detail.get("turns") or detail.get("assertions")
                           or (not setup and (detail.get("duration_ms") or row.get("duration_ms"))))
        return "fail" if started else "not_run"
    if status != "pass" or not evidence_valid or (detail.get("business_status") != "Pass" and detail.get("execution_only_pass") is not True):
        return "fail"
    return "pass"


def pinned_outcome(reference: dict) -> str:
    """Outcome of a receipt already covered by valid evidence: that check proved it hashes to its pinned sha256."""
    root = _root()
    _load_checks(root)
    key = paging.revision([str(root), reference.get("path"), reference.get("sha256")])
    with _lock:
        outcome = _outcomes.get(key)
    if outcome is None:
        outcome = attempt_outcome(reference, evidence_valid=True)
        with _lock:
            if len(_outcomes) >= _CHECK_LIMIT:
                _outcomes.clear()
            _outcomes[key] = outcome
            _pending_outcomes.setdefault(root, {})[key] = outcome
    return outcome


def attempt_record(reference: dict, *, result: dict | None = None) -> dict | None:
    """Read a pinned outcome, checking its run and case before exposing transport data."""
    try:
        path = _resolve(reference["path"])
        if result is not None and not path.resolve().is_relative_to((_local() / "runs" / result["run_id"] / "attempts").resolve()):
            return None
        receipt = watch_json(path)
        if execution_inputs.content_hash(receipt) != reference["sha256"]:
            return None
        if result is not None and (receipt.get("state") != "completed" or receipt.get("id") != reference["id"]
                                   or receipt.get("kind") != reference.get("kind")
                                   or receipt.get("run_id") != result["run_id"] or receipt.get("case_id") != result["case_id"]
                                   or reference.get("case_id") != result["case_id"]
                                   or any(result.get(key) and result[key] != receipt.get(key) for key in ("input_hash", "case_content_hash"))):
            return None
        record = receipt["outcome"]
        return record if isinstance(record, dict) else None
    except (KeyError, OSError, TypeError, ValueError):
        return None


def attempt_outcome(reference: dict, *, evidence_valid: bool = True) -> str:
    """Use the pinned receipt to distinguish unstarted targets from interrupted target execution."""
    record = attempt_record(reference)
    return case_outcome(record, record, evidence_valid=evidence_valid) if record is not None else "fail"


def result_verdict(row: dict, run_row: dict | None, detail=None) -> dict:
    """Evaluate the business, performance and evidence axes without opening delivery reports."""
    details = _json(row.get("detail") if detail is None else detail)
    attempts = _object_rows(details.get("attempts"))
    business = _axis(details.get("business_status"))
    if any(_axis(attempt.get("business_status")) == "fail" for attempt in attempts):
        business = "fail"
    performance_rows = _object_rows(details.get("performance_assertions"))
    performance_rows += [item for item in _object_rows(details.get("assertions")) if item.get("scope") == "performance" or item.get("source") == "performance_target"]
    for turn in _object_rows(details.get("turns")):
        performance_rows.extend(_object_rows(turn.get("performance_assertions")))
    if details.get("verdict_scope") == "performance":
        performance_rows.extend(_object_rows(details.get("assertions")))
    performance = _axis(details.get("performance_status"), default="not_applicable") if details.get("performance_status") != "Unverified" else "not_applicable"
    if not performance_rows and details.get("performance_status") == "Unverified" and run_row and run_row.get("family") == "replay":
        try:
            manifest = watch_json(_resolve(run_row["input_manifest"]))
            frozen = manifest.get("cases", {}).get(row.get("case_id"), {})
            if "max_ms" in frozen.get("assertions", {}):
                performance = "unverified"
        except (OSError, ValueError, KeyError, TypeError):
            performance = "unverified"
    if performance_rows:
        performance = "fail" if any(item.get("passed") is False for item in performance_rows) else "pass" if all(item.get("passed") is True for item in performance_rows) else "unverified"
    if performance == "not_applicable" and details.get("performance_status") == "Unverified" and performance_rows:
        performance = "unverified"
    quality = _axis(details.get("quality_status"), default="not_applicable")
    if details.get("turns") or details.get("verdict_scope") == "quality_and_performance":
        quality = business
    status = str(row.get("status", "Unverified")).lower()
    blocked = status == "blocked" or bool(details.get("execution_blocker"))
    lifecycle = "cancelled" if status == "cancelled" else "completed"
    phase = "blocked" if blocked else "cancelled" if status == "cancelled" else "settled"
    evidence = "valid" if run_row and run_row.get("input_manifest") and _evidence(run_row, row, details) else "invalid"
    checks = {"business": business, "performance": performance, "quality": quality}
    outcome = case_outcome(row, details, evidence_valid=evidence == "valid")
    if "fail" in checks.values():
        outcome = "fail"
    return {"lifecycle": lifecycle, "phase": phase, "outcome": outcome, "checks": checks, "evidence": evidence,
            "last_attempt_outcome": _axis(details.get("last_attempt_status"), default=status)}


@_projected
def result(row: dict, detail=None, *, connection=None, verdict=None, run_row: dict | None = None) -> dict:
    """Add the report and execution scope to the same verdict used for list counts."""
    if connection is None:
        with db.connect() as current:
            return result(row, detail, connection=current, verdict=verdict, run_row=run_row)
    row = dict(row)
    details = _json(row.get("detail") if detail is None else detail)
    if run_row is None:
        run_rows = _rows(connection, "SELECT * FROM runs WHERE id = ?", (row.get("run_id"),))
        run_row = run_rows[0] if run_rows else None
    facts = verdict if verdict is not None else result_verdict(row, run_row, details)
    attempts = details.get("attempts")
    if isinstance(attempts, list) and attempts and isinstance(attempts[-1], dict):
        row["attempt_id"] = attempts[-1].get("id")
    receipt = report("run_" + row["run_id"], run_row=run_row) if row.get("run_id") else {}
    return _state(**facts, scope=_scope(row, connection), reason=row.get("reason", ""), report=receipt.get("status", "not_generated"))


def run_verdict(row: dict, states: list[dict]) -> dict:
    """Aggregate target verdicts independently of report and host delivery metadata."""
    stored = str(row.get("status", "Unknown")).lower()
    phases = {"queued": ("pending", "queued"), "running": ("active", "running"), "cancelled": ("cancelled", "cancelled"), "blocked": ("completed", "blocked")}
    lifecycle, phase = phases.get(stored, ("completed", "settled") if stored in ("pass", "fail") else ("unknown", "unknown"))
    checks = {axis: _aggregate([value["checks"][axis] for value in states], "unverified" if axis == "business" else "not_applicable") for axis in ("business", "performance", "quality")}
    unfinished = len(states) < max(row.get("total", 0), row.get("done", 0)) or not states
    if unfinished:
        checks = {key: "unverified" if value == "pass" else value for key, value in checks.items()}
    evidence = "invalid" if any(value["evidence"] == "invalid" for value in states) else "valid" if states and not unfinished else "unverified"
    outcomes = {value["outcome"] for value in states}
    if stored == "fail" or "fail" in outcomes:
        outcome = "fail"
    elif lifecycle in ("pending", "active") or not outcomes or outcomes == {"not_run"}:
        outcome = "not_run"
    elif not unfinished and outcomes == {"pass"} and evidence == "valid":
        outcome = "pass"
    else:
        outcome = "fail"
    return {"lifecycle": lifecycle, "phase": phase, "outcome": outcome, "checks": checks, "evidence": evidence}


def _target_verdicts(row, results, connection):
    rows = results if results is not None else _rows(connection, "SELECT * FROM results WHERE run_id=? AND prerequisite=0 ORDER BY id", (row["id"],))
    return [result_verdict(value, row) for value in rows if not value.get("prerequisite")]


@_projected
def run(row: dict, *, results=None, result_states=None, connection=None) -> dict:
    """Aggregate all target cases; prerequisites cannot establish task success."""
    if connection is None:
        with db.connect() as current:
            return run(row, results=results, result_states=result_states, connection=current)
    row = dict(row)
    identity = row["id"]
    states = result_states if result_states is not None else _target_verdicts(row, results, connection)
    delivery = "not_applicable"
    if row.get("task_id") and _has(connection, "host_outbox"):
        delivered = _rows(connection, "SELECT o.state FROM host_outbox o JOIN schedule_occurrences s ON s.id=o.occurrence_id WHERE s.run_id=? ORDER BY o.updated_at DESC LIMIT 1", (identity,))
        if delivered:
            delivery = delivered[0]["state"]
    receipt = report("run_" + identity, run_row=row)
    return _state(**run_verdict(row, states), scope=_scope({**row, "run_id": identity}, connection),
                  report=receipt["status"], delivery=delivery, reason=row.get("reason", ""))


def counts(states: list[dict]) -> dict:
    """Count independently projected outcomes without treating stored Pass as proof."""
    outcomes = Counter(state["outcome"] for state in states)
    judged = outcomes["pass"] + outcomes["fail"]
    return {"passed": outcomes["pass"], "failed": outcomes["fail"], "blocked": outcomes["blocked"],
            "unverified": outcomes["unverified"], "cancelled": outcomes["cancelled"], "pending": outcomes["pending"],
            "not_run": outcomes["not_run"], "judged": judged, "pass_rate": round(outcomes["pass"] / judged, 4) if judged else None,
            "state_counts": {key: outcomes[key] for key in ("pass", "fail", "not_run")}}


@_projected
def run_values(row: dict, *, results=None, result_states=None, connection=None) -> dict:
    """Expose verified target counts while preserving the original recorded counters."""
    if connection is None:
        with db.connect() as current:
            return run_values(row, results=results, result_states=result_states, connection=current)
    row = dict(row)
    states = result_states if result_states is not None else _target_verdicts(row, results, connection)
    state = run(row, result_states=states, connection=connection)
    totals = counts(states)
    missing = max(0, max(row.get("total", 0), row.get("done", 0)) - len(states))
    totals["not_run"] += missing
    totals["state_counts"]["not_run"] += missing
    return {**row, **totals, "state": state,
            "recorded_counts": dict(row.get("recorded_counts") or {name: row.get(name, 0) for name in ("passed", "failed", "blocked")})}


@_projected
def workflow(summary: dict, *, connection=None) -> dict:
    """Project the current workflow cycle without claiming host work."""
    if connection is None:
        from . import host_bindings

        with host_bindings.snapshot() as current:
            return _workflow(summary, current)
    return _workflow(summary, connection)


def _workflow(summary: dict, connection) -> dict:
    phase = summary.get("cycle_state") or summary.get("current_phase") or "awaiting_host"
    lifecycle = summary.get("lifecycle", "unknown")
    if lifecycle in ("cancelled", "paused"):
        phase = lifecycle
    elif summary.get("complete") or phase == "settled":
        lifecycle, phase = "completed", "settled"
    identity = summary.get("id", summary.get("workflow_id"))
    runs = (_rows(connection, "SELECT * FROM runs WHERE id IN (SELECT run_id FROM workflow_items WHERE workflow_id=? AND cycle_id=?)", (identity, summary.get("cycle_id")))
            if _has(connection, "workflow_items") else [])
    states = [run(row, connection=connection) for row in runs]
    checks = {axis: _aggregate([value["checks"][axis] for value in states], "unverified" if axis == "business" else "not_applicable") for axis in ("business", "performance", "quality")}
    evidence = "invalid" if any(value["evidence"] == "invalid" for value in states) else "valid" if states and all(value["evidence"] == "valid" for value in states) else "unverified"
    failed = any(value["outcome"] == "fail" for value in states) or summary.get("conclusion") in ("violated", "mixed")
    if failed:
        outcome = "fail"
    elif not states or all(value["outcome"] == "not_run" for value in states):
        outcome = "not_run"
    elif lifecycle == "completed" and all(value["outcome"] == "pass" for value in states) and evidence == "valid":
        outcome = "pass"
    else:
        outcome = "fail" if lifecycle in ("completed", "cancelled") else "not_run"
    from . import task_reports

    report_id = task_reports.workflow_report_id(identity, summary.get("cycle_id"), connection=connection)
    receipt = report(report_id)
    delivery = "not_applicable"
    if _has(connection, "host_outbox"):
        deliveries = _rows(connection, "SELECT state,payload FROM host_outbox WHERE json_extract(payload,'$.workflow_id') = ? ORDER BY updated_at DESC", (identity,))
        matching = [value for value in deliveries if _json(value["payload"]).get("cycle_id") == summary.get("cycle_id")]
        if matching:
            delivery = matching[0]["state"]
    return _state(lifecycle, phase, outcome, scope=_scope({**summary, "workflow_id": summary.get("id", summary.get("workflow_id"))}),
                  checks=checks, evidence=evidence, report=receipt["status"], delivery=delivery, reason=summary.get("reason", ""))


def artifact_stamps(root: Path) -> list[tuple] | int:
    """Observe known evidence files without reading their bodies or opening SQLite."""
    with _lock:
        watched = _watched.get(root, ())
        files = None if watched is None else tuple(watched)
    return time.monotonic_ns() // 500_000_000 if files is None else sorted(_stamp(file) for file in files)


def database_revision() -> list[dict]:
    """Read the committed workspace counter in a read-only snapshot."""
    from . import host_bindings

    with host_bindings.snapshot() as connection:
        return _rows(connection, "SELECT revision FROM state_revision WHERE id = 1") if _has(connection, "state_revision") else []


def revision_for(version: list[dict], metadata: list[tuple] | int) -> str:
    return hashlib.sha256(json.dumps([version, metadata], separators=(",", ":")).encode()).hexdigest()


def revision_snapshot() -> tuple[str, int]:
    """Read the committed counter together with the opaque revision used for caching."""
    version = database_revision()
    return revision_for(version, artifact_stamps(paths.workspace())), int(version[0]["revision"]) if version else 0


def revision() -> str:
    """Read a tiny database version and metadata of artifacts already observed."""
    return revision_snapshot()[0]
