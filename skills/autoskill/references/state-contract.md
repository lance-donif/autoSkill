# 状态契约与报告恢复

- **9 态生命周期**：任务严格按 `INITIALIZED → DISCOVERING → DESIGNING → REVIEWING → READY → EXECUTING → VERIFYING → AUDITING → COMPLETED` 演进；未冻结进入 `READY` 前内核硬拦截正式业务写操作。
- **状态投影与真证据**：统一读取 `state`（`lifecycle/phase`、`outcome`、`checks.business|performance|quality`、`evidence`、`report`、`delivery`、`scope/revision`）；无独立断言与冷启回放证据严禁把原始 `Pass` 当通过，分母为 `0` 时覆盖率记为 `null`。
- **版本时效**：早期失败不被覆盖掩盖；设计、配置或证据变更后旧结果置 `current=false` 并保留 `historical_outcome`，未修改的已验用例保持有效。
- **只读查询与报告重试**：`autoskill_read`（`context|run|report|operation`）、`GET /api/state-revision`、`coverage.status`、`plan coverage`、`task-report <ID>` 均为无副作用只读查询；报告阶段失败调 `report.retry` 或 `autoskill task-report <ID> --retry` 重试，无需重跑用例。
