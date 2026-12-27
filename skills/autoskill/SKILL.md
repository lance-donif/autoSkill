---
name: autoskill
description: "Use when testing web/API apps or running regression: 网页/接口测试、录制与回放、内置知识库与星选商城验证（单一 Blood CLI + bsqlite + playwright-cli）。"
metadata:
  author: lance-donif
  tags:
    - testing
    - qa
    - blood
    - regression
---

# autoSkill（单一 Blood CLI + `bsqlite` + `playwright-cli`）

对外只调用单一 Blood CLI（`cli/` 包 `autoskill_bin`，直连本地 `autoskill.db`），浏览器动作统一转发给 [`microsoft/playwright-cli`](https://github.com/microsoft/playwright-cli)（`@playwright/cli`），API 接口用例通过内置 Blood `http` 客户端直接回放。无需先启动常驻后端即可完成项目/用例/知识库/录制/盘点/回放全流程。

## 核心目录

- **`cli/`**：唯一 Blood 包（`bsqlite` + `http`），含 `project` / `case` / `record` / `replay`（UI + API）/ `inventory` / `kb` / `pw` / `context` / `doctor` 与极薄 `serve`（`ui`）静态托管转发命令。
- **`frontend/`**：纯 HTML/CSS/JS 仪表盘（由 `serve` / `ui` 托管，每次请求实时读取 `autoskill.db`）。
- **`skills/autoskill/examples/shop-demo/`**：内置商城靶场（`mock_buyer` / `MockBuyerPass!001`，`--bugs none | default | all`）。

## 常用 CLI 命令

通过 `skills/autoskill/autoskill`、`AUTOSKILL_BLOOD_BIN` 或在仓库根执行 `blood run autoskill_bin.main -- <cmd>`：

- `project list | add <id> <name> <base_url> | delete <id>`
- `case list [project] | show <project> <case_id> | add-api <project> <case_id> <title> <method> <url> <expect_status> <expect_contains> [body_json] | delete <project> <case_id>`
- `record start <id> <project> <case> <title> [browser_session]` / `step` / `undo` / `cancel` / `stop|finish` / `status [project]` / `help`
- `replay <project> <case> <run_id>`（自动识别：`kind: "api"` 走 `http` 客户端回放，UI 录制走 `playwright-cli` 回放）
- `inventory list <project> | scan <project> <page_id> <url>`
- `kb list [project] | upsert <project> <category> <title> <content> | search <project> <query> | delete <id> | scrub <text>`
- `pw | run-pw <subcommand> [args...]`（经安全校验后直接转发给 `playwright-cli`）
- `serve | ui [port] [max_reqs] [data_dir]`（默认 `127.0.0.1:8787`，托管 `frontend/` 并转发 `/api/*`；`POST /api/runs` 支持触发真实回放）
- `context <project_id> [data_dir]` / `doctor [data_dir]` / `version` / `help`

> 数据库路径通过 `AUTOSKILL_DATA_DIR` 指定（默认 `<tmp>/autoskill-blood-data/autoskill.db`）。详见 [commands.md](references/commands.md)、[flow.md](references/flow.md)、[browser-recording.md](references/browser-recording.md)、[replay-and-assets.md](references/replay-and-assets.md)、[environments-and-accounts.md](references/environments-and-accounts.md)、[troubleshooting.md](references/troubleshooting.md)。

## 典型工作流

1. **建项目**：`project add shop-demo "星选商城" http://127.0.0.1:8792`
2. **编写/录制用例（直写 `autoskill.db`，无需先开 `serve`）**：
   - **UI 用例**：`record start r1 shop-demo c_home "首页冒烟"` → `record step r1 goto http://127.0.0.1:8792/` → `record step r1 assert_visible css body` → `record stop r1`
   - **API 用例**：`case add-api shop-demo api_health "健康检查" GET http://127.0.0.1:8792/api/status 200 ok`（仅断言状态码的弱断言会被拒绝）
3. **执行回放（正/反基线）**：
   - `replay shop-demo c_home run_ui_1`（通过返回 `0`，断言失败返回 `1` 并自动脱敏写入知识库 `failure` 分类）
   - `replay shop-demo api_health run_api_1`
4. **检索知识库与按需查看仪表盘**：
   - `kb search shop-demo failure`
   - 需要图形界面时再运行 `serve 8787 0` 并访问 `http://127.0.0.1:8787/`

## 安全与边界

- **禁止弱断言**：`kind: "api"` 必须包含响应体内容断言（`expect_contains` 或 `expect_json_key`），UI 回放首步必须是 HTTP/HTTPS 导航且末步必须是断言（`assert_visible` / `assert_text`）。
- **脱敏与防注入**：知识库写入、失败归档与 `pw` 输出均经过 `scrub_text`（脱敏 `{{SECRET:...}}`、`${ENV:...}`、`${TOTP:...}`、`Bearer` 与注释/脚本逃逸）；`${ENV:NAME}` 仅在 API 回放发请求时展开，严禁落盘。
- **回环保护**：`serve` 仅绑定 `127.0.0.1`，校验 Host/Origin 与静态路径穿越；设置 `AUTOSKILL_HOST_TOKEN` 后所有写接口强制 Bearer 鉴权。
- **`pw` 命令白名单**：拒绝 `install`/`auth`/`state`/`cookies`/`storage`/`network` 等危险子命令、`--insecure`/`-k`/`--proxy`/`--config` 等参数与 shell 元字符。
