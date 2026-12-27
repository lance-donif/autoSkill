# Blood 单 CLI 与服务端接口速查

## 1. CLI 子命令（`/tmp/autoskill-blood`）

- `version`：输出版本、单 CLI 与 Blood 后端模式
- `serve [port] [max_reqs] [data_dir]`：启动本地回环服务（默认 `8787`、`0`=持续运行、`/tmp/autoskill-blood-data`）
- `run-pw <subcommand> [args...]`：经 Blood 安全壳校验后执行浏览器动作
- `emit-mjs <url> <out_path>`：生成独立 `.mjs` 回放脚本
- `emit-e2e-py <url> <out_path>`：生成带刷新持久化校验的 Python 回放脚本
- `doctor` / `validate` / `scrub` / `lock-key` / `xlsx-cell` / `evidence` / `grade` / `gate` / `preserve-reason` / `ipc-encode` / `dom-classify` / `gateway-check` / `secret-check` / `sec-audit`

## 2. 主要 HTTP 路由（48 条，监听 `127.0.0.1`）

- **状态与诊断**：`GET /api/status`、`GET /api/summary`、`GET /api/dashboard`、`GET /api/state-revision`、`GET /api/diagnostics`、`GET /api/events`（SSE 快照）
- **项目 / 用例 / 执行**：`GET|POST|DELETE /api/projects`、`GET|POST|DELETE /api/cases`（支持 `?project_id=`）、`GET|POST|DELETE /api/runs`（支持 `?project_id=`）、`POST /api/runs/start`、`POST /api/runs/finish`、`POST /api/runs/cancel`、`GET /api/results`
- **录制壳**：`GET /api/recordings`、`POST /api/recordings/start`、`POST /api/recordings/step`、`POST /api/recordings/finish`
- **浏览器安全壳**：`POST /api/browser/run-pw`
- **投递 / 知识库 / 导入导出**：`GET|POST /api/host/deliveries`、`POST /api/host/deliveries/ack`、`POST /api/host/deliveries/resolve`、`GET|DELETE /api/knowledge`、`POST /api/knowledge/upsert`、`GET /api/data/export`、`GET /api/data/status`、`POST /api/data/import`、`POST /api/data/clear`
- **规则校验工具**：`POST /api/secrets/validate`、`POST /api/dom/classify`、`POST /api/gateway/check`、`POST /api/stability/grade`、`POST /api/failure/preserve`、`POST /api/xlsx/cell`
- **Dashboard 静态资源与兼容页签**：`GET /`、`/index.html`、`/css/*`、`/js/*`、`/vendor/*`、`/api/settings`、`/api/system/patch-status`、`/api/tasks`、`/api/secrets`、`/api/load-tests`、`/api/load-tests/options`、`/api/platform-accounts`、`/api/project-materials`、`/api/sync`、`/api/sync/conflicts`
