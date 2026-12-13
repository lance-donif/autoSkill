# 按返回值排障

## 启动与设计

- `selection_required` 查 `context` 核对绑定，勿猜最近项目。`idempotency_conflict` 查原回执，改参才按新操作换键。
- `DESIGN_NOT_FROZEN / DESIGN_GATE_FAILED` 查 `coverage.gaps`，补场景和预期后重新评审。`MISSING_PRE_EXECUTION_CASE_BINDING / MISSING_DESIGN_BINDING` 用冻结编号启动或提交，禁在结束时补绑。
- `UNKNOWN_DESIGN_CASE / DESIGN_VERSION_MISMATCH / DESIGN_HASH_MISMATCH` 对照当前设计，变更项重新执行。
- `browser_session_lost` 查[桥接](commands.md)和会话。主文档 5xx 或空白页记阻塞。`needs_login` 或 401 查登录前置，403 核对权限。
- `target_ambiguous` 缩小范围，`target_occluded` 关浮层，`target_not_actionable` 查禁用、悬停和时机。页面变化或进入 iframe 后重新 snapshot 取 `@eN`。PowerShell 写 `'@e5'`。

## 提交与收尾

- 查 `verdict.result`。`redo` 保留草稿，定位错误重断言，路径错误用 `["restart"]`。`needs_fix` 记待修，`bug` 记缺陷，禁改松断言。
- `reused_login` 沿用前置。`deferred_verify` 或 `pending` 待验，`blocked` 查前置。收尾核对验真结果和 `published_ids`。
- `unsaved_steps` 先断言并提交，确定丢弃才 restart。`no_business_cases` 仅有登录或零业务用例，先补测。
- `coverage_incomplete / COMPLETION_GATE_BLOCKED / EXECUTED_CASES_MISSING_ASSERTIONS` 核对范围、独立断言与冷启证据，补测后重建报告，禁靠反复提交绕过。
