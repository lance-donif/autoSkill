"""Immutable local execution inputs and content-bound receipts for replay evidence."""
from __future__ import annotations

import copy
import hashlib
import importlib.metadata
import json
import os
import re
import sys
import threading
import time
import uuid
from contextlib import contextmanager
from contextvars import ContextVar
from functools import lru_cache
from pathlib import Path

from . import __version__, data_refs, db, file_changes, paths, platform_accounts, projects, secrets, sessions
from .core import store
from .locking import named_lock, project_lock
from .replay import ir

# The adapter signals dispatch after preflight and any inline prerequisite, just before the target action.
on_target_start = ContextVar("on_target_start", default=None)
_stamp_cache: ContextVar[dict[str, tuple] | None] = ContextVar("execution_inputs_stamp_cache", default=None)
_cache_lock = threading.RLock()
_SOURCE_OBJECT_LIMIT = 4096
_EVIDENCE_CACHE_LIMIT = 1024
_source_object_cache: dict[Path, tuple[tuple, bool]] = {}
_evidence_cache: dict[str, tuple[tuple[tuple, ...], bool]] = {}


@contextmanager
def stamp_scope(stamps: dict[str, tuple] | None = None):
    """Memoize file metadata within one read-only projection so shared objects are stat'd once."""
    if _stamp_cache.get() is not None:
        yield _stamp_cache.get()
        return
    table: dict[str, tuple] = {} if stamps is None else stamps
    token = _stamp_cache.set(table)
    try:
        yield table
    finally:
        _stamp_cache.reset(token)


def cached_file_stamp(file: Path) -> tuple:
    """Read file metadata once per active read projection, or directly when outside one."""
    file_changes.observe(file)
    table = _stamp_cache.get()
    if table is None:
        return file_changes.file_stamp(file)
    # String keys: Windows Path hashing case-folds on every lookup, which dominates large projections.
    name = os.fspath(file)
    stamp = table.get(name)
    if stamp is None:
        stamp = file_changes.file_stamp(file)
        table[name] = stamp
    return stamp


class MissingVariablesError(ValueError):
    """Raised before execution when required {{variables}} have no value in inputs, prerequisites or environment."""

    def __init__(self, missing_variables: list[str], by_case: dict[str, list[str]] | None = None):
        self.code = "missing_variables"
        self.missing_variables = list(missing_variables)
        self.by_case = copy.deepcopy(by_case or {})
        self.details = {"missing_variables": self.missing_variables, "by_case": self.by_case}
        super().__init__("缺少必需变量：" + "、".join(self.missing_variables) + "；请在环境变量或运行参数中补齐后再执行")


def mark_target_started() -> None:
    handler = on_target_start.get()
    if handler:
        handler()


def canonical(value) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


def content_hash(value) -> str:
    return hashlib.sha256(canonical(value)).hexdigest()


def _folder() -> Path:
    return paths.local() / "execution-inputs"


def write_json(file: Path, value) -> None:
    """Publish a complete receipt atomically; independent attempts always have distinct names."""
    file.parent.mkdir(parents=True, exist_ok=True)
    temporary = file.with_name(f".{file.name}.{uuid.uuid4().hex}.tmp")
    try:
        with temporary.open("wb") as stream:
            stream.write(canonical(value))
            stream.flush()
            os.fsync(stream.fileno())
        _replace_receipt(temporary, file)
    finally:
        temporary.unlink(missing_ok=True)


def _replace_receipt(temporary: Path, destination: Path) -> None:
    deadline = time.monotonic() + 0.3
    while True:
        try:
            temporary.replace(destination)
            return
        except PermissionError as error:
            # An independent Windows reader may still have the previous receipt open.
            if getattr(error, "winerror", None) not in (5, 32, 33) or time.monotonic() >= deadline:
                raise
            time.sleep(0.025)


def _object(data: bytes) -> dict:
    digest = hashlib.sha256(data).hexdigest()
    file = _folder() / "objects" / digest
    if not file.is_file():
        file.parent.mkdir(parents=True, exist_ok=True)
        temporary = file.with_name(f".{digest}.{uuid.uuid4().hex}.tmp")
        try:
            with temporary.open("wb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            temporary.replace(file)
        finally:
            temporary.unlink(missing_ok=True)
    elif hashlib.sha256(file.read_bytes()).hexdigest() != digest:
        raise ValueError("冻结输入文件已损坏，请重新生成执行输入")
    return {"sha256": digest, "size": len(data)}


def _binary_hash_cache_file() -> Path:
    return paths.local() / "binary-hashes.json"


def _read_binary_hash_cache() -> dict[str, dict]:
    try:
        data = json.loads(_binary_hash_cache_file().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_binary_hash_cache(cache: dict[str, dict]) -> None:
    try:
        file = _binary_hash_cache_file()
        file.parent.mkdir(parents=True, exist_ok=True)
        write_json(file, cache)
    except OSError:
        pass


@lru_cache(maxsize=64)
def _binary_hash(file: str, size: int, mtime: int, ctime: int) -> str:
    cache = _read_binary_hash_cache()
    entry = cache.get(file)
    if (isinstance(entry, dict) and entry.get("size") == size and entry.get("mtime") == mtime
            and entry.get("ctime") == ctime and isinstance(entry.get("sha256"), str)):
        return entry["sha256"]
    with Path(file).open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    cache[file] = {"size": size, "mtime": mtime, "ctime": ctime, "sha256": digest}
    _write_binary_hash_cache(cache)
    return digest


def _binary(file: str | None) -> dict | None:
    if not file:
        return None
    source = Path(file).resolve()
    stat = source.stat()
    return {"path": str(source), "sha256": _binary_hash(str(source), stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)}


def _playwright_browser() -> str | None:
    chosen = paths.chrome()
    if chosen:
        return chosen
    try:
        from playwright.sync_api import sync_playwright

        with sync_playwright() as playwright:
            file = Path(playwright.chromium.executable_path)
            return str(file) if file.is_file() else None
    except (ImportError, OSError):
        return None


def engine_identity(engine: str, browser: bool) -> dict:
    """Pin adapter implementation, installed libraries and selected executable bytes."""
    package = Path(__file__).parent
    implementations = ["runner.py", "load_testing.py", "secrets.py", "execution_inputs.py", "replay/api.py", "replay/ir.py", "core/store.py"]
    libraries = ["httpx", "jsonschema"]
    runtime = {}
    if browser:
        if engine != "playwright":
            raise ValueError("旧执行器已下线，请用 Playwright 重新运行")
        implementations += ["replay/ui.py", "replay/tabs.py", "replay/playwright_driver.py"]
        libraries.append("playwright")
        runtime = {"browser": _binary(_playwright_browser()), "fallback_browser": _binary(paths.chrome(bundled=True))}
    versions = {}
    for name in libraries:
        try:
            versions[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            versions[name] = None
    return {"adapter": engine if browser else "http", "autoskill": __version__, "python": sys.version,
            "packages": versions, "implementation": {name: hashlib.sha256((package / name).read_bytes()).hexdigest() for name in implementations},
            "runtime": runtime}


def _closure(chosen: list[str], cases: dict) -> list[str]:
    from .runner import build_plan

    return [case_id for case_id, _ in build_plan(chosen, cases)]


def _validate_candidates(items: list[dict]) -> None:
    import jsonschema

    schema = store.read(paths.SKILL / "references/case.schema.json")
    seen = set()
    for case in items:
        errors = list(jsonschema.Draft202012Validator(schema).iter_errors(case))
        if errors:
            raise ValueError("候选用例 Schema 不符：" + ", ".join(error.json_path for error in errors))
        if case["id"] in seen:
            raise ValueError("候选用例编号重复")
        seen.add(case["id"])
        if case["kind"] == "ui":
            ir.validate(case.get("extensions", {}).get("automation"))
        else:
            store._validate_saved_api_contract(case, jsonschema)


def _source_scope(name: str, ref: dict, data: bytes | None) -> dict | None:
    """Derived knowledge must not invalidate the execution that produced it."""
    parts = Path(name).parts
    if parts and parts[0] == "knowledge":
        return None
    if len(parts) >= 3 and parts[0] == "workflows":
        if parts[2] in ("knowledge.json", "diagnosis.json"):
            return None
        fields = {"definition.json": ("goal", "validation"), "materialization.json": ("bindings",)}.get(parts[2])
        if fields is not None:
            document = json.loads(data)
            return {"sha256": content_hash({key: document[key] for key in fields if key in document})}
    return {"sha256": ref["sha256"], "size": ref["size"]}


def _sources(project_id: str, persist: bool) -> dict:
    from . import domain

    generation = domain.manifest(project_id)
    head = generation.get("head")
    files, scope = {}, {}
    for name, ref in generation.get("files", {}).items():
        if name == "case-folders.json":
            continue
        projected = name.startswith("workflows/") and Path(name).name in ("definition.json", "materialization.json")
        data = domain.read_file(project_id, name, head=head) if persist or projected else None
        if persist:
            frozen = _object(data)
            if frozen["sha256"] != ref["sha256"]:
                raise ValueError("来源内容与指定版本不一致")
        files["domain/" + name] = {"sha256": ref["sha256"], "size": ref["size"]}
        relevant = _source_scope(name, ref, data)
        if relevant is not None:
            scope["domain/" + name] = relevant
    folder = projects.path(project_id)
    for relative in ("analysis", "knowledge"):
        directory = folder / relative
        if not directory.is_dir():
            continue
        for file in sorted(directory.rglob("*")):
            if file.is_file():
                data = file.read_bytes()
                files[file.relative_to(folder).as_posix()] = (_object(data) if persist else
                                                            {"sha256": hashlib.sha256(data).hexdigest(), "size": len(data)})
                if relative != "knowledge":
                    scope[file.relative_to(folder).as_posix()] = files[file.relative_to(folder).as_posix()]
    return {"head": head, "files": files, "scope": scope}


def _auth_cases(auth: dict, cases: dict, api_only: bool) -> list[str]:
    keys = ("api_case", "api_check_case") if api_only else ("ui_case", "api_case", "api_check_case")
    return [auth[key] for key in keys if auth.get(key) in cases]


def _json_mapping(value, label: str) -> dict:
    if not isinstance(value, dict) or any(not isinstance(key, str) for key in value):
        raise ValueError(label + "必须是 JSON 对象")
    try:
        return json.loads(canonical(value))
    except (TypeError, ValueError) as error:
        raise ValueError(label + "必须包含有效的 JSON 值") from error


def _inputs(value: dict | None) -> dict:
    values = _json_mapping(value, "运行输入") if value is not None else {}
    if "RAND" in values:
        raise ValueError("RAND 是每次运行自动生成的变量，运行输入不能覆盖它")
    return values


def _default_api_only(selected: list[str], cases: dict) -> bool:
    def declared(case):
        execution = case.get("extensions", {}).get("execution", {})
        return case["kind"] == "api" and isinstance(execution, dict) and execution.get("api_only") is True

    return bool(selected) and all(declared(cases[key]) for key in selected)


def _capture_ids(value) -> set[str]:
    """Read explicit capture identities or paths from declared source metadata only."""
    if isinstance(value, dict):
        return set().union(*(_capture_ids(item) for item in value.values()))
    if isinstance(value, list):
        return set().union(*(_capture_ids(item) for item in value))
    if not isinstance(value, str):
        return set()
    if re.fullmatch(r"capture-[A-Za-z0-9_-]+", value):
        return {value}
    parts = value.replace("\\", "/").split("/")
    for index, part in enumerate(parts[:-1]):
        if part == "conversations" and (index == 0 or parts[index - 1] == "domain"):
            return _capture_ids(parts[index + 1])
    return set()


def _case_sources(cases: dict, scope: dict) -> dict:
    referenced = set()
    for case in cases.values():
        extensions = case.get("extensions", {})
        document = extensions.get("test_case_document", {})
        declared = [case.get("source_capture"), case.get("source"), case.get("source_ref"), extensions.get("source_capture"),
                    document.get("source") if isinstance(document, dict) else None]
        referenced.update(_capture_ids(declared))
    return {name: ref for name, ref in scope.items()
            if not name.startswith(("domain/recordings/", "domain/conversations/")) or name.split("/")[2] in referenced}


def _case_variable_references(case: dict, env_entry: dict | None = None) -> list[str]:
    """Collect {{variable}} references from executable fields of one case."""
    found: list[str] = []

    def add(value) -> None:
        for name in ir.variable_references(value):
            if name not in found:
                found.append(name)

    if case.get("kind") == "api":
        for field in ("path", "headers", "params", "json", "form"):
            if field in case:
                add(case[field])
        assertions = case.get("assertions") or {}
        for field in ("json_equals", "header_contains", "body_contains"):
            if assertions.get(field):
                add(assertions[field])
    else:
        extensions = case.get("extensions") or {}
        add(extensions.get("automation"))
        override = extensions.get("auth_override") or {}
        entry = extensions.get("entry") if isinstance(extensions.get("entry"), dict) else (None if override.get("mode") == "none" else env_entry)
        if entry:
            add(entry)
    return found


def _dependency_extracts(case_id: str, cases: dict) -> set[str]:
    """Variables extracted by any transitive prerequisite of `case_id`."""
    produced: set[str] = set()
    stack = list(projects.depends_on(cases[case_id]))
    seen: set[str] = set()
    while stack:
        dep_id = stack.pop()
        if dep_id in seen or dep_id not in cases:
            continue
        seen.add(dep_id)
        dep = cases[dep_id]
        extract = dep.get("extensions", {}).get("extract")
        if isinstance(extract, dict):
            produced.update(extract)
        stack.extend(projects.depends_on(dep))
    return produced


def _available_variables(config: dict, inputs: dict | None, account: dict | None) -> dict:
    """Merge environment, account and explicit inputs; empty string or None remains missing."""
    env_vars = (config.get("_environment") or {}).get("variables") or {}
    acc_vars = (account or {}).get("variables") or {}
    merged = {**env_vars, **acc_vars}
    if account:
        if account.get("username"):
            merged.setdefault("username", account["username"])
        if account.get("password"):
            merged.setdefault("password", account["password"])
    if inputs:
        merged.update(inputs)
    return merged


def find_missing_variables(cases: dict, selected: list[str], config: dict, inputs: dict | None = None, *,
                           auth: dict | None = None, account: dict | None = None,
                           saved_session: dict | None = None) -> dict:
    """Scan selected cases and prerequisites for {{var}} placeholders with no available value."""
    from .runner import build_plan

    plan = build_plan(selected, cases)
    available = _available_variables(config, inputs, account)
    env_entry = (config.get("_environment") or {}).get("entry")
    state_vars = set((auth or {}).get("state_variables", {})) if (
        (auth or {}).get("ui_case") in cases or bool((saved_session or {}).get("ui"))
    ) else set()
    missing: list[str] = []
    by_case: dict[str, list[str]] = {}
    for case_id, _prereq in plan:
        case = cases[case_id]
        produced = {"RAND", *state_vars, *_dependency_extracts(case_id, cases)}
        case_missing = [
            name for name in _case_variable_references(case, env_entry)
            if name not in produced and (name not in available or available[name] in (None, ""))
        ]
        if case_missing:
            by_case[case_id] = case_missing
            for name in case_missing:
                if name not in missing:
                    missing.append(name)
    return {"missing": missing, "by_case": by_case}


def _scope(cases: dict, case_id: str, config: dict, auth: dict, sources: dict, engines: dict, credentials: dict,
           *, api_only: bool = False, inputs: dict | None = None, account: dict | None = None) -> str:
    selected = _closure([case_id], cases)
    extras = _auth_cases(auth, cases, api_only)
    selected = _closure(list(dict.fromkeys([*selected, *extras])), cases)
    subset = {key: cases[key] for key in selected}
    names = secrets.references([subset, config, auth, inputs])
    engine = engines["ui" if any(case["kind"] == "ui" for case in subset.values()) else "api"]
    scope = {"cases": subset, "config": config, "auth": auth, "sources": _case_sources(subset, sources["scope"]), "engine": engine,
             "credentials": {key: credentials.get(key) for key in sorted(names)}}
    if api_only or inputs or account:
        execution = {"api_only": api_only, "inputs": inputs or {}}
        if account:
            execution["account"] = account
        scope["execution"] = execution
    return content_hash(scope)


def _load_scoped_session(project_id: str, platform_id: str, environment_id: str, account_id: str) -> dict:
    if platform_id or account_id:
        return sessions.load(project_id, platform_id=platform_id, environment_id=environment_id, account_id=account_id)
    return sessions.load(project_id)


def _freeze_override_accounts(project_id: str, cases: dict, environment: dict | None, *, persist: bool, api_only: bool) -> tuple[dict, dict, dict]:
    summaries, creds, saved = {}, {}, {}
    env_id = str((environment or {}).get("id") or "")
    env_platform = str((environment or {}).get("platform_id") or "")
    for case in cases.values():
        override = (case.get("extensions") or {}).get("auth_override")
        if not isinstance(override, dict) or override.get("mode") != "account":
            continue
        oid = str(override.get("account_id") or "").strip()
        if not oid or oid in summaries:
            continue
        account = platform_accounts.get_account(oid, include_password=True)
        if account is None:
            continue
        summaries[oid] = platform_accounts.summary_for_result(account, mode="account")
        creds[oid] = {
            "username": account.get("username", ""),
            "password": account.get("password", ""),
            "variables": copy.deepcopy(account.get("variables") or {}),
        }
        if persist and not api_only:
            pid = str(account.get("platform_id") or env_platform)
            saved[oid] = sessions.load(project_id, platform_id=pid, environment_id=env_id, account_id=oid)
    return summaries, creds, saved


def _seed_variables(environment: dict | None, account: dict | None, values: dict) -> dict:
    seed = {}
    for source in ((environment or {}).get("variables") or {}, (account or {}).get("variables") or {}):
        for key, item in source.items():
            if item not in (None, ""):
                seed[key] = copy.deepcopy(item)
    seed.update(copy.deepcopy(values))
    return seed


def _select_capture_cases(project_id: str, chosen: list[str] | None, candidate_cases: list[dict] | None,
                          candidate_auth: dict | None, api_only: bool) -> tuple[list[str], dict, dict, bool]:
    active = {case["id"]: case for case in projects.cases(project_id)}
    if candidate_cases is not None:
        _validate_candidates(candidate_cases)
        active.update({case["id"]: copy.deepcopy(case) for case in candidate_cases})
    selected = list(dict.fromkeys(chosen or [key for key, case in active.items()
                                            if ir.is_replayable(case) and (not api_only or case["kind"] == "api")]))
    missing = [key for key in selected if key not in active or active[key]["lifecycle"] != "active"]
    if missing:
        raise ValueError("这些用例不存在或已归档：" + "、".join(missing))
    not_ready = [key for key in selected if not ir.is_replayable(active[key])]
    if not_ready:
        raise ValueError("这些用例还没有可回放的步骤：" + "、".join(not_ready))
    if not selected:
        raise ValueError("项目里还没有可回放的用例；先录制一条")
    auth = projects.auth(project_id) if candidate_auth is None else _json_mapping(candidate_auth, "候选登录配置")
    api_only = api_only or _default_api_only(selected, active)
    if api_only:
        auth = {key: value for key, value in auth.items() if key not in ("ui_case", "state_variables")}
    extras = _auth_cases(auth, active, api_only)
    included = _closure(list(dict.fromkeys([*selected, *extras])), active)
    cases = {key: active[key] for key in included}
    if api_only:
        if any(case["kind"] == "ui" for case in cases.values()):
            ui_cases = [key for key, case in cases.items() if case["kind"] == "ui"]
            raise ValueError("独立接口运行包含页面用例或页面依赖：" + "、".join(ui_cases) + "；请先补齐对应的 HTTP 登录或前置请求")
        unresolved = [key for key in _closure(selected, active)
                      if isinstance(execution := active[key].get("extensions", {}).get("execution"), dict)
                      and execution.get("unresolved_recorded_credentials")]
        if unresolved:
            raise ValueError("独立接口运行仍依赖录制捕获的临时凭据：" + "、".join(unresolved) + "；请补齐 API 登录或明确输入来源后重新生成候选")
    return selected, cases, auth, api_only


def _attach_context_fields(manifest: dict, environment: dict | None, account_full: dict | None,
                           account_summary: dict | None, platform_id: str,
                           override_summaries: dict, override_creds: dict, override_sessions: dict) -> dict:
    if environment is not None:
        manifest["environment"] = environment
    if account_summary is not None and account_full is not None:
        manifest["account"] = account_summary
        manifest["_account_credentials"] = {
            str(account_full.get("id") or ""): {
                "username": account_full.get("username", ""),
                "password": account_full.get("password", ""),
                "variables": copy.deepcopy(account_full.get("variables") or {}),
            }
        }
    if platform_id:
        platform = platform_accounts.get_platform(platform_id)
        if platform is not None:
            manifest["platform"] = platform
    if override_summaries:
        manifest["override_accounts"] = override_summaries
        manifest.setdefault("_account_credentials", {}).update(override_creds)
    if override_sessions:
        manifest["override_sessions"] = override_sessions
    return manifest


def capture(project_id: str, chosen: list[str] | None, engine: str, *, candidate_cases: list[dict] | None = None,
            candidate_auth: dict | None = None, api_only: bool = False, inputs: dict | None = None,
            environment_id: str | None = None, account_id: str | None = None, strict_variables: bool = False,
            use_active_context: bool = True, persist: bool = True) -> dict:
    """Read one project generation under its lock; no runtime database mutation occurs here."""
    if not isinstance(api_only, bool):
        raise ValueError("api_only 必须是布尔值")
    values = _inputs(inputs)
    with project_lock(project_id):
        selected, cases, auth, api_only = _select_capture_cases(project_id, chosen, candidate_cases, candidate_auth, api_only)
        environment = projects.environment_of(cfg := projects.config(project_id), environment_id, use_active=use_active_context)
        config = projects.with_environment(cfg, environment)
        config["ignore_https_errors"] = ir.ignore_https_errors(config)
        if not config.get("base_url"):
            raise ValueError("项目还没有被测地址；开发完成后用 autoskill project update <项目> --url <地址> 补充，再执行")
        account_full = projects.account_of(cfg, environment, account_id, use_active=use_active_context, include_password=True)
        account_summary = platform_accounts.summary_for_result(account_full, mode="account") if account_full else None
        env_id = str((environment or {}).get("id") or "")
        platform_id = str((account_full or {}).get("platform_id") or (environment or {}).get("platform_id") or "")
        resolved_account_id = str((account_full or {}).get("id") or "")
        saved_session = _load_scoped_session(project_id, platform_id, env_id, resolved_account_id) if persist and not api_only else {}
        if strict_variables:
            check = find_missing_variables(cases, selected, config, values, auth=auth, account=account_full, saved_session=saved_session)
            if check["missing"]:
                raise MissingVariablesError(check["missing"], check["by_case"])
        has_ui = any(case["kind"] == "ui" for case in cases.values())
        identity = engine_identity("http" if api_only else engine, has_ui)
        identities = {"ui": identity, "api": engine_identity(engine, False) if has_ui else identity}
        sources = _sources(project_id, persist)
        names = secrets.references([cases, config, auth, values])
        credentials = {name: secrets.get_secret(name) for name in sorted(names)}
        scopes = {key: _scope(cases, key, config, auth, sources, identities, credentials,
                              api_only=api_only, inputs=values, account=account_summary) for key in cases}
        seed = _seed_variables(environment, account_full, values)
        override_summaries, override_creds, override_sessions = _freeze_override_accounts(
            project_id, cases, environment, persist=persist, api_only=api_only,
        )
        manifest = {"schema_version": 1, "project_id": project_id, "selected": selected, "cases": cases,
                    "case_hashes": {key: content_hash(case) for key, case in cases.items()}, "scope_hashes": scopes,
                    "config": config, "auth": auth, "sources": sources, "engine": identity,
                    "credentials": credentials, "saved_session": saved_session,
                    "api_only": api_only, "inputs": values,
                    "variables": {**seed, **({"RAND": uuid.uuid4().hex[:6]} if persist else {})}}
        return _attach_context_fields(manifest, environment, account_full, account_summary, platform_id,
                                      override_summaries, override_creds, override_sessions)


def freeze(project_id: str, chosen: list[str] | None, engine: str, *, candidate_cases: list[dict] | None = None,
           candidate_auth: dict | None = None, api_only: bool = False, inputs: dict | None = None,
           environment_id: str | None = None, account_id: str | None = None, strict_variables: bool = False,
           use_active_context: bool = True, load: dict | None = None) -> tuple[dict, dict]:
    with project_lock(project_id), named_lock("input-store", "replay"):
        manifest = capture(project_id, chosen, engine, candidate_cases=candidate_cases, candidate_auth=candidate_auth,
                           api_only=api_only, inputs=inputs, environment_id=environment_id, account_id=account_id,
                           strict_variables=strict_variables, use_active_context=use_active_context)
        if load is not None:
            manifest["load"] = copy.deepcopy(load)
        digest = content_hash(manifest)
        file = _folder() / (digest + "-" + uuid.uuid4().hex + ".json")
        write_json(file, manifest)
        return {"input_manifest": str(file), "input_hash": digest}, manifest


def _read_bytes(file: Path, observe, *, within: Path | None = None) -> bytes:
    if observe is not None:
        observe(file)
    if within is not None:
        file = file.resolve()
        if not file.is_relative_to(within):
            raise ValueError("执行证据不在本次运行目录内")
    return file.read_bytes()


def _source_matches(file: Path, reference: dict, cache: dict | None, *, stamp: tuple | None = None) -> bool:
    """Reuse a content check only while the observed object and expected bytes still match."""
    observed = stamp if isinstance(stamp, tuple) else cached_file_stamp(file)
    can_share = file_changes.reusable(observed)
    if can_share:
        key = (observed, reference["sha256"], reference["size"])
        if cache is not None:
            saved = cache.get(file)
            if saved is not None and saved[0] == key:
                return saved[1]
        with _cache_lock:
            saved = _source_object_cache.get(file)
        if saved is not None and saved[0] == key:
            if cache is not None:
                cache[file] = saved
            return saved[1]
    data = file.read_bytes()
    valid = len(data) == reference["size"] and hashlib.sha256(data).hexdigest() == reference["sha256"]
    if can_share:
        if file_changes.file_stamp(file) != observed:
            return False
        entry = (key, valid)
        if cache is not None:
            cache[file] = entry
        with _cache_lock:
            if len(_source_object_cache) >= _SOURCE_OBJECT_LIMIT and file not in _source_object_cache:
                del _source_object_cache[next(iter(_source_object_cache))]
            _source_object_cache[file] = entry
    return valid


def load(run: dict, *, check_engine: bool = False, _observe=None, _source_checks: dict | None = None) -> dict:
    """Reject missing or altered evidence; a hash alone never proves that execution happened."""
    cache_key = ("manifest", run.get("input_manifest"), run.get("input_hash"), run.get("project_id"), json.dumps(run.get("case_ids")))
    stamps = {}

    def observe(file):
        stamp = _observe(file) if _observe is not None else None
        stamps[file] = stamp if isinstance(stamp, tuple) else cached_file_stamp(file)
        return stamps[file]

    try:
        saved = _source_checks.get(cache_key) if _source_checks is not None and not check_engine else None
        if saved is not None and all(observe(file) == stamp for file, stamp in saved[1].items()):
            return saved[0]
        manifest = json.loads(_read_bytes(data_refs.resolve(run["input_manifest"]), observe))
        if content_hash(manifest) != run["input_hash"] or manifest["project_id"] != run["project_id"]:
            raise ValueError("执行输入摘要不匹配")
        chosen = json.loads(run["case_ids"]) if isinstance(run.get("case_ids"), str) else run.get("case_ids")
        if chosen is not None and chosen != manifest["selected"]:
            raise ValueError("运行选择的用例与冻结输入不一致")
        objects = paths.workspace() / ".local" / "execution-inputs" / "objects"
        for ref in manifest["sources"]["files"].values():
            file = objects / ref["sha256"]
            stamp = observe(file)
            if not _source_matches(file, ref, _source_checks, stamp=stamp):
                raise ValueError("执行来源证据已损坏")
        if check_engine:
            current = engine_identity(run["engine"], any(case["kind"] == "ui" for case in manifest["cases"].values()))
            current["runtime"] = {key: _binary(ref["path"]) if ref else None for key, ref in manifest["engine"]["runtime"].items()}
            if current != manifest["engine"]:
                raise ValueError("执行引擎已在排队期间变更，请用当前引擎重新创建运行")
        if _source_checks is not None and not check_engine and all(file_changes.reusable(stamp) for stamp in stamps.values()):
            _source_checks[cache_key] = (manifest, stamps)
        return manifest
    except (OSError, KeyError, TypeError, json.JSONDecodeError) as error:
        raise ValueError("执行输入或来源证据缺失，不能将旧历史作为当前验证") from error


def _execution_interval(references: list[dict], observe):
    from datetime import datetime

    actual = [json.loads(_read_bytes(data_refs.resolve(reference["path"]), observe)) for reference in references
              if reference.get("kind") in {"case", "relogin_retry"}]
    if not actual:
        return None
    intervals = [(datetime.fromisoformat(receipt["started_at"]), datetime.fromisoformat(receipt["finished_at"])) for receipt in actual]
    if any(start > finish for start, finish in intervals):
        raise ValueError("执行回执的结束时间早于开始时间")
    return min(start for start, _ in intervals), max(finish for _, finish in intervals)


def _postcondition_order(source: list[dict], targets: list[dict], outcome: dict, observe) -> bool:
    original = _execution_interval(source, observe)
    following = []
    for target in targets:
        detail = json.loads(target["detail"]) if isinstance(target["detail"], str) else target["detail"]
        following.append(_execution_interval(detail["attempts"], observe))
    if outcome.get("business_status") == "Pass" and (original is None or any(interval is None for interval in following)):
        return False
    return original is None or all(interval is None or interval[0] >= original[1] for interval in following)


class ReplayEvidence:
    """Verify each receipt against the frozen inputs of exactly one replay or load run."""

    def __init__(self, run: dict, *, observe_inputs=None, observe_receipt=None, source_checks: dict | None = None):
        self.run = {key: run.get(key) for key in ("id", "project_id", "input_manifest", "input_hash", "case_ids")}
        self._observe_inputs = observe_inputs
        self._observe = observe_receipt
        self._share_inputs = True

        def observe(file):
            stamp = observe_inputs(file) if observe_inputs is not None else None
            observed = stamp if isinstance(stamp, tuple) else cached_file_stamp(file)
            if self._share_inputs:
                self._share_inputs = file_changes.reusable(observed)
            return observed

        self.manifest = load(self.run, _observe=observe, _source_checks=source_checks)

    def _postcondition_evidence(self, case: dict, outcome: dict, references: list[dict],
                                outcomes: list[dict], seen: frozenset[str]) -> bool:
        from . import runner

        declared = case.get("extensions", {}).get("postconditions")
        targets = outcome.get("postcondition_results")
        source = outcome.get("postcondition_source")
        if not declared or not outcomes or not isinstance(source, dict) or not isinstance(targets, list):
            return False
        if any(not isinstance(target, dict) for target in targets) or [target.get("case_id") for target in targets] != declared:
            return False
        runner.validate_postconditions(self.manifest["cases"], selected=[case["id"]])
        attempts = [{"ref": reference, "outcome": previous} for reference, previous in zip(references, outcomes)]
        expected_source = runner.summarize_outcomes(case, attempts, outcomes[-1])
        if content_hash(source) != content_hash(expected_source):
            return False
        if any(not self.result(target, _seen=seen) for target in targets):
            return False
        return (_postcondition_order(references, targets, outcome, self._observe)
                and content_hash(outcome) == content_hash(runner.postcondition_outcome(case, source, targets)))

    def _attempt_outcomes(self, result: dict, attempts: list[dict], seen: frozenset[str]) -> list[dict]:
        run, manifest = self.run, self.manifest
        frozen = manifest["cases"][result["case_id"]]
        folder = paths.workspace() / ".local" / "runs" / run["id"]
        resolved_folder = folder.resolve()
        outcomes = []
        for position, ref in enumerate(attempts):
            file = data_refs.resolve(ref["path"])
            receipt = json.loads(_read_bytes(file, self._observe, within=resolved_folder / "attempts"))
            if not isinstance(receipt, dict):
                return []
            if (content_hash(receipt) != ref["sha256"] or receipt["run_id"] != run["id"] or receipt["id"] != ref["id"]
                    or receipt["input_hash"] != run["input_hash"] or receipt["case_content_hash"] != result["case_content_hash"]
                    or receipt["case_id"] != result["case_id"] or receipt["state"] != "completed"
                    or receipt.get("case_scope_hash") != manifest["scope_hashes"][result["case_id"]]):
                return []
            outcome = receipt["outcome"]
            if not isinstance(outcome, dict):
                return []
            if (ref.get("status") != outcome.get("status") or ref.get("business_status") != outcome.get("business_status")
                    or ref.get("kind") != receipt.get("kind")):
                return []
            if receipt.get("kind") == "postcondition":
                if not self._postcondition_evidence(frozen, outcome, attempts[:position], outcomes, seen):
                    return []
            elif "postcondition_source" in outcome or "postcondition_results" in outcome:
                return []
            outcomes.append(outcome)
            for artifact in receipt.get("artifacts", []):
                file = folder / artifact["path"]
                if hashlib.sha256(_read_bytes(file, self._observe, within=resolved_folder)).hexdigest() != artifact["sha256"]:
                    return []
        return outcomes

    def result(self, result: dict, case: dict | None = None, *, _seen: frozenset[str] = frozenset(), _fresh: bool = False) -> bool:
        """Verify actual local attempt receipts, including candidate runs before their cases are published."""
        run, manifest = self.run, self.manifest
        try:
            if result.get("run_id") != run["id"] or not result.get("input_hash") or result["input_hash"] != run["input_hash"]:
                return False
            if not _fresh and not self._share_inputs:
                # Recheck from disk for every row and nested postcondition on unsupported volumes.
                load(run, _observe=self._observe_inputs)
            frozen = manifest["cases"][result["case_id"]]
            if result["case_id"] in _seen:
                return False
            seen = _seen | {result["case_id"]}
            if result.get("case_content_hash") != content_hash(case or frozen) or content_hash(frozen) != result["case_content_hash"]:
                return False
            detail = json.loads(result["detail"]) if isinstance(result["detail"], str) else result["detail"]
            if not isinstance(detail, dict):
                return False
            if detail.get("case_scope_hash") != manifest["scope_hashes"][result["case_id"]]:
                return False
            attempts = detail.get("attempts", [])
            if not isinstance(attempts, list) or not attempts or any(not isinstance(ref, dict) for ref in attempts):
                return False
            outcomes = self._attempt_outcomes(result, attempts, seen)
            if not outcomes:
                return False
            failed = next((outcome for outcome in outcomes if outcome.get("business_status") == "Fail"), None)
            last = outcomes[-1]
            selected = failed or last
            expected_status = "Fail" if failed else last.get("status")
            expected_business = "Fail" if failed else last.get("business_status", "Unverified")
            return (result.get("status") == expected_status and detail.get("business_status") == expected_business
                    and detail.get("business_verified") == (expected_business == "Pass")
                    and detail.get("execution_status") == last.get("execution_status")
                    and detail.get("target_started") == last.get("target_started")
                    and detail.get("execution_only_pass") == last.get("execution_only_pass")
                    and (last.get("target_started") is None or all(detail.get(key) == (last.get(key) or None)
                         for key in ("steps", "request", "response")))
                    and detail.get("performance_status") == last.get("performance_status")
                    and detail.get("assertions", []) == selected.get("assertions", [])
                    and detail.get("performance_assertions", []) == last.get("performance_assertions", [])
                    and all(content_hash(detail.get(key)) == content_hash(last.get(key))
                            for key in ("postcondition_source", "postcondition_results", "setup_cases")))
        except (ValueError, KeyError, OSError, TypeError):
            return False


def _evidence_key(root: Path, run: dict, result: dict, case: dict | None) -> str:
    detail = json.loads(result["detail"]) if isinstance(result.get("detail"), str) else result.get("detail")
    scope = [run.get(field) for field in ("id", "project_id", "input_manifest", "input_hash", "case_ids")]
    row = {field: result.get(field) for field in ("id", "run_id", "case_id", "status", "case_content_hash", "input_hash")}
    row["detail"] = detail
    return content_hash([str(root), scope, row, content_hash(case) if case is not None else None])


def result_evidence(run: dict, result: dict, case: dict | None = None, *, observe=None, source_checks: dict | None = None) -> bool:
    """Verify one retained result and all of its evidence from disk."""
    try:
        if result.get("run_id") != run["id"] or not result.get("input_hash") or result["input_hash"] != run["input_hash"]:
            return False
        root = paths.workspace()
        key = _evidence_key(root, run, result, case)
        with _cache_lock:
            cached = _evidence_cache.get(key)
        if cached is not None:
            signature, valid = cached
            matched = True
            for expected in signature:
                path = Path(expected[0])
                observed = observe(path) if observe is not None else None
                current = observed if isinstance(observed, tuple) else cached_file_stamp(path)
                if current != expected:
                    matched = False
                    break
            if matched:
                return valid
        mapping = root / "data-root.json"
        observed_stamps: dict[Path, tuple] = {}

        def record(file: Path) -> tuple:
            if file not in observed_stamps:
                outer = observe(file) if observe is not None else None
                observed_stamps[file] = outer if isinstance(outer, tuple) else cached_file_stamp(file)
            return observed_stamps[file]

        record(mapping)
        valid = ReplayEvidence(run, observe_inputs=record, observe_receipt=record, source_checks=source_checks).result(result, case, _fresh=True)
        signature = tuple(observed_stamps.values())
        if (valid and len(signature) <= 128
                and all(len(stamp) == 2 or file_changes.reusable(stamp) for stamp in signature)
                and all(file_changes.file_stamp(file) == stamp for file, stamp in observed_stamps.items())):
            with _cache_lock:
                if len(_evidence_cache) >= _EVIDENCE_CACHE_LIMIT and key not in _evidence_cache:
                    del _evidence_cache[next(iter(_evidence_cache))]
                _evidence_cache[key] = (signature, True)
        return valid
    except (ValueError, KeyError, OSError, TypeError):
        return False


def result_scope_current(project_id: str, case: dict, result: dict, *, current: dict | None = None, run: dict | None = None) -> bool:
    """Compare input identity separately from the integrity of the attempt evidence."""
    try:
        run = run or db.one("SELECT * FROM runs WHERE id = ?", (result["run_id"],))
        if not run or result.get("case_content_hash") != content_hash(case):
            return False
        detail = json.loads(result["detail"]) if isinstance(result["detail"], str) else result["detail"]
        current = current or capture(project_id, [case["id"]], run["engine"], persist=False)
        expected = current["scope_hashes"].get(case["id"])
        return bool(expected and expected == detail.get("case_scope_hash"))
    except (ValueError, KeyError, OSError, TypeError):
        return False


def result_current(project_id: str, case: dict, result: dict, *, current: dict | None = None) -> bool:
    """Qualify retained evidence against both the receipt and the current input scope."""
    run = db.one("SELECT * FROM runs WHERE id = ?", (result["run_id"],))
    return bool(run and result_evidence(run, result, case) and result_scope_current(project_id, case, result, current=current, run=run))
