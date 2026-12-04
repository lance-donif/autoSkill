"""Spec management, CRUD depth linter, and 14-column Excel export."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import openpyxl
from openpyxl.styles import Font, PatternFill
import yaml


CRUD_REQUIRED_OPS = {
    "create": ("create", "新增", "创建", "添加", "提交"),
    "read": ("read", "query", "list", "detail", "查询", "列表", "详情", "读取", "查看"),
    "update": ("update", "edit", "modify", "编辑", "修改", "更新"),
    "delete": ("delete", "remove", "删除", "移除"),
    "validation": ("validation", "invalid", "empty", "required", "校验", "必填", "格式", "异常", "错误"),
    "duplicate": ("duplicate", "conflict", "repeat", "重复", "冲突"),
    "permission": ("permission", "auth", "role", "unauthorized", "权限", "越权", "未登录", "禁用"),
}

EXCEL_COLUMNS = [
    "用例编号", "所属模块", "优先级", "用例标题", "前置条件", "测试步骤",
    "预期结果", "测试类型", "关联接口/路径", "上下游依赖", "状态", "实际结果",
    "所属需求", "唯一ID",
]


def lint_spec_depth(spec: dict[str, Any]) -> list[str]:
    """Enforce coverage depth on specs (especially CRUD modules)."""
    warnings: list[str] = []
    cases = spec.get("cases") or []
    mod_type = str(spec.get("type") or "general").lower()
    if not cases:
        return ["Spec contains 0 cases."]
    if mod_type == "crud":
        combined = " ".join(
            f"{c.get('title', '')} {c.get('steps', '')} {c.get('tags', '')}".lower()
            for c in cases
        )
        missing = [
            op for op, keywords in CRUD_REQUIRED_OPS.items()
            if not any(kw in combined for kw in keywords)
        ]
        if missing:
            warnings.append(
                f"CRUD module '{spec.get('module', 'unknown')}' is too shallow; missing scenarios: {', '.join(missing)}"
            )
    return warnings


def stable_case_uid(project: str, case_id: str) -> str:
    return hashlib.sha256(f"{project}:{case_id}".encode()).hexdigest()[:16]


def write_spec_and_excel(
    project_dir: str | Path,
    project_name: str,
    spec_data: dict[str, Any],
    strict: bool = False,
) -> dict[str, Any]:
    root = Path(project_dir).resolve()
    specs_dir = root / "specs"
    specs_dir.mkdir(parents=True, exist_ok=True)

    module = str(spec_data.get("module") or "default")
    cases = spec_data.get("cases") or []
    for idx, c in enumerate(cases, 1):
        c.setdefault("id", f"TC-{idx:03d}")
        c.setdefault("module", module)
        c.setdefault("priority", "P1")
        c.setdefault("uid", stable_case_uid(project_name, c["id"]))

    warnings = lint_spec_depth(spec_data)
    if strict and warnings:
        return {"ok": False, "warnings": warnings}

    safe_name = "".join(ch if ch.isalnum() or ch in ("-", "_") else "_" for ch in module).strip("_") or "spec"
    spec_path = specs_dir / f"{safe_name}.yaml"
    spec_path.write_text(yaml.safe_dump(spec_data, allow_unicode=True, sort_keys=False), encoding="utf-8")

    excel_path = export_specs_to_excel(root, project_name)
    return {
        "ok": True,
        "spec_path": str(spec_path),
        "excel_path": str(excel_path),
        "case_count": len(cases),
        "warnings": warnings,
    }


def export_specs_to_excel(project_dir: str | Path, project_name: str, status_map: dict[str, dict[str, str]] | None = None) -> Path:
    root = Path(project_dir).resolve()
    specs_dir = root / "specs"
    deliver_dir = root / "deliverables"
    deliver_dir.mkdir(parents=True, exist_ok=True)

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "功能测试用例"
    ws.append(EXCEL_COLUMNS)
    header_fill = PatternFill("solid", fgColor="1F4E78")
    header_font = Font(bold=True, color="FFFFFF")
    for col_idx in range(1, len(EXCEL_COLUMNS) + 1):
        cell = ws.cell(row=1, column=col_idx)
        cell.fill = header_fill
        cell.font = header_font

    status_map = status_map or {}
    for spec_file in sorted(specs_dir.glob("*.yaml")):
        data = yaml.safe_load(spec_file.read_text(encoding="utf-8")) or {}
        req = str(data.get("requirement") or data.get("module") or "")
        for c in data.get("cases") or []:
            cid = str(c.get("id", ""))
            st = status_map.get(cid, {})
            ws.append([
                cid,
                c.get("module", data.get("module", "")),
                c.get("priority", "P1"),
                c.get("title", ""),
                c.get("preconditions", ""),
                c.get("steps", ""),
                c.get("expected", ""),
                c.get("kind", "UI+API"),
                c.get("url", ""),
                c.get("depends_on", ""),
                st.get("status", "NotRun"),
                st.get("message", ""),
                req,
                c.get("uid", stable_case_uid(project_name, cid)),
            ])

    out_path = deliver_dir / "功能测试用例.xlsx"
    wb.save(out_path)
    return out_path
