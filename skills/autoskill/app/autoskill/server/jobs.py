"""Run queue: start queued runs in their own processes, fire schedules, notice runs that died."""
from __future__ import annotations

import contextlib
import errno
import json
import os
import subprocess
import sys
import threading
import time
import uuid
from datetime import datetime

from .. import db, deletion, execution_inputs, paths, runner, runtime_log, sync_import
from ..locking import named_lock
from . import scheduler

_dispatchers: dict[int, subprocess.Popen] = {}
_dispatcher_lock = threading.Lock()
_checkpoint_after = 0.0


def _state_file():
    return paths.workspace() / ".local" / "queue-worker.json"


def _state() -> dict:
    try:
        value = json.loads(_state_file().read_bytes())
        return value if isinstance(value, dict) and isinstance(value.get("pid"), int) else {}
    except (OSError, ValueError):
        return {}


@contextlib.contextmanager
def _worker_lock():
    """A lifetime OS lock is authoritative even when a stale PID has been reused."""
    file = paths.local() / "queue-worker.lock"
    with file.open("a+b") as stream:
        if os.name == "nt":
            import msvcrt

            if os.fstat(stream.fileno()).st_size == 0:
                stream.write(b"\0")
                stream.flush()
            stream.seek(0)
            def acquire():
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            def release():
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            def acquire():
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            def release():
                fcntl.flock(stream.fileno(), fcntl.LOCK_UN)
        try:
            acquire()
        except OSError as error:
            if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise
            yield False
            return
        try:
            yield True
        finally:
            release()


def _launch_dispatcher(token: str) -> subprocess.Popen:
    flags = (getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)) if os.name == "nt" else 0
    child = subprocess.Popen([sys.executable, "-m", "autoskill.server.jobs", "--token", token], cwd=str(paths.APP),
                             env=paths.child_env(), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             creationflags=flags, start_new_session=os.name != "nt")
    with _dispatcher_lock:
        _dispatchers[child.pid] = child
    return child


def _reap_dispatchers() -> None:
    with _dispatcher_lock:
        for pid, child in list(_dispatchers.items()):
            if child.poll() is not None:
                _dispatchers.pop(pid, None)


def ensure_worker() -> dict:
    """Start one independent queue drainer after enqueue commits; startup failure never loses the run ID."""
    _reap_dispatchers()
    with named_lock("queue-dispatcher", "startup"):
        deadline, child, token = time.monotonic() + 10, None, uuid.uuid4().hex
        while time.monotonic() < deadline:
            if child is None:
                with _worker_lock() as free:
                    state = _state()
                    if not free and runner.process_alive(state.get("pid")):
                        return {"status": "running", "pid": state["pid"], "reason": ""}
                    if free:
                        _state_file().unlink(missing_ok=True)
                if free:
                    try:
                        child = _launch_dispatcher(token)
                    except OSError as error:
                        runtime_log.error("worker", "worker.start_failed", exc=error)
                        return {"status": "unavailable", "pid": None, "reason": "后台队列无法启动：" + type(error).__name__}
            else:
                # The child writes its token only after taking the lifetime lock. Probing
                # that lock during startup can make the child mistake us for a dispatcher.
                state = _state()
                if state.get("token") == token and runner.process_alive(state.get("pid")) and child.poll() is None:
                    return {"status": "started", "pid": state["pid"], "reason": ""}
            if child is not None and child.poll() is not None:
                runtime_log.error("worker", "worker.start_failed", status=child.returncode, err="后台队列在启动期间退出")
                return {"status": "unavailable", "pid": None, "reason": "后台队列在启动期间退出；运行已保存，可重试启动现有队列"}
            time.sleep(0.02)
        runtime_log.error("worker", "worker.start_failed", err="后台队列启动未确认")
        return {"status": "unavailable", "pid": None, "reason": "后台队列启动未确认；运行已保存，可重试启动现有队列"}


def _pending() -> bool:

    with db.batch():
        return bool(db.one("SELECT id FROM runs WHERE status IN ('Queued', 'Running') OR delete_requested = 1 LIMIT 1")
                    or db.one("SELECT id FROM tasks WHERE enabled = 1 AND kind != 'maintenance' LIMIT 1"))


def _idle_seconds() -> float:
    try:
        return max(0.1, float(os.environ.get("AUTOSKILL_QUEUE_IDLE_SECONDS", "3")))
    except ValueError:
        return 3.0


def _dispatch(token: str) -> None:
    database = paths.workspace() / ".local" / "autoskill.db"
    if not database.is_file():
        return
    with _worker_lock() as free:
        if not free:
            return
        execution_inputs.write_json(_state_file(), {"pid": os.getpid(), "token": token})
        runtime_log.info("worker", "worker.start")
        exit_reason = "stopped"
        try:
            initialized = False
            idle_since = time.monotonic()
            stamp, deadline = None, 0.0
            while True:
                if not database.is_file():
                    exit_reason = "missing_db"
                    return
                try:
                    if not initialized:
                        db.init()
                        initialized = True
                    stamp, deadline = _service_queue(stamp, deadline)
                    if deadline < float("inf"):
                        idle_since = time.monotonic()
                    elif time.monotonic() - idle_since >= _idle_seconds():
                        # Enqueue commits before ensure_worker takes this same lock. Recheck while
                        # holding it, so a caller cannot be told an exiting worker will drain its run.
                        with named_lock("queue-dispatcher", "startup"):
                            if not _pending() and not runner.reap_children():
                                _state_file().unlink(missing_ok=True)
                                exit_reason = "idle"
                                return
                except Exception as error:  # noqa: BLE001  # Transient queue or filesystem errors must not abandon already committed work.
                    runtime_log.emit_dedup("error", "worker", "loop_error", exc=error)
                    time.sleep(0.2)
                    continue
                time.sleep(0.2)
        finally:
            if _state().get("token") == token:
                _state_file().unlink(missing_ok=True)
            runner.reap_children()
            runtime_log.info("worker", "worker.exit", meta={"reason": exit_reason})


def alive(pid: int | None) -> bool:
    return runner.process_alive(pid)


def _reap_recorders_and_dispatchers() -> None:
    _reap_dispatchers()
    capture = sys.modules.get("autoskill.recorder.capture")
    if capture is not None:
        capture.reap_children()


def sweep() -> None:
    """A run whose process is gone can never finish; say so instead of showing it as running forever."""
    _reap_recorders_and_dispatchers()
    runner.recover_runs()
    deletion.sweep()


def _checkpoint_if_large(now: float) -> None:
    global _checkpoint_after  # noqa: PLW0603  # One idle maintenance deadline per worker process.
    if now < _checkpoint_after:
        return
    _checkpoint_after = now + 60
    wal = paths.workspace() / ".local" / "autoskill.db-wal"
    with contextlib.suppress(FileNotFoundError):
        if wal.stat().st_size >= 64 * 1024 * 1024:
            # Do not force readers out of their snapshots or wait to truncate a live WAL.
            with db.connect() as connection:
                connection.execute("PRAGMA wal_checkpoint(PASSIVE)").fetchone()


def _queue_pass() -> float:
    # A pass keeps the shared maintenance gate but each transaction commits independently.
    with db.batch():
        scheduler.tick()
        activity = db.one("SELECT EXISTS(SELECT 1 FROM runs WHERE status = 'Running') AS running,"
                          "EXISTS(SELECT 1 FROM runs WHERE status = 'Queued') AS queued,"
                          "EXISTS(SELECT 1 FROM runs WHERE delete_requested = 1) AS deleting,"
                          "(SELECT min(next_due) FROM tasks WHERE enabled = 1 AND kind != 'maintenance') AS next_due "
                          "FROM state_revision WHERE id=1")
        _reap_recorders_and_dispatchers()
        if activity["running"]:
            runner.recover_runs()
        else:
            runner.reap_children()
        if activity["deleting"]:
            deletion.sweep()
        if activity["queued"]:
            start_queued()
        elif not (activity["running"] or activity["deleting"]):
            _checkpoint_if_large(time.monotonic())
    sync_import.autoscan()
    if activity["running"] or activity["queued"] or activity["deleting"]:
        return 0.0
    next_due = activity["next_due"]
    return datetime.fromisoformat(next_due).timestamp() if next_due else float("inf")


def _service_queue(stamp: tuple | None, deadline: float) -> tuple[tuple, float]:
    observed = db.change_stamp(paths.workspace())
    if observed != stamp or time.time() >= deadline:
        return observed, _queue_pass()
    _reap_recorders_and_dispatchers()
    runner.reap_children()
    sync_import.autoscan()
    return stamp, deadline


def start_queued() -> None:
    """Start queued runs oldest first; the shared atomic claim enforces the configurable process budget."""
    from .. import task_reports

    with db.connect() as connection:
        cancelled = connection.execute("UPDATE runs SET status = 'Cancelled', finished_at = ? WHERE status = 'Queued' AND cancel = 1 RETURNING id", (db.now(),)).fetchall()
    for run in cancelled:
        task_reports.for_run(run["id"])

    with db.connect() as connection:
        connection.execute("BEGIN")
        active = connection.execute("SELECT family, project_id, account_lock_key FROM runs WHERE status = 'Running'").fetchall()
        slots = runner.parallel_limit() - len(active)
        if slots <= 0:
            return
        replay_projects = {row["project_id"] for row in active if row["family"] == "replay"}
        replay_accounts = {row["account_lock_key"] for row in active if row["family"] == "replay" and row["account_lock_key"]}
        candidates = []
        for row in connection.execute("SELECT id, family, project_id, account_lock_key FROM runs WHERE status = 'Queued' "
                                      "AND cancel = 0 AND delete_requested = 0 ORDER BY created_at, rowid"):
            if row["family"] == "replay":
                lock_key = row["account_lock_key"] or ""
                if row["project_id"] in replay_projects or (lock_key and lock_key in replay_accounts):
                    continue
                replay_projects.add(row["project_id"])
                if lock_key:
                    replay_accounts.add(lock_key)
            candidates.append(row["id"])
            if len(candidates) == slots:
                break
    # A CLI caller or another dispatcher can take a slot after this snapshot.
    for run_id in candidates:
        runner.spawn(run_id)


def cancel(run_id: str) -> dict:
    from .. import task_reports

    run = db.one("SELECT * FROM runs WHERE id = ?", (run_id,))
    if not run:
        raise ValueError("运行不存在")
    # Judge status at the write, so cancellation cannot overwrite a concurrent claim or final result.
    db.execute(
        "UPDATE runs SET cancel = 1, finished_at = CASE WHEN status = 'Queued' THEN ? ELSE finished_at END, "
        "status = CASE WHEN status = 'Queued' THEN 'Cancelled' ELSE status END "
        "WHERE id = ? AND status IN ('Queued', 'Running')", (db.now(), run_id))
    result = db.one("SELECT * FROM runs WHERE id = ?", (run_id,))
    if result is None:
        raise ValueError("运行已删除")
    runtime_log.info("runner", "run.cancel", run_id=run_id, project_id=result.get("project_id"), status=result.get("status"))
    return {**result, "test_report": task_reports.for_run(run_id)}


class Worker:
    def __init__(self) -> None:
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self.loop, daemon=True, name="autoskill-jobs")

    def start(self) -> None:
        self.thread.start()

    def close(self) -> None:
        self.stop.set()
        if self.thread.ident is None:
            return
        if self.thread.is_alive():
            self.thread.join(timeout=5)

    def loop(self) -> None:
        stamp, deadline = None, 0.0
        while not self.stop.is_set():
            try:
                stamp, deadline = _service_queue(stamp, deadline)
            except Exception as error:  # noqa: BLE001  # Durable state lets the next pass retry independently.
                runtime_log.emit_dedup("error", "worker", "loop_error", exc=error)
            self.stop.wait(0.2)


if __name__ == "__main__":
    try:
        _dispatch(sys.argv[sys.argv.index("--token") + 1] if "--token" in sys.argv else uuid.uuid4().hex)
    except Exception as error:  # Record uncaught dispatcher startup/teardown crashes before exiting.
        runtime_log.error("worker", "worker.crash", exc=error)
        raise
