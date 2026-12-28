# 多环境与凭据约定

- 使用 `autoskill context <项目ID> [数据目录]` 查看当前环境、站点地址和账号。录制前核对目标环境，回放会访问录制的实际网址。
- 凭据与令牌严禁写入仓库、用例、知识库或回复；使用 `${ENV:NAME}` 占位（API 回放发请求及 UI `fill`/`select` 回放时按环境变量临时展开），其余占位（`{{SECRET:...}}`、`${TOTP:...}`、`Bearer`）由 `scrub_text` 自动脱敏。
- `AUTOSKILL_BROWSER_PATH` 可指定本机 Chrome/Edge/Chromium 可执行文件路径（经临时 `--config` JSON 传入 `playwright-cli` 并自动清理）；`AUTOSKILL_PW_BIN` 可覆盖 `playwright-cli` 路径。
