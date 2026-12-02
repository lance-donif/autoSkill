"""Fan out workspace changes without a SQLite reader for every dashboard."""
from __future__ import annotations

import asyncio
import contextlib
import json
import sqlite3
from collections.abc import AsyncIterator

from starlette.responses import StreamingResponse

from .. import db, paths, runtime_log, task_state
from .http import DashboardApp


def _stamp() -> tuple:
    workspace = paths.workspace()
    return db.change_stamp(workspace), task_state.artifact_stamps(workspace)


class StateEvents:
    def __init__(self) -> None:
        self._clients = 0
        self._watcher: asyncio.Task | None = None
        self._changed = asyncio.Event()
        self._revision: tuple[str, int] | None = None

    async def _watch(self) -> None:
        last_database, last_artifacts = None, None
        version = []
        while True:
            try:
                database, artifacts = await asyncio.to_thread(_stamp)
                if database != last_database or artifacts != last_artifacts:
                    if database != last_database:
                        version = await asyncio.to_thread(task_state.database_revision)
                    last_database, last_artifacts = database, artifacts
                    revision = task_state.revision_for(version, artifacts)
                    sequence = int(version[0]["revision"]) if version else 0
                    if self._revision != (revision, sequence):
                        self._revision = revision, sequence
                        changed, self._changed = self._changed, asyncio.Event()
                        changed.set()
            except (OSError, sqlite3.Error, ValueError) as error:
                # Whole-directory moves and checkpoints can race filesystem reads.
                runtime_log.emit_dedup("warn", "http", "sse.watch_error", exc=error)
            await asyncio.sleep(0.25)

    async def messages(self) -> AsyncIterator[str]:
        if self._watcher is None:
            self._watcher = asyncio.create_task(self._watch())
        self._clients += 1
        sent = None
        try:
            while True:
                update, changed = self._revision, self._changed
                if update is not None and update != sent:
                    sent = update
                    revision, sequence = update
                    data = json.dumps({"revision": revision, "scope": "workspace", "sequence": sequence}, separators=(",", ":"))
                    yield f"id: {revision}\nevent: revision\ndata: {data}\n\n"
                    continue
                try:
                    await asyncio.wait_for(changed.wait(), timeout=30)
                except TimeoutError:
                    yield ": keep-alive\n\n"
        finally:
            self._clients -= 1
            if not self._clients and self._watcher is not None:
                watcher, self._watcher = self._watcher, None
                self._revision = None
                self._changed = asyncio.Event()
                watcher.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await watcher


def register(app: DashboardApp) -> None:
    stream = StateEvents()

    @app.get("/api/events")
    async def events():
        return StreamingResponse(stream.messages(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})
