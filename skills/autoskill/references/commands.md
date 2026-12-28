# Blood 单 CLI 命令速查

统一入口：`skills/autoskill/autoskill`（Windows 使用 `skills/autoskill/autoskill.cmd` / `autoskill.ps1`）、`AUTOSKILL_BLOOD_BIN`，或在仓库根执行 `blood run autoskill_bin.main -- <cmd>`。默认数据库：`${AUTOSKILL_DATA_DIR:-<tmp>/autoskill-blood-data}/autoskill.db`。

- `version` / `help`：输出版本、能力摘要与命令列表
- `doctor [data_dir]`：检查浏览器可执行文件、数据库目录可写性、`playwright-cli` 可用性
- `project list` / `project add <id> <name> <base_url>` / `project delete <id>`
- `case list [project]` / `case show <project> <case_id>` / `case add-api <project> <case_id> <title> <method> <url> <expect_status> <expect_contains> [body_json]` / `case delete <project> <case_id>`
- `record start <id> <project> <case> <title> [browser_session]` / `record step ...`（`goto|reload|click|fill|select|assert_visible|assert_text|dialog|press|dismiss_modal`）/ `record steps <id> <steps.json>` / `record undo <id>` / `record cancel <id>` / `record stop|finish <id>` / `record status [project]` / `record help`
- `replay <project> <case> <run_id>`：自动按用例类型分派（UI 录制 → `playwright-cli`；`kind: "api"` → Blood `http` 客户端）
- `load <project> <case> [requests] [concurrency]`：对已保存的 GET 用例执行受控压测（requests 1–100，默认 10；concurrency 1–4，默认 1）
- `inventory list <project>` / `inventory scan <project> <page_id> <url>`
- `kb list [project]` / `kb upsert <project> <category> <title> <content>` / `kb search <project> <query>` / `kb delete <id>` / `kb scrub <text>`
- `pw | run-pw <subcommand> [args...]`：经安全校验后转发给 `@playwright/cli`
- `captcha <image.png>`：调用本地 `marrow_run` + `.pt2` 模型识别自有测试靶场验证码
- `report <project> [out_dir] [meta.json]`：导出 `测试用例.xlsx`、`测试简报.md`、`Bug清单.md`
- `context <project_id> [data_dir]`：输出当前激活环境与账号上下文（不跨环境泄露账号）
- `serve | ui [port] [max_reqs] [data_dir]`：启动极薄回环服务托管 `frontend/`（默认 `127.0.0.1:8787`），转发 `/api/*` 并实时读写 `autoskill.db`

## `serve` / `ui` 核心 HTTP 接口

- **状态与事件**：`GET /api/status`、`/api/dashboard`、`/api/state-revision`、`/api/events`、`/api/diagnostics`、`/api/system/patch-status`
- **项目/环境/覆盖率/报告**：`GET|POST|DELETE /api/projects`、`GET /api/projects/:id`、`GET|PUT /api/projects/:id/active-context`、`PUT /api/projects/:id/environments`、`GET /api/projects/:id/coverage/matrix`、`/coverage/gaps`、`/execution-tree`、`/report`（`?part=markdown|bugs`）
- **用例/录制/执行**：`GET|POST|DELETE /api/cases`、`GET /api/projects/:id/cases/:cid/script`、`GET /api/recordings`、`POST /api/recordings/{start,step,undo,cancel,finish}`、`GET|POST|DELETE /api/runs`（`POST /api/runs` 支持 `items`/`execute:true` 触发真实回放）、`POST /api/runs/{start,finish,cancel}`、`GET /api/results`
- **知识库/盘点/浏览器**：`GET|DELETE /api/knowledge`、`POST /api/knowledge/upsert`、`GET /api/projects/:id/knowledge`、`/knowledge-search`、`GET|PUT /api/projects/:id/inventory`、`POST /api/browser/run-pw`
- **设置/密钥元数据/任务/数据**：`GET|PUT /api/settings`、`GET|POST /api/secrets`、`GET|DELETE /api/secrets/:name`、`GET|POST /api/tasks`、`GET /api/data/{status,export}`、`POST /api/data/{import,clear}`
