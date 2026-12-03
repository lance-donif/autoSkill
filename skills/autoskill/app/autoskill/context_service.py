"""Bounded project, case and knowledge reads independent of presentation adapters."""
from __future__ import annotations

import codecs
import hashlib
from pathlib import Path
from urllib.parse import urlsplit

from . import knowledge as knowledge_files
from . import paging, projects, secrets, sessions
from .locking import project_lock
from .replay import ir

_KNOWLEDGE_PRIORITY = ("flows.md", "routes.md", "quirks.md", "glossary.md")
_KNOWLEDGE_RANK = {name: index for index, name in enumerate(_KNOWLEDGE_PRIORITY)}
_LEGACY_INDEX_STARTER = "# 知识库\n\n- [名词词典](glossary.md)\n- [页面路径](routes.md)\n- [系统坑点](quirks.md)"
_CONTEXT_PREVIEW_CHARS = 1500


def _case_summary(item: dict) -> dict:
    return {**{key: item.get(key) for key in ("id", "kind", "title", "module", "revision", "requirement_ids", "lifecycle")},
            "depends_on": projects.depends_on(item), "replayable": ir.is_replayable(item),
            "content_revision": paging.revision(item)}


def cases(project_id: str, *, limit: int = 50, cursor: str | None = None, all_items: bool = False,
          kind: str | None = None, module: str | None = None, requirement: str | None = None, query: str = "") -> dict:
    with project_lock(project_id):
        pool = projects.cases(project_id)
    return _case_page(project_id, pool, limit=limit, cursor=cursor, all_items=all_items,
                      kind=kind, module=module, requirement=requirement, query=query)


def _case_page(project_id: str, pool: list[dict], *, limit: int = 50, cursor: str | None = None, all_items: bool = False,
               kind: str | None = None, module: str | None = None, requirement: str | None = None, query: str = "") -> dict:
    selected = [item for item in pool if (not kind or item["kind"] == kind) and (module is None or item["module"] == module)
                and (not requirement or requirement in item.get("requirement_ids", []))
                and (not query or query.casefold() in (item["id"] + " " + item["title"]).casefold())]
    selected.sort(key=lambda item: item["id"])
    filters = {"project": project_id, "kind": kind, "module": module, "requirement": requirement, "query": query}
    rows, page = paging.select(selected, content_revision=paging.revision(selected), query=filters,
                               cursor=cursor, limit=limit, all_items=all_items)
    return {"cases": [_case_summary(item) for item in rows], "page": page}


def case(project_id: str, case_id: str) -> dict:
    with project_lock(project_id):
        item = projects.case(project_id, case_id)
    return {"case": item, "content_revision": paging.revision(item)}


def _is_starter_or_stub(name: str, text: str) -> bool:
    """Return True for unmodified starter templates or empty heading-only stubs."""
    normalized = text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not normalized:
        return True
    if "待补充；未提供不代表不存在" in normalized and len(normalized) < 120:
        return True
    starter = knowledge_files.STARTER_FILES.get(name)
    if starter is not None and normalized == starter.strip():
        return True
    if name == "index.md" and normalized == _LEGACY_INDEX_STARTER:
        return True
    lines = [line.strip() for line in normalized.splitlines() if line.strip()]
    return len(lines) == 1 and lines[0].startswith("#")


def _knowledge_index(project_id: str) -> list[dict]:
    found = []
    for name, file in knowledge_files.files(project_id):
        size = file.stat().st_size
        with file.open("rb") as stream:
            content_hash = hashlib.file_digest(stream, "sha256").hexdigest()
        readable = file.suffix.lower() in (".md", ".txt", ".json", ".csv")
        if readable and size < 1024:
            text = file.read_text(encoding="utf-8-sig", errors="replace")
            if _is_starter_or_stub(name, text):
                continue
        found.append({"file": "knowledge/" + name, "bytes": size,
                      "content_revision": content_hash, "text": readable, "content_loaded": False})
    found.sort(key=lambda row: (_KNOWLEDGE_RANK.get(row["file"].removeprefix("knowledge/"), len(_KNOWLEDGE_PRIORITY)), row["file"]))
    return found


def knowledge(project_id: str, *, limit: int = 50, cursor: str | None = None, all_items: bool = False,
              query: str = "", preview_chars: int = 0) -> dict:
    pool = [row for row in _knowledge_index(project_id) if query.casefold() in row["file"].casefold()]
    rows, page = paging.select(pool, content_revision=paging.revision(pool), query={"project": project_id, "query": query},
                               limit=limit, cursor=cursor, all_items=all_items)
    if preview_chars:
        for row in rows:
            if row["text"]:
                read = read_knowledge(project_id, row["file"], length=preview_chars, content_revision=row["content_revision"])
                row.update(content=read["content"], truncated=read["has_more"], content_loaded=True)
    return {"knowledge": rows, "page": page}


def read_knowledge(project_id: str, file: str, *, offset: int = 0, length: int = 12000,
                   content_revision: str | None = None, all_items: bool = False) -> dict:
    if type(offset) is not int or offset < 0 or type(length) is not int or length < 1:
        raise paging.PageError("正文偏移需非负，读取长度需要是正整数")
    relative = file.removeprefix("knowledge/")
    path = knowledge_files.file_path(project_id, relative)
    if not path.is_file():
        raise ValueError("知识文件不存在；请先用 knowledge list 查看文件路径")
    chunks, total, digest = [], 0, hashlib.sha256()
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    with path.open("rb") as stream:
        while True:
            data = stream.read(65536)
            digest.update(data)
            chunk = decoder.decode(data, final=not data)
            start = max(0, offset - total)
            end = len(chunk) if all_items else min(len(chunk), offset + length - total)
            if end > start:
                chunks.append(chunk[start:end])
            total += len(chunk)
            if not data:
                break
    current_revision = digest.hexdigest()
    if content_revision and current_revision != content_revision:
        raise paging.PageError("知识文件内容已变化；请从开头重新读取", "cursor_expired")
    content = "".join(chunks)
    next_offset = offset + len(content)
    more = next_offset < total
    return {"file": "knowledge/" + Path(relative).as_posix(), "content": content, "offset": offset,
            "next_offset": next_offset if more else None, "total_length": total, "has_more": more,
            "content_revision": current_revision}


def context(project_id: str, *, limit: int = 50, cursor: str | None = None, knowledge_limit: int = 5,
            knowledge_cursor: str | None = None, all_items: bool = False) -> dict:
    with project_lock(project_id):
        meta, config, auth = projects.meta(project_id), projects.config(project_id), projects.auth(project_id)
        pool = projects.cases(project_id)
    login = next((item for item in pool if item["id"] == auth.get("ui_case")), None)
    wanted = set().union(*(secrets.references(item) for item in pool))
    missing = [name for name in sorted(wanted) if secrets.get_secret(name) is None]
    saved = sessions.summary(project_id)
    case_page = _case_page(project_id, pool, limit=limit, cursor=cursor, all_items=all_items)
    knowledge_page = knowledge(project_id, limit=knowledge_limit, cursor=knowledge_cursor,
                               all_items=all_items, preview_chars=_CONTEXT_PREVIEW_CHARS)
    steps = (["先补齐凭据：" + "；".join(f"autoskill secret set {name}" for name in missing)] if missing else [])
    steps.append(f"回放已有用例：autoskill run {project_id}；用 cases 和 knowledge 分页读取详细资料")
    if not login:
        steps.insert(0, "尚未定义登录用例；需要登录时先 record start --as-login，使用 check 验证后保存")
    return {"project": {"id": project_id, "name": meta.get("name") or project_id, "category": meta.get("category", ""),
                        "base_url": config.get("base_url", ""), "start_url": meta.get("start_url") or config.get("base_url", ""),
                        "allowed_origins": config.get("allowed_origins", [])},
            "login": {"ui_case": auth.get("ui_case"), "api_case": auth.get("api_case"), "title": login["title"] if login else None,
                      "saved_session": saved["saved"], "saved_at": saved["saved_at"],
                      "note": "优先复用已有登录；人工认证后保留原会话继续" if login else "尚未定义登录方式"},
            "missing_secrets": missing, "cases": case_page["cases"], "knowledge": knowledge_page["knowledge"],
            "next_steps": steps,
            "page": {"cases": case_page["page"], "knowledge": knowledge_page["page"]}}


def _url_origin_and_site(value: str) -> tuple[str, str]:
    """Extract normalized origin (scheme://netloc) and site (netloc without www.) from a URL."""
    raw = (value or "").strip()
    if not raw or any(character.isspace() for character in raw):
        return "", ""
    if raw.startswith(("http://", "https://")):
        parts = urlsplit(raw)
        if not parts.netloc:
            return "", ""
        netloc = parts.netloc.lower()
        return f"{parts.scheme.lower()}://{netloc}", netloc.removeprefix("www.")
    if "://" not in raw and ("." in raw or ":" in raw or "/" in raw):
        parts = urlsplit("https://" + raw)
        if parts.netloc:
            return "", parts.netloc.lower().removeprefix("www.")
    return "", ""


def _project_urls(project: dict) -> list[str]:
    """Collect base_url, start_url and environment base_urls registered on one project."""
    urls = [str(project.get("base_url") or ""), str(project.get("start_url") or "")]
    urls.extend(str(env["base_url"]) for env in project.get("environments") or [] if isinstance(env, dict) and env.get("base_url"))
    return [item for item in urls if item.strip()]


def _match_project(query: str, all_projects: list[dict]) -> tuple[str | None, str | None]:
    """Match a project id, URL or case-insensitive name against registered projects."""
    active = [project for project in all_projects if not project.get("broken")]
    if not query:
        return None, None
    for project in active:
        if project.get("id") == query:
            return project["id"], "id"
    query_origin, query_site = _url_origin_and_site(query)
    if query_origin or query_site:
        if query_origin:
            for project in active:
                origins = {_url_origin_and_site(url)[0] for url in _project_urls(project)} - {""}
                if query_origin in origins:
                    return project["id"], "url"
        if query_site:
            for project in active:
                sites = {_url_origin_and_site(url)[1] for url in _project_urls(project)} - {""}
                if query_site in sites:
                    return project["id"], "url"
    folded = query.casefold()
    for project in active:
        if str(project.get("name") or "").strip().casefold() == folded:
            return project["id"], "name"
    return None, None


def resolve_context(project_or_url: str, *, limit: int = 50, cursor: str | None = None,
                    knowledge_limit: int = 10, knowledge_cursor: str | None = None,
                    all_items: bool = False) -> dict:
    """Resolve a project id, URL or name and return its bounded context in one call."""
    query = (project_or_url or "").strip()
    all_projects = projects.list_all()
    matched_id, matched_by = _match_project(query, all_projects)
    if matched_id is not None:
        return {
            **context(matched_id, limit=limit, cursor=cursor, knowledge_limit=knowledge_limit,
                      knowledge_cursor=knowledge_cursor, all_items=all_items),
            "matched": True,
            "matched_by": matched_by,
        }
    query_origin, query_site = _url_origin_and_site(query)
    if not (query_origin or query_site):
        raise ValueError(f"项目 {project_or_url} 不存在")
    return {
        "matched": False,
        "query": project_or_url,
        "projects": [
            {
                "id": project["id"],
                "name": project.get("name", project["id"]),
                "base_url": project.get("base_url", ""),
                "start_url": project.get("start_url", ""),
            }
            for project in all_projects
            if not project.get("broken")
        ],
        "next_steps": ["未匹配到已有项目；用 autoskill project create --name <名称> --url <地址> 创建后继续"],
    }
