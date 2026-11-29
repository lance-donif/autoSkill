"""Machine-local workflow leases, submission journals and operation receipts."""
from __future__ import annotations

from . import db
from .request_receipts import SCHEMA as RECEIPT_SCHEMA
from .request_receipts import WorkflowError as WorkflowError
from .request_receipts import deadline as deadline
from .request_receipts import digest as digest
from .request_receipts import identifier as identifier
from .request_receipts import packed as packed
from .request_receipts import receipt as receipt
from .request_receipts import replay as replay
from .request_receipts import request as request
from .request_receipts import row as row

SCHEMA = """
CREATE TABLE IF NOT EXISTS workflow_runtime (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
  cycle_id TEXT NOT NULL, lifecycle TEXT NOT NULL DEFAULT 'active',
  conclusion TEXT NOT NULL DEFAULT 'unassessed', domain_head TEXT,
  definition_hash TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS workflow_items (
  id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, sequence INTEGER NOT NULL,
  cycle_id TEXT NOT NULL DEFAULT '',
  phase TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'ready', attempt_id TEXT,
  input_hash TEXT NOT NULL DEFAULT '', run_id TEXT, context TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL, finished_at TEXT,
  UNIQUE(workflow_id, sequence));
CREATE TABLE IF NOT EXISTS workflow_attempts (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL, workflow_id TEXT NOT NULL,
  generation INTEGER NOT NULL, owner TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '',
  lease_token TEXT NOT NULL UNIQUE, lease_until TEXT NOT NULL, state TEXT NOT NULL,
  checkpoint TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, finished_at TEXT);
CREATE TABLE IF NOT EXISTS workflow_operations (
  id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, item_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
  request_key TEXT NOT NULL, payload_hash TEXT NOT NULL, kind TEXT NOT NULL,
  payload TEXT NOT NULL, side_effect INTEGER NOT NULL, state TEXT NOT NULL,
  receipt_token TEXT NOT NULL, observation TEXT, created_at TEXT NOT NULL, finished_at TEXT,
  UNIQUE(attempt_id, request_key));
CREATE TABLE IF NOT EXISTS workflow_report_heads (
  workflow_id TEXT NOT NULL, cycle_id TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(workflow_id, cycle_id), CHECK(generation >= 0));
CREATE INDEX IF NOT EXISTS workflow_items_by_flow ON workflow_items(workflow_id, sequence);
CREATE INDEX IF NOT EXISTS workflow_attempts_by_session ON workflow_attempts(session_id, state);
CREATE INDEX IF NOT EXISTS workflow_operations_by_item ON workflow_operations(item_id, state);
"""


def init() -> None:
    db.init()
    with db.connect() as connection:
        connection.executescript(RECEIPT_SCHEMA + SCHEMA)
        connection.execute(db.WORKFLOW_RUN_INDEX)
        db.install_state_triggers(connection)
        connection.execute("BEGIN IMMEDIATE")
        columns = {record[1] for record in connection.execute("PRAGMA table_info(workflow_items)")}
        if "cycle_id" not in columns:
            connection.execute("ALTER TABLE workflow_items ADD COLUMN cycle_id TEXT NOT NULL DEFAULT ''")
        connection.execute("UPDATE workflow_items SET cycle_id = (SELECT cycle_id FROM workflow_runtime WHERE id = workflow_items.workflow_id) WHERE cycle_id = ''")
        connection.execute("INSERT OR IGNORE INTO workflow_report_heads(workflow_id,cycle_id,generation) SELECT id,cycle_id,0 FROM workflow_runtime")


def report_generation(connection, workflow_id: str, cycle_id: str) -> int:
    """Read a cycle's report head without changing history or installing schema."""
    if not connection.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workflow_report_heads'").fetchone():
        return 0
    found = connection.execute("SELECT generation FROM workflow_report_heads WHERE workflow_id = ? AND cycle_id = ?", (workflow_id, cycle_id)).fetchone()
    return found["generation"] if found else 0


def workflow(identity: str) -> dict:
    init()
    with db.connect() as connection:
        return row(connection, "workflow_runtime", identity)


def touch(connection, workflow_id: str) -> None:
    connection.execute("UPDATE workflow_runtime SET revision = revision + 1, updated_at = ? WHERE id = ?", (db.now(), workflow_id))


def item(connection, workflow_id: str, phase: str, *, context: dict | None = None) -> str:
    identity = identifier("wfi")
    sequence = connection.execute("SELECT COALESCE(MAX(sequence), 0) + 1 FROM workflow_items WHERE workflow_id = ?", (workflow_id,)).fetchone()[0]
    connection.execute(
        "INSERT INTO workflow_items(id,workflow_id,sequence,cycle_id,phase,context,created_at) VALUES(?,?,?,?,?,?,?)",
        (identity, workflow_id, sequence, row(connection, "workflow_runtime", workflow_id)["cycle_id"], phase, packed(context or {}), db.now()))
    return identity


def assert_lease(connection, workflow_id: str, item_id: str, attempt_id: str, token: str) -> tuple[dict, dict]:
    task = row(connection, "workflow_items", item_id)
    attempt = row(connection, "workflow_attempts", attempt_id)
    flow = row(connection, "workflow_runtime", workflow_id)
    valid = (task["workflow_id"] == workflow_id and task["attempt_id"] == attempt_id and task["state"] == "leased"
             and attempt["item_id"] == item_id and attempt["state"] == "leased" and attempt["lease_token"] == token
             and attempt["lease_until"] > db.now() and flow["lifecycle"] == "active")
    if not valid:
        raise WorkflowError("stale_lease", "这次领取已失效，请重新领取任务；旧提交不会覆盖当前状态", item_id=item_id, attempt_id=attempt_id)
    return task, attempt


def unresolved(connection, item_id: str) -> list[dict]:
    return [dict(r) for r in connection.execute(
        "SELECT id,kind,state,payload,attempt_id FROM workflow_operations "
        "WHERE item_id = ? AND side_effect = 1 AND state IN ('intended','unknown') ORDER BY created_at", (item_id,))]


def complete(connection, task: dict, *, state: str = "completed") -> None:
    connection.execute("UPDATE workflow_items SET state = ?, finished_at = ? WHERE id = ?", (state, db.now(), task["id"]))
    if task.get("attempt_id"):
        connection.execute("UPDATE workflow_attempts SET state = ?, finished_at = ? WHERE id = ?",
                           (state, db.now(), task["attempt_id"]))
    touch(connection, task["workflow_id"])
