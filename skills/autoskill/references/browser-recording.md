# 浏览器录制与盘点说明（`playwright-cli`）

- 录制命令直接写入 `autoskill.db`，支持动作：`goto`、`reload`、`click`、`fill`、`select`、`assert_visible`、`assert_text`、`dialog`（accept/dismiss）、`press`、`dismiss_modal`。
- 支持定位器：`ref`、`testid`、`role`、`label`、`placeholder`、`text`、`css`、`xpath`。
- 批量写入：`record steps <id> <steps.json>` 追加 JSON 数组（元素含 `action`/`by`/`target`/`value`）；单步：`record step <id> <action> ...`。
- 转发规则：`click` / `fill` / `select` 通过 `pw_target_arg` 直接转发给 `playwright-cli`；`label` 关联定位与 `assert_visible` / `assert_text` 通过 `eval --format=json` 执行并返回确定性回执（不泄露页面文本）。
- 安全校验：首步必须是 HTTP/HTTPS 导航，末步必须是断言；敏感路径（`.ssh` / `.aws` / `.npmrc` / `.pem` / `.key` / `/etc/shadow` / `.env` / `/../`）直接拒绝。
- 页面盘点：`inventory scan <project> <page_id> <url>` 使用 `playwright-cli` 打开页面并采集去重后的控件元数据（剥离 query/fragment/输入值），写入 `autoskill.db`。
- 撤销/取消：`record undo <id>` 撤销最后一步（不回滚业务数据）；`record cancel <id>` 放弃进行中会话；已 `finalized` 会话不可修改。
