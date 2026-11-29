"""Run the standalone JSON project adapter and retain its original evidence."""
import collections
import json
import uuid

from .store import archive_channel, case_fingerprint, now, pointer, read, request_url, require_valid, resolved, write


def _api_basic_checks(assertions, response):
    """Judge text, headers and timing without persisting response or credential values."""
    checks = [
        {"name": "HTTP 状态码", "passed": response.status_code == assertions["status"]}
    ]
    for name, wanted in assertions.get("header_contains", {}).items():
        checks.append({"name": "响应头包含预期值 " + name,
                       "passed": resolved(wanted).lower() in response.headers.get(name, "").lower()})
    for index, wanted in enumerate(assertions.get("body_contains", []), 1):
        checks.append({"name": f"响应内容包含预期文本 {index}", "passed": resolved(wanted) in response.text})
    if "max_ms" in assertions:
        checks.append({"name": "响应时间不超过预期毫秒数",
                       "passed": response.elapsed.total_seconds() * 1000 <= assertions["max_ms"]})
    return checks


def _api_response_checks(c, response, jsonschema):
    checks = _api_basic_checks(c["assertions"], response)
    a = c["assertions"]
    extras = c.get("extensions", {}).get("extra_assertions", {})
    blocked_reason = None
    if a.get("json_equals") or "schema" in a or extras:
        try:
            body = response.json()
            for ptr, want in a.get("json_equals", {}).items():
                try:
                    got = pointer(body, ptr)
                    passed = json.dumps(got, sort_keys=True, ensure_ascii=False) == json.dumps(
                        resolved(want), sort_keys=True, ensure_ascii=False
                    )
                except (KeyError, IndexError, TypeError, ValueError):
                    passed = False
                checks.append({"name": "JSON 字段断言 " + ptr, "passed": passed})
            if "schema" in a:
                checks.append(
                    {
                        "name": "JSON Schema",
                        "passed": not list(
                            jsonschema.Draft202012Validator(a["schema"]).iter_errors(body)
                        ),
                    }
                )
            if extras:
                paths = (
                    {item.get("path") for item in body.get("tree", []) if isinstance(item, dict)}
                    if isinstance(body, dict)
                    else set()
                )
                for wanted in extras.get("required_paths", []):
                    if (
                        wanted not in paths
                        and isinstance(body, dict)
                        and body.get("truncated") is True
                    ):
                        blocked_reason = "目录响应截断，不能确认完整路径"
                    checks.append({"name": "目录包含 " + wanted, "passed": wanted in paths})
                if extras.get("no_nested_paths"):
                    checks.append(
                        {
                            "name": "非递归目录没有嵌套路径",
                            "passed": not any("/" in x for x in paths if isinstance(x, str)),
                        }
                    )
        except ValueError:
            checks.append({"name": "响应是有效 JSON", "passed": False})
    return checks, blocked_reason


def run_api(p):
    import httpx
    import jsonschema

    from .. import paths

    paths.configure_http_environment()

    require_valid(p, check_results=False)
    cfg = read(p / "qa-config.json")
    run = "RUN-" + uuid.uuid4().hex
    archive_channel(p, "api")
    results = []
    write(p / "execution/api-results.json", [])
    # Each case is independently gated. Never follow redirects or retry writes.
    with httpx.Client(
        timeout=float(cfg.get("timeout_seconds", 20)), follow_redirects=False, trust_env=True
    ) as client:
        for c in read(p / "testcases/api-cases.json"):
            if c["lifecycle"] != "active":
                continue
            r = {
                "case_id": c["id"],
                "case_revision": c["revision"],
                "case_content_sha256": case_fingerprint(c),
                "run_id": run,
                "started_at": now(),
                "status": "Blocked",
                "actual": "",
                "assertions": [],
                "evidence": [],
                "reason": "",
            }
            try:
                if cfg.get("mode") not in ["review", "auto"] or cfg.get("execution_authorized") is not True:
                    raise ValueError("未获得执行授权")
                if c["api_source"] == "inferred":
                    raise ValueError("推导接口尚未确认")
                risk = c["risk"]
                if c["method"] not in ["GET", "HEAD", "OPTIONS"] and risk == "read":
                    risk = "write"
                if risk != "read" and risk not in cfg.get("approvals", []):
                    raise ValueError("缺少专门风险授权: " + risk)
                url = request_url(cfg, c)
                kwargs = {k: resolved(c[k]) for k in ["headers", "params", "json"] if k in c}
                try:
                    response = client.request(c["method"], url, **kwargs)
                except httpx.HTTPError as e:
                    raise ValueError("网络执行受阻: " + type(e).__name__) from None
                checks, blocked_reason = _api_response_checks(c, response, jsonschema)
                if blocked_reason:
                    raise ValueError(blocked_reason)
                r.update(
                    status="Pass" if all(x["passed"] for x in checks) else "Fail",
                    actual=f"HTTP {response.status_code}; {response.elapsed.total_seconds():.3f}s; 响应正文未持久化",
                    assertions=checks,
                    reason="" if all(x["passed"] for x in checks) else "实际响应不符合预期断言",
                )
                # Randomized filenames avoid untrusted IDs being used as filesystem paths.
                rel = f"execution/logs/{run}-{uuid.uuid4().hex[:12]}.json"
                evidence = {
                    "case_id": c["id"],
                    "case_revision": c["revision"],
                    "case_content_sha256": case_fingerprint(c),
                    "run_id": run,
                    "http_status": response.status_code,
                    "elapsed_seconds": response.elapsed.total_seconds(),
                    "assertions": checks,
                    "timestamp": now(),
                }
                write(p / rel, evidence)
                r["evidence"] = [rel]
            except ValueError as e:
                r.update(status="Blocked", actual="", reason=str(e), assertions=[], evidence=[])
            except Exception as e:  # noqa: BLE001  # Record unexpected executor failures without losing run results.
                r.update(
                    status="Blocked",
                    actual="",
                    reason="执行器错误: " + type(e).__name__,
                    assertions=[],
                    evidence=[],
                )
            results.append(r)
            write(p / "execution/api-results.json", results)
    write(p / "execution/api-results.json", results)
    require_valid(p)
    print(json.dumps(dict(collections.Counter(r["status"] for r in results)), ensure_ascii=False))  # noqa: T201  # Preserve the legacy command output.
    return results
