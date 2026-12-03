"""Project state, case definitions and the associated folders for shareable files."""
from __future__ import annotations

import copy
import math
import re
import shutil
import time
import uuid
from contextlib import nullcontext, suppress
from functools import wraps
from pathlib import Path

from . import case_catalog, db, paths, platform_accounts, project_catalog, runtime_log, secrets
from .core import store
from .locking import named_lock, project_lock
from .replay import ir

ID = project_catalog.ID
ENV_ID = re.compile(r"[a-z0-9][a-z0-9_-]{0,47}")
VARIABLE_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
AUTH_MODES = ("none", "account_password")
ENTRY_MODES = ("direct", "redirect", "nav")
_ENV_EXTENDED_KEYS = ("login_required", "auth_mode", "platform_id", "platform_name", "entry", "account_ids", "default_account_id")


def origin_address(value: str, label: str = "目标地址") -> str:
    url = (value or "").strip()
    origin = ir.origin_of(url)
    if not url.startswith(("http://", "https://")) or origin.endswith("://"):
        raise ValueError(f"{label}需要是完整网址，例如 http://10.0.0.8:8080")
    return origin


def _variables(value) -> dict:
    """Environment values are plain text or simple JSON scalars usable in {{name}}."""
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError("环境变量必须是 JSON 对象")
    result = {}
    for name, item in value.items():
        if not isinstance(name, str) or not VARIABLE_NAME.fullmatch(name):
            raise ValueError("环境变量名只能使用字母、数字和下划线，且不能以数字开头")
        if isinstance(item, (str, int, float)):
            result[name] = item
        else:
            raise ValueError(f"环境变量 {name} 只能是文字、数字或布尔值")
    return result


def _default_entry() -> dict:
    return {
        "mode": "direct",
        "login_url": "",
        "target_url": "",
        "nav_label": "",
        "nav_locators": [],
        "verify_url_contains": "",
        "verify_locators": [],
    }


def _normalize_entry(value, where: str) -> dict:
    if value is None:
        return _default_entry()
    if not isinstance(value, dict):
        raise ValueError(f"{where}的入口配置必须是 JSON 对象")
    mode = str(value.get("mode") or "direct").strip()
    if mode not in ENTRY_MODES:
        raise ValueError(f"{where}的入口模式只能是 direct、redirect 或 nav")
    nav_locators = value.get("nav_locators") if "nav_locators" in value else []
    verify_locators = value.get("verify_locators") if "verify_locators" in value else []
    if not isinstance(nav_locators, list) or not isinstance(verify_locators, list):
        raise ValueError(f"{where}的入口定位必须是数组")
    for locator in nav_locators:
        ir._check_locator(locator, f"{where}导航入口")
    for locator in verify_locators:
        ir._check_locator(locator, f"{where}核对元素")
    return {
        "mode": mode,
        "login_url": str(value.get("login_url") or "").strip(),
        "target_url": str(value.get("target_url") or "").strip(),
        "nav_label": str(value.get("nav_label") or "").strip(),
        "nav_locators": copy.deepcopy(nav_locators),
        "verify_url_contains": str(value.get("verify_url_contains") or "").strip(),
        "verify_locators": copy.deepcopy(verify_locators),
    }


def _normalize_account_ids(value, where: str) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError(f"{where}的 account_ids 必须是数组")
    result = []
    for item in value:
        text = str(item or "").strip()
        if not text:
            continue
        if not platform_accounts.ID_RE.fullmatch(text):
            raise ValueError(f"{where}的账号标识格式不正确：{text}")
        if text not in result:
            result.append(text)
    return result


def _normalize_environment(item: dict, number: int) -> dict:
    if not isinstance(item, dict):
        raise ValueError(f"第 {number} 个环境必须是对象")
    identity = item.get("id") or f"env-{number}"
    if not isinstance(identity, str) or not ENV_ID.fullmatch(identity):
        raise ValueError("环境标识只能使用小写字母、数字、短横线和下划线")
    name = str(item.get("name") or "").strip()
    if not name:
        raise ValueError(f"第 {number} 个环境需要填写名称")
    base_url = str(item.get("base_url") or "").strip()
    where = f"环境「{name}」"
    record = {
        "id": identity,
        "name": name,
        "base_url": origin_address(base_url, f"{where}的地址") if base_url else "",
        "variables": _variables(item.get("variables")),
        "is_default": bool(item.get("is_default")),
    }
    if any(key in item for key in _ENV_EXTENDED_KEYS):
        login_required = bool(item.get("login_required", False))
        auth_mode = str(item.get("auth_mode") or ("account_password" if login_required else "none")).strip()
        if auth_mode not in AUTH_MODES:
            raise ValueError(f"{where}的登录方式只能是 none 或 account_password")
        platform_id = str(item.get("platform_id") or "").strip()
        if platform_id and not platform_accounts.ID_RE.fullmatch(platform_id):
            raise ValueError(f"{where}的平台标识格式不正确")
        platform_name = str(item.get("platform_name") or "").strip()
        account_ids = _normalize_account_ids(item.get("account_ids"), where)
        default_account_id = str(item.get("default_account_id") or "").strip()
        if default_account_id and default_account_id not in account_ids:
            raise ValueError(f"{where}的默认账号必须在账号列表中")
        record.update({
            "login_required": login_required,
            "auth_mode": auth_mode,
            "platform_id": platform_id,
            "platform_name": platform_name,
            "entry": _normalize_entry(item.get("entry"), where),
            "account_ids": account_ids,
            "default_account_id": default_account_id,
        })
    return record


def _environments(value) -> list[dict]:
    if not isinstance(value, list):
        raise ValueError("环境必须是对象数组")
    result, seen = [], set()
    for number, item in enumerate(value, 1):
        record = _normalize_environment(item, number)
        if record["id"] in seen:
            raise ValueError(f"环境标识 {record['id']} 重复")
        seen.add(record["id"])
        result.append(record)
    if sum(1 for item in result if item["is_default"]) > 1:
        raise ValueError("只能有一个默认环境")
    return result


def environment_view(env: dict, *, include_passwords: bool = False, include_shared: bool = False) -> dict:
    """Return one environment with normalized platform, entry and account fields."""
    login_required = bool(env.get("login_required", False))
    auth_mode = str(env.get("auth_mode") or ("account_password" if login_required else "none"))
    platform_id = str(env.get("platform_id") or "")
    platform = platform_accounts.get_platform(platform_id) if platform_id else None
    platform_name = str(env.get("platform_name") or (platform["name"] if platform else ""))
    account_ids = list(env.get("account_ids") or [])
    default_account_id = str(env.get("default_account_id") or "")
    accounts = platform_accounts.resolve_accounts(
        account_ids,
        include_password=include_passwords,
        include_shared=include_shared,
        environment_name=str(env.get("name") or ""),
        platform_name=platform_name,
    )
    return {
        "id": env["id"],
        "name": env["name"],
        "base_url": env.get("base_url", ""),
        "variables": copy.deepcopy(env.get("variables") or {}),
        "is_default": bool(env.get("is_default")),
        "login_required": login_required,
        "auth_mode": auth_mode,
        "platform_id": platform_id,
        "platform_name": platform_name,
        "entry": _normalize_entry(env.get("entry"), f"环境「{env.get('name') or env['id']}」"),
        "account_ids": account_ids,
        "default_account_id": default_account_id,
        "accounts": accounts,
    }


def environment_of(cfg: dict, environment_id: str | None = None, *, use_active: bool = True) -> dict | None:
    """The explicitly selected, active or default environment; a project without one keeps its address."""
    environments = [item for item in cfg.get("environments") or [] if isinstance(item, dict) and item.get("id")]
    if environment_id:
        found = next((item for item in environments if item["id"] == environment_id), None)
        if found is None:
            raise ValueError(f"环境 {environment_id} 不存在")
        return copy.deepcopy(found)
    keys = [*([] if not use_active else [cfg.get("active_environment_id")]), *[item["id"] for item in environments if item.get("is_default")]]
    for key in keys:
        found = next((item for item in environments if item["id"] == key), None)
        if found is not None:
            return copy.deepcopy(found)
    return None


def account_of(cfg: dict, environment: dict | None, account_id: str | None = None, *,
               use_active: bool = True, include_password: bool = True) -> dict | None:
    """Resolve the selected, active or default platform account for an environment."""
    if account_id is not None and str(account_id).strip():
        chosen_id = str(account_id).strip()
        account = platform_accounts.get_account(chosen_id, include_password=include_password)
        if account is None:
            raise ValueError(f"账号 {chosen_id} 不存在")
        return account
    if environment is None or not environment.get("login_required"):
        return None
    env_ids = [item for item in (environment.get("account_ids") or []) if isinstance(item, str) and item]
    candidates: list[str] = []
    if use_active:
        active = str(cfg.get("active_account_id") or "").strip()
        if active and active in env_ids:
            candidates.append(active)
    default_id = str(environment.get("default_account_id") or "").strip()
    if default_id and default_id in env_ids and default_id not in candidates:
        candidates.append(default_id)
    for item in env_ids:
        if item not in candidates:
            candidates.append(item)
    for candidate in candidates:
        account = platform_accounts.get_account(candidate, include_password=include_password)
        if account is not None:
            return account
    return None


def with_environment(cfg: dict, environment: dict | None) -> dict:
    """Freeze execution configuration: the selected address and variables, never the live catalog."""
    frozen = copy.deepcopy({key: value for key, value in cfg.items() if key not in ("environments", "active_environment_id", "active_account_id")})
    if environment is not None:
        frozen["base_url"] = environment.get("base_url") or frozen.get("base_url", "")
        env_meta = {
            "id": environment["id"],
            "name": environment["name"],
            "variables": copy.deepcopy(environment.get("variables") or {}),
            "recorded_base_url": cfg.get("base_url") or "",
        }
        for key in ("login_required", "auth_mode", "platform_id", "platform_name", "entry"):
            if key in environment:
                env_meta[key] = copy.deepcopy(environment[key])
        frozen["_environment"] = env_meta
    return frozen


def site_owner(url: str, exclude: str = "", *, connection=None) -> str | None:
    """Find the registered owner of a site using its committed configuration."""
    target = site_of(url)
    if not target:
        return None
    available = project_catalog.summaries(connection)
    return next((item["id"] for item in available if item["id"] != exclude and site_of(item["base_url"]) == target), None)


def _project_locked(operation):
    """Keep each project operation coherent across threads and independent CLI processes."""
    @wraps(operation)
    def locked(project_id, *args, **kwargs):
        with project_lock(project_id):
            return operation(project_id, *args, **kwargs)
    return locked



def path(project_id: str) -> Path:
    if not project_catalog.exists(project_id):
        raise ValueError(f"项目 {project_id} 不存在")
    return paths.workspace() / "projects" / project_id


def slug(name: str, base_url: str = "") -> str:
    """A folder-safe id from the name; names without Latin letters fall back to the host."""
    base = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:40]
    if not base:
        from urllib.parse import urlsplit

        base = re.sub(r"[^a-z0-9]+", "-", (urlsplit(base_url).hostname or "").lower()).strip("-")[:40] or "project"
    candidate, n = base, 2
    while (paths.projects_dir() / candidate).exists() or project_catalog.exists(candidate):
        candidate, n = f"{base}-{n}", n + 1
    return candidate


def site_of(url: str) -> str:
    from urllib.parse import urlsplit

    return (urlsplit(url).netloc or "").lower().removeprefix("www.")


def same_site(url: str) -> str | None:
    """The project that already covers this site (host and port, with or without www); the one with most cases wins."""
    found = []
    for entry in project_catalog.summaries():
        if site_of(entry["base_url"]) != site_of(url):
            continue
        try:
            found.append((len(cases(entry["id"])), entry["id"]))
        except (OSError, ValueError, KeyError):
            continue
    return max(found)[1] if found else None


def create(name: str, base_url: str = "", category: str = "", project_id: str | None = None) -> dict:
    """Create a project. Naming the address to test is what authorises that address.

    A requirement can be designed before the site exists: without an address the project stays in
    the design stage and execution asks for the address first.
    """
    started = time.monotonic()
    name = (name or "").strip()
    if not name:
        raise ValueError("请填写项目名称")
    origin = origin_address(base_url) if (base_url or "").strip() else ""
    with named_lock("projects", "catalog"):
        if project_id is None and origin:
            existing = same_site(origin)
            if existing:  # one site is one project; its areas are sub-projects (the module of each case)
                return {**get(existing), "reused": True}
        project_id = project_id or slug(name, base_url)
        if not ID.fullmatch(project_id):
            raise ValueError("项目标识只能使用小写字母、数字和短横线")
        created = _create_project(project_id, name, base_url, category, origin)
    runtime_log.info("task", "project.create", project_id=project_id, ms=runtime_log.elapsed_ms(started), meta={"has_url": bool(origin)})
    return created


@_project_locked
def _create_project(project_id: str, name: str, base_url: str, category: str, origin: str) -> dict:
    folder = paths.projects_dir() / project_id
    if folder.exists() or project_catalog.exists(project_id):
        raise ValueError(f"项目 {project_id} 已存在")
    store.init(folder)
    try:
        documents = project_catalog.from_folder(folder)
        documents.metadata.update(id=project_id, name=name, category=category.strip(), start_url=base_url)
        documents.config.update(mode="auto", execution_authorized=True, base_url=origin, allowed_origins=[origin] if origin else [])
        for junk in ("staging", "testcase-skill", "execution", "output", "input", "versions"):
            shutil.rmtree(folder / junk, ignore_errors=True)
        with db.storage(case_catalog.DATABASE_VERSION) as connection:
            connection.execute("BEGIN IMMEDIATE")
            _save_documents(connection, folder, documents)
    except Exception:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    return get(project_id)


def meta(project_id: str) -> dict:
    return project_catalog.read(project_id).metadata


def config(project_id: str) -> dict:
    return project_catalog.read(project_id).config


def auth(project_id: str) -> dict:
    return project_catalog.read(project_id).auth


def _save_documents(connection, folder: Path, documents: project_catalog.Documents) -> None:
    project_catalog.put(connection, folder.name, documents)
    _write_document_exports(folder, documents)
    store.sync_skills(folder, documents=documents, definitions=case_catalog.read(folder.name, connection))


def _write_document_exports(folder: Path, documents: project_catalog.Documents) -> None:
    _write_json_exports(folder, dict(zip(project_catalog.FILES, documents, strict=True)))


def _write_json_exports(folder: Path, documents: dict) -> None:
    for name, value in documents.items():
        file = folder / name
        raw = store.json_bytes(value, sort_keys=True)
        try:
            if file.read_bytes() == raw:
                continue
        except FileNotFoundError:
            pass
        store.write_bytes(file, raw)


@_project_locked
def set_auth(project_id: str, value: dict) -> None:
    _replace_documents(project_id, auth_value=value)


@_project_locked
def set_config(project_id: str, value: dict) -> None:
    """Apply a complete configuration already validated by the calling operation."""
    _replace_documents(project_id, config_value=value)


def _replace_documents(project_id: str, *, config_value: dict | None = None, auth_value: dict | None = None) -> None:
    folder = path(project_id)
    with db.storage(case_catalog.DATABASE_VERSION) as connection:
        connection.execute("BEGIN IMMEDIATE")
        metadata, cfg, login = project_catalog.read(project_id, connection)
        documents = project_catalog.Documents(metadata, cfg if config_value is None else config_value, login if auth_value is None else auth_value)
        _save_documents(connection, folder, documents)


def _set_base_url(cfg: dict, project_id: str, value, connection) -> None:
    origin = origin_address(str(value).strip()) if str(value).strip() else ""
    owner = site_owner(origin, exclude=project_id, connection=connection) if origin else None
    if owner:
        raise ValueError(f"该地址已属于项目 {owner}；一个站点对应一个项目")
    cfg["base_url"] = origin
    cfg["allowed_origins"] = sorted({origin, *[item for item in cfg.get("allowed_origins", []) if item]}) if origin else []


def _reconcile_active_account(cfg: dict) -> None:
    env = environment_of(cfg)
    active = str(cfg.get("active_account_id") or "").strip()
    if not env or not env.get("login_required"):
        if not active:
            cfg.pop("active_account_id", None)
        return
    env_ids = list(env.get("account_ids") or [])
    if active and active not in env_ids:
        default_id = str(env.get("default_account_id") or "").strip()
        if default_id and default_id in env_ids:
            cfg["active_account_id"] = default_id
        else:
            cfg.pop("active_account_id", None)


def _set_environments(cfg: dict, value) -> None:
    cfg["environments"] = _environments(value)
    if cfg.get("active_environment_id") not in {item["id"] for item in cfg["environments"]}:
        cfg.pop("active_environment_id", None)
    _reconcile_active_account(cfg)


def _set_active_environment(cfg: dict, value) -> None:
    selected = str(value).strip()
    if selected and selected not in {item["id"] for item in cfg.get("environments") or []}:
        raise ValueError(f"环境 {selected} 不存在")
    if selected:
        cfg["active_environment_id"] = selected
    else:
        cfg.pop("active_environment_id", None)
    _reconcile_active_account(cfg)


def _set_active_account(cfg: dict, value) -> None:
    selected = str(value).strip()
    if not selected:
        cfg.pop("active_account_id", None)
        return
    env = environment_of(cfg)
    env_ids = list((env or {}).get("account_ids") or [])
    if env_ids and selected not in env_ids and platform_accounts.get_account(selected, include_password=False) is None:
        raise ValueError(f"账号 {selected} 不存在")
    if not env_ids and platform_accounts.get_account(selected, include_password=False) is None:
        raise ValueError(f"账号 {selected} 不存在")
    cfg["active_account_id"] = selected


@_project_locked
def update(project_id: str, **fields) -> dict:
    """Change name, category, target address, environments, active account, extra allowed origins or timeout."""
    started = time.monotonic()
    folder = path(project_id)
    with db.storage(case_catalog.DATABASE_VERSION) as connection:
        connection.execute("BEGIN IMMEDIATE")
        documents = project_catalog.read(project_id, connection)
        _update_documents(project_id, documents, fields, connection)
        _save_documents(connection, folder, documents)
    updated = get(project_id)
    runtime_log.info("task", "project.update", project_id=project_id, ms=runtime_log.elapsed_ms(started))
    return updated


def _update_documents(project_id: str, documents: project_catalog.Documents, fields: dict, connection) -> None:
    info, cfg, _login = documents
    for key in ("name", "category"):
        if fields.get(key) is not None:
            info[key] = str(fields[key]).strip()
    if not info.get("name"):
        raise ValueError("请填写项目名称")
    if fields.get("base_url") is not None:
        _set_base_url(cfg, project_id, fields["base_url"], connection)
    if fields.get("environments") is not None:
        _set_environments(cfg, fields["environments"])
    if fields.get("active_environment_id") is not None:
        _set_active_environment(cfg, fields["active_environment_id"])
    if fields.get("active_account_id") is not None:
        _set_active_account(cfg, fields["active_account_id"])
    if fields.get("allowed_origins") is not None:
        origins = [origin_address(item, f"「{item}」") for item in fields["allowed_origins"]]
        cfg["allowed_origins"] = sorted({cfg["base_url"], *origins} - {""})

    if fields.get("ignore_https_errors") is not None:
        if type(fields["ignore_https_errors"]) is not bool:
            raise ValueError("忽略 HTTPS 证书错误必须是布尔值")
        cfg["ignore_https_errors"] = fields["ignore_https_errors"]
    for key, label in (("page_load_seconds", "页面加载超时"), ("timeout_seconds", "操作超时")):
        if fields.get(key) is not None:
            value = fields[key]
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
                raise ValueError(label + "需要是大于零的秒数")
            cfg[key] = value


def cases(project_id: str, active_only: bool = True) -> list[dict]:
    found = case_catalog.read(project_id)
    return [item for item in found if item["lifecycle"] == "active"] if active_only else found


def case(project_id: str, case_id: str) -> dict:
    return case_catalog.case(project_id, case_id)


def depends_on(item: dict) -> list[str]:
    return case_catalog.depends_on(item)


def missing_secrets(project_id: str) -> list[str]:
    """Secret names the project's cases refer to that this machine does not have yet."""
    return [name for name, value in credentials(project_id).items() if value is None]


def credentials(project_id: str) -> dict:
    """Every credential the project's cases refer to, with the value stored on this machine (None when not set)."""
    return _case_credentials(cases(project_id))


def _case_credentials(items: list[dict]) -> dict:
    wanted = set()
    for item in items:
        wanted |= secrets.references(item)
    return {name: secrets.get_secret(name) for name in sorted(wanted)}


@_project_locked
def get(project_id: str, *, include_passwords: bool = False, include_shared: bool = False, connection=None) -> dict:
    access = db.storage(case_catalog.DATABASE_VERSION) if connection is None else nullcontext(connection)
    with access as stored:
        info, cfg, login = project_catalog.read(project_id, stored)
        active = [item for item in case_catalog.read(project_id, stored) if item["lifecycle"] == "active"]
    known = _case_credentials(active)
    raw_environments = [item for item in cfg.get("environments") or [] if isinstance(item, dict) and item.get("id")]
    environments = [environment_view(item, include_passwords=include_passwords, include_shared=include_shared) for item in raw_environments]
    selected_env = environment_of(cfg)
    environment = next((item for item in environments if selected_env and item["id"] == selected_env["id"]), None)
    account = account_of(cfg, selected_env, include_password=include_passwords)
    if account is not None and include_shared:
        account = {**account, "shared_projects": platform_accounts.shared_projects_for(account["id"])}
    active_account_id = str(account.get("id") or "") if account is not None else ""
    return {
        "id": project_id, "name": info.get("name") or project_id, "category": info.get("category", ""),
        "base_url": cfg.get("base_url", ""), "start_url": info.get("start_url") or cfg.get("base_url", ""),
        "allowed_origins": cfg.get("allowed_origins", []),
        "environments": environments,
        "active_environment_id": cfg.get("active_environment_id") or (environment or {}).get("id", ""),
        "active_account_id": active_account_id,
        "environment": environment,
        "account": account,
        "timeout_seconds": cfg.get("timeout_seconds", 20), "page_load_seconds": cfg.get("page_load_seconds", 90),
        "ignore_https_errors": ir.ignore_https_errors(with_environment(cfg, selected_env)),
        "cases": {"total": len(active), "ui": sum(c["kind"] == "ui" for c in active),
                  "api": sum(c["kind"] == "api" for c in active)},
        "login": {"ui_case": login.get("ui_case"), "api_case": login.get("api_case")},
        "missing_secrets": [name for name, value in known.items() if value is None],
    }


def count() -> int:
    return project_catalog.count()


def list_all() -> list[dict]:
    """Read all registered projects from the committed catalog."""
    found = []
    for entry in project_catalog.summaries():
        project_id = entry["id"]
        try:
            found.append(get(project_id))
        except (ValueError, KeyError, OSError) as error:
            found.append({"id": project_id, "name": entry["name"], "broken": str(error)[:200]})
    return found


class CaseConflictError(ValueError):
    """An executable case changed after a candidate captured its base content."""

    def __init__(self, case_id: str, expected_hash: str | None, actual_hash: str | None):
        self.case_id, self.expected_hash, self.actual_hash = case_id, expected_hash, actual_hash
        super().__init__(f"用例 {case_id} 已被其他任务更新，请读取最新版本后重新合并")


def _check_case_hashes(merged: dict, incoming: list[dict], expected_hashes: dict) -> None:
    from .domain import content_hash

    if not isinstance(expected_hashes, dict) or any(item["id"] not in expected_hashes for item in incoming):
        raise ValueError("条件保存必须提供每个待更新用例的原内容哈希")
    for case_id, expected in expected_hashes.items():
        current = content_hash(merged[case_id]) if case_id in merged else None
        if current != expected:
            raise CaseConflictError(case_id, expected, current)
    if any(not item.get("requirement_ids") for item in incoming):
        raise ValueError("条件保存的用例必须包含完整需求关联")


def _merge_requirement_records(requirements: list[dict], requirement_records: list[dict] | None, incoming: list[dict]) -> list[dict]:
    """Use one ordered requirement projection before capture and during publication."""
    if requirement_records is not None:
        errors = []
        if not isinstance(requirement_records, list) or any(not isinstance(record, dict) for record in requirement_records):
            raise ValueError("需求记录必须是对象数组")
        store._validation_requirement_ids(requirement_records, errors)
        if errors:
            raise ValueError("；".join(errors))
        by_requirement = {record["id"]: record for record in requirements}
        by_requirement.update({record["id"]: record for record in requirement_records})
        requirements = list(by_requirement.values())
    if any(not item.get("requirement_ids") or "REQ-RECORDED" in item["requirement_ids"] for item in incoming) and not any(record["id"] == "REQ-RECORDED" for record in requirements):
        requirements = [*requirements, {"id": "REQ-RECORDED", "module": "录制", "title": "录制得到的回归场景", "source": "autoskill record"}]
    return requirements


@_project_locked
def sync_requirement_records(project_id: str, requirement_records: list[dict], *, candidate_cases: list[dict] | None = None) -> list[dict]:
    """Project accepted requirements before freezing execution, without publishing cases."""
    file = path(project_id) / "analysis/requirements.json"
    before = store.read(file)
    merged = _merge_requirement_records(before, requirement_records, candidate_cases or [])
    if merged != before:
        store.write(file, merged)
    return merged


@_project_locked
def requirement_records_current(project_id: str, requirement_records: list[dict], *, candidate_cases: list[dict] | None = None) -> bool:
    """Publication must not change the requirement source frozen before execution."""
    current = store.read(path(project_id) / "analysis/requirements.json")
    return _merge_requirement_records(current, requirement_records, candidate_cases or []) == current


@_project_locked
def save_cases(project_id: str, incoming: list[dict], *, expected_hashes: dict[str, str | None] | None = None,
               requirement_records: list[dict] | None = None, case_order: list[str] | None = None) -> list[dict]:
    """Add or replace cases by id (others are kept), then refresh the index."""
    folder = path(project_id)
    current = cases(project_id, active_only=False)
    merged = {item["id"]: item for item in current}
    if expected_hashes is not None:
        _check_case_hashes(merged, incoming, expected_hashes)
    prior_requirements = store.read(folder / "analysis/requirements.json")
    requirements = _merge_requirement_records(prior_requirements, requirement_records, incoming)
    for incoming_item in incoming:
        item = dict(incoming_item)
        if not item.get("requirement_ids"):
            item["requirement_ids"] = ["REQ-RECORDED"]
        if expected_hashes is None:
            prior = merged.get(item["id"])
            extensions = copy.deepcopy(item.get("extensions")) if isinstance(item.get("extensions"), dict) else {}
            existing_internal = (prior.get("extensions") or {}).get("internal_id") if isinstance(prior, dict) else None
            if isinstance(existing_internal, str) and existing_internal.strip():
                extensions["internal_id"] = existing_internal
            elif not isinstance(extensions.get("internal_id"), str) or not extensions["internal_id"].strip():
                extensions["internal_id"] = f"uid-{uuid.uuid4().hex}"
            item["extensions"] = extensions
        merged[item["id"]] = item
    ids = set(merged)
    incoming_ids = {item["id"] for item in incoming}
    identities = case_catalog.reserved(project_id)
    removed_ids = set(identities)
    for item in merged.values():
        unknown = [d for d in depends_on(item) if d not in ids]
        if unknown and (item["id"] in incoming_ids or not set(unknown).issubset(removed_ids)):
            raise ValueError(f'{item["id"]} 依赖的前置用例不存在：{"、".join(unknown)}')
        if item["kind"] == "ui" and "automation" in item.get("extensions", {}):
            ir.validate(item["extensions"]["automation"])
    if any("postconditions" in item.get("extensions", {}) for item in merged.values()):
        from . import runner

        runner.build_plan([identity for identity, item in merged.items() if item["lifecycle"] == "active"], merged)
    ordered = list(merged.values())
    if case_order:
        selected = set(case_order) & ids
        replacements = iter(merged[identity] for identity in dict.fromkeys(case_order) if identity in selected)
        ordered = [next(replacements) if item["id"] in selected else item for item in ordered]
    saved = store.prepare_cases(current, ordered, requirements, preserve_revisions=expected_hashes is not None)
    with db.storage(case_catalog.DATABASE_VERSION) as connection:
        connection.execute("BEGIN IMMEDIATE")
        documents = project_catalog.read(project_id, connection)
        if current != saved or prior_requirements != requirements:
            _snapshot_case_exports(folder, documents, current, prior_requirements)
        case_catalog.replace(connection, project_id, saved)
        _write_json_exports(folder, case_catalog.documents(saved, identities))
        if requirements != prior_requirements:
            store.write(folder / "analysis/requirements.json", requirements)
        store.sync_skills(folder, documents=documents, definitions=saved)
    return saved


def _snapshot_case_exports(folder: Path, documents: project_catalog.Documents, items: list[dict], requirements: list[dict]) -> None:
    snapshot = folder / "versions" / ("SNAPSHOT-" + uuid.uuid4().hex)
    versions = {"project.json": documents.metadata, "analysis/requirements.json": requirements, **case_catalog.documents(items, [])}
    _write_json_exports(snapshot, versions)


@_project_locked
def next_case_id(project_id: str, kind: str) -> str:
    prefix = "TC-UI-" if kind == "ui" else "TC-API-"
    identities = [item["id"] for item in cases(project_id, active_only=False)] + case_catalog.reserved(project_id)
    numbers = [int(identity[len(prefix):]) for identity in identities
               if identity.startswith(prefix) and identity[len(prefix):].isdigit()]
    return f"{prefix}{max(numbers, default=0) + 1:03d}"


@_project_locked
def delete_case(project_id: str, case_id: str) -> dict:
    """Remove a case definition, keeping its historical evidence and held identity."""
    if not isinstance(case_id, str) or not case_id:
        raise ValueError("用例标识不能为空")
    folder = path(project_id)
    with db.storage(case_catalog.DATABASE_VERSION) as connection:
        connection.execute("BEGIN IMMEDIATE")
        documents = project_catalog.read(project_id, connection)
        current = case_catalog.read(project_id, connection)
        remaining = [item for item in current if item["id"] != case_id]
        found = len(remaining) != len(current)
        if found:
            requirements = store.read(folder / "analysis/requirements.json")
            _snapshot_case_exports(folder, documents, current, requirements)
            case_catalog.reserve(connection, project_id, [case_id])
            case_catalog.replace(connection, project_id, remaining)
        login = documents.auth
        kept = {key: value for key, value in login.items() if key not in ("ui_case", "api_case", "api_check_case") or value != case_id}
        if kept != login:
            documents = project_catalog.Documents(documents.metadata, documents.config, kept)
            project_catalog.put(connection, project_id, documents)
            _write_document_exports(folder, documents)
        _write_json_exports(folder, case_catalog.documents(remaining, case_catalog.reserved(project_id, connection)))
        store.sync_skills(folder, documents=documents, definitions=remaining)
    return {"project_id": project_id, "case_id": case_id, "already_deleted": not found,
            "dependent_cases": [item["id"] for item in remaining if case_id in depends_on(item)]}


@_project_locked
def delete(project_id: str) -> None:
    folder = path(project_id)
    with suppress(FileNotFoundError):
        shutil.rmtree(folder)
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("DELETE FROM cases WHERE project_id = ?", (project_id,))
        conn.execute("DELETE FROM projects WHERE id = ?", (project_id,))
        conn.execute("DELETE FROM tasks WHERE project_id = ?", (project_id,))
