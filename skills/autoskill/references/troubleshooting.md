# 排障

## 启动、多环境与诊断

- `selection_required` 查 `context`/`binding.select`；`idempotency_conflict` 查原回执。跨环境用 `--environment` 勿改 `--url`。
- `DESIGN_NOT_FROZEN / DESIGN_GATE_FAILED` 查 `coverage.gaps`；修正设计时可调 `design.append`（传 `replace:true` 或 `remove_case_ids` / `remove_scenario_ids`）后重审 `design.review(freeze:true)`；已有盘点或 `full_coverage` 时勿用 `scope.set` 替代冻结；`MISSING_DESIGN_BINDING` 用冻结号启动提交。
- `UNKNOWN_DESIGN_CASE / DESIGN_VERSION_MISMATCH / DESIGN_HASH_MISMATCH` 重跑变更项。
- `browser_session_lost` 查[桥接](commands.md)（PowerShell 单引号）。5xx、空白 iframe 或下载调 `browser diag --recent 20`；`needs_login`/401 查登录前置与环境账号，403 核权限。
- `target_ambiguous` 缩范围；`target_occluded`（固定列 `occluded:true` 或浮层）关弹窗或滚入/点固定列；进激活页可见 iframe 重取快照。

## 提交与收尾

- `verdict.result`：`redo` 重断言或 `["restart"]`；`needs_fix` 待修，`bug` 留预期。
- `reused_login` 沿用前置；`deferred_verify`/`pending` 待验，`blocked` 查前置；核 `published_ids`。
- `report.build` 先验暂存，无暂存才续跑或重试环境受阻项，未发布禁 `update`。
- `unsaved_steps` 断言提交或 restart；`no_business_cases` 补测。
- `coverage_incomplete / COMPLETION_GATE_BLOCKED / EXECUTED_CASES_MISSING_ASSERTIONS` 补独立断言与冷启证据后重建。
