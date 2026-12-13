# 排障速查

- **`DESIGN_NOT_FROZEN` / `MISSING_DESIGN_BINDING` / `DESIGN_GATE_FAILED`**：未冻结设计、缺 `case_id`/`--plan` 或缺有效预期。DSH 走 `design.generate` → `design.append` → `design.review(freeze:true)`；CLI 先 `plan write` 再带 `--plan <TC-编号>` 录制。
- **`COMPLETION_GATE_BLOCKED` / `EXECUTED_CASES_MISSING_ASSERTIONS` / `coverage_incomplete`**：有覆盖缺口或用例缺独立业务断言。先查 `coverage.gaps`（CLI：`plan coverage`/`plan show --strict`）补齐；范围外或无权限项记入 `out_of_scope` 或传 `reason`，禁删范围。
- **`target_ambiguous` / `target_occluded` / `target_not_actionable`**：定位命中多元素、被浮层遮挡或不可交互。先关遮挡弹窗或 `hover` 展开操作栏，改用唯一 `testid=`/`role=` 或局部 `snapshot -s "<容器>"` 的 `@eN`。
- **沙箱 / `browser_session_lost` / `about:blank`**：确认启动 `autoskill dashboard` + `AUTOSKILL_BRIDGE=on`，或改用 `browser batch`/`case submit`；本机跑 `autoskill doctor --launch` 诊断。
- **`needs_login` / 401 / 403**：保持原 `--session` 勿 `record cancel`，先用 `--as-login`（DSH：`as_login:true`）补录唯一登录前置；必要时 `secret set` 并用 `autoskill login <项目> --force` 排查。
- **`@eN` 失效 / iframe / 超时 / 证书**：页面变化后重跑 `snapshot` 或 `wait`；iframe 内控件必须用最新快照 `@eN` 禁手拼裸选择器；慢页或自签证书用 `project update --page-load 180 --insecure-tls on`；PowerShell 给 `'@e5'` 加单引号。
- **断言失败 / `[未入库告警]`**：`published_ids` 为空表示冷启回放未过；数据冲突改用 `{{random}}`/`{{timestamp}}`/`{{RAND}}`；真实产品缺陷（算错、未落库、越界未拦截）**严禁改松断言**，保留正确预期并带 `"bug":"实际现象"` 提报。
