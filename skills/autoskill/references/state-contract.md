# 状态与报告恢复

流程 `INITIALIZED → DISCOVERING → DESIGNING → REVIEWING → READY → EXECUTING → VERIFYING → AUDITING → COMPLETED`。未过先补设计；升版按哈希重验变更项，留历史失败。

- DSH 恢复先 `autoskill_read({resource:"context"})` 核绑定与回执。明细按 `page.next_cursor` 传 `query.cursor`，单条 `query.case:"result:<结果ID>"`；`cursor_expired` 重取。
- `state.lifecycle/phase` 看进度，核 `outcome`、`checks`、`evidence`、`scope`。`current=false` 属历史；缺断言或冷启证据禁判过；分母零记 `null`。
- 报告失败用 `report.retry`（`{report_id}`）或 `task-report <报告ID> --retry`，勿重跑业务；`unavailable` 勿交旧件。
- CLI 从 `plan show` 取 `test_report.report_id`；`delivery.status` 为 `conflict` 留用户修改，改空目录。
- `detail_loaded:false` 调 `autoskill_read({resource:"run",query:{run_id,all:true}})`。区分 `TC-*`、`FT-*`、`task_id`、`report_id`。
- `AUTOSKILL_CASE_SKILL` 在工作区外时，出报前核对 `plan show --strict` 与 `report --full` 路径。
