"""Render the standalone project workbook and Markdown report."""
import hashlib

from .store import API_COLS, COMMON, RESULT_COLS, STATES, VERSION, cell_text, coverage, merged, now, read, require_valid, summary, write


def export(p):
    from openpyxl import Workbook, load_workbook
    from openpyxl.styles import Alignment, Font, PatternFill

    require_valid(p)
    cov = coverage(p)
    rows = merged(p)
    artifacts = []
    mappings = {}

    def sheet(wb, name, cols, data):
        ws = wb.create_sheet(name)
        ws.append([label for key, label in cols])
        ws.freeze_panes = "A2"
        for obj in data:
            ws.append([cell_text(obj.get(key, "")) for key, label in cols])
            for cell in ws[ws.max_row]:
                cell.data_type = "s"
        ws.auto_filter.ref = ws.dimensions
        for i, (key, _label) in enumerate(cols, 1):
            ws.column_dimensions[ws.cell(1, i).column_letter].width = (
                46 if key in ["steps", "expected", "actual", "extensions", "json", "assertions"] else 24
            )
        for cell in ws[1]:
            cell.font = Font(color="FFFFFF", bold=True)
            cell.fill = PatternFill("solid", fgColor="214A66")
        for row in ws.iter_rows(min_row=2):
            for cell in row:
                cell.alignment = Alignment(vertical="top", wrap_text=True)
            if "status" in [x[0] for x in cols]:
                idx = [x[0] for x in cols].index("status")
                value = row[idx].value
                color = {"Pass": "E2F0D9", "Fail": "FCE4D6", "Blocked": "FFF2CC", "Not Run": "E7E6E6"}.get(
                    value, "FFFFFF"
                )
                row[idx].fill = PatternFill("solid", fgColor=color)
        return ws

    for kind, title in [("ui", "功能测试用例"), ("api", "接口测试用例")]:
        selected = [r for r in rows if r["kind"] == kind]
        wb = Workbook()
        wb.remove(wb.active)
        cols = COMMON + (API_COLS if kind == "api" else []) + RESULT_COLS
        sheet(wb, "测试用例", cols, selected)
        sheet(
            wb,
            "需求覆盖",
            [
                ("requirement_id", "需求编号"),
                ("module", "模块"),
                ("title", "需求"),
                ("case_ids", "关联用例"),
                ("covered", "已关联用例"),
            ],
            cov["rows"],
        )
        sheet(
            wb,
            "执行统计",
            [("status", "状态"), ("count", "数量")],
            [{"status": s, "count": n} for s, n in summary(selected).items()],
        )
        f = p / "output" / f"{title}.xlsx"
        wb.save(f)
        check = load_workbook(f, read_only=True)
        if check["测试用例"].max_row != len(selected) + 1:
            raise ValueError("导出用例数量不一致")
        check.close()
        artifacts.append("output/" + f.name)
        mappings[kind] = dict(cols)
    wb = Workbook()
    wb.remove(wb.active)
    sheet(
        wb,
        "需求追踪矩阵",
        [
            ("requirement_id", "需求编号"),
            ("module", "模块"),
            ("title", "需求"),
            ("case_ids", "关联用例"),
            ("covered", "已关联用例"),
        ],
        cov["rows"],
    )
    wb.save(p / "analysis/traceability-matrix.xlsx")
    artifacts.append("analysis/traceability-matrix.xlsx")
    sources = [
        "project.json",
        "analysis/requirements.json",
        "testcases/functional-cases.json",
        "testcases/api-cases.json",
        "execution/ui-results.json",
        "execution/api-results.json",
    ]
    write(
        p / "output/export-manifest.json",
        {
            "schema_version": VERSION,
            "mapping_version": VERSION,
            "generated_at": now(),
            "source_sha256": {x: hashlib.sha256((p / x).read_bytes()).hexdigest() for x in sources},
            "artifacts": artifacts,
            "columns": mappings,
            "limitations": [
                "Excel 单元格长度受限，JSON 为权威源",
                "敏感凭据不得写入源 JSON；导出前由操作者核查",
            ],
        },
    )
    print("Excel 和导出清单已生成")  # noqa: T201  # Preserve the legacy command output.


def report(p):
    require_valid(p)
    cov = coverage(p)
    rows = merged(p)
    stats = summary(rows)

    def md(s):
        return str(s).replace("|", "\\|").replace("\n", " ")

    text = [
        "# 测试执行报告",
        "",
        f"生成时间：{now()}",
        "",
        f"用例格式版本：{VERSION}",
        "",
        "需求关联覆盖："
        + (
            f"{cov['covered']}/{cov['requirements']}"
            if cov["requirements"]
            else "无需求，无法计算；不是 100%"
        ),
        "需求关联不代表场景充分或测试通过。",
        "",
        "| 状态 | 数量 |",
        "| --- | --- |",
    ]
    text += [f"| {s} | {stats[s]} |" for s in STATES]
    text += ["", "| 用例 | 修订 | 状态 | 实际结果/原因 | 证据 |", "| --- | --- | --- | --- | --- |"]
    text += [
        "| "
        + " | ".join(
            md(x)
            for x in [
                r["id"],
                r["revision"],
                r.get("status", "Not Run"),
                r.get("reason") or r.get("actual", "尚未执行"),
                ", ".join(r.get("evidence", [])),
            ]
        )
        + " |"
        for r in rows
        if r["lifecycle"] == "active"
    ]
    text += ["", "## 未覆盖需求"] + [
        f"- {r['requirement_id']}：{r['title']}" for r in cov["rows"] if not r["covered"]
    ]
    if all(r["covered"] for r in cov["rows"]):
        text.append("无已登记的未关联需求。文档遗漏与场景充分性仍需分析核对。")
    text += [
        "",
        "## 缺陷与限制",
        "逐项失败见上表；没有实际执行证据的用例不得视为通过。",
        "本引擎不自动实施项目数据初始化与清理；业务场景需项目适配。",
        "",
        "## 测试数据清理",
        read(p / "qa-config.json").get("cleanup_status", "未提供清理状态"),
    ]
    (p / "output/测试执行报告.md").write_text("\n".join(text) + "\n", encoding="utf-8")
    print("报告已生成")  # noqa: T201  # Preserve the legacy command output.
