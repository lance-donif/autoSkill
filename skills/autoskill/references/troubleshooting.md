# 排障

## 启动与设计

- `selection_required` 查 `context` 核绑定，勿猜最近项目。`idempotency_conflict` 查原回执，改参才换键。
- `DESIGN_NOT_FROZEN / DESIGN_GATE_FAILED` 查 `coverage.gaps`，补场景与预期后重审。`MISSING_PRE_EXECUTION_CASE_BINDING / MISSING_DESIGN_BINDING` 用冻结编号启动或提交，禁事后补绑。
- `UNKNOWN_DESIGN_CASE / DESIGN_VERSION_MISMATCH / DESIGN_HASH_MISMATCH` 核当前设计，重跑变更项。
- `browser_session_lost` 查[桥接](commands.md)和会话。主文档 5xx 或异常空白记阻塞。`needs_login` 或 401 查登录前置，403 核权限。
- `target_ambiguous` 缩小范围，`target_occluded` 关浮层，`target_not_actionable` 查禁用、悬停和时机。页面变化或进 iframe 重取快照。

## 提交与收尾

- 查 `verdict.result`。`redo` 保留草稿，定位错重断言，路径错用 `["restart"]`。`needs_fix` 记待修，`bug` 记缺陷，禁改松断言。
- `reused_login` 沿用前置。`deferred_verify` 或 `pending` 待验，`blocked` 查前置。核 `published_ids`。
- `report.build` 先验暂存，无暂存才续跑或重试环境受阻项。未发布禁用 `update`。
- `unsaved_steps` 断言提交，丢弃才 restart。`no_business_cases` 无业务用例，补测。
- `coverage_incomplete / COMPLETION_GATE_BLOCKED / EXECUTED_CASES_MISSING_ASSERTIONS` 核范围、独立断言、冷启证据，补测重建，禁重复提交绕过。
