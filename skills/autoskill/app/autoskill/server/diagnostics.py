"""Run local runtime and package diagnostics without blocking HTTP requests."""
from __future__ import annotations

import copy
import threading
import uuid

from starlette.exceptions import HTTPException
from starlette.responses import Response

from .. import cli, db, runtime_log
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
            runtime_log.error("app", "diagnostics.failed", exc=error, meta={"kind": body.get("kind")})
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

    @app.get("/api/diagnostics/logs")
    def logs(
        tail: int = 100,
        level: str | None = None,
        category: str | None = None,
        run_id: str | None = None,
        project_id: str | None = None,
        session_id: str | None = None,
        since: str | None = None,
    ):
        return runtime_log.read_entries(
            tail=tail, level=level, category=category,
            run_id=run_id, project_id=project_id, session_id=session_id, since=since,
        )

    @app.get("/api/diagnostics/logs/download")
    def download_logs():
        return Response(
            runtime_log.export_bytes(),
            media_type="application/x-ndjson; charset=utf-8",
            headers={"Content-Disposition": 'attachment; filename="autoskill-runtime-logs.jsonl"'},
        )

    @app.get("/api/diagnostics/{diagnostic_id}")
    def status(diagnostic_id: str):
        return diagnostic(diagnostic_id)
