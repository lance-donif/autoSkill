"""QA canonical store, independent API executor and export adapters."""

import argparse
import copy
import datetime as dt
import hashlib
import importlib.util
import json
import os
import re
import shutil
import sys
import uuid
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[3]  # the skill directory
VERSION = "1.1.0"
SUPPORTED_VERSIONS = ("1.0.0", "1.1.0")
STATES = ["Pass", "Fail", "Blocked", "Not Run"]
FILES = {"ui": "functional-cases.json", "api": "api-cases.json"}
COMMON = [
    ("schema_version", "格式版本"),
    ("id", "用例编号"),
    ("kind", "用例类型"),
    ("revision", "用例修订"),
    ("lifecycle", "生命周期"),
    ("module", "所属模块"),
    ("requirement_ids", "关联需求"),
    ("title", "用例标题"),
    ("priority", "优先级"),
    ("preconditions", "前置条件"),
    ("steps", "测试步骤"),
    ("test_data", "测试数据"),
    ("expected", "预期结果"),
    ("source", "来源"),
    ("risk", "执行风险"),
    ("tags", "标签"),
    ("extensions", "扩展字段"),
]
API_COLS = [
    ("api_source", "接口来源"),
    ("source_ref", "来源定位"),
    ("method", "请求方式"),
    ("path", "接口地址"),
    ("headers", "Headers"),
    ("params", "Query 参数"),
    ("json", "请求体"),
    ("assertions", "预期断言"),
]
RESULT_COLS = [
    ("status", "测试状态"),
    ("actual", "实际结果"),
    ("reason", "失败或阻塞原因"),
    ("evidence", "证据"),
    ("run_id", "运行编号"),
    ("case_revision", "执行用例修订"),
    ("started_at", "执行时间"),
    ("actual_assertions", "实际断言"),
]


def now():
    return dt.datetime.now(dt.UTC).isoformat()


def read(p):
    return json.loads(Path(p).read_text(encoding="utf-8"))


def json_bytes(obj, *, sort_keys=False):
    return (json.dumps(obj, ensure_ascii=False, indent=2, sort_keys=sort_keys) + "\n").encode("utf-8")


def write_bytes(p, raw):
    p = Path(p)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(p.name + ".tmp")
    tmp.write_bytes(raw)
    tmp.replace(p)


def write(p, obj):
    write_bytes(p, json_bytes(obj))


def load_cases(p):
    return [c for k in FILES for c in read(p / "testcases" / FILES[k])]


def load_results(p):
    return [r for kind in FILES for r in read(p / "execution" / f"{kind}-results.json")]


def safe_file(p, rel):
    q = Path(rel)
    if q.is_absolute() or ".." in q.parts:
        raise ValueError("证据必须使用无 .. 的相对路径")
    dest = (p / q).resolve()
    if not dest.is_relative_to(p.resolve()):
        raise ValueError("证据路径越界")
    return dest


def meaningful_schema(value):
    """Reject annotations, booleans true and unconstrained union branches."""
    if value is False:
        return True
    if not isinstance(value, dict) or not value:
        return False
    for key in ("anyOf", "oneOf"):
        if key in value and (not value[key] or not all(meaningful_schema(v) for v in value[key])):
            return False
    constraints = {
        "const",
        "enum",
        "required",
        "minProperties",
        "maxProperties",
        "minItems",
        "maxItems",
        "contains",
        "minLength",
        "maxLength",
        "pattern",
        "minimum",
        "maximum",
        "exclusiveMinimum",
        "exclusiveMaximum",
        "multipleOf",
        "not",
    }
    if any(key in value and value[key] not in ([], {}) for key in constraints):
        return True
    if value.get("additionalProperties") is False:
        return True
    if "type" in value and value["type"] not in ("object", ["object"]):
        return True
    if any(meaningful_schema(v) for v in value.get("allOf", [])):
        return True
    return any(key in value for key in ("anyOf", "oneOf"))


def external_schema_refs(value):
    refs = []
    if isinstance(value, dict):
        for key, item in value.items():
            if key in ("$ref", "$dynamicRef") and isinstance(item, str) and not item.startswith("#"):
                refs.append(item)
            refs.extend(external_schema_refs(item))
    elif isinstance(value, list):
        for item in value:
            refs.extend(external_schema_refs(item))
    return refs


def valid_pointer(ptr):
    return isinstance(ptr, str) and (
        ptr == "" or (ptr.startswith("/") and re.search(r"~(?![01])", ptr) is None)
    )


SAFE_CREDENTIAL = re.compile(
    r"(?:(?:Bearer|Basic|Token)\s+)?(?:\$\{ENV:[A-Za-z_][A-Za-z0-9_]*\}|\{\{[A-Za-z_][A-Za-z0-9_]*\}\})"
)


def _credential_reference(value, normalized, path):
    """Cookie names are syntax; every cookie value must remain an unresolved reference."""
    if not isinstance(value, str):
        return False
    if SAFE_CREDENTIAL.fullmatch(value):
        return True
    if normalized != "cookie" or path != ("headers",):
        return False
    reference = r"(?:\$\{ENV:[A-Za-z_][A-Za-z0-9_]*\}|\{\{[A-Za-z_][A-Za-z0-9_]*\}\})"
    pair = r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+=" + reference
    return all(re.fullmatch(pair, item.strip()) for item in value.split(";"))


def has_real_assertion(a):
    """A success expectation needs more than the status code, unless the response has no body by definition."""
    if a.get("status") in (204, 205) or 300 <= a.get("status", 0) < 400:
        return True
    return bool(
        a.get("json_equals") or a.get("body_contains") or a.get("header_contains") or meaningful_schema(a.get("schema"))
    )


def credential_errors(value, location="data", *, _path=()):
    sensitive = {
        "authorization",
        "proxyauthorization",
        "cookie",
        "setcookie",
        "password",
        "passwd",
        "secret",
        "clientsecret",
        "apikey",
        "accesstoken",
        "refreshtoken",
        "token",
        "credential",
    }
    errors = []
    if isinstance(value, dict):
        for key, item in value.items():
            if _path == ("assertions",) and key == "schema":
                continue  # Response schema property names describe fields; they are not credential values.
            if key == "extract" and isinstance(item, dict) and all(valid_pointer(v) for v in item.values()):
                continue  # variable name -> JSON pointer, not a credential
            normalized = re.sub(r"[^a-z0-9]", "", key.lower())
            target = location + "." + key
            if (
                normalized in sensitive
                or normalized.endswith(("token", "secret", "apikey", "password", "cookie"))
            ) and item not in ("", None) and not _credential_reference(item, normalized, _path):
                errors.append(target + ": 敏感字段只能写成 ${ENV:名称} 或 {{变量}} 引用，不能写入真实值")
            errors.extend(credential_errors(item, target, _path=(*_path, key)))
    elif isinstance(value, list):
        for i, item in enumerate(value):
            errors.extend(credential_errors(item, f"{location}[{i}]", _path=(*_path, i)))
    return errors


def _validate_project_collections(project, reqs, case_lists, result_lists, errors):
    if not isinstance(project, dict):
        errors.append("project.json 必须是对象")
    elif project.get("schema_version") not in SUPPORTED_VERSIONS:
        errors.append("不支持的项目 schema_version")
    for label, items in [
        ("requirements", reqs),
        *case_lists.items(),
        *[(k + " results", v) for k, v in result_lists.items()],
    ]:
        if not isinstance(items, list):
            errors.append(label + ": 必须是数组")
        elif any(not isinstance(item, dict) for item in items):
            errors.append(label + ": 数组元素必须是对象")


def _validation_requirement_ids(reqs, errors):
    req_ids = set()
    for r in reqs:
        if not all(isinstance(r.get(x), str) and r[x].strip() for x in ["id", "module", "title", "source"]):
            errors.append("需求必填字段缺失")
            continue
        if r["id"] in req_ids:
            errors.append("需求 ID 重复")
        req_ids.add(r["id"])
    return req_ids


def _validate_api_contract(c, cid, errors, jsonschema):
    a = c["assertions"]
    if "schema" in a:
        try:
            jsonschema.Draft202012Validator.check_schema(a["schema"])
        except jsonschema.SchemaError:
            errors.append(f"{cid}: 响应 schema 非法")
        if not meaningful_schema(a["schema"]):
            errors.append(f"{cid}: 响应 schema 没有有效约束")
        if external_schema_refs(a["schema"]):
            errors.append(f"{cid}: 响应Schema必须先显式解析外部引用，禁止运行时自动访问")
    errors.extend(f"{cid}: 非法 JSON Pointer" for ptr in a.get("json_equals", {}) if not valid_pointer(ptr))


def _validate_business_assertions(byid, errors):
    for case in byid.values():
        if case["kind"] != "api":
            continue
        assertions = case["assertions"]
        if assertions["status"] < 400 and not (has_real_assertion(assertions) or case.get("extensions", {}).get("postconditions")):
            errors.append(f'{case["id"]}: 仅校验响应状态码，缺少业务断言')


def _validate_case_catalog(case_lists, req_ids, schema, errors, jsonschema):
    byid = {}
    for kind, items in case_lists.items():
        for c in items:
            schema_errors = list(jsonschema.Draft202012Validator(schema).iter_errors(c))
            if schema_errors:
                errors.extend("用例结构错误: " + e.json_path + " / " + e.validator for e in schema_errors)
                continue
            cid = c["id"]
            errors.extend(credential_errors(c, cid))
            if c["kind"] != kind:
                errors.append(f"{cid}: 存储文件与 kind 不匹配")
            if cid in byid:
                errors.append(f"{cid}: 用例 ID 重复")
            byid[cid] = c
            errors.extend(f"{cid}: 未知需求 {rid}" for rid in c["requirement_ids"] if rid not in req_ids)
            if kind == "api":
                _validate_api_contract(c, cid, errors, jsonschema)
    return byid


def _validate_result_evidence(p, r, c, cid, status, errors):
    if r.get("case_content_sha256") != case_fingerprint(c):
        errors.append(f"{cid}: 用例内容已变化或缺少内容哈希，旧结果不能复用")
    checks = r["assertions"]
    if not r["actual"] or not r["evidence"] or not checks:
        errors.append(f"{cid}: 缺少实际结果、断言或证据")
    elif status == "Pass" and not all(a["passed"] for a in checks):
        errors.append(f"{cid}: Pass 包含失败断言")
    elif status == "Fail" and all(a["passed"] for a in checks):
        errors.append(f"{cid}: Fail 没有失败断言")
    for rel in r["evidence"]:
        try:
            if not safe_file(p, rel).is_file():
                errors.append(f"{cid}: 证据不存在")
        except (ValueError, TypeError):
            errors.append(f"{cid}: 非法证据路径")


def _validate_result_catalog(p, result_lists, result_schema, byid, errors, jsonschema, seen):
    for kind, items in result_lists.items():
        for r in items:
            schema_errors = list(jsonschema.Draft202012Validator(result_schema).iter_errors(r))
            if schema_errors:
                errors.extend("结果结构错误: " + e.json_path + " / " + e.validator for e in schema_errors)
                continue
            errors.extend(credential_errors(r, "result"))
            cid = r["case_id"]
            c = byid.get(cid)
            if not c:
                errors.append(f"{cid}: 结果关联未知用例")
                continue
            if c["kind"] != kind:
                errors.append(f"{cid}: 结果通道不匹配")
            if cid in seen:
                errors.append(f"{cid}: 重复当前结果")
            seen.add(cid)
            if r["case_revision"] != c["revision"]:
                errors.append(f"{cid}: 旧版本结果，先归档后再执行")
            status = r["status"]
            if status in ["Pass", "Fail"]:
                _validate_result_evidence(p, r, c, cid, status, errors)
            if status == "Blocked" and not r["reason"]:
                errors.append(f"{cid}: Blocked 缺少原因")


def validate(p, check_results=True):
    import jsonschema

    errors = []
    try:
        project = read(p / "project.json")
        reqs = read(p / "analysis/requirements.json")
        case_lists = {kind: read(p / "testcases" / filename) for kind, filename in FILES.items()}
        result_lists = (
            {kind: read(p / "execution" / f"{kind}-results.json") for kind in FILES} if check_results else {}
        )
    except (ValueError, OSError) as e:
        return ["项目 JSON 文件无法读取: " + type(e).__name__]
    _validate_project_collections(project, reqs, case_lists, result_lists, errors)
    if errors:
        return errors
    req_ids = _validation_requirement_ids(reqs, errors)
    schema = read(ROOT / "references/case.schema.json")
    byid = _validate_case_catalog(case_lists, req_ids, schema, errors, jsonschema)
    if check_results:
        _validate_business_assertions(byid, errors)
    seen = set()
    result_schema = read(ROOT / "references/result.schema.json")
    _validate_result_catalog(p, result_lists, result_schema, byid, errors, jsonschema, seen)
    return errors


def require_valid(p, check_results=True):
    errors = validate(p, check_results=check_results)
    if errors:
        raise ValueError("\n".join(errors))


def init(p):
    if p.exists():
        raise ValueError("目标已存在，拒绝覆盖；请选择新项目目录")
    for sub in [
        "input",
        "analysis",
        "testcases",
        "testcase-skill",
        "knowledge",
        "execution/screenshots",
        "execution/logs",
        "execution/history",
        "output",
        "versions",
        "staging",
    ]:
        (p / sub).mkdir(parents=True, exist_ok=True)
    write(
        p / "project.json",
        {"id": "PRJ-" + uuid.uuid4().hex[:12], "schema_version": VERSION, "created_at": now()},
    )
    write(
        p / "qa-config.json",
        {
            "mode": "review",
            "execution_authorized": False,
            "base_url": "",
            "allowed_origins": [],
            "approvals": [],
            "timeout_seconds": 20,
            "cleanup_status": "未执行；未创建数据",
        },
    )
    for sub in [
        "analysis/requirements.json",
        "analysis/api-inventory.json",
        "testcases/functional-cases.json",
        "testcases/api-cases.json",
        "execution/ui-results.json",
        "execution/api-results.json",
    ]:
        write(p / sub, [])
    (p / "testcase-skill/SKILL.md").write_text(
        "# 项目测试规范\n\n待需求分析后补充业务规则、适用场景、来源及待确认项。主控须主动读取。\n",
        encoding="utf-8",
    )
    from ..knowledge import STARTER_FILES

    (p / "knowledge" / "raw").mkdir(exist_ok=True)
    for name, content in STARTER_FILES.items():
        (p / "knowledge" / name).write_text(content, encoding="utf-8")


def coverage(p):
    cases = [c for c in load_cases(p) if c["lifecycle"] == "active"]
    rows = []
    for r in read(p / "analysis/requirements.json"):
        ids = [c["id"] for c in cases if r["id"] in c["requirement_ids"]]
        rows.append(
            {
                "requirement_id": r["id"],
                "module": r["module"],
                "title": r["title"],
                "case_ids": ids,
                "covered": bool(ids),
            }
        )
    obj = {
        "requirements": len(rows),
        "covered": sum(r["covered"] for r in rows),
        "ratio": sum(r["covered"] for r in rows) / len(rows) if rows else None,
        "rows": rows,
    }
    write(p / "analysis/coverage.json", obj)
    return obj


def resolved(v):
    if isinstance(v, str):
        m = re.fullmatch(r"\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}", v)
        if m:
            if m[1] not in os.environ:
                raise ValueError("缺少凭据环境变量 " + m[1])
            return os.environ[m[1]]
        if "${ENV:" in v:
            raise ValueError("环境变量引用必须是完整字符串")
    if isinstance(v, dict):
        return {k: resolved(x) for k, x in v.items()}
    if isinstance(v, list):
        return [resolved(x) for x in v]
    return v


def pointer(v, ptr):
    if not valid_pointer(ptr):
        raise ValueError("非法 JSON Pointer")
    if ptr == "":
        return v
    for encoded_token in ptr[1:].split("/"):
        token = encoded_token.replace("~1", "/").replace("~0", "~")
        if isinstance(v, list):
            if not re.fullmatch(r"0|[1-9][0-9]*", token):
                raise KeyError(token)
            v = v[int(token)]
        elif isinstance(v, dict):
            v = v[token]
        else:
            raise KeyError(token)
    return v


def request_url(config, case):
    base = config["base_url"]
    b = urlsplit(base)
    if (
        b.scheme not in ["http", "https"]
        or not b.hostname
        or b.username
        or b.password
        or b.path not in ["", "/"]
        or b.query
        or b.fragment
    ):
        raise ValueError("base_url 必须是 HTTP(S) origin")
    origin = f"{b.scheme}://{b.netloc}"
    path = case["path"]
    decoded = path
    for _ in range(3):
        decoded = unquote(decoded)
    if (
        not path.startswith("/")
        or decoded.startswith("//")
        or "\\" in decoded
        or any(x in [".", ".."] for x in decoded.split("/"))
        or urlsplit(path).netloc
        or urlsplit(path).scheme
        or "?" in path
        or "#" in path
    ):
        raise ValueError("拒绝不安全或含 query 的接口路径；query 请用 params")
    return origin + path


def archive_channel(p, kind):
    old = read(p / "execution" / f"{kind}-results.json")
    if not old:
        return
    target = p / "execution/history" / ("ARCHIVE-" + uuid.uuid4().hex)
    target.mkdir(parents=True)
    for r in old:
        for rel in r.get("evidence", []):
            src = safe_file(p, rel)
            if src.is_file():
                dest = target / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dest)
    write(target / f"{kind}-results.json", old)


def case_fingerprint(case):
    return hashlib.sha256(
        json.dumps(case, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def run_api(p):
    from .project_replay import run_api as execute

    return execute(p)


def merged(p):
    stored = {r["case_id"]: r for r in load_results(p)}
    rows = []
    for c in load_cases(p):
        result = stored.get(c["id"], {"status": "Not Run"})
        if result.get("status") in ("Pass", "Fail") and (
            result.get("case_revision") != c["revision"]
            or result.get("case_content_sha256") != case_fingerprint(c)
        ):
            result = {"status": "Not Run", "reason": "旧执行结果与当前用例版本或内容不一致"}
        rows.append(
            dict(
                c,
                actual_assertions=result.get("assertions", []),
                **{k: v for k, v in result.items() if k not in c},
            )
        )
    return rows


def summary(rows):
    return {
        s: sum(c.get("status", "Not Run") == s for c in rows if c["lifecycle"] == "active") for s in STATES
    }


def cell_text(v):
    if v is None:
        return ""
    if isinstance(v, dict):
        s = json.dumps(v, ensure_ascii=False)
    elif isinstance(v, list):
        s = "\n".join(str(x) if isinstance(x, str) else json.dumps(x, ensure_ascii=False) for x in v)
    else:
        s = str(v)
    s = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", s)
    return s[:32000] + "\n[内容过长，请查看权威源 JSON]" if len(s) > 32000 else s


def export(p):
    from .project_exports import export as render

    return render(p)


def report(p):
    from .project_exports import report as render

    return render(p)


def import_openapi(p, f):
    doc = read(f)
    if not ("openapi" in doc or doc.get("swagger") == "2.0"):
        raise ValueError("不是 OpenAPI/Swagger 文档")
    source = p / "input" / ("openapi-" + hashlib.sha256(Path(f).read_bytes()).hexdigest()[:12] + ".json")
    if source.resolve() != Path(f).resolve():
        shutil.copy2(f, source)
    inv = []
    for path, item in doc.get("paths", {}).items():
        for method, op in item.items():
            if method.upper() not in ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]:
                continue
            inv.append(
                {
                    "method": method.upper(),
                    "path": path,
                    "api_source": "openapi",
                    "source_ref": str(source.relative_to(p))
                    + "#/paths/"
                    + path.replace("~", "~0").replace("/", "~1")
                    + "/"
                    + method,
                    "operation": op,
                    "path_parameters": item.get("parameters", []),
                    "document_security": doc.get("security", []),
                    "servers": doc.get("servers", []),
                    "unresolved_refs_possible": True,
                }
            )
    write(p / "analysis/api-inventory.json", inv)
    print(f"导入 {len(inv)} 个接口；引用需分析阶段解析")  # noqa: T201  # Preserve the legacy command output.


def search(p, query):
    for f in sorted((p / "knowledge").rglob("*")):
        if f.is_file() and f.suffix in [".md", ".json", ".csv", ".txt"]:
            for i, line in enumerate(f.read_text(encoding="utf-8").splitlines(), 1):
                if query.casefold() in line.casefold():
                    print(f"{f.relative_to(p)}:{i}: {line}")  # noqa: T201  # Preserve the legacy command output.


def sync_skills(p, *, documents=None, definitions=None):
    """Write the project's own SKILL.md from committed or standalone definitions."""
    if documents is None:
        require_valid(p, check_results=False)
        documents = (read(p / "project.json"), read(p / "qa-config.json"),
                     read(p / "auth.json") if (p / "auth.json").is_file() else {})
    project, config, auth = documents
    pid = str(project["id"])
    name = project.get("name") or pid
    slug = re.sub(r"[^a-z0-9-]+", "-", pid.lower()).strip("-")[:40] or "project"
    cases = [c for c in (load_cases(p) if definitions is None else definitions) if c["lifecycle"] == "active"]
    ui = sum(c["kind"] == "ui" for c in cases)
    login = [auth[k] for k in ("ui_case", "api_case") if auth.get(k)]
    lines = [
        "---",
        f"name: {slug}-cases",
        f"description: 「{name}」的回放用例（{ui} 条页面用例、{len(cases) - ui} 条接口用例）。对这个系统做回归测试、查看或补充它的用例时使用；需要 autoSkill 技能。",
        "---",
        f"# {name}",
        "",
        f"- 被测地址：{config.get('base_url') or '（未设置）'}",
        "- 用例定义：`testcases/functional-cases.json`（页面）、`testcases/api-cases.json`（接口）",
        "- 业务知识：`knowledge/`（业务规则、角色、测试数据；确认过的事实可以写回这里）",
        "- 登录：" + (f"用例 {'、'.join(login)}，回放和录制时自动执行，不需要手动登录" if login else "未定义登录用例"),
        "",
        "## 怎么用",
        "",
        "```",
        f"autoskill context {pid}          # 登录方式、分页用例与知识索引",
        f"autoskill cases {pid} --limit 50 # 按 next_cursor 继续读取；--case <编号> 读取完整定义",
        f"autoskill knowledge list {pid}   # 先看索引，再按需 knowledge read",
        f"autoskill run {pid}              # 回放全部用例；前置用例自动先执行",
        f"autoskill run {pid} --case <编号>",
        f"autoskill record start {pid}     # 录制新场景，结束时 autoskill record stop --title <标题>",
        "```",
        "",
        "## 用例",
        "",
        "| 编号 | 类型 | 标题 | 前置 |",
        "| --- | --- | --- | --- |",
    ]
    for c in cases[:20]:
        depends = "、".join(c.get("extensions", {}).get("depends_on", []))
        title = str(c["title"]).replace("|", "\\|")
        lines.append(f"| {c['id']} | {'页面' if c['kind'] == 'ui' else '接口'} | {title} | {depends} |")
    if len(cases) > 20:
        lines.extend(["", f"这里只预览前 20 条，共 {len(cases)} 条。用 `autoskill cases {pid}` 按返回的 next_cursor 继续读取，或明确加 `--all`。"])
    (p / "SKILL.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    shutil.rmtree(p / "case-skills", ignore_errors=True)  # the older per-kind skills are superseded


def _validate_saved_api_contract(c, jsonschema):
    a = c["assertions"]
    location = c["id"] + ".assertions"
    if "schema" in a:
        try:
            jsonschema.Draft202012Validator.check_schema(a["schema"])
        except jsonschema.SchemaError:
            raise ValueError(location + ".schema: 响应Schema格式错误") from None
        if external_schema_refs(a["schema"]):
            raise ValueError(location + ".schema: 响应Schema禁止未解析的外部引用")
    if "schema" in a and not meaningful_schema(a["schema"]):
        raise ValueError(location + ": 接口用例缺少有效断言；请按原业务预期补充字段、响应内容、响应头或有约束的响应Schema")
    if any(not valid_pointer(ptr) for ptr in a.get("json_equals", {})):
        raise ValueError(location + ".json_equals: 非法 JSON Pointer")


def _saved_case_revision(case, previous, preserve_revisions):
    if previous and previous["kind"] != case["kind"]:
        raise ValueError("已有用例不能更改类型")
    if preserve_revisions:
        return
    case["schema_version"] = VERSION
    if previous:
        left = {k: v for k, v in case.items() if k != "revision"}
        right = {k: v for k, v in previous.items() if k != "revision"}
        case["revision"] = previous["revision"] + (left != right)
    else:
        case["revision"] = 1


def prepare_cases(old, incoming, requirements, *, preserve_revisions=False):
    """Validate a complete case catalog and calculate its revisions without writing."""
    import jsonschema

    if not isinstance(incoming, list) or any(not isinstance(c, dict) for c in incoming):
        raise ValueError("用例输入必须是对象数组")
    schema = read(ROOT / "references/case.schema.json")
    byid = {c["id"]: c for c in old}
    proposed = []
    seen = set()
    requirement_errors = []
    req_ids = _validation_requirement_ids(requirements, requirement_errors)
    if requirement_errors:
        raise ValueError("；".join(requirement_errors))
    for raw in incoming:
        c = copy.deepcopy(raw)
        schema_errors = list(jsonschema.Draft202012Validator(schema).iter_errors(c))
        if schema_errors:
            raise ValueError("用例Schema不符: " + ", ".join(e.json_path for e in schema_errors))
        if c["id"] in seen:
            raise ValueError("重复用例ID")
        if not set(c["requirement_ids"]).issubset(req_ids):
            raise ValueError("用例关联未知需求")
        seen.add(c["id"])
        _saved_case_revision(c, byid.get(c["id"]), preserve_revisions)
        problems = credential_errors(c, c["id"])
        if problems:
            raise ValueError("\n".join(problems))
        if c["kind"] == "api":
            _validate_saved_api_contract(c, jsonschema)
        proposed.append(c)
    for c in old:
        if c["id"] not in seen:
            archived = copy.deepcopy(c)
            if archived["lifecycle"] != "archived":
                archived.update(lifecycle="archived", revision=c["revision"] + 1)
            proposed.append(archived)
    return proposed


def save_cases(p, incoming, *, preserve_revisions=False, requirements=None):
    """Replace a standalone project folder's catalog and retain file snapshots."""
    require_valid(p, check_results=False)
    reqs = read(p / "analysis/requirements.json") if requirements is None else requirements
    proposed = prepare_cases(load_cases(p), incoming, reqs, preserve_revisions=preserve_revisions)
    snapshot = p / "versions" / ("SNAPSHOT-" + uuid.uuid4().hex)
    for rel in ["project.json", "analysis/requirements.json", *[f"testcases/{f}" for f in FILES.values()]]:
        dest = snapshot / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(p / rel, dest)
    if requirements is not None and requirements != read(p / "analysis/requirements.json"):
        write(p / "analysis/requirements.json", requirements)
    for kind, filename in FILES.items():
        write(p / "testcases" / filename, [c for c in proposed if c["kind"] == kind])
    sync_skills(p)
    return proposed


def _dispatch_project_command(ap, a, p):
    if a.command == "init":
        init(p)
    elif a.command == "validate":
        require_valid(p)
        print("校验通过")  # noqa: T201  # Preserve the legacy command output.
    elif a.command == "coverage":
        require_valid(p)
        cov = coverage(p)
        print(json.dumps(cov, ensure_ascii=False))  # noqa: T201  # Preserve the legacy command output.
        return 0 if cov["requirements"] and cov["covered"] == cov["requirements"] else 2
    elif a.command == "run-api":
        results = run_api(p)
        return 2 if any(r["status"] != "Pass" for r in results) else 0
    elif a.command == "export":
        export(p)
    elif a.command == "report":
        report(p)
    elif a.command == "save-cases":
        if not a.extra:
            ap.error("需要完整用例目录 JSON")
        save_cases(p, read(Path(a.extra)))
        print("用例已保存，版本和项目技能已同步")  # noqa: T201  # Preserve the legacy command output.
    elif a.command == "sync-skills":
        sync_skills(p)
        print("UI/API 项目用例 Skill 已生成")  # noqa: T201  # Preserve the legacy command output.
    elif a.command == "search":
        if not a.extra:
            ap.error("需要关键词")
        search(p, a.extra)
    elif a.command == "import-openapi":
        if not a.extra:
            ap.error("需要 OpenAPI JSON 路径")
        import_openapi(p, Path(a.extra))
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument(
        "command",
        choices=[
            "init",
            "doctor",
            "validate",
            "coverage",
            "run-api",
            "export",
            "report",
            "import-openapi",
            "search",
            "save-cases",
            "sync-skills",
        ],
    )
    ap.add_argument("project", nargs="?")
    ap.add_argument("extra", nargs="?")
    a = ap.parse_args()
    if a.command == "doctor":
        print(  # noqa: T201  # Preserve the legacy command output.
            json.dumps(
                {
                    "python": sys.version.split()[0],
                    **{
                        x: importlib.util.find_spec(x) is not None
                        for x in ["httpx", "jsonschema", "openpyxl"]
                    },
                    "agent_browser_cli": shutil.which("agent-browser") is not None,
                },
                ensure_ascii=False,
            )
        )
        return 0
    if not a.project:
        ap.error("需要项目目录")
    p = Path(a.project).resolve()
    return _dispatch_project_command(ap, a, p)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, KeyError, OSError, ImportError, TypeError) as e:
        print("错误: " + str(e), file=sys.stderr)  # noqa: T201  # Preserve the legacy command output.
        sys.exit(1)
