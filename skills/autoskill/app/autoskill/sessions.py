"""Saved login state per project or scoped platform account.

Kept as plain JSON in workspace/.local and included in full skill sharing packs.
Platform-scoped logins isolate storage by (platform_id, environment_key, account_id)
so multiple accounts never overwrite one another and distinct platforms never collide.
"""
from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path
from urllib.parse import urlsplit

from . import db, paths
from .core import store
from .locking import named_lock


def account_lock_key(*, platform_id: str = "", environment_id: str = "", account_id: str = "") -> str:
    """Queue serialization key for a shared platform account, or empty when not shared."""
    pid = str(platform_id or "").strip()
    aid = str(account_id or "").strip()
    if pid and aid:
        env_key = str(environment_id or "").strip() or "default"
        return f"platform:{pid}:{env_key}:{aid}"
    return ""


def _scope(project_id: str, *, platform_id: str = "", environment_id: str = "", account_id: str = "") -> tuple[Path, str]:
    root = paths.local() / "sessions"
    pid = str(platform_id or "").strip()
    env_key = str(environment_id or "").strip()
    aid = str(account_id or "").strip()
    if pid and aid:
        key = f"platform:{pid}:{env_key or 'default'}:{aid}"
        digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]
        folder = root / "platform"
        folder.mkdir(parents=True, exist_ok=True)
        return folder / f"{digest}.json", f"platform:{digest}"
    if aid:
        key = f"scoped:{project_id}:{env_key or 'default'}:{aid}"
        digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]
        folder = root / "scoped"
        folder.mkdir(parents=True, exist_ok=True)
        return folder / f"{digest}.json", f"scoped:{digest}"
    root.mkdir(parents=True, exist_ok=True)
    return root / f"{project_id}.json", project_id


def _file(project_id: str, *, platform_id: str = "", environment_id: str = "", account_id: str = "") -> Path:
    file, _lock = _scope(project_id, platform_id=platform_id, environment_id=environment_id, account_id=account_id)
    return file


def load(project_id: str, *, platform_id: str = "", environment_id: str = "", account_id: str = "") -> dict:
    file, lock_key = _scope(project_id, platform_id=platform_id, environment_id=environment_id, account_id=account_id)
    with named_lock("session", lock_key):
        if not file.is_file():
            return {}
        try:
            data = json.loads(file.read_text(encoding="utf-8"))
            return {} if "sealed" in data else data
        except (ValueError, KeyError, OSError):
            return {}  # unreadable on this machine or by this user: treat as logged out


def save(project_id: str, ui: dict | None = None, variables: dict | None = None, *,
         platform_id: str = "", environment_id: str = "", account_id: str = "") -> None:
    file, lock_key = _scope(project_id, platform_id=platform_id, environment_id=environment_id, account_id=account_id)
    with named_lock("session", lock_key):
        current = {}
        if file.is_file():
            try:
                raw = json.loads(file.read_text(encoding="utf-8"))
                current = {} if "sealed" in raw else raw
            except (ValueError, KeyError, OSError):
                current = {}
        if ui is not None:
            current["ui"] = ui
        if variables is not None:
            current["variables"] = {**current.get("variables", {}), **variables}
        if platform_id or account_id:
            current["scope"] = {
                "platform_id": str(platform_id or ""),
                "environment_id": str(environment_id or ""),
                "account_id": str(account_id or ""),
            }
        current["saved_at"] = db.now()
        store.write(file, current)


def clear(project_id: str, *, platform_id: str = "", environment_id: str = "", account_id: str = "") -> bool:
    file, lock_key = _scope(project_id, platform_id=platform_id, environment_id=environment_id, account_id=account_id)
    with named_lock("session", lock_key):
        existed = file.is_file()
        file.unlink(missing_ok=True)
        return existed


def summary(project_id: str, *, platform_id: str = "", environment_id: str = "", account_id: str = "") -> dict:
    """What is saved, without revealing any value."""
    current = load(project_id, platform_id=platform_id, environment_id=environment_id, account_id=account_id)
    return {
        "saved": bool(current),
        "saved_at": current.get("saved_at"),
        "browser": bool(current.get("ui")),
        "variables": sorted(current.get("variables", {})),
    }


def _mirror_cookies(cloned: dict, target_host: str, *, is_http: bool) -> None:
    cookies = cloned.get("cookies")
    if not isinstance(cookies, list):
        return
    existing_names = {
        c.get("name")
        for c in cookies
        if isinstance(c, dict) and str(c.get("domain") or "").lstrip(".").lower() == target_host.lower()
    }
    for cookie in list(cookies):
        if not isinstance(cookie, dict):
            continue
        name = cookie.get("name")
        if not name or name in existing_names:
            continue
        mirrored = copy.deepcopy(cookie)
        mirrored.pop("url", None)
        mirrored["domain"] = target_host
        mirrored["path"] = "/"
        if is_http:
            mirrored["secure"] = False
            if str(mirrored.get("sameSite") or "").lower() == "none":
                mirrored["sameSite"] = "Lax"
        cookies.append(mirrored)
        existing_names.add(name)


def _mirror_local_storage(cloned: dict, target_origin: str) -> None:
    origins = cloned.setdefault("origins", [])
    if not isinstance(origins, list):
        return
    merged_local: dict[str, str] = {}
    target_entry = None
    for entry in origins:
        if not isinstance(entry, dict):
            continue
        if entry.get("origin") == target_origin:
            target_entry = entry
            continue
        for item in entry.get("localStorage") or []:
            if isinstance(item, dict) and isinstance(item.get("name"), str) and item["name"] not in merged_local:
                merged_local[item["name"]] = str(item.get("value", ""))
    if target_entry is None:
        if merged_local:
            origins.append({
                "origin": target_origin,
                "localStorage": [{"name": k, "value": v} for k, v in merged_local.items()],
            })
        return
    existing_ls = target_entry.setdefault("localStorage", [])
    existing_keys = {item.get("name") for item in existing_ls if isinstance(item, dict)}
    for k, v in merged_local.items():
        if k not in existing_keys:
            existing_ls.append({"name": k, "value": v})


def _mirror_session_storage(cloned: dict, target_origin: str, session_storage: dict[str, str] | None) -> None:
    raw_ss = cloned.get("_session_storage")
    existing_target_ss = raw_ss.get(target_origin) if isinstance(raw_ss, dict) else None
    target_ss: dict[str, str] = (
        {str(k): str(v) for k, v in existing_target_ss.items()} if isinstance(existing_target_ss, dict) else {}
    )
    if isinstance(raw_ss, dict):
        for origin_key, entries in raw_ss.items():
            if origin_key == target_origin or not isinstance(entries, dict):
                continue
            for k, v in entries.items():
                if isinstance(k, str):
                    target_ss.setdefault(k, str(v))
    if isinstance(session_storage, dict):
        for k, v in session_storage.items():
            if isinstance(k, str):
                target_ss[k] = str(v)
    if target_ss:
        ss_map = cloned.get("_session_storage")
        if not isinstance(ss_map, dict):
            ss_map = {}
            cloned["_session_storage"] = ss_map
        ss_map[target_origin] = target_ss


def clone_state_for_origin(state: dict, target_url: str, *, session_storage: dict[str, str] | None = None) -> dict:
    """Mirror cookies, localStorage, and sessionStorage from saved origins onto target_url's origin."""
    cloned = copy.deepcopy(state) if isinstance(state, dict) else {}
    parsed = urlsplit(str(target_url or "").strip())
    if parsed.scheme not in ("http", "https") or not parsed.netloc or not parsed.hostname:
        return cloned
    target_origin = f"{parsed.scheme}://{parsed.netloc}"
    _mirror_cookies(cloned, parsed.hostname, is_http=parsed.scheme == "http")
    _mirror_local_storage(cloned, target_origin)
    _mirror_session_storage(cloned, target_origin, session_storage)
    return cloned
