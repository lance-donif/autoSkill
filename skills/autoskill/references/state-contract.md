# 状态与报告恢复

`INITIALIZED → DISCOVERING → DESIGNING → REVIEWING → READY → EXECUTING → VERIFYING → AUDITING → COMPLETED`。升版按哈希重验变更项。

- 恢复调 `autoskill_read({resource:"context"})`（绑定 `binding.put|select`，`--runtime-context`/`--host-session`）；分页传 `query.cursor` 或 `query.case:"result:<ID>"`。
- 核 `state.lifecycle/phase`、`outcome`、`checks`、`evidence`；分母零记 `null`；取消用 `run.cancel`。
- 报告失败调 `report.retry` 或 `task-report <report_id> --retry`；`conflict` 改空目录。
- `detail_loaded:false` 调 `autoskill_read({resource:"run",query:{run_id,all:true}})`；区分 `TC-*`/`FT-*`/`task_id`/`report_id`，外置 `AUTOSKILL_CASE_SKILL` 核 `plan show --strict` 与 `report --full`。
