"""The case sheet: test cases designed from a requirement document, kept as an Excel file in a swappable skill.

The default session uses `autoskill-cases` next to the autoskill skill; named sessions have separate
default folders. AUTOSKILL_CASE_SKILL selects an explicit folder. Replace that folder (or just the
Excel file in it) with another of the same name and the same commands execute those cases instead.
Columns are found by their header text, so a hand-made sheet works as long as it has 用例编号 and 用例标题.
"""
from __future__ import annotations

import contextlib
import hashlib
import json
import re
import shutil
import time
import uuid
from contextvars import ContextVar
from functools import wraps
from pathlib import Path

from . import execution_inputs, paths, projects, runtime_log, task_report_data
from .locking import file_lock, project_lock

COLUMNS = [("id", "用例编号", 12), ("module", "子项目", 14), ("title", "用例标题", 32), ("type", "操作类型", 10),
           ("priority", "优先级", 8), ("preconditions", "前置条件", 24), ("steps", "操作步骤", 50), ("expected", "预期结果", 40),
           ("status", "执行结果", 10), ("note", "备注", 40), ("replay", "回放用例", 22)]
FUNCTIONAL_FIELDS = ("description", "author", "remarks", "source", "requirement_ids", "business_path", "prefix", "needs_reverify", "reverify_reason")
ALIASES = {"编号": "id", "用例ID": "id", "模块": "module", "标题": "title", "用例名称": "title", "类型": "type", "步骤": "steps",
           "测试步骤": "steps", "期望结果": "expected", "结果": "status", "是否通过": "status"}
PRIORITY_ALIASES = {
    "p0": "P0", "高": "P0", "高优": "P0", "高风险": "P0", "high": "P0", "critical": "P0",
    "p1": "P1", "中": "P1", "中优": "P1", "中风险": "P1", "medium": "P1", "normal": "P1",
    "p2": "P2", "低": "P2", "低优": "P2", "低风险": "P2", "low": "P2",
}
STATUS = task_report_data.STATUS


def normalize_priority(value: str | None) -> str:
    """Normalize business risk priority labels to P0/P1/P2 with P1 as the default."""
    if value is None:
        return "P1"
    cleaned = str(value).strip()
    if not cleaned:
        return "P1"
    return PRIORITY_ALIASES.get(cleaned.lower(), cleaned)
FILL = {"通过": "E2F0D9", "失败": "FCE4D6"}
_selected_folder: ContextVar[Path | None] = ContextVar("autoskill_plan_folder", default=None)
SKILL_TEXT = """---
name: autoskill-cases
description: autoSkill 内部读取的测试用例表（Excel），由同一技能执行和汇报；用户无需另行调用。整个文件夹可以替换成同名的另一份用例。
---
# 测试用例表

用例在本目录的内部编辑表（{file}），共 {count} 条{project}。该 11 列表供命令读写，不作为用户交付 Excel。
按上传 test-cases 规范生成的正式 14 列设计文档在 {delivery}；向用户提供正式文件，设计阶段执行结论为未执行。

执行本目录的用例表时，把当前任务进程的 `AUTOSKILL_CASE_SKILL` 设置为本 `SKILL.md` 所在目录，确保读取的是这一份表。
正在使用命名会话时，下面每条命令都继续使用相同的 `--session` 标识；不要切换到另一个任务的录制。以下示例省略了该全局前缀。

1. `autoskill plan show` 读出全部用例及初版报告编号。首份正式表按该回执的 SHA-256 核对，先交付独立的初版 Excel，再执行各行。
2. 按用例逐条执行：`autoskill record start <项目>` → 按「操作步骤」操作页面 → 用 `autoskill check` 写上「预期结果」→
   `autoskill record stop --title <用例标题> --subproject <子项目> --plan <用例编号>`。
3. 普通 `record stop --plan` 会安排候选验证；用 `autoskill run-status <运行ID>` 等待实际结果。正式14列 Excel 与内部结果同步回填，失败不因未入库而消失。
4. 无法自动执行的用例：`autoskill plan mark <用例编号> 未执行 --note <原因>`。
"""


@contextlib.contextmanager
def use_folder(folder: str | Path):
    """Select one explicit sheet for an adapter without changing shared environment variables."""
    token = _selected_folder.set(Path(folder))
    try:
        yield
    finally:
        _selected_folder.reset(token)


def _sheet_projects(project_id: str | None) -> list[str]:
    identities = {project_id, _managed_project(_folder())}
    binding = _folder() / "execution-bindings.json"
    if binding.is_file():
        identities.add(json.loads(binding.read_bytes()).get("project_id"))
    if _file().is_file():
        book, sheet, columns = _open()
        try:
            if "信息" in book:
                identities.add(str(book["信息"].cell(1, 2).value or ""))
            identities.update(row.get("replay", "").partition("/")[0] for _, row in _rows(sheet, columns))
        finally:
            book.close()
    return sorted(identity for identity in identities if isinstance(identity, str) and projects.ID.fullmatch(identity))


@contextlib.contextmanager
def _sheet_lock(project_id: str | None = None):
    """Acquire project locks before the shared sheet lock on every reader and writer path."""
    try:
        while True:
            identities = _sheet_projects(project_id)
            with contextlib.ExitStack() as locks:
                for identity in identities:
                    locks.enter_context(project_lock(identity))
                locks.enter_context(file_lock(_folder() / ".autoskill-plan.lock"))
                if set(_sheet_projects(project_id)) - set(identities):
                    continue
                yield
                return
    except PermissionError:
        raise ValueError(f"用例表正被其他程序打开（例如 Excel），关闭后重试：{_file()}") from None


def _managed_project(folder: Path) -> str | None:
    """Project exports share the lock of managed sheets while legacy sheets keep their own scope."""
    try:
        relative = folder.resolve().relative_to(paths.projects_dir().resolve())
    except ValueError:
        return None
    parts = relative.parts
    return parts[0] if len(parts) == 4 and parts[1:3] == ("testcases", "design-plans") and projects.ID.fullmatch(parts[0]) else None


def _sheet_locked(operation):
    """Keep the shared project-then-sheet order for operations on an existing sheet."""
    @wraps(operation)
    def locked(*args, **kwargs):
        with _sheet_lock():
            return operation(*args, **kwargs)
    return locked


def _folder() -> Path:
    return _selected_folder.get() or paths.case_skill()


def _file() -> Path:
    folder = _folder()
    found = sorted(f for f in folder.glob("*.xlsx") if not f.name.startswith("~$")) if folder.is_dir() else []
    return found[0] if found else folder / "cases.xlsx"


def _missing_sheet() -> ValueError:
    return ValueError(f"还没有用例表；先用 autoskill plan write <项目> --file <用例.json> 生成，或把用例 Excel 放到 {_folder()}")


def _open():
    """(workbook, sheet, {field: column number}); missing result columns are added so any sheet can take verdicts."""
    from openpyxl import load_workbook

    file = _file()
    if not file.is_file():
        raise _missing_sheet()
    book = load_workbook(file)
    sheet = book.worksheets[0]
    labels = {label: key for key, label, _ in COLUMNS}
    columns = {}
    for cell in sheet[1]:
        key = labels.get(str(cell.value or "").strip()) or ALIASES.get(str(cell.value or "").strip())
        if key:
            columns.setdefault(key, cell.column)
    if "id" not in columns or "title" not in columns:
        raise ValueError(f"用例表 {file} 的第一行需要有「用例编号」和「用例标题」两列")
    for key, label, _ in COLUMNS:
        if key in ("status", "note", "replay") and key not in columns:
            columns[key] = sheet.max_column + 1
            sheet.cell(1, columns[key], label)
    return book, sheet, columns


def _save(book) -> str:
    file = _file()
    temporary = None
    try:
        candidate = file.with_name(f".autoskill-plan-{uuid.uuid4().hex}.tmp")
        candidate.touch(exist_ok=False)
        temporary = candidate
        if file.is_file():
            shutil.copymode(file, temporary)
        book.save(temporary)
        temporary.replace(file)
    except PermissionError:
        raise ValueError(f"用例表正被其他程序打开（例如 Excel），关闭后重试：{file}") from None
    finally:
        if temporary is not None:
            with contextlib.suppress(OSError):
                temporary.unlink(missing_ok=True)
    return str(file)


def _rows(sheet, columns):
    for number in range(2, sheet.max_row + 1):
        if sheet.cell(number, columns["id"]).value:
            row = {key: str(sheet.cell(number, column).value or "") for key, column in columns.items()}
            status = row.get("status", "")
            if status not in STATUS.values():
                row["status"] = STATUS.get(status, "失败" if status in ("Unverified", "未验证", "业务未验证") and row.get("replay") else "未执行")
            yield number, row


def _summary(sheet, columns) -> dict:
    counts = dict.fromkeys(STATUS.values(), 0)
    for _, row in _rows(sheet, columns):
        counts[row["status"] if row["status"] in counts else "未执行"] += 1
    return counts


def _set_status(sheet, columns, number: int, status: str, note: str | None = None) -> None:
    from openpyxl.styles import PatternFill

    cell = sheet.cell(number, columns["status"], status)
    cell.data_type = "s"
    cell.fill = PatternFill("solid", fgColor=FILL[status]) if status in FILL else PatternFill()
    if note is not None:
        sheet.cell(number, columns["note"], note).data_type = "s"


def _delivery(project_id: str, info: dict, items: list[dict], folder: Path, source_doc_hash: str | None = None,
              requirement: str | None = None) -> dict:
    """Freeze the initial complete design before any candidate execution is bound."""
    from . import plan_execution

    identity = execution_inputs.content_hash(items)
    destination = folder / "exports" / ("functional-design-" + identity[:16] + "-" + uuid.uuid4().hex[:8] + ".xlsx")
    return plan_execution.initialize(project_id, info, items, destination, source_doc_hash=source_doc_hash,
                                     requirement=requirement)


def _source_hash(row: dict) -> str:
    return execution_inputs.content_hash({key: str(row.get(key, "") or "") for key, _, _ in COLUMNS[:8]})


def _source_rows(rows: list[dict]) -> dict:
    source_file = _folder() / "functional-design.json"
    if not source_file.is_file():
        return {}
    source = json.loads(source_file.read_bytes())
    metadata = _folder() / "design.json"
    revision = execution_inputs.content_hash(json.loads(metadata.read_bytes())) if metadata.is_file() else None
    if source.get("online_revision") != revision:
        return {}
    return {row["id"]: source["rows"][row["id"]]["document"] for row in rows
            if source.get("rows", {}).get(row["id"], {}).get("row_hash") == _source_hash(row)}


def source_metadata() -> dict:
    """Return only source fields still bound to the operational workbook's exact business rows."""
    if not (_folder() / "functional-design.json").is_file() or not _file().is_file():
        return {}
    book, sheet, columns = _open()
    try:
        return _source_rows([row for _, row in _rows(sheet, columns)])
    finally:
        book.close()


def write(project_id: str, file: str, *, delivery: bool = True, source_doc: str | None = None,
          requirement: str | None = None) -> dict:
    with _sheet_lock(project_id):
        return _write(project_id, file, delivery=delivery, source_doc=source_doc, requirement=requirement)


def _design_text(item: dict) -> dict:
    value = dict(item)
    for field in ("steps", "expected"):
        lines = value.get(field)
        if isinstance(lines, list):
            if not all(isinstance(line, str) for line in lines):
                raise ValueError(f"设计字段 {field} 需要文字或文字数组")
            if field == "steps":
                lines = [line if re.match(r"^\d+\.\s", line) else f"{number}. {line}" for number, line in enumerate(lines, 1)]
            value[field] = "\n".join(lines)
    return value


def validate_case_count(items, expected: int) -> None:
    if expected < 1:
        raise ValueError("--expected-cases 需要填写根据验收目标确定的正整数")
    if not isinstance(items, list):
        raise ValueError("用例文件需要是 JSON 数组，每项代表一条用例")
    if len(items) != expected:
        guidance = ("请把通往同一目标的连续操作写进一条用例的 steps，把对应的检查写进 expected。"
                    if expected == 1 else "请按可独立验收的目标核对每条用例，然后重新提交。")
        raise ValueError(f"本次计划期望 {expected} 条用例，设计文件实际有 {len(items)} 条。{guidance}")


def _design_rows(items) -> list[dict]:
    """Resolve public row IDs once, before replacing any existing design."""
    if not isinstance(items, list) or not items or not all(isinstance(item, dict) and item.get("title") for item in items):
        raise ValueError("用例文件需要是数组，每条至少有 title；可用字段：id module title type priority preconditions steps expected")
    numbers = {}
    rows = []
    for number, item in enumerate(items, 1):
        identity = item.get("id") or f"TC-{number:03d}"
        if not isinstance(identity, str) or not identity.strip():
            raise ValueError(f"第 {number} 行的用例编号需要是非空文字，省略 id 可按行自动编号")
        if identity in numbers:
            raise ValueError(f"用例编号 {identity} 重复，设计文件第 {numbers[identity]} 行和第 {number} 行需要不同编号")
        numbers[identity] = number
        rows.append({**_design_text(item), "id": identity})
    return rows


def _delivery_next(report: dict) -> str:
    if report["status"] == "ready":
        return ("请先按本次报告的 sha256 核对初版正式 14 列 Excel，用 initial_excel 交付独立副本。"
                "宿主交付成功后沿用本次会话，按 autoskill plan show 逐条执行，录制结束时加 --plan <用例编号>。")
    recovery = ("保留手工修改的 Excel，按回执核对 report_artifacts 中的冻结原件，处理文件冲突后"
                if report.get("code") == "delivery_conflict" else "请先按回执中的错误修复导出条件，再")
    return (f"首份正式 14 列 Excel 尚待交付。{recovery}执行 autoskill task-report {report['report_id']} --retry，"
            "从原任务快照恢复文件。回执为 ready 后核对 SHA-256 并交付初版，再继续执行本任务。")


def _document_hash(source_doc: str | None) -> str | None:
    """Identify one version of the requirement document the host designed from."""
    if not source_doc:
        return None
    file = Path(source_doc).expanduser().resolve()
    if not file.is_file():
        raise ValueError("找不到需求文档：" + str(file))
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _duplicate(project_id: str, items, source_doc_hash: str | None, requirement: str | None = None) -> dict | None:
    """Reuse the same session's delivered design for the same document version and case content."""
    from . import plan_execution

    if plan_execution.existing_delivery(project_id, items, source_doc_hash, requirement=requirement) is None:
        return None
    view = plan_execution.describe()
    if view.get("task_id") is None:
        return None
    return {"skill": str(_folder()), "excel": str(_file()), "cases": len(items), "project": project_id,
            **({"requirement": view["requirement"]} if view.get("requirement") else {}),
            "excel_role": "内部编辑表（11 列），非用户交付 Excel", "duplicate": True, "task_id": view.get("task_id"),
            "delivery_excel": view["delivery_excel"], "initial_excel": view["initial_excel"],
            "initial_report_id": view.get("initial_report_id"), "test_report": view.get("test_report"),
            "next": "本次设计内容与当前会话已交付的版本一致，已复用原任务和正式 Excel；直接按原设计行执行，不要重复写表。"}


def _previous_rows(project_id: str, requirement: str | None) -> dict[str, dict]:
    """Read existing sheet rows when updating the same project and requirement in place."""
    from . import plan_execution

    if not _file().is_file():
        return {}
    existing = plan_execution._read()
    existing_req = (existing or {}).get("requirement") or ""
    incoming_req = (requirement or "").strip()
    if incoming_req and existing_req and existing_req != incoming_req:
        return {}
    try:
        book, sheet, columns = _open()
        try:
            meta = book["信息"] if "信息" in book.sheetnames else None
            sheet_project = str(meta.cell(1, 2).value or "") if meta else ""
            if sheet_project and sheet_project != project_id:
                return {}
            return {row["id"]: row for _, row in _rows(sheet, columns)}
        finally:
            book.close()
    except (OSError, ValueError):
        return {}


def _diff_updates(previous: dict[str, dict], rows: list[dict]) -> tuple[list[dict], dict | None]:
    """Identify added and modified rows when updating rules/copy so re-verification is explicit."""
    if not previous:
        return rows, None
    added, modified, unchanged = [], [], []
    incoming_ids = set()
    annotated = []
    for item in rows:
        identity = item["id"]
        incoming_ids.add(identity)
        comparable = {**item, "module": item.get("module") or "未分组", "priority": normalize_priority(item.get("priority"))}
        if identity not in previous:
            added.append(identity)
            annotated.append({**item, "needs_reverify": True, "reverify_reason": "本次新增用例，需验证"})
        elif _source_hash(comparable) != _source_hash(previous[identity]):
            modified.append(identity)
            annotated.append({**item, "needs_reverify": True, "reverify_reason": "规则或文案已更新，需重验"})
        else:
            unchanged.append(identity)
            annotated.append(item)
    removed = [identity for identity in previous if identity not in incoming_ids]
    if not added and not modified and not removed:
        return rows, None
    return annotated, {"updated_existing": True, "added": added, "modified": modified, "unchanged": unchanged,
                       "removed": removed, "needs_reverify": [*modified, *added]}


def _row_module(item: dict) -> str:
    explicit = str(item.get("module") or "").strip()
    if explicit:
        return explicit
    path = item.get("business_path")
    if isinstance(path, list):
        for part in reversed(path):
            text = str(part or "").strip()
            if text:
                return text
    return "未分组"


def _write(project_id: str, file: str, *, delivery: bool = True, source_doc: str | None = None,
           requirement: str | None = None) -> dict:
    """Turn designed cases (a JSON array) into the Excel case sheet and its skill."""
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font

    started = time.monotonic()
    managed = _managed_project(_folder())
    if managed is not None and managed != project_id:
        raise ValueError("项目内设计表不能写入其他项目的用例")
    info = projects.get(project_id)
    try:
        items = json.loads(Path(file).read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as error:
        raise ValueError(f"读不了用例文件 {file}：{error}") from None
    items = [{**row, "priority": normalize_priority(row.get("priority"))} for row in _design_rows(items)]
    clean_requirement = requirement.strip() if isinstance(requirement, str) and requirement.strip() else None
    source_doc_hash = _document_hash(source_doc)
    duplicate = _duplicate(project_id, items, source_doc_hash, requirement=clean_requirement) if delivery and source_doc_hash else None
    if duplicate is not None:
        runtime_log.info("task", "plan.write", project_id=project_id, ms=runtime_log.elapsed_ms(started),
                         meta={"cases": len(items), "duplicate": True, "requirement": clean_requirement or ""})
        return duplicate
    previous = _previous_rows(project_id, clean_requirement) if delivery else {}
    items, changes = _diff_updates(previous, items)
    folder = _folder()
    folder.mkdir(parents=True, exist_ok=True)
    book = Workbook()
    sheet = book.active
    sheet.title = "用例"
    sheet.append([label for _, label, _ in COLUMNS])
    source_rows = {}
    for item in items:
        steps = item.get("steps", "")
        note = item.get("reverify_reason", "") if item.get("needs_reverify") else ""
        row = {**item, "module": _row_module(item), "steps": steps,
               "priority": normalize_priority(item.get("priority")), "status": "未执行", "note": note, "replay": ""}
        sheet.append([str(row.get(key, "") or "") for key, _, _ in COLUMNS])
        source_rows[str(row["id"])] = {"row_hash": _source_hash(row), "document": {key: item[key] for key in FUNCTIONAL_FIELDS if key in item}}
    for index, (_, _, width) in enumerate(COLUMNS, 1):
        sheet.column_dimensions[sheet.cell(1, index).column_letter].width = width
        sheet.cell(1, index).font = Font(bold=True)
    for line in sheet.iter_rows(min_row=2):
        for cell in line:
            cell.data_type = "s"  # designed case content is literal text, including values beginning with "="
            cell.alignment = Alignment(wrap_text=True, vertical="top")
    sheet.freeze_panes = "A2"
    meta = book.create_sheet("信息")
    for pair in (("项目", project_id), ("名称", info["name"]), ("被测地址", info["base_url"])):
        meta.append(pair)
        meta.cell(meta.max_row, 2).data_type = "s"
    if clean_requirement:
        meta.append(("需求", clean_requirement))
        meta.cell(meta.max_row, 2).data_type = "s"
    saved = _save(book)
    if delivery:
        metadata = folder / "design.json"
        revision = execution_inputs.content_hash(json.loads(metadata.read_bytes())) if metadata.is_file() else None
        execution_inputs.write_json(folder / "functional-design.json", {"schema": 1, "online_revision": revision, "rows": source_rows})
    published = _delivery(project_id, info, items, folder, source_doc_hash, requirement=clean_requirement) if delivery else _delivery_status()
    public_file = published.get("delivery_excel") if delivery else None
    (folder / "SKILL.md").write_text(SKILL_TEXT.format(file=Path(saved).name, count=len(items), project=f"，项目 {project_id}",
                                                     delivery=public_file or "在线设计用例表的「下载 14 列 Excel」"), encoding="utf-8")
    result = {"skill": str(folder), "excel": saved, "cases": len(items), "project": project_id,
              "excel_role": "内部编辑表（11 列），非用户交付 Excel", "delivery_excel": public_file,
              **published,
              "next": _delivery_next(published["test_report"]) if delivery else "可在在线设计用例表下载正式 14 列 Excel。"}
    if clean_requirement:
        result["requirement"] = clean_requirement
    if changes:
        result["changes"] = changes
    runtime_log.info("task", "plan.write", project_id=project_id, ms=runtime_log.elapsed_ms(started),
                     meta={"cases": len(items), "duplicate": False, "requirement": clean_requirement or ""})
    return result


def show(*, recording: bool = False) -> dict:
    if not _folder().is_dir():
        raise _missing_sheet()
    return _read_sheet(recording)


@_sheet_locked
def _read_sheet(recording: bool) -> dict:
    from . import case_plans, plan_execution, runner

    book, sheet, columns = _open()
    meta = book["信息"] if "信息" in book.sheetnames else None
    project = str(meta.cell(1, 2).value or "") if meta else ""
    rows = [row for _, row in _rows(sheet, columns)]
    metadata_file = _folder() / "design.json"
    metadata = json.loads(metadata_file.read_bytes()) if metadata_file.is_file() else None
    extra_rows = metadata.get("rows", {}) if metadata is not None else {}
    for row in rows:
        extra = extra_rows.get(row["id"], {})
        row.update({key: extra[key] for key in FUNCTIONAL_FIELDS if key in extra})
    sources = _source_rows(rows)
    online = metadata is not None and project and not (_folder() / "functional-design.json").is_file()
    project_name = projects.meta(project)["name"] if online else None
    for row in rows:
        row.update(sources.get(row["id"], {}))
        if project_name:
            row.setdefault("business_path", [project_name, row.get("module") or "未分组"])
    sources = plan_execution.execution_sources(rows)
    for row in rows:
        if row["id"] in sources:
            row["execution_source"] = sources[row["id"]]
    draft = {"design_version": metadata["version"]} if recording and metadata is not None and "version" in metadata else {}
    if recording and online and not plan_execution._file().is_file():
        # Reserve the same identity for recordings of this exact draft, without creating a delivery on read.
        revision = case_plans._revision(_folder(), metadata)
        draft["draft_task_id"] = "plan-" + execution_inputs.content_hash({"file": runner.plan_reference(_file()), "revision": revision})[:32]
    return {"skill": str(_folder()), "excel": str(_file()), "project": project or None, "cases": rows,
            "summary": _summary(sheet, columns), **draft, **_delivery_status()}


def _delivery_status() -> dict:
    from . import plan_execution

    return plan_execution.describe()


def _find(sheet, columns, case_id: str) -> int | None:
    return next((number for number, row in _rows(sheet, columns) if row["id"] == case_id), None)


@_sheet_locked
def mark(case_id: str, status: str, note: str = "") -> dict:
    book, sheet, columns = _open()
    number = _find(sheet, columns, case_id)
    if number is None:
        raise ValueError(f"用例表里没有 {case_id}")
    if status in ("阻塞", "Blocked"):
        status = "未执行"
    if status not in STATUS.values():
        raise ValueError("执行结果须为未执行、通过或失败")
    _set_status(sheet, columns, number, status, note)
    saved = {"case": case_id, "status": status, "excel": _save(book), "summary": _summary(sheet, columns)}
    from . import plan_execution

    value = plan_execution._read()
    if value:
        saved.update(plan_execution.publish(value))
    runtime_log.info("task", "plan.mark", case_id=case_id, status=status)
    return saved


def link(case_id: str, project_id: str, replay_case: str, assertions: int) -> dict:
    """Remember which recorded case carries out a row; never fails the recording that has just been saved."""
    try:
        managed = _managed_project(_folder())
        if managed is not None and managed != project_id:
            raise ValueError("项目内设计表不能关联其他项目的用例")
        with _sheet_lock(project_id):
            book, sheet, columns = _open()
            number = _find(sheet, columns, case_id)
            if number is None:
                return {"error": f"用例表里没有 {case_id}，没有关联；用例本身已保存"}
            sheet.cell(number, columns["replay"], f"{project_id}/{replay_case}")
            if not assertions:
                sheet.cell(number, columns["note"], "录制时没有写断言：只能证明动作可以完成")
            _save(book)
            if managed is not None and (_folder() / "design.json").is_file():
                from . import case_plans

                case_plans.recorded_binding(project_id, case_id, replay_case, assertions)
    except ValueError as error:
        return {"error": str(error)}
    runtime_log.info("task", "plan.link", project_id=project_id, case_id=case_id, meta={"replay_case": replay_case})
    return {"case": case_id, "replay": f"{project_id}/{replay_case}", "next": "autoskill run 回放后，结果会写回用例表"}


def bind_execution(plan_case: str, project_id: str, candidate_case: dict, run_id: str | None, *,
                   folder: str | Path | None = None, candidate_id: str | None = None, sync: bool = True) -> dict:
    """Bind before dispatch; failed unpublished candidates remain first-class sheet observations."""
    from . import plan_execution

    try:
        with use_folder(folder or _folder()), _sheet_lock(project_id):
            binding = plan_execution.bind(plan_case, project_id, candidate_case, run_id, candidate_id=candidate_id)
            return {**binding, "sync": _sync(False, run_id=run_id)} if sync else binding
    except (ValueError, OSError) as error:
        return {"error": str(error), "case": plan_case, "run_id": run_id}


def capture_linked_execution(prepared: dict, manifest: dict) -> None:
    """Bind explicit saved-case links to prepared frozen inputs without querying SQLite."""
    from . import plan_execution

    with use_folder(prepared["plan_path"]):
        if not _file().is_file() or not plan_execution._file().is_file():
            return
        with _sheet_lock(prepared["project_id"]):
            plan_execution.capture_linked(prepared, manifest)


def _current_cases(project_id: str) -> dict[str, dict]:
    """A removed project invalidates its old verdicts without interrupting other rows."""
    try:
        if not projects.path(project_id).is_dir():
            return {}
    except ValueError:
        return {}
    return {case["id"]: case for case in projects.cases(project_id)}


def sync(quiet: bool = False, *, folder: str | Path | None = None, run_id: str | None = None) -> dict | None:
    """Use the queued task's sheet without mutating process-wide environment variables."""
    token = _selected_folder.set(Path(folder) if folder is not None else _selected_folder.get())
    try:
        return _sync(quiet, run_id=run_id)
    finally:
        _selected_folder.reset(token)


def _sync(quiet: bool, *, run_id: str | None = None) -> dict | None:
    """Synchronize exact task bindings; retain explicit legacy sheet compatibility."""
    from . import plan_execution, reporting

    try:
        with _sheet_lock():
            book, sheet, columns = _open()
            metadata_file = _folder() / "design.json"
            design = json.loads(metadata_file.read_bytes()) if metadata_file.is_file() else None
            managed_project = _managed_project(_folder())
            latest: dict[str, dict] = {}
            cases: dict[str, dict] = {}
            updated = 0
            execution = plan_execution._read()
            designed_rows = {row["id"]: row for row in show()["cases"]} if execution else {}
            if run_id and execution and not any(binding["run_id"] == run_id and binding.get("task_id") == execution["task_id"]
                                               for binding in execution["bindings"]):
                book.close()
                return plan_execution.sync_original(run_id)
            for number, row in _rows(sheet, columns):
                bound = plan_execution.evidence(execution["project_id"], designed_rows.get(row["id"], row)) if execution else None
                if bound:
                    _set_status(sheet, columns, number, STATUS[bound["status"]], bound["reason"])
                    updated += 1
                    continue
                project_id, _, replay_case = row["replay"].partition("/")
                if not replay_case:
                    continue
                if managed_project is not None and project_id != managed_project:
                    _set_status(sheet, columns, number, "未执行", "关联属于其他项目，不能借用其执行结果")
                    updated += 1
                    continue
                if project_id not in latest:
                    latest[project_id] = reporting.latest_results(project_id)
                    cases[project_id] = _current_cases(project_id)
                result = latest[project_id].get(replay_case)
                if design is not None:
                    from . import case_plans

                    evidence = case_plans._evidence(project_id, row, design.get("rows", {}).get(row["id"], {}), latest[project_id], cases[project_id])
                    _set_status(sheet, columns, number, case_plans.STATUS[evidence["status"]], evidence["reason"])
                    updated += 1
                    continue
                if result:
                    case = cases[project_id].get(replay_case)
                    if not case:
                        _set_status(sheet, columns, number, "未执行", "关联的用例已删除")
                    else:
                        item = task_report_data.current_case_item(project_id, case, result)
                        _set_status(sheet, columns, number, STATUS[task_report_data.case_verdict(item)], item["note"] or result.get("reason", ""))
                    updated += 1
            if not updated and not execution:
                return None if quiet else {"updated": 0, "note": "没有已关联并回放过的用例；录制时加 --plan <用例编号> 关联"}
            result = {"excel": _save(book), "updated": updated, "summary": _summary(sheet, columns)}
            book.close()
            if execution:
                result.update(plan_execution.publish(execution))
            runtime_log.info("task", "plan.sync", run_id=run_id, meta={"updated": updated})
            return result
    except ValueError as error:
        if quiet:
            return None if "还没有用例表" in str(error) else {"error": str(error)}
        raise
