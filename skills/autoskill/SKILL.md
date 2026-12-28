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

通过 `skills/autoskill/autoskill`（Windows 使用 `skills/autoskill/autoskill.cmd` 或 `autoskill.ps1`）、`AUTOSKILL_BLOOD_BIN`，或在仓库根执行 `blood run autoskill_bin.main -- <cmd>`（未构建原生二进制时入口脚本会自动回退到 `blood run`）：

- `project list | add <id> <name> <base_url> | delete <id>`
- `case list [project] | show <project> <case_id> | add-api <project> <case_id> <title> <method> <url> <expect_status> <expect_contains> [body_json] | delete <project> <case_id>`
- `record start <id> <project> <case> <title> [browser_session]` / `step`（`goto|reload|click|fill|select|assert_visible|assert_text|dialog|press|dismiss_modal`）/ `steps <id> <steps.json>`（批量导入长链路）/ `undo` / `cancel` / `stop|finish` / `status [project]` / `help`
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

## 典型闭环工作流（硬门禁，禁止半途停止）

不要测完首页 2–5 步就汇报结束，也不要遇到第 1 个报错就停下来等用户催促！按以下 4 阶段一次闭环跑完：

1. **全量盘点清单（开测前必做）**：
   - 建项目：`project add <id> "<名称>" <base_url>` → `inventory scan <id> <page_id> <url>`
   - 先一次性枚举被测系统的 **全部页面路由 / 核心表单与交互 / 关键 API / 角色边界**，写入任务清单。
2. **分层批量执行（遇到问题先记录，不中断其余模块）**：
   - **UI 长链路用例**：`record start r1 <id> c_e2e "<业务闭环>"` → `record steps r1 steps.json`（或逐条 `record step`）→ `record stop r1`
     - 多层同源 `iframe`（如 Layui 后台弹层）用 `frame>>` 作用域定位（例：`#content-frame >> #layui-layer-iframe1 >> input[name="name"]`），回放自带 4s 轮询等待；避免依赖带动态图标字符的整段页签 XPath。
     - 遇到提示/公告弹窗使用 `dismiss_modal`（只处理可见对话框内明确的关闭控件。不要用它确认、提交或跳过业务步骤）；原生浏览器弹窗使用 `dialog accept|dismiss`；登录后的弹窗规则归档至 `kb`（分类 `modal_dismiss`）。
   - **API 正/反例用例**：`case add-api <id> api_health "<标题>" GET <url> 200 <needle>`（仅断言状态码的弱断言会被拒绝）
   - **全量回放**：`replay <id> <case_id> <run_id>`（UI + API 均跑完；失败项自动归档 `kb` 并继续跑下一条）
3. **硬停止门禁（Stop Gate — 任一项不达标不得宣告完成）**：
   - 页面路由可达率 = `100%`（无白屏、无崩溃）
   - Console Error / 未捕获异常 = `0`
   - 意外 HTTP `4xx`/`5xx`（非负例测试预期）= `0`
   - 核心交互（新增/编辑/查询/删除/边界与负例）均已覆盖且至少 1 条长链路回放通过
   - 所有发现的缺陷已归档至 `kb` 并写入 Bug 清单；`iframe_context_timeout` / `locator_not_found` / `replay_timeout` 单独归类为「脚本/定位器问题（非产品缺陷）」，严禁虚报产品缺陷或隐瞒失败
4. **统一交付 QA 报告**：
   - `report <id> ./交付报告 meta.json` → 产出 **`测试用例.xlsx`**（14 列人类可读）、**`测试简报.md`** 与 **`Bug清单.md`**
   - 回复时必须附带**量化覆盖率摘要**（路由 `X/Y`、交互 `X/Y`、API `X/Y`、Console Error 数、缺陷数）
   - `kb search <id> failure`；需要图形界面时运行 `serve 8787 0` 并访问 `http://127.0.0.1:8787/`

## 安全与边界

- **禁止弱断言**：`kind: "api"` 必须包含响应体内容断言（`expect_contains` 或 `expect_json_key`），UI 回放首步必须是 HTTP/HTTPS 导航且末步必须是断言（`assert_visible` / `assert_text`）。
- **脱敏与防注入**：知识库写入、失败归档与 `pw` 输出均经过 `scrub_text`（脱敏 `{{SECRET:...}}`、`${ENV:...}`、`${TOTP:...}`、`Bearer` 与注释/脚本逃逸）；`${ENV:NAME}` 在 API 回放（请求头/请求体）和 UI 回放（`fill`/`select`）执行时临时展开，严禁将明文凭据写入用例、知识库或 Excel 报告。
- **回环保护**：`serve` 仅绑定 `127.0.0.1`，校验 Host/Origin 与静态路径穿越；设置 `AUTOSKILL_HOST_TOKEN` 后所有写接口强制 Bearer 鉴权。
- **`pw` 命令白名单**：拒绝 `install`/`auth`/`state`/`cookies`/`storage`/`network` 等危险子命令、`--insecure`/`-k`/`--proxy`/`--config` 等参数与 shell 元字符。

## 接口压测

仅在用户明确授权压测目标和流量后，检查已保存 GET 用例的地址及正文或 JSON 断言。执行 `load <project> <case> [requests] [concurrency]`，请求数 1–100（默认 10），并发 1–4（默认 1，不能超过请求数）。单请求超时 3 秒，总预算 30 秒。返回通过、失败、首个错误、总耗时（ms）和平均/P95/最大延迟（µs）。退出码 1 表示有请求失败，2 表示参数、执行或保存异常。未完成的批次不可计入通过。服务端保留最近 100 次完整结果。
