"""Run local runtime and package diagnostics without blocking HTTP requests."""
from __future__ import annotations

import copy
import threading
import uuid

from starlette.exceptions import HTTPException

from .. import cli, db
from .http import DashboardApp


def register(app: DashboardApp) -> None:
    diagnostics: dict[str, dict] = {}
    diagnostic_lock = threading.Lock()

    def diagnostic(identity: str) -> dict:
        with diagnostic_lock:
            value = diagnostics.get(identity)
            if value is None:
                raise HTTPException(404, "诊断任务不存在，服务重启后请重新检查")
            return copy.deepcopy(value)

    def execute(identity: str, body: dict) -> None:
        try:
            result = {"status": "Completed", "result": cli.doctor(body.get("launch", False)) if body["kind"] == "doctor" else cli.verify(), "error": None}
        except Exception as error:  # noqa: BLE001  # Diagnostics must retain a readable result even when a third-party tool fails.
            result = {"status": "Failed", "result": None, "error": str(error)}
        with diagnostic_lock:
            diagnostics[identity].update(result, finished_at=db.now())

    @app.post("/api/diagnostics")
    def start(body: dict):
        if set(body) - {"kind", "launch"} or body.get("kind") not in ("doctor", "verify"):
            raise ValueError("诊断 kind 需要是 doctor 或 verify")
        if "launch" in body and type(body["launch"]) is not bool:
            raise ValueError("launch 必须为布尔值")
        identity = "diagnostic-" + uuid.uuid4().hex
        value = {"id": identity, "kind": body["kind"], "status": "Running", "created_at": db.now(), "finished_at": None, "result": None, "error": None}
        with diagnostic_lock:
            diagnostics[identity] = value
        threading.Thread(target=execute, args=(identity, copy.deepcopy(body)), daemon=True, name=identity).start()
        return diagnostic(identity)

    @app.get("/api/diagnostics/{diagnostic_id}")
    def status(diagnostic_id: str):
        return diagnostic(diagnostic_id)
