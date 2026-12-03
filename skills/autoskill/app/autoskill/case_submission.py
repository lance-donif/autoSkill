"""Declarative case submission and safe self-update engine backed by cold replay."""
from __future__ import annotations

import copy
import json
import time
import uuid
from collections import Counter
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

from . import builder, candidate_publication, case_document, execution_inputs, projects, runtime_log
from .core import store
from .locking import project_lock
from .replay import ir

_ROLE_SHORTHANDS = frozenset({
    "heading", "button", "link", "textbox", "tab", "dialog",
    "checkbox", "combobox", "radio", "menuitem", "option", "switch", "img",
})
_PREFIX_LOCATORS = frozenset({"testid", "text", "label", "placeholder", "xpath", "css"})
_ALLOWED_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"})
_ALLOWED_PRIORITIES = frozenset({"P0", "P1", "P2"})
_ALLOWED_RISKS = frozenset({"read", "write", "delete", "payment", "refund", "message"})


def parse_target(token: str) -> dict:
    """Parse a concise locator shorthand into a canonical IR locator dict."""
    if not isinstance(token, str) or not token.strip():
        raise ValueError("target 定位必须是非空字符串")
    text = token.strip()
    kind, sep, value = text.partition("=")
    if sep:
        if kind in _PREFIX_LOCATORS and value:
            return {"by": kind, "value": value}
        if kind in _ROLE_SHORTHANDS and value:
            return {"by": "role", "role": kind, "name": value}
        if kind == "role" and value:
            role, _, name = value.partition(":")
            role = role.strip()
            if not role:
                raise ValueError(f"role 定位缺少角色名：{token}")
            locator: dict = {"by": "role", "role": role}
            if name:
                locator["name"] = name
            return locator
    return {"by": "css", "value": text}


def _relative_url(url: str, base_url: str) -> str:
    if base_url and url.startswith(("http://", "https://")) and ir.origin_of(url) == base_url.rstrip("/"):
        parts = urlsplit(url)
        return (parts.path or "/") + (f"?{parts.query}" if parts.query else "") + (f"#{parts.fragment}" if parts.fragment else "")
    return url


def _normalize_target_value(raw) -> list[dict]:
    if isinstance(raw, str):
        return [parse_target(raw)]
    if isinstance(raw, dict):
        return [copy.deepcopy(raw)]
    if isinstance(raw, list) and raw:
        items = []
        for entry in raw:
            if isinstance(entry, str):
                items.append(parse_target(entry))
            elif isinstance(entry, dict):
                items.append(copy.deepcopy(entry))
            else:
                raise ValueError("target 数组元素必须是字符串或定位对象")
        return items
    raise ValueError("target 定位格式无效")


def _normalize_step(raw: object, *, is_assertion: bool = False) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("步骤和断言必须是 JSON 对象")
    step = copy.deepcopy(raw)
    if "target" in step:
        normalized = _normalize_target_value(step.pop("target"))
        existing = step.get("locators")
        if isinstance(existing, list) and existing:
            merged = list(normalized)
            for item in existing:
                if item not in merged:
                    merged.append(item)
            step["locators"] = merged
        else:
            step["locators"] = normalized
    if step.get("action") == "captcha" and isinstance(step.get("image"), str):
        step["image"] = [parse_target(step["image"])]
    if is_assertion or "assertion" in step:
        kind = step.get("assertion")
        if kind in ("count", "min_count") and isinstance(step.get("expected"), str) and step["expected"].isdigit():
            step["expected"] = int(step["expected"])
        if kind == "checked" and isinstance(step.get("expected"), str):
            step["expected"] = step["expected"].lower() not in ("false", "0", "no")
        oracle = step.get("oracle")
        if not isinstance(oracle, dict) or not oracle.get("source"):
            step["oracle"] = {"source": "explicit"}
    return step


def _normalize_ui_automation(payload: dict, info: dict, config: dict, current: dict | None) -> dict:
    raw_auto = payload.get("automation")
    if raw_auto is not None and not isinstance(raw_auto, dict):
        raise ValueError("automation 必须是 JSON 对象")
    auto_in = raw_auto or {}
    existing_auto = (current.get("extensions", {}).get("automation") or {}) if current else {}

    start_url = payload.get("start_url") or auto_in.get("start_url") or existing_auto.get("start_url") or info.get("start_url")
    if not isinstance(start_url, str) or not start_url.strip():
        raise ValueError("UI 用例缺少 start_url")
    start_url = _relative_url(start_url.strip(), config.get("base_url", ""))

    if "actions" in payload:
        raw_actions = payload["actions"]
    elif "actions" in auto_in:
        raw_actions = auto_in["actions"]
    elif current is not None:
        raw_actions = existing_auto.get("actions", [])
    else:
        raw_actions = []

    if "assertions" in payload:
        raw_assertions = payload["assertions"]
    elif "assertions" in auto_in:
        raw_assertions = auto_in["assertions"]
    elif current is not None:
        raw_assertions = existing_auto.get("assertions", [])
    else:
        raw_assertions = []

    if not isinstance(raw_actions, list) or not isinstance(raw_assertions, list):
        raise ValueError("actions 与 assertions 必须是数组")

    actions = [_normalize_step(item, is_assertion=isinstance(item, dict) and "assertion" in item) for item in raw_actions]
    assertions = [_normalize_step(item, is_assertion=True) for item in raw_assertions]
    automation: dict = {"start_url": start_url, "actions": actions, "assertions": assertions}
    setup_cases = auto_in.get("setup_cases") if "setup_cases" in auto_in else existing_auto.get("setup_cases")
    if setup_cases:
        automation["setup_cases"] = copy.deepcopy(setup_cases)
    ir.validate(automation)
    return automation


def _normalize_api_fields(payload: dict, current: dict | None) -> dict:
    method_raw = payload.get("method") or (current.get("method") if current else "GET")
    method = str(method_raw).strip().upper()
    if method not in _ALLOWED_METHODS:
        raise ValueError(f"不支持的 HTTP 方法：{method}")

    path_raw = payload.get("path") if payload.get("path") is not None else payload.get("url")
    if path_raw is None and current is not None:
        path_raw = current.get("path")
    if not isinstance(path_raw, str) or not path_raw.strip():
        raise ValueError("API 用例缺少 path 或 url")
    path_text = path_raw.strip()
    params = copy.deepcopy(payload["params"]) if "params" in payload else (copy.deepcopy(current.get("params")) if current else None)
    if path_text.startswith(("http://", "https://")) or "?" in path_text:
        parts = urlsplit(path_text)
        path_text = parts.path or "/"
        if parts.query and params is None:
            params = dict(parse_qsl(parts.query, keep_blank_values=True))
    if not path_text.startswith("/"):
        path_text = "/" + path_text

    if "assertions" in payload:
        assertions = copy.deepcopy(payload["assertions"])
    elif "expect" in payload:
        assertions = copy.deepcopy(payload["expect"])
    elif current is not None:
        assertions = copy.deepcopy(current.get("assertions"))
    else:
        assertions = None
    if not isinstance(assertions, dict) or type(assertions.get("status")) is not int:
        raise ValueError("API 用例缺少有效的 assertions（至少包含整数 status）")

    headers = copy.deepcopy(payload["headers"]) if "headers" in payload else (copy.deepcopy(current.get("headers")) if current else None)
    if "json" in payload:
        body = copy.deepcopy(payload["json"])
    elif "body" in payload:
        body = copy.deepcopy(payload["body"])
    elif current is not None and "json" in current:
        body = copy.deepcopy(current["json"])
    else:
        body = None
    form = copy.deepcopy(payload["form"]) if "form" in payload else (copy.deepcopy(current.get("form")) if current else None)
    extract = (
        copy.deepcopy(payload["extract"]) if "extract" in payload
        else (copy.deepcopy(current.get("extensions", {}).get("extract")) if current else None)
    )
    return {
        "method": method, "path": path_text, "assertions": assertions,
        "headers": headers, "params": params, "json": body, "form": form, "extract": extract,
    }


def _ui_assertion_signature(step: dict) -> str:
    kind = step.get("assertion")
    sig: dict = {"assertion": kind}
    if "expected" in step:
        sig["expected"] = step["expected"]
    elif kind == "checked":
        sig["expected"] = True
    if kind == "attribute":
        sig["attribute"] = step.get("attribute")
    if step.get("mode", "eventually") != "eventually":
        sig["mode"] = step["mode"]
    if isinstance(step.get("transition_from"), dict):
        src = step["transition_from"]
        src_sig: dict = {"assertion": src.get("assertion")}
        if "expected" in src:
            src_sig["expected"] = src["expected"]
        if src.get("assertion") == "attribute":
            src_sig["attribute"] = src.get("attribute")
        sig["transition_from"] = src_sig
    return json.dumps(sig, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _ui_business_assertions(automation: dict) -> Counter[str]:
    steps = [step for step in automation.get("actions", []) if isinstance(step, dict) and "assertion" in step]
    steps.extend(automation.get("assertions", []))
    return Counter(_ui_assertion_signature(step) for step in steps)


def _api_business_assertions(assertions: dict) -> dict:
    return {key: value for key, value in assertions.items() if key != "max_ms"}


def _check_oracle_safety(current: dict, candidate: dict, *, update_expected: bool) -> None:
    """Block silent weakening or alteration of business assertions during --update."""
    if update_expected:
        return
    if current["kind"] == "ui":
        old_sigs = _ui_business_assertions(current.get("extensions", {}).get("automation", {}))
        new_sigs = _ui_business_assertions(candidate.get("extensions", {}).get("automation", {}))
        missing = old_sigs - new_sigs
        if missing:
            raise ValueError(
                "安全保护：检测到业务断言预期发生变化或被删减，已拒绝静默更新。"
                "如果系统实际行为异常，请保留 Fail 并记为 Bug，绝不通过修改预期把真 Bug 改绿；"
                "仅当需求或业务规则明确变更时，才显式传入 --update-expected"
            )
        return
    old_api = _api_business_assertions(current.get("assertions", {}))
    new_api = _api_business_assertions(candidate.get("assertions", {}))
    if old_api != new_api:
        raise ValueError(
            "安全保护：检测到接口断言预期发生变化，已拒绝静默更新。"
            "如果接口实际返回异常，请保留 Fail 并记为 Bug，绝不通过修改预期把真 Bug 改绿；"
            "仅当需求或接口契约明确变更时，才显式传入 --update-expected"
        )


def _resolve_depends_on(
    project_id: str,
    kind: str,
    case_id: str,
    payload: dict,
    auth: dict,
    current: dict | None,
    *,
    extra_active_ids: set[str] | None = None,
) -> list[str]:
    active_ids = {item["id"] for item in projects.cases(project_id)}
    if extra_active_ids:
        active_ids.update(extra_active_ids)
    explicit_deps = "depends_on" in payload and payload["depends_on"] is not None
    if explicit_deps:
        raw_deps = payload["depends_on"]
        if not isinstance(raw_deps, list) or any(not isinstance(item, str) or not item.strip() for item in raw_deps):
            raise ValueError("depends_on 必须是非空用例编号数组")
        deps = list(dict.fromkeys(item.strip() for item in raw_deps))
        if case_id in deps:
            raise ValueError(f"用例不能依赖自身：{case_id}")
        missing = [item for item in deps if item not in active_ids]
        if missing:
            raise ValueError("前置依赖用例不存在：" + "、".join(missing))
    elif current is not None:
        deps = [item for item in projects.depends_on(current) if item != case_id]
    else:
        deps = []

    no_login = bool(payload.get("no_login", False))
    as_login = bool(payload.get("as_login", False))
    ui_login = auth.get("ui_case")
    if kind == "ui" and ui_login and ui_login in active_ids:
        is_login_target = as_login or case_id == ui_login
        if no_login:
            if not explicit_deps and ui_login in deps:
                deps = [item for item in deps if item != ui_login]
        elif not is_login_target and ui_login not in deps:
            deps = [ui_login, *deps]
    return deps


def _normalize_steps_prose(value) -> list[str]:
    if isinstance(value, str):
        lines = [line.strip() for line in value.splitlines() if line.strip()]
        if not lines:
            raise ValueError("steps 不能为空")
        return lines
    if isinstance(value, list) and value and all(isinstance(item, str) and item.strip() for item in value):
        return [item.strip() for item in value]
    raise ValueError("steps 必须是非空字符串或字符串数组")


def _normalize_expected_prose(value) -> str:
    if isinstance(value, str) and value.strip():
        return value.strip()
    if isinstance(value, list) and value and all(isinstance(item, str) and item.strip() for item in value):
        return "\n".join(item.strip() for item in value)
    raise ValueError("expected 必须是非空字符串或字符串数组")


def _apply_requirement_ids(case: dict, payload: dict, preserved_reqs: list[str]) -> None:
    if "requirement_ids" in payload and payload["requirement_ids"] is not None:
        raw_reqs = payload["requirement_ids"]
        if not isinstance(raw_reqs, list) or not raw_reqs or any(not isinstance(item, str) or not item.strip() for item in raw_reqs):
            raise ValueError("requirement_ids 必须是非空字符串数组")
        case["requirement_ids"] = list(dict.fromkeys([*preserved_reqs, *(item.strip() for item in raw_reqs)]))
    elif preserved_reqs:
        case["requirement_ids"] = preserved_reqs


def _apply_prose_fields(case: dict, payload: dict, current: dict | None) -> None:
    if "preconditions" in payload and payload["preconditions"] is not None:
        if not isinstance(payload["preconditions"], str):
            raise ValueError("preconditions 必须是字符串")
        case["preconditions"] = payload["preconditions"].strip()
    elif current is not None:
        case["preconditions"] = current.get("preconditions", case["preconditions"])

    if "steps" in payload and payload["steps"] is not None:
        case["steps"] = _normalize_steps_prose(payload["steps"])
    elif current is not None:
        case["steps"] = copy.deepcopy(current.get("steps", case["steps"]))

    if "expected" in payload and payload["expected"] is not None:
        case["expected"] = _normalize_expected_prose(payload["expected"])
    elif current is not None:
        case["expected"] = current.get("expected", case["expected"])


def _apply_optional_fields(case: dict, payload: dict, current: dict | None) -> None:
    if "test_data" in payload and payload["test_data"] is not None:
        if not isinstance(payload["test_data"], (str, dict)):
            raise ValueError("test_data 必须是字符串或对象")
        case["test_data"] = copy.deepcopy(payload["test_data"])
    elif current is not None:
        case["test_data"] = copy.deepcopy(current.get("test_data", case["test_data"]))

    if "tags" in payload and payload["tags"] is not None:
        if not isinstance(payload["tags"], list) or any(not isinstance(item, str) or not item.strip() for item in payload["tags"]):
            raise ValueError("tags 必须是非空字符串数组")
        case["tags"] = [item.strip() for item in payload["tags"]]
    elif current is not None:
        case["tags"] = copy.deepcopy(current.get("tags", case["tags"]))

    if "risk" in payload and payload["risk"] is not None:
        if payload["risk"] not in _ALLOWED_RISKS:
            raise ValueError("risk 必须是 read / write / delete / payment / refund / message 之一")
        case["risk"] = payload["risk"]
    elif current is not None and current.get("risk") in _ALLOWED_RISKS:
        case["risk"] = current["risk"]


def _apply_metadata(case: dict, payload: dict, current: dict | None) -> None:
    from . import plan

    if current is not None:
        case["extensions"]["internal_id"] = current.get("extensions", {}).get("internal_id", case["extensions"]["internal_id"])
        case["revision"] = int(current["revision"]) + 1
        preserved_reqs = list(current.get("requirement_ids") or [])
    else:
        preserved_reqs = []

    _apply_requirement_ids(case, payload, preserved_reqs)

    if "priority" in payload and payload["priority"] is not None:
        normalized_priority = plan.normalize_priority(str(payload["priority"]))
        if normalized_priority not in _ALLOWED_PRIORITIES:
            raise ValueError("priority 必须是 P0、P1 或 P2")
        case["priority"] = normalized_priority
    elif current is not None and current.get("priority") in _ALLOWED_PRIORITIES:
        case["priority"] = current["priority"]

    _apply_prose_fields(case, payload, current)
    _apply_optional_fields(case, payload, current)
    if payload.get("update_reason"):
        case["extensions"]["update_reason"] = str(payload["update_reason"]).strip()


def _plan_document(project_id: str, plan_case: str) -> tuple[dict | None, Path | None, str | None]:
    from . import plan, plan_execution, runner

    try:
        sheet = plan.show(recording=True)
        if not sheet:
            raise ValueError("当前会话没有活动用例设计表")
        if sheet.get("project") and sheet["project"] != project_id:
            raise ValueError("用例设计表属于其他项目，未将其功能描述套用到本次提交")
        row = next((item for item in sheet["cases"] if item["id"] == plan_case), None)
        if row is None:
            raise ValueError(f"设计表中未找到用例 {plan_case}")
        document = {
            key: row[key]
            for key in ("preconditions", "steps", "expected", "module", "priority", "author", "remarks", "prefix", "requirement_ids")
            if row.get(key)
        }
        document["description"] = row.get("description") or row["title"]
        if row.get("business_path") or row.get("biz_path"):
            document["business_path"] = row.get("business_path") or row["biz_path"]
        elif row.get("module"):
            document["business_path"] = [projects.meta(project_id)["name"], row["module"]]
        document["source"] = {
            "kind": "case_plan",
            "file": sheet["excel"],
            "case_id": plan_case,
            "task_id": sheet.get("task_id") or sheet.get("draft_task_id"),
            "business_row_hash": plan._source_hash(row),
            "design_hash": plan_execution._design_hash(row),
            **({"design_version": sheet["design_version"]} if "design_version" in sheet else {}),
            "hash_scope": "功能字段、业务层级和来源引用；不含 design_sha256 自身",
            **({"upstream": row["source"]} if row.get("source") else {}),
        }
        document["source"]["design_sha256"] = execution_inputs.content_hash(document)
        folder = runner.plan_folder(sheet["excel"]).parent
        return document, folder, None
    except (ValueError, OSError) as error:
        return None, None, "功能设计未能关联：" + str(error)


def _wait_runs(run_ids: list[str], wait_seconds: float) -> tuple[list[dict], dict | None, bool]:
    from . import cli, runner

    deadline = time.monotonic() + max(0.0, float(wait_seconds))
    timed_out = False
    runs_out: list[dict] = []
    for run_id in run_ids:
        run, one_timeout = cli._wait_for_run(run_id, deadline)
        timed_out = timed_out or one_timeout
        runs_out.append(cli.run_summary(runner.public_run(run), brief=True))
    final_receipt = candidate_publication.receipt(run_ids[-1]) if run_ids else None
    return runs_out, final_receipt, timed_out


def _ensure_requirement_records(project_id: str, case: dict) -> None:
    existing_reqs = {
        record["id"] for record in store.read(projects.path(project_id) / "analysis/requirements.json")
        if isinstance(record, dict) and record.get("id")
    }
    missing_reqs = [
        {
            "id": req_id,
            "module": case.get("module") or "未分组",
            "title": case.get("title") or req_id,
            "source": "autoskill case submit",
        }
        for req_id in case.get("requirement_ids") or []
        if req_id not in existing_reqs
    ]
    if missing_reqs:
        projects.sync_requirement_records(project_id, missing_reqs, candidate_cases=[case])


def _allocate_case_id(project_id: str, kind: str, reserved_ids: set[str] | None = None) -> str:
    prefix = "TC-UI-" if kind == "ui" else "TC-API-"
    number = int(candidate_publication.next_case_id(project_id, kind).removeprefix(prefix))
    if reserved_ids:
        while f"{prefix}{number:03d}" in reserved_ids:
            number += 1
    allocated = f"{prefix}{number:03d}"
    if reserved_ids is not None:
        reserved_ids.add(allocated)
    return allocated


def _parse_optional_str(payload: dict, key: str) -> str | None:
    if key not in payload or payload[key] is None:
        return None
    raw = payload[key]
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError(f"{key} 必须是非空字符串")
    return raw.strip()


def _validate_case_header(payload: object, *, index: int | None = None) -> tuple[str, str]:
    prefix = f"第 {index} 条" if index is not None else ""
    if not isinstance(payload, dict):
        raise ValueError(f"{prefix}用例输入必须是 JSON 对象")
    title = str(payload.get("title") or "").strip()
    if not title:
        raise ValueError(f"{prefix}用例缺少有效的 title")
    kind = str(payload.get("kind") or "ui").strip().lower()
    if kind not in ("ui", "api"):
        raise ValueError(f"{prefix}用例 kind 只能是 ui 或 api")
    return title, kind


def _build_candidate_case(
    project_id: str,
    payload: dict,
    *,
    title: str,
    kind: str,
    update_case_id: str | None,
    update_expected: bool,
    plan_case: str | None,
    reserved_ids: set[str] | None = None,
    extra_active_ids: set[str] | None = None,
    batch_auth: dict[str, str] | None = None,
) -> tuple[dict, dict | None, Path | None, str | None]:
    info, config = projects.get(project_id), projects.config(project_id)
    auth = {**projects.auth(project_id), **(batch_auth or {})}
    current: dict | None = None
    if update_case_id:
        current = projects.case(project_id, update_case_id)
        if current["kind"] != kind:
            raise ValueError(f"不能修改已有用例类型：{update_case_id} 是 {current['kind']}，提交为 {kind}")
        case_id = current["id"]
        if reserved_ids is not None:
            reserved_ids.add(case_id)
    else:
        case_id = _allocate_case_id(project_id, kind, reserved_ids)

    depends_on = _resolve_depends_on(
        project_id, kind, case_id, payload, auth, current, extra_active_ids=extra_active_ids,
    )
    module = str(payload["module"]).strip() if "module" in payload and payload["module"] is not None else (
        current.get("module", "") if current else ""
    )
    category = str(payload["category"]).strip() if "category" in payload and payload["category"] is not None else (
        current.get("extensions", {}).get("category", "") if current else ""
    )

    if kind == "ui":
        automation = _normalize_ui_automation(payload, info, config, current)
        case = builder.ui_case(
            case_id, title, automation,
            module=module, depends_on=depends_on, category=category, source="autoskill case submit",
        )
    else:
        api = _normalize_api_fields(payload, current)
        case = builder.api_case(
            case_id, title, api["method"], api["path"], api["assertions"],
            module=module, headers=api["headers"], params=api["params"], json=api["json"],
            form=api["form"], extract=api["extract"], depends_on=depends_on, category=category,
            source="autoskill case submit",
        )
        case["extensions"]["execution"] = {"api_only": True}

    _apply_metadata(case, payload, current)

    plan_folder_path: Path | None = None
    design_note: str | None = None
    if plan_case:
        plan_doc, plan_folder_path, design_note = _plan_document(project_id, plan_case)
        if plan_doc is not None:
            case_document.apply(case, plan_doc)
            if current is not None and current.get("requirement_ids"):
                case["requirement_ids"] = list(dict.fromkeys([*current["requirement_ids"], *case["requirement_ids"]]))

    if current is not None:
        _check_oracle_safety(current, case, update_expected=update_expected)

    cred_errors = store.credential_errors(case, case["id"])
    if cred_errors:
        raise ValueError("\n".join(cred_errors))
    return case, current, plan_folder_path, design_note


def _stage_batch_entries(
    project_id: str,
    parsed_items: list[tuple[dict, str, str, str | None, str | None, bool]],
) -> tuple[dict, list[dict], list[Path]]:
    from . import plan

    reserved_ids: set[str] = set()
    seen_case_ids: set[str] = set()
    batch_active_ids: set[str] = set()
    candidate_auth: dict[str, str] = {}
    built_cases: list[dict] = []
    entries: list[dict] = []

    with project_lock(project_id):
        for item, title, kind, plan_case, update_case_id, update_expected in parsed_items:
            case, current, plan_folder_path, design_note = _build_candidate_case(
                project_id, item, title=title, kind=kind,
                update_case_id=update_case_id, update_expected=update_expected, plan_case=plan_case,
                reserved_ids=reserved_ids, extra_active_ids=batch_active_ids, batch_auth=candidate_auth,
            )
            case_id = case["id"]
            if case_id in seen_case_ids:
                raise ValueError(f"批量提交中包含重复的目标用例编号：{case_id}")
            seen_case_ids.add(case_id)
            batch_active_ids.add(case_id)
            if item.get("as_login"):
                candidate_auth["ui_case" if kind == "ui" else "api_case"] = case_id
            built_cases.append(case)
            entries.append({
                "case": case,
                "action": "update" if current is not None else "create",
                "plan_case": plan_case,
                "plan_folder_path": plan_folder_path,
                "design_note": design_note,
            })

        for case in built_cases:
            _ensure_requirement_records(project_id, case)

        source = {
            "kind": "case_submit_batch",
            "case_ids": [case["id"] for case in built_cases],
            "submission_id": uuid.uuid4().hex,
        }
        task = candidate_publication.stage(project_id, built_cases, candidate_auth, source)

        plan_folders: list[Path] = []
        for entry in entries:
            folder = entry["plan_folder_path"]
            if entry["plan_case"] and folder is not None:
                plan.bind_execution(
                    entry["plan_case"], project_id, entry["case"], None,
                    folder=folder, candidate_id=task["id"], sync=False,
                )
                if folder not in plan_folders:
                    plan_folders.append(folder)

    return task, entries, plan_folders


def submit_batch(
    project_id: str,
    payloads: list[dict],
    *,
    headed: bool | None = None,
    wait_seconds: float | None = None,
) -> dict:
    """Stage multiple declarative UI/API cases in one candidate batch and validate via shared cold replay."""
    from . import plan

    started = time.monotonic()
    if not isinstance(payloads, list) or not payloads:
        raise ValueError("批量用例输入必须是非空 JSON 数组")

    parsed_items: list[tuple[dict, str, str, str | None, str | None, bool]] = []
    for idx, item in enumerate(payloads, start=1):
        title, kind = _validate_case_header(item, index=idx)
        parsed_items.append((
            item, title, kind,
            _parse_optional_str(item, "plan"),
            _parse_optional_str(item, "update"),
            bool(item.get("update_expected", False)),
        ))

    task, entries, plan_folders = _stage_batch_entries(project_id, parsed_items)

    queued = candidate_publication.queue(
        task["id"],
        headed=False if headed is None else headed,
        plan_case=None,
        plan_path=plan_folders[0] if plan_folders else None,
    )
    if plan_folders and not queued.get("run_ids"):
        for folder in plan_folders:
            plan.sync(quiet=True, folder=folder)

    pub = queued.get("publication") or {}
    runs_out: list[dict] | None = None
    timed_out = False
    if wait_seconds is not None and queued.get("run_ids"):
        runs_out, final_pub, timed_out = _wait_runs(queued["run_ids"], wait_seconds)
        if final_pub is not None:
            pub = final_pub

    case_summaries = [
        {
            "case_id": entry["case"]["id"],
            "action": entry["action"],
            "revision": entry["case"]["revision"],
            "plan": entry["plan_case"],
            **({"plan_error": entry["design_note"]} if entry["design_note"] else {}),
        }
        for entry in entries
    ]

    receipt: dict = {
        "candidate_id": task["id"],
        "case_ids": [item["case_id"] for item in case_summaries],
        "cases": case_summaries,
        "run_id": queued.get("run_id"),
        "run_ids": list(queued.get("run_ids") or []),
        "status": pub.get("status", "pending"),
        "published_ids": list(pub.get("published_ids") or []),
        "unpublished": dict(pub.get("unpublished") or {}),
    }
    if runs_out is not None:
        receipt["runs"] = runs_out
    if timed_out:
        receipt["timed_out"] = True

    runtime_log.info(
        "task", "case.submit_batch", project_id=project_id, ms=runtime_log.elapsed_ms(started),
        status=receipt["status"],
        meta={"case_ids": receipt["case_ids"], "count": len(entries), "run_ids": receipt["run_ids"]},
    )
    return receipt


def submit(
    project_id: str,
    payload: dict | list[dict],
    *,
    plan_case: str | None = None,
    update_case_id: str | None = None,
    update_expected: bool = False,
    headed: bool | None = None,
    wait_seconds: float | None = None,
) -> dict:
    """Build one or a batch of declarative UI/API cases, stage, and validate via cold replay before publication."""
    from . import plan

    if isinstance(payload, list):
        if plan_case or update_case_id or update_expected:
            raise ValueError(
                "批量提交 JSON 数组时不能在顶层指定 --plan / --update / --update-expected，"
                "请在数组内每条用例对象中分别设置 \"plan\"、\"update\" 或 \"update_expected\""
            )
        return submit_batch(project_id, payload, headed=headed, wait_seconds=wait_seconds)

    started = time.monotonic()
    title, kind = _validate_case_header(payload)

    with project_lock(project_id):
        case, current, plan_folder_path, design_note = _build_candidate_case(
            project_id, payload, title=title, kind=kind,
            update_case_id=update_case_id, update_expected=update_expected, plan_case=plan_case,
        )
        _ensure_requirement_records(project_id, case)
        case_id = case["id"]
        candidate_auth = ({"ui_case": case_id} if kind == "ui" else {"api_case": case_id}) if payload.get("as_login") else {}
        source = {
            "kind": "case_submit",
            "action": "update" if current is not None else "create",
            "case_id": case_id,
            "submission_id": uuid.uuid4().hex,
            **({"update_reason": str(payload["update_reason"]).strip()} if payload.get("update_reason") else {}),
        }
        task = candidate_publication.stage(project_id, [case], candidate_auth, source)

        plan_receipt: dict | None = None
        if plan_case and plan_folder_path is not None:
            plan_receipt = plan.bind_execution(
                plan_case, project_id, case, None,
                folder=plan_folder_path, candidate_id=task["id"], sync=False,
            )
        elif plan_case and design_note:
            plan_receipt = {"case": plan_case, "error": design_note}

    queued = candidate_publication.queue(
        task["id"],
        headed=False if headed is None else headed,
        plan_case=plan_case if plan_folder_path is not None else None,
        plan_path=plan_folder_path,
    )
    if plan_folder_path is not None and not queued.get("run_ids"):
        plan_receipt["sync"] = plan.sync(quiet=True, folder=plan_folder_path)

    pub = queued.get("publication") or {}
    runs_out: list[dict] | None = None
    timed_out = False
    if wait_seconds is not None and queued.get("run_ids"):
        runs_out, final_pub, timed_out = _wait_runs(queued["run_ids"], wait_seconds)
        if final_pub is not None:
            pub = final_pub

    receipt: dict = {
        "candidate_id": task["id"],
        "case_id": case_id,
        "action": "update" if current is not None else "create",
        "revision": case["revision"],
        "run_id": queued.get("run_id"),
        "run_ids": list(queued.get("run_ids") or []),
        "status": pub.get("status", "pending"),
        "published_ids": list(pub.get("published_ids") or []),
        "unpublished": dict(pub.get("unpublished") or {}),
    }
    if plan_receipt is not None:
        receipt["plan"] = plan_receipt
    if runs_out is not None:
        receipt["runs"] = runs_out
    if timed_out:
        receipt["timed_out"] = True

    runtime_log.info(
        "task", "case.submit", project_id=project_id, ms=runtime_log.elapsed_ms(started),
        status=receipt["status"],
        meta={"case_id": case_id, "action": receipt["action"], "run_ids": receipt["run_ids"]},
    )
    return receipt
