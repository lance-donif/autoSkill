"""Compact, cross-process JSONL runtime log for root-cause diagnostics and task timelines."""
from __future__ import annotations

import contextlib
import datetime
import errno
import json
import os
import re
import threading
import time
import traceback
from pathlib import Path

from . import paths, task_context

MAX_BYTES = 2 * 1024 * 1024
MAX_FILES = 3
DEDUP_WINDOW_SECONDS = 60.0
MAX_ERR_CHARS = 300
MAX_TB_CHARS = 600
LEVELS = {"info": 10, "warn": 20, "error": 30, "off": 99}
SENSITIVE_KEYS = frozenset({
    "password", "passwd", "secret", "token", "authorization", "cookie",
    "set-cookie", "api_key", "apikey", "credential", "credentials",
})
_AUTH_TEXT = re.compile(r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+", re.IGNORECASE)
_KV_TEXT = re.compile(r"((?:password|passwd|token|secret|api_key|apikey)=)([^\s&'\"]+)", re.IGNORECASE)

_thread_lock = threading.Lock()
_dedup_lock = threading.Lock()
_dedup_state: dict[tuple[str, str, str], tuple[float, int]] = {}


def current_level() -> str:
    raw = os.environ.get("AUTOSKILL_LOG_LEVEL", "info").strip().lower()
    return raw if raw in LEVELS else "info"


def log_dir() -> Path:
    """Resolve the log directory without initializing workspace or acquiring maintenance locks."""
    return paths.workspace() / ".local" / "logs"


def log_path() -> Path:
    return log_dir() / "runtime.jsonl"


def iter_files_chronological() -> list[Path]:
    folder = log_dir()
    candidates = [folder / f"runtime.{index}.jsonl" for index in range(MAX_FILES - 1, 0, -1)]
    candidates.append(folder / "runtime.jsonl")
    return [file for file in candidates if file.is_file()]


def _should_log(level: str) -> bool:
    configured = LEVELS[current_level()]
    target = LEVELS.get(level, 10)
    return configured < LEVELS["off"] and target >= configured


def _scrub_text(value: str, *, limit: int | None = None) -> str:
    cleaned = _AUTH_TEXT.sub(r"\1 [REDACTED]", value)
    cleaned = _KV_TEXT.sub(r"\1[REDACTED]", cleaned)
    if limit is not None and len(cleaned) > limit:
        return cleaned[: limit - 3] + "..."
    return cleaned


def redact(value):
    """Recursively replace sensitive field values and inline auth tokens."""
    if isinstance(value, dict):
        return {
            key: "[REDACTED]" if str(key).lower() in SENSITIVE_KEYS else redact(item)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [redact(item) for item in value]
    if isinstance(value, str):
        return _scrub_text(value)
    return value


_WRAPPER_FLAGS = frozenset({"--input-base", "--runtime-context", "--session", "--host-session"})


def _strip_wrapper_flags(argv: list[str] | tuple[str, ...]) -> list[str]:
    tokens = [str(item) for item in argv]
    stripped: list[str] = []
    skip_next = False
    for token in tokens:
        if skip_next:
            skip_next = False
            continue
        if token in _WRAPPER_FLAGS:
            skip_next = True
            continue
        if token.startswith("--") and token.partition("=")[0] in _WRAPPER_FLAGS:
            continue
        stripped.append(token)
    return stripped or tokens


def safe_argv(argv: list[str] | tuple[str, ...]) -> str:
    """Summarize CLI arguments while hiding wrapper prefixes, secrets and credential inputs."""
    tokens = _strip_wrapper_flags(argv)
    sanitized: list[str] = []
    redact_next = False
    is_secret_set = len(tokens) >= 2 and tokens[0] == "secret" and tokens[1] == "set"
    is_browser_input = len(tokens) >= 2 and tokens[0] == "browser" and tokens[1] in ("fill", "type")
    for index, token in enumerate(tokens):
        if redact_next:
            sanitized.append("[REDACTED]")
            redact_next = False
            continue
        if is_secret_set and index >= 3:
            sanitized.append("[REDACTED]")
            continue
        if is_browser_input and index >= 3 and not token.startswith("-"):
            sanitized.append("[REDACTED]")
            continue
        if token.startswith("--") and "=" in token:
            key, _, val = token.partition("=")
            lower = key.lstrip("-").lower()
            sanitized.append(f"{key}=[REDACTED]" if lower in SENSITIVE_KEYS or lower == "value" else f"{key}={_scrub_text(val)}")
            continue
        if token.startswith("-") and token.lstrip("-").lower() in (*SENSITIVE_KEYS, "value"):
            sanitized.append(token)
            redact_next = True
            continue
        sanitized.append(_scrub_text(token))
    text = " ".join(sanitized)
    return text[:157] + "..." if len(text) > 160 else text


def compact_tb(exc: BaseException | None) -> str:
    """Format the tail frames of an exception traceback into a single compact line."""
    if exc is None:
        return ""
    frames = traceback.extract_tb(exc.__traceback__)
    if not frames:
        return ""
    autoskill_frames = [frame for frame in frames if "autoskill" in frame.filename.replace("\\", "/")]
    chosen = (autoskill_frames or frames)[-5:]
    chain = " -> ".join(f"{Path(frame.filename).name}:{frame.lineno}:{frame.name}" for frame in chosen)
    return chain[: MAX_TB_CHARS - 3] + "..." if len(chain) > MAX_TB_CHARS else chain


def elapsed_ms(started_monotonic: float) -> int:
    return max(0, round((time.monotonic() - started_monotonic) * 1000))


def since_iso_ms(iso_stamp: str | None) -> int | None:
    if not iso_stamp:
        return None
    try:
        parsed = datetime.datetime.fromisoformat(str(iso_stamp).replace("Z", "+00:00"))  # noqa: FURB162  # Preserve Z suffix parsing.
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=datetime.UTC)
        return max(0, round((datetime.datetime.now(datetime.UTC) - parsed.astimezone(datetime.UTC)).total_seconds() * 1000))
    except ValueError:
        return None


def _utc_stamp() -> str:
    return datetime.datetime.now(datetime.UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


@contextlib.contextmanager
def _write_lock(folder: Path):
    lock_file = folder / ".write.lock"
    with _thread_lock, lock_file.open("a+b") as stream:
        if os.name == "nt":
            import msvcrt

            if os.fstat(stream.fileno()).st_size == 0:
                stream.write(b"\0")
                stream.flush()
            deadline = time.monotonic() + 0.05
            locked = False
            while True:
                stream.seek(0)
                try:
                    msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                    locked = True
                    break
                except OSError as error:
                    if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK) or time.monotonic() >= deadline:
                        break
                    time.sleep(0.005)
            try:
                yield
            finally:
                if locked:
                    with contextlib.suppress(OSError):
                        stream.seek(0)
                        msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(stream.fileno(), fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(stream.fileno(), fcntl.LOCK_UN)


def _rotate_if_needed(target: Path) -> None:
    if not target.is_file():
        return
    try:
        if target.stat().st_size < MAX_BYTES:
            return
        for index in range(MAX_FILES - 1, 0, -1):
            src = target.with_name(f"runtime.{index - 1}.jsonl") if index > 1 else target
            dst = target.with_name(f"runtime.{index}.jsonl")
            if src.is_file():
                os.replace(src, dst)
    except OSError:
        # Keep appending if another reader holds a rotated handle on Windows.
        pass


def _build_record(level: str, category: str, event: str, *, exc: BaseException | None = None, **fields) -> dict:
    record: dict = {"ts": _utc_stamp(), "lvl": level, "cat": category, "ev": event, "pid": os.getpid()}
    session_id = fields.pop("session_id", None)
    if session_id is None:
        session_id = task_context.session_id()
    if session_id:
        record["session_id"] = str(session_id)
    for key in ("project_id", "run_id", "task_id", "case_id", "req", "status", "ms", "code"):
        value = fields.pop(key, None)
        if value not in (None, ""):
            record[key] = _scrub_text(value) if isinstance(value, str) else value
    err = fields.pop("err", None)
    if not err and exc is not None:
        err = f"{type(exc).__name__}: {exc}" if str(exc) else type(exc).__name__
        if "code" not in record:
            record["code"] = type(exc).__name__
    if err:
        record["err"] = _scrub_text(str(err), limit=MAX_ERR_CHARS)
    tb = fields.pop("tb", None) or compact_tb(exc)
    if tb:
        record["tb"] = tb
    meta = fields.pop("meta", None)
    extra = {k: v for k, v in fields.items() if v not in (None, "", {}, [])}
    merged_meta = {**(meta if isinstance(meta, dict) else {}), **extra}
    if merged_meta:
        cleaned = redact(merged_meta)
        cleaned = {k: v for k, v in cleaned.items() if v not in (None, "", {}, [])}
        if cleaned:
            record["meta"] = cleaned
    return record


def emit(level: str, category: str, event: str, *, exc: BaseException | None = None, ensure_local: bool = False, **fields) -> None:
    """Append one compact JSONL entry; fails open and never initializes an empty workspace."""
    if not _should_log(level):
        return
    try:
        local_root = paths.workspace() / ".local"
        if not ensure_local and not local_root.is_dir():
            return
        folder = log_dir()
        folder.mkdir(parents=True, exist_ok=True)
        record = _build_record(level, category, event, exc=exc, **fields)
        line = json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n"
        target = folder / "runtime.jsonl"
        with _write_lock(folder):
            _rotate_if_needed(target)
            with target.open("a", encoding="utf-8", newline="\n") as stream:
                stream.write(line)
    except OSError:
        pass


def emit_dedup(level: str, category: str, event: str, *, exc: BaseException | None = None, key: str | None = None, **fields) -> None:
    """Deduplicate repeated loop errors within a 60s window and carry suppressed counts."""
    if not _should_log(level):
        return
    dedup_key = (category, event, key or (type(exc).__name__ if exc else str(fields.get("err", "")))[:80])
    now = time.monotonic()
    suppressed = 0
    with _dedup_lock:
        previous = _dedup_state.get(dedup_key)
        if previous is not None:
            last_at, count = previous
            if now - last_at < DEDUP_WINDOW_SECONDS:
                _dedup_state[dedup_key] = (last_at, count + 1)
                return
            suppressed = count
        _dedup_state[dedup_key] = (now, 0)
    if suppressed:
        meta = dict(fields.pop("meta", None) or {})
        meta["suppressed"] = suppressed
        fields["meta"] = meta
    emit(level, category, event, exc=exc, **fields)


def info(category: str, event: str, **fields) -> None:
    emit("info", category, event, **fields)


def warn(category: str, event: str, *, exc: BaseException | None = None, **fields) -> None:
    emit("warn", category, event, exc=exc, **fields)


def error(category: str, event: str, *, exc: BaseException | None = None, **fields) -> None:
    emit("error", category, event, exc=exc, **fields)


def export_bytes() -> bytes:
    """Concatenate rotated runtime logs in chronological order for download and AI analysis."""
    chunks: list[bytes] = []
    for file in iter_files_chronological():
        with contextlib.suppress(OSError):
            data = file.read_bytes()
            if data:
                if not data.endswith(b"\n"):
                    data += b"\n"
                chunks.append(data)
    return b"".join(chunks)


def _matches_entry(
    entry: dict,
    *,
    min_rank: int,
    category: str | None,
    run_id: str | None,
    project_id: str | None,
    session_id: str | None,
    since: str | None,
) -> bool:
    if LEVELS.get(entry.get("lvl", "info"), 10) < min_rank:
        return False
    if category and entry.get("cat") != category:
        return False
    if run_id and entry.get("run_id") != run_id:
        return False
    if project_id and entry.get("project_id") != project_id:
        return False
    if session_id and entry.get("session_id") != session_id:
        return False
    return not (since and str(entry.get("ts", "")) < since)


def read_entries(
    *,
    tail: int = 100,
    level: str | None = None,
    category: str | None = None,
    run_id: str | None = None,
    project_id: str | None = None,
    session_id: str | None = None,
    since: str | None = None,
) -> dict:
    """Read filtered runtime log entries across rotated files."""
    files = iter_files_chronological()
    min_rank = LEVELS.get((level or "").lower(), 0)
    matched: list[dict] = []
    total_bytes = 0
    for file in files:
        with contextlib.suppress(OSError):
            total_bytes += file.stat().st_size
            for raw in file.read_text(encoding="utf-8", errors="replace").splitlines():
                if not raw.strip():
                    continue
                try:
                    entry = json.loads(raw)
                except ValueError:
                    continue
                if isinstance(entry, dict) and _matches_entry(
                    entry, min_rank=min_rank, category=category, run_id=run_id,
                    project_id=project_id, session_id=session_id, since=since,
                ):
                    matched.append(entry)
    count = max(1, tail) if tail else 100
    return {
        "path": str(log_path()),
        "size_bytes": total_bytes,
        "files": len(files),
        "level": current_level(),
        "total_matched": len(matched),
        "entries": matched[-count:],
    }


def _parse_utc(stamp: str | None) -> datetime.datetime | None:
    if not stamp:
        return None
    try:
        parsed = datetime.datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))  # noqa: FURB162  # Preserve Z suffix parsing.
        return parsed.replace(tzinfo=datetime.UTC) if parsed.tzinfo is None else parsed.astimezone(datetime.UTC)
    except ValueError:
        return None


def slice_for_run(run_id: str, started_at: str | None, finished_at: str | None, *, limit: int = 200) -> list[dict]:
    """Collect run-scoped events plus warn/error entries within the run time window."""
    start_dt = _parse_utc(started_at)
    end_dt = _parse_utc(finished_at) or datetime.datetime.now(datetime.UTC)
    window_start = (start_dt - datetime.timedelta(seconds=30)) if start_dt else None
    window_end = end_dt + datetime.timedelta(seconds=10)
    selected: list[dict] = []
    for file in iter_files_chronological():
        with contextlib.suppress(OSError):
            for raw in file.read_text(encoding="utf-8", errors="replace").splitlines():
                if not raw.strip():
                    continue
                try:
                    entry = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(entry, dict):
                    continue
                if entry.get("run_id") == run_id:
                    selected.append(entry)
                    continue
                if entry.get("lvl") in ("warn", "error") and window_start is not None:
                    ts = _parse_utc(entry.get("ts"))
                    if ts is not None and window_start <= ts <= window_end:
                        selected.append(entry)
    return selected[-limit:]
