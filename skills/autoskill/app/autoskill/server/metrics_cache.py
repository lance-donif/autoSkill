"""Reuse verified metric projections until their database or observed files change."""
from __future__ import annotations

import copy
import os
import threading
from collections import OrderedDict
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path

from .. import file_changes, paths

_active = ContextVar("metrics_cache", default=None)
_guard = threading.RLock()
_roots: OrderedDict[Path, ProjectionCache] = OrderedDict()


class ProjectionCache:
    def __init__(self, root: Path):
        from watchfiles._rust_notify import RustNotify

        self.root = root.resolve()
        self.lock = threading.RLock()
        self.watcher = RustNotify([str(self.root)], False, False, 0, True, False)
        self.entries: OrderedDict[tuple, tuple[dict, dict[str, int]]] = OrderedDict()
        self.responses: OrderedDict[tuple, tuple[dict, dict[str, int]]] = OrderedDict()
        self.versions: dict[str, int] = {}
        self.keys: dict[str, str | None] = {}
        self.prefix = os.path.join(os.path.normcase(str(self.root)), "")
        self.generation = 0
        self.usable = "Poll(" not in repr(self.watcher)

    def close(self):
        with self.lock:
            self.usable = False
            self.entries.clear()
            self.responses.clear()
            self.keys.clear()
            self.versions.clear()
            self.watcher.close()

    def poll(self):
        if not self.usable:
            return
        try:
            changes = self.watcher.watch(0, 0, 1, None)
            if changes == "timeout":
                return
            if not isinstance(changes, set):
                self.close()
                return
            for kind, value in changes:
                key = os.path.normcase(os.path.normpath(value))
                affected = [key] if key in self.versions else []
                if kind in (1, 3):
                    prefix = key + os.sep
                    affected.extend(name for name in self.versions if name.startswith(prefix))
                if affected:
                    self.generation += 1
                    for name in affected:
                        self.versions[name] = self.generation
        except (OSError, RuntimeError):
            self.close()

    def key(self, file: Path | str) -> str | None:
        text = os.fspath(file)
        key = self.keys.get(text, False)
        if key is False:
            # Lexical: evidence links leaving the data root are already rejected by data_refs._inside.
            absolute = os.path.normcase(os.path.abspath(text))
            # shortcut: external artifacts retain direct verification; add scoped watchers if they become a hot path.
            key = absolute if absolute.startswith(self.prefix) else None
            self.keys[text] = key
            if key is not None:
                self.versions.setdefault(key, 0)
        return key

    def read(self, key: tuple, build, *, public: bool = False):
        if not self.usable:
            return build()
        entries = self.responses if public else self.entries
        parent = file_changes.observed_file.get()
        with self.lock:
            entry = entries.get(key)
            if entry is not None and all(self.versions.get(name) == version for name, version in entry[1].items()):
                entries.move_to_end(key)
                if parent is not None:
                    for name in entry[1]:
                        parent(name)
                return copy.deepcopy(entry[0]) if public else entry[0]
        dependencies: dict[str, int] = {}
        cacheable = True

        def observe(file: Path | str):
            nonlocal cacheable
            with self.lock:
                name = self.key(file)
                if name is None:
                    cacheable = False
                else:
                    dependencies.setdefault(name, self.versions[name])
            if parent is not None:
                parent(file)

        token = file_changes.observed_file.set(observe)
        try:
            value = build()
        finally:
            file_changes.observed_file.reset(token)
        with self.lock:
            if public:
                self.poll()
            if cacheable and self.usable and all(self.versions.get(name) == version for name, version in dependencies.items()):
                entries[key] = (value, dependencies)
                entries.move_to_end(key)
                while len(entries) > (64 if public else 20_000):
                    entries.popitem(last=False)
        return copy.deepcopy(value) if public else value


@contextmanager
def reading():
    current = _active.get()
    if current is not None:
        yield current
        return
    root = paths.workspace()
    with _guard:
        cache = _roots.get(root)
        if cache is None:
            try:
                cache = ProjectionCache(root)
            except (OSError, RuntimeError):
                cache = None
            if cache is not None:
                _roots[root] = cache
                while len(_roots) > 4:
                    _, previous = _roots.popitem(last=False)
                    previous.close()
        else:
            _roots.move_to_end(root)
    if cache is None:
        yield None
        return
    with cache.lock:
        cache.poll()
    token = _active.set(cache)
    try:
        yield cache
    finally:
        _active.reset(token)


def verdict(key: tuple, build):
    cache = _active.get()
    return cache.read(("verdict", *key), build) if cache is not None else build()


def close(root: Path) -> None:
    with _guard:
        cache = _roots.pop(root, None)
    if cache is not None:
        with cache.lock:
            cache.close()
