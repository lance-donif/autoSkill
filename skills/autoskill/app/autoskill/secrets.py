"""Machine-local credentials, kept as plain text in workspace/.local/credentials.json so they can be read and edited.

Cases refer to a credential by name: ${ENV:NAME}, which keeps the value out of cases.
Project packs export values only on request; full skill packs include them for sharing.
A process environment variable of that name is the fallback.
"""
from __future__ import annotations

import contextlib
import json
import os
import re
from contextvars import ContextVar
from pathlib import Path

from . import paths
from .core import store
from .locking import named_lock

REF = re.compile(r"\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}")
NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_execution_values: ContextVar[dict | None] = ContextVar("autoskill_execution_credentials", default=None)


@contextlib.contextmanager
def use_values(values: dict):
    """Resolve one run's frozen credentials without changing the shared store or another task."""
    token = _execution_values.set(values)
    try:
        yield
    finally:
        _execution_values.reset(token)


def _file() -> Path:
    return paths.local() / "credentials.json"


def _write(data: dict) -> None:
    store.write(_file(), data)


def _load() -> dict:
    with named_lock("credentials", "store"):
        file = _file()
        if file.is_file():
            return json.loads(file.read_text(encoding="utf-8"))
        return {}


def set_secret(name: str, value: str) -> None:
    if not NAME.fullmatch(name):
        raise ValueError("凭据名称只能使用字母、数字和下划线，且不能以数字开头")
    with named_lock("credentials", "store"):
        _write({**_load(), name: value})


def delete_secret(name: str) -> None:
    with named_lock("credentials", "store"):
        data = _load()
        if data.pop(name, None) is not None:
            _write(data)


def names() -> list[str]:
    return sorted(_load())


def get_secret(name: str) -> str | None:
    frozen = _execution_values.get()
    if frozen is not None:
        return frozen.get(name)
    value = _load().get(name)
    return value if value is not None else os.environ.get(name)


def references(value) -> set[str]:
    """Every ${ENV:NAME} mentioned anywhere inside a JSON-like value."""
    if isinstance(value, str):
        return set(REF.findall(value))
    if isinstance(value, dict):
        return set().union(*[references(v) for v in value.values()]) if value else set()
    if isinstance(value, list):
        return set().union(*[references(v) for v in value]) if value else set()
    return set()


def resolve(value):
    """Replace ${ENV:NAME} references with their values; raise naming what is missing."""
    if isinstance(value, str):
        def substitute(match):
            found = get_secret(match[1])
            if found is None:
                raise ValueError(f"缺少凭据 {match[1]}：请运行 autoskill secret set {match[1]}")
            return found
        return REF.sub(substitute, value)
    if isinstance(value, dict):
        return {k: resolve(v) for k, v in value.items()}
    if isinstance(value, list):
        return [resolve(v) for v in value]
    return value
