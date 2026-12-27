# 浏览器录制说明（Blood 录制壳）

- 所有浏览器步骤统一经 Blood 录制壳记录：支持 `goto`、`reload`、`click`、`fill`、`select`、`assert_visible`、`assert_text`。
- 定位器优先级：`testid` > `role` > `label` > `placeholder` > `text` > `css` > `xpath`。
- 非法定位器、空目标或敏感上传路径（如 `.pem` / `.aws` / `.npmrc` / `/etc/shadow`）直接返回 `422`。
