"""Durable idempotency receipts and structured errors for host operations."""
from __future__ import annotations

import datetime
import hashlib
import json
import uuid

from . import db

SCHEMA = """
CREATE TABLE IF NOT EXISTS workflow_requests (
  scope TEXT NOT NULL, request_key TEXT NOT NULL, payload_hash TEXT NOT NULL,
  action TEXT NOT NULL, state TEXT NOT NULL, response TEXT, journal TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL, PRIMARY KEY(scope, request_key));
"""


class WorkflowError(ValueError):
    """A structured service error shared by CLI and HTTP adapters."""

    def __init__(self, code: str, message: str, **details):
        super().__init__(message)
        self.code = code
        self.details = details


def packed(value) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def digest(value) -> str:
    return hashlib.sha256(packed(value).encode("utf-8")).hexdigest()


def identifier(prefix: str) -> str:
    return prefix + "-" + uuid.uuid4().hex


def deadline(seconds: int) -> str:
    if isinstance(seconds, bool) or not isinstance(seconds, int) or seconds <= 0:
        raise WorkflowError("validation_error", "租约秒数必须是正整数")
    return (datetime.datetime.now(datetime.UTC) + datetime.timedelta(seconds=seconds)).isoformat(timespec="milliseconds")


def row(connection, table: str, identity: str) -> dict:
    found = connection.execute(f"SELECT * FROM {table} WHERE id = ?", (identity,)).fetchone()
    if not found:
        raise WorkflowError("not_found", "工作流记录不存在", id=identity)
    return dict(found)


def request(connection, scope: str, key: str, action: str, payload: dict) -> dict | None:
    if not isinstance(key, str) or not key.strip():
        raise WorkflowError("validation_error", "请提供稳定的 idempotency_key，重试时使用同一值")
    fingerprint = digest({"action": action, "payload": payload})
    found = connection.execute("SELECT * FROM workflow_requests WHERE scope = ? AND request_key = ?", (scope, key)).fetchone()
    if found:
        if found["payload_hash"] != fingerprint:
            raise WorkflowError("idempotency_conflict", "同一幂等键已经用于不同请求", key=key)
        return dict(found)
    connection.execute(
        "INSERT INTO workflow_requests(scope,request_key,payload_hash,action,state,created_at) VALUES(?,?,?,?,?,?)",
        (scope, key, fingerprint, action, "pending", db.now()))
    return None


def receipt(connection, scope: str, key: str, response: dict) -> dict:
    connection.execute("UPDATE workflow_requests SET state = 'completed', response = ? WHERE scope = ? AND request_key = ?",
                       (packed(response), scope, key))
    return response


def replay(found: dict | None) -> dict | None:
    return json.loads(found["response"]) if found and found["state"] == "completed" else None
