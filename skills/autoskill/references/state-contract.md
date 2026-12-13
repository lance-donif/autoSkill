# 状态与报告恢复

设计流程 `INITIALIZED → DISCOVERING → DESIGNING → REVIEWING → READY → EXECUTING → VERIFYING → AUDITING → COMPLETED`。评审未过先补设计。升版按哈希重验变更项，保留历史失败。

- DSH 恢复先 `autoskill_read({resource:"context"})` 核对绑定与回执。运行明细按 `page.next_cursor` 传 `query.cursor` 翻页，单条用 `query.case:"result:<结果ID>"`。`cursor_expired` 从首页重取。
- `state.lifecycle/phase` 看进度，另查 `outcome`、`checks`、`evidence`、`scope`。`current=false` 仅作历史。缺独立断言或冷启证据不得判通过。分母为零记 `null`。
- 仅报告生成失败时用 `report.retry`（`{report_id}`）或 `task-report <报告ID> --retry`，勿重跑业务。`ready` 仍须核对实际交付。DSH 文件 `unavailable` 查原因，勿提交旧文件。
- CLI 从 `plan show` 取 `test_report.report_id`。设交付目录后 `task-report` 也会复制文件。查 `delivery.status`，`conflict` 时保留用户修改，改交空目录或确认合并。

- `detail_loaded:false` 时调 `autoskill_read({resource:"run",query:{run_id,all:true}})`。区分 `TC-*`、`FT-*`、`task_id`、`report_id`。
- `AUTOSKILL_CASE_SKILL` 在工作区外时，`plan show --strict` 读外部表而 `report --full` 可能读旧副本，出报前核对路径。
