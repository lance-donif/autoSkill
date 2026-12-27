# 多环境与凭据约定

- 每个项目可通过 `PUT /api/projects/<id>/environments` 维护多环境列表（`id`、`name`、`base_url`、`is_default`、`login_required`、`account_ids`、`default_account_id`）。
- 通过 `PUT /api/projects/<id>/active-context` 或 CLI `context <project_id> [data_dir]` 切换与读取当前环境；切换环境不会跨环境泄露旧账号 ID。
- 凭据与令牌严禁写入仓库、用例、知识库或回复；使用 `${ENV:NAME}` 占位（API 回放发请求及 UI `fill`/`select` 回放时按环境变量临时展开），其余占位（`{{SECRET:...}}`、`${TOTP:...}`、`Bearer`）由 `scrub_text` 自动脱敏。
- `AUTOSKILL_BROWSER_PATH` 可指定本机 Chrome/Edge/Chromium 可执行文件路径（经临时 `--config` JSON 传入 `playwright-cli` 并自动清理）；`AUTOSKILL_PW_BIN` 可覆盖 `playwright-cli` 路径。
- `AUTOSKILL_HOST_TOKEN`（至少 16 字节）开启后，`serve` 所有写操作（`POST` / `PUT` / `PATCH` / `DELETE`）强制校验 `Authorization: Bearer <token>`。
