"""Fan out workspace changes without a SQLite reader for every dashboard."""
from __future__ import annotations

import asyncio
import contextlib
import json
import sqlite3
import time
from collections.abc import AsyncIterator

from starlette.requests import Request
from starlette.responses import StreamingResponse

from .. import db, paths, runtime_log, task_state
from .http import DashboardApp

_ARTIFACT_POLL_SECONDS = 1.0


def _db_stamp():
    return db.change_stamp(paths.workspace())


def _artifact_stamp():
    return task_state.artifact_stamps(paths.workspace())


class StateEvents:
    def __init__(self) -> None:
        self._clients = 0
        self._watcher: asyncio.Task | None = None
        self._changed = asyncio.Event()
        self._closing = asyncio.Event()
        self._revision: tuple[str, int] | None = None

    async def close(self) -> None:
        self._closing.set()
        changed, self._changed = self._changed, asyncio.Event()
        changed.set()
        watcher, self._watcher = self._watcher, None
        if watcher is not None:
            watcher.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await watcher

    async def _watch(self) -> None:
        last_database, last_artifacts = None, None
        last_artifact_check = 0.0
        version = []
        while not self._closing.is_set():
            try:
                database = await asyncio.to_thread(_db_stamp)
                now = time.monotonic()
                db_changed = database != last_database
                if db_changed or last_artifacts is None or now - last_artifact_check >= _ARTIFACT_POLL_SECONDS:
                    artifacts = await asyncio.to_thread(_artifact_stamp)
                    last_artifact_check = now
                else:
                    artifacts = last_artifacts
                if db_changed or artifacts != last_artifacts:
                    if db_changed:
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

    async def messages(self, request: Request | None = None) -> AsyncIterator[str]:
        if self._closing.is_set():
            return
        if self._watcher is None:
            self._watcher = asyncio.create_task(self._watch())
        self._clients += 1
        sent = None
        try:
            while not self._closing.is_set():
                if request is not None and await request.is_disconnected():
                    break
                update, changed = self._revision, self._changed
                if update is not None and update != sent:
                    sent = update
                    revision, sequence = update
                    data = json.dumps({"revision": revision, "scope": "workspace", "sequence": sequence}, separators=(",", ":"))
                    yield f"id: {revision}\nevent: revision\ndata: {data}\n\n"
                    continue
                try:
                    await asyncio.wait_for(changed.wait(), timeout=15)
                except TimeoutError:
                    if self._closing.is_set() or (request is not None and await request.is_disconnected()):
                        break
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
    app.state.state_events = stream

    @app.get("/api/events")
    async def events(request: Request):
        return StreamingResponse(stream.messages(request), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})
