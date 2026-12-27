# 多环境与凭据约定（Blood 本地服务）

- 每个项目（`projects`）可在 `PUT /api/projects/<id>/environments` 中维护多环境列表（`id`、`name`、`base_url`、`is_default`）与当前激活环境 `active_environment_id`。
- 凭据与令牌严禁写入用例、脚本、知识库或回复；使用 `${ENV:NAME}` / `${TOTP:NAME}` / `{{SECRET:NAME}}` 占位，由 `autoskill_knowledge.scrub_text` 自动脱敏。
- 本地服务开启 `AUTOSKILL_HOST_TOKEN` 后，所有写操作（`POST` / `PUT` / `PATCH` / `DELETE`）均需携带 `Authorization: Bearer <token>`。
