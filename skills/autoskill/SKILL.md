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
- `record start <id> <project> <case> <title> [browser_session]` / `step` / `steps <id> <steps.json>`（批量导入长链路）/ `undo` / `cancel` / `stop|finish` / `status [project]` / `help`
- `replay <project> <case> <run_id>`（自动识别：`kind: "api"` 走 `http` 客户端回放，UI 录制走 `playwright-cli` 回放）
- `inventory list <project> | scan <project> <page_id> <url>`
- `kb list [project] | upsert <project> <category> <title> <content> | search <project> <query> | delete <id> | scrub <text>`
- `pw | run-pw <subcommand> [args...]`（经安全校验后直接转发给 `playwright-cli`）
- `captcha <image.png>`（本地 `codepawl/marrow` 纯 Blood `.pt2` 推理识别自有测试靶场字母数字验证码，零 `onnxruntime-web`；仅限授权测试站点，禁止绕过第三方反爬/人机验证）
- `report <project> [out_dir] [meta.json]`（导出面向测试同学的 14 列人类可读 `测试用例.xlsx`、`测试简报.md` 与 `Bug清单.md`）
- `serve | ui [port] [max_reqs] [data_dir]`（默认 `127.0.0.1:8787`，托管 `frontend/` 并转发 `/api/*`；`POST /api/runs` 支持触发真实回放）
- `context <project_id> [data_dir]` / `doctor [data_dir]` / `version` / `help`

> 数据库路径通过 `AUTOSKILL_DATA_DIR` 指定（默认 `<tmp>/autoskill-blood-data/autoskill.db`）。详见 [commands.md](references/commands.md)、[flow.md](references/flow.md)、[browser-recording.md](references/browser-recording.md)、[replay-and-assets.md](references/replay-and-assets.md)、[environments-and-accounts.md](references/environments-and-accounts.md)、[troubleshooting.md](references/troubleshooting.md)。

## 真人 QA 深度测试与交付规范

不要只做 2–5 步的浅层冒烟查询！测试新功能或回归老功能时，像真人高级测试工程师一样完整覆盖：

1. **等价类（有效 + 无效）**：正常输入、格式错误、缺失必填、非法枚举、未登录/越权请求。
2. **边界值**：空值、`0`、负数、`1`、最大库存/配额、超限 `+1`、超长字符串、特殊字符。
3. **正交 / 组合场景**：规格 × 数量 × 优惠券 × 地址 × 配送/支付方式 × 角色/状态组合。
4. **有状态长链路 E2E（按业务复杂度设计 30–100+ 步）**：使用 `record steps <id> <steps.json>` 批量写入完整状态流转链路（如登录 → 搜索/筛选/排序 → 选规格加购 → 改量/超限/删项 → 优惠券 → 地址 → 结算下单 → 库存扣减核验 → 取消回补 → 后台核验与数据清理），不得只停留在打开列表页看表头。
5. **UI + API 交叉校验与缺陷挖掘**：同时覆盖 UI 流程用例与核心数据/状态接口用例（401/404/422 负例 + 业务计算/库存/幂等断言），发现任何异常都真实记录并归档至知识库。
6. **面向测试同学的 Excel 交付铁律**：完成后执行 `report <project> [out_dir] [meta.json]` 导出 **`测试用例.xlsx`**（14 列）、**`测试简报.md`** 与 **`Bug清单.md`**。用例标题、前置条件、操作步骤与预期结果必须用**真人可读的业务语言**（如「点击「加入购物车」按钮」「输入数量 2」），**严禁写入 XPath、`//div...`、`css=...`、`#id`、`data-testid`、`@e12` 等技术定位串**（技术定位只保留在 `autoskill.db` 的回放步骤中）。

## 典型工作流

1. **建项目 & 盘点页面**：`project add shop-demo "星选商城" http://127.0.0.1:8792` → `inventory scan shop-demo home http://127.0.0.1:8792/`
2. **探路 & 设计深度用例（UI 长链路 + API 正/反例）**：
   - **UI 用例**：`record start r1 shop-demo c_e2e "下单与库存闭环"` → `record steps r1 steps.json`（或逐条 `record step`） → `record stop r1`
   - **API 用例**：`case add-api shop-demo api_health "健康检查" GET http://127.0.0.1:8792/api/status 200 ok`（仅断言状态码的弱断言会被拒绝）
3. **执行回放（正/反基线）**：
   - `replay shop-demo c_e2e run_ui_1`（通过返回 `0`，断言失败返回 `1` 并输出步骤序号、目标与脱敏报错摘要，同时归档知识库 `failure`）
   - `replay shop-demo api_health run_api_1`
4. **导出 QA 交付物 & 检索知识库**：
   - `report shop-demo ./交付报告 meta.json`
   - `kb search shop-demo failure`
   - 需要图形界面时再运行 `serve 8787 0` 并访问 `http://127.0.0.1:8787/`

## 安全与边界

- **禁止弱断言**：`kind: "api"` 必须包含响应体内容断言（`expect_contains` 或 `expect_json_key`），UI 回放首步必须是 HTTP/HTTPS 导航且末步必须是断言（`assert_visible` / `assert_text`）。
- **脱敏与防注入**：知识库写入、失败归档与 `pw` 输出均经过 `scrub_text`（脱敏 `{{SECRET:...}}`、`${ENV:...}`、`${TOTP:...}`、`Bearer` 与注释/脚本逃逸）；`${ENV:NAME}` 在 API 回放（请求头/请求体）和 UI 回放（`fill`/`select`）执行时临时展开，严禁将明文凭据写入用例、知识库或 Excel 报告。
- **回环保护**：`serve` 仅绑定 `127.0.0.1`，校验 Host/Origin 与静态路径穿越；设置 `AUTOSKILL_HOST_TOKEN` 后所有写接口强制 Bearer 鉴权。
- **`pw` 命令白名单**：拒绝 `install`/`auth`/`state`/`cookies`/`storage`/`network` 等危险子命令、`--insecure`/`-k`/`--proxy`/`--config` 等参数与 shell 元字符。
