"""Keep the HAR and CDP sources used to compile recorded cases."""
from __future__ import annotations

import copy
import json
import re
import uuid
from collections import defaultdict, deque
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

from .. import db, domain
from ..locking import project_lock
from . import traffic

CAPTURE_ID = re.compile(r"^capture-[a-f0-9]{32}$")


def _json(text: str):
    try:
        return json.loads(text)
    except (json.JSONDecodeError, TypeError):
        return None


def _normal_request(entry: dict, number: int) -> dict:
    request, response = copy.deepcopy(entry["request"]), copy.deepcopy(entry.get("response", {}))
    post = request.get("postData") or {}
    content = response.get("content") or {}
    mime = content.get("mimeType", "").lower()
    protocol = traffic.protocol(entry)
    websocket = protocol == "websocket"
    body = _json(post.get("text", ""))
    response_json = _json(content.get("text", "")) if "json" in mime and not content.get("encoding") else None
    return {"number": number, "request": request, "response": response, "body_json": body, "response_json": response_json,
            "resource_type": entry.get("_resourceType", ""), "started_at": entry.get("startedDateTime"),
            "protocol": protocol, "transport_status": response.get("status"),
            "capture_source": entry.get("_capture_source", "har"), "request_headers_source": entry.get("_request_headers_source", entry.get("_capture_source", "har")),
            "response_body_source": entry.get("_body_source", entry.get("_capture_source", "har")), "body_complete": entry.get("_body_complete"),
            "request_body_complete": entry.get("_request_body_complete"), "request_body_note": entry.get("_request_body_note", ""),
            "capture_errors": copy.deepcopy(entry.get("_capture_errors", [])),
            **({"websocket": copy.deepcopy(entry.get("_websocket") or {"frames": entry.get("_webSocketMessages", [])})} if websocket else {}),
            "cdp": copy.deepcopy(entry.get("_cdp")), "source_links": copy.deepcopy(entry.get("_source_links", [])),
            "business_status": "Unverified"}


def _capture(project_id: str, requests: list[dict], source: bytes, source_name: str, details: dict,
             *, attachments: dict[str, bytes] | None = None, primary: str | None = None, capture_scope: dict | None = None) -> dict:
    capture_id = "capture-" + uuid.uuid4().hex
    prefix = f"recordings/{capture_id}"
    blobs = {source_name: source, **(attachments or {})}
    sources = [{"path": f"{prefix}/{name}", "sha256": domain.content_hash(data), "size": len(data)} for name, data in blobs.items()]
    primary_source = next(ref for ref in sources if ref["path"] == f"{prefix}/{primary or source_name}")
    value = {"schema": 1, "id": capture_id, "project_id": project_id, "created_at": db.now(), "requests": requests,
             "source": primary_source, "sources": sources,
             "origin": details, "business_status": "Unverified",
             **({"capture_scope": capture_scope} if capture_scope else {})}
    with project_lock(project_id):
        current = domain.manifest(project_id)
        expected = current["head"]
        changes = {f"{prefix}/{name}": data for name, data in blobs.items()}
        changes[f"{prefix}/capture.json"] = value
        committed = domain.commit(project_id, changes, expected,
                                  reason="保存业务通信请求与响应来源证据")
    return {"id": capture_id, "head": committed["head"], "path": f"{prefix}/capture.json", "requests": len(requests),
            "source_sha256": value["source"]["sha256"],
            **({"capture_scope": capture_scope} if capture_scope else {})}


def _request_key(entry: dict) -> tuple[str, str, str]:
    request = entry.get("request", {})
    body = request.get("postData", {}).get("text", "")
    try:
        normalized = domain.canonical_bytes(json.loads(body))
    except (json.JSONDecodeError, TypeError):
        normalized = str(body).encode("utf-8")
    url = urlsplit(request.get("url", ""))._replace(fragment="").geturl()
    return request.get("method", "").upper(), url, domain.content_hash(normalized)


def _body_known(entry: dict) -> bool:
    post = entry.get("request", {}).get("postData") or {}
    if "text" not in post:
        return False
    return "multipart/form-data" not in str(post.get("mimeType", "")).lower()


def _combined_entries(har: dict, evidence: dict) -> list[dict]:
    """Join deterministic request occurrences while keeping each original source immutable."""
    cdp = []
    by_key = defaultdict(deque)
    by_address = defaultdict(list)
    for index, raw in enumerate(evidence.get("entries", [])):
        entry = copy.deepcopy(raw)
        entry["_source_links"] = [{"source": "source.cdp.json", "entry": index}]
        cdp.append(entry)
        by_key[_request_key(entry)].append(entry)
        by_address[_request_key(entry)[:2]].append(entry)
    result, used = [], set()
    for index, entry in enumerate(har.get("log", {}).get("entries", [])):
        identity = _request_key(entry)
        candidates = by_key[identity]
        while candidates and id(candidates[0]) in used:
            candidates.popleft()
        selected = candidates.popleft() if candidates else next((candidate for candidate in by_address[identity[:2]] if id(candidate) not in used and
                                                                 (not _body_known(entry) or not _body_known(candidate))), None)
        if selected is not None:
            used.add(id(selected))
            selected["_source_links"].append({"source": "source.har", "entry": index})
            if "postData" not in selected["request"] and "postData" in entry["request"]:
                selected["request"]["postData"] = copy.deepcopy(entry["request"]["postData"])
                selected["_request_body_source"] = "har"
            content = selected.get("response", {}).get("content", {})
            original = entry.get("response", {}).get("content", {})
            if not content.get("text") and original.get("text"):
                selected.setdefault("response", {})["content"] = copy.deepcopy(original)
                selected["_body_source"] = "har"
                selected["_body_complete"] = None
        else:
            selected = copy.deepcopy(entry)
            selected["_source_links"] = [{"source": "source.har", "entry": index}]
        result.append(selected)
    result.extend(entry for entry in cdp if id(entry) not in used)
    return _ordered_entries(result)


def compiler_source(har: dict, evidence: dict | None = None) -> dict:
    """Build a derived compiler input, including document authentication, without rewriting either raw source."""
    log = copy.deepcopy(har.get("log", {}))
    log["entries"] = _combined_entries(har, evidence or {})
    return {"log": log}


def _ordered_entries(entries: list[dict]) -> list[dict]:
    try:
        stamps = [datetime.fromisoformat(entry["startedDateTime"]) for entry in entries]
    except (KeyError, ValueError, TypeError):
        return entries
    if any(stamp.tzinfo is None for stamp in stamps):
        return entries
    return [entry for _, entry in sorted(zip(stamps, entries, strict=True), key=lambda pair: pair[0])]


def _network_sources(evidence: dict) -> dict[str, bytes]:
    if not evidence.get("source") and not evidence.get("entries") and not evidence.get("events_path"):
        return {}
    sources = {"source.cdp.json": domain.canonical_bytes(evidence)}
    if evidence.get("events_path"):
        keys, replies = traffic.event_keys(evidence.get("entries", []))
        with Path(evidence["events_path"]).open(encoding="utf-8") as events:
            sources["source.cdp.jsonl"] = "".join(line for line in events if traffic.selected_event(json.loads(line), keys, replies)).encode("utf-8")
    return sources


def capture(project_id: str, rec: dict, har: dict, *, source_har: bytes | None = None) -> dict:
    """Archive business projections and original received sources before temporary files are removed."""
    original_har = source_har if source_har is not None else domain.canonical_bytes(har)
    observed = rec.get("network_evidence") or {}
    original_entries = observed.get("original_entries", observed.get("entries", []))
    har = traffic.filtered_har(har)
    evidence = traffic.filtered_cdp({key: value for key, value in observed.items() if key not in ("original_entries", "original_events_path")})
    scope = {"policy": traffic.POLICY, "complete_network_log": False,
             "sources": {"har": har["log"]["_autoskill_capture_scope"], "cdp": evidence["capture_scope"]},
             "original_sources_preserved": True, "original_sources_scope": "录制器实际提供的 HAR/CDP，不承诺覆盖浏览器全部网络"}
    entries = _combined_entries(har, evidence)
    if (not entries and not original_entries and not har["log"]["_autoskill_capture_scope"]["observed_entries"]
            and not observed.get("original_events_path")):
        return {"requests": 0, "capture_scope": scope}
    requests = [_normal_request(entry, number) for number, entry in enumerate(entries, 1)]
    details = {"kind": "recording", "session_id": rec.get("session_id"), "started_at": rec.get("started_at"), "start_url": rec.get("start_url"),
               "steps": copy.deepcopy(rec.get("steps", [])),
               "network_capture": {key: evidence.get(key) for key in ("source", "available", "error")}}
    attachments = _network_sources(evidence)
    attachments["source.original.har"] = original_har
    if observed.get("source") or original_entries:
        original_cdp = {key: value for key, value in observed.items() if key not in ("entries", "events_path", "original_entries", "original_events_path")}
        attachments["source.original.cdp.json"] = domain.canonical_bytes({**original_cdp, "entries": original_entries})
    original_events = observed.get("original_events_path") or observed.get("events_path")
    if original_events and Path(original_events).is_file():
        attachments["source.original.cdp.jsonl"] = Path(original_events).read_bytes()
    primary = "source.cdp.json" if any(entry.get("_capture_source") == "cdp_network" for entry in entries) else None
    return _capture(project_id, requests, domain.canonical_bytes(har), "source.har", details, attachments=attachments, primary=primary, capture_scope=scope)


def get(project_id: str, capture_id: str, head: str | None = None) -> dict:
    if not CAPTURE_ID.fullmatch(capture_id or ""):
        raise ValueError("网络证据标识无效")
    return domain.read_document(project_id, f"recordings/{capture_id}/capture.json", head)
