# 状态契约与报告恢复

- **状态投影 `state`**：界面与自动化均读 `state`（禁把原始 `Pass` 当业务通过）：`lifecycle/phase`、`outcome`（`pending|pass|fail|blocked|cancelled|unverified`）、`checks.business|performance|quality`、`evidence`（`valid|invalid|unverified`）、`report`（`ready` 须三件套过检）、`delivery`、`scope/revision`。
- **时效**：早期失败不掩盖；定义、配置或证据变更置 `current=false` 并留 `historical_outcome`。
- **报告**：`workflow status --cycle current|all`、`/api/state-revision` 无副作用。完成先冻结快照再导出；失败调 `POST /api/task-reports/<id>/retry` 重试，不重跑。
