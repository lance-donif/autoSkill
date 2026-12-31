---
name: autoskill
description: "Use autoSkill CLI to execute high-quality web functional testing, record and replay reliable UI test cases, triage bugs, and export test reports, cases, and bug lists. Applies to end-to-end web functional verification and regression runs. Do NOT use for API testing, load testing, pure code review, or bypassing third-party CAPTCHAs."
---

# autoSkill

调用 `autoskill` CLI（Linux/macOS: `skills/autoskill/autoskill`，CMD: `autoskill.cmd`，PS: `autoskill.ps1`）执行网页功能测试。共用 `AUTOSKILL_DATA_DIR`（默认 `<tmp>/autoskill-blood-data`）；勿直调 `scripts/*.mjs`。ID 限 `[A-Za-z0-9._-]{1,64}`（禁 `.`/`..`）；网址及特殊参数须加引号。接口与压测见 [接口与压测](references/replay-and-assets.md)。

## 1. 环境、设计与凭据

- **初始化**：先 `project list`，缺失再 `project add <ID> "<名>" <基址>`；开测用 `context [ID]` 一次摸底。仪表盘 `serve 8787 0`（`serve`/`ui` 等价，冲突用 `0 0`）。并发设 `AUTOSKILL_PW_SESSION` 隔离。
- **凭据/验证码红线**：`pw fill` 用 `"$VAR"`；`record step` 固化 `fill`/`select` 必用单引号 `'${ENV:VAR}'`，禁明文入库/日志/截图/报告。`captcha <img>` 仅限自有靶场；第三方验证即停并记未验证。
- **主动设计**：先定规则来源，禁由响应倒推预期。覆盖等价类、边界值与 L4/L9 正交（有约束改决策表/两两覆盖）。用 `design validate|generate <spec.json> [--project ID] [--ai off|intranet_openai]`（默认离线 `off`）。

## 2. 探索与录制规则

- **先验后录**：所有交互先用 `pw` 实操确认成功再 `record step` 固化（`hover` 仅探索）；禁写入快照临时引用，页面变动重跑 `pw snapshot`。
- **定位与断言**：`testid` > 唯一 `css` > `label`/`placeholder`/`text`/`role`/`xpath`。首步必为 HTTP(S) `goto`，末步必为 `assert_text` 或 `assert_visible`；支持同源 `iframe`/开放 `shadowRoot` `>>`（禁跨域）。`screenshot css` 限单一可见元素。
- **容错与批量**：遮罩/弹窗先 `dismiss_modal` 或 `dialog accept|dismiss`；HTML5 气泡用 `pw eval`；连续失败 2 次停试转第 6 节。多步 JSON 可用 `record steps <录制ID> <绝对路径>` 原子追加。

```sh
autoskill record step <录制ID> goto "https://example.org/"
autoskill record step <录制ID> click <方式> "<目标>"
autoskill record step <录制ID> fill <方式> "<目标>" "<值>"
autoskill record step <录制ID> select <方式> "<目标>" "<值>"
autoskill record step <录制ID> assert_text <方式> "<目标>" "<预期>"
autoskill record step <录制ID> assert_visible <方式> "<目标>"
autoskill record step <录制ID> screenshot css "<唯一选择器>"
```

## 3. 完整示例流程

替换实际参数；项目已存在跳过 `project add`，重录/重跑换新 ID。

```sh
autoskill project list
autoskill project add docs "知识库" https://docs.example.org
autoskill record start rec1 docs diagram "核对在线检索流程"
autoskill record step rec1 goto https://docs.example.org/
autoskill pw open https://docs.example.org/
autoskill pw snapshot
autoskill pw eval 'Array.from(document.links).filter(a=>a.textContent.trim()==="知识检索").map(a=>a.getAttribute("href"))'
autoskill pw click 'a[href="/guide"]'
autoskill record step rec1 click css 'a[href="/guide"]'
autoskill pw snapshot
autoskill pw eval 'document.querySelectorAll("figure#online").length'
autoskill record step rec1 assert_text css "figure#online figcaption" "在线检索流程"
autoskill record step rec1 screenshot css "figure#online"
autoskill record step rec1 assert_visible css "figure#online svg"
autoskill record stop rec1
autoskill pw close
autoskill replay docs diagram run1
autoskill report docs
```

## 4. 回放、Hookless 退出码与交付

- **判定与报告**：仅退出码 `0` 且 `status=passed` 算通过；重跑换新 `<运行ID>`。失败查 `kb search <ID> failure` 区分产品 Bug/环境/定位，绝不篡改断言凑绿灯。无论成败执行 `report <ID> [目录] [meta.json]`，核对 `测试用例.xlsx`、`测试简报.md`、`Bug清单.md`。
- **G3-R2-10 退出码**：`0` 通过/封签完成；`42` 路由不可达、零可见控件或 `trie-plan --shrink-to` 缩小冻结分母；`43` `case lint-ast` 拦截 `AST_E01..E06`；`44` `trie-autopilot` 达批上限（带 `next_cursor` 供 `--resume <cursor>`）或 `report --seal` 有未完成项；`45` `--yield-on-bug` 命中真实 Bug（`BUG_YIELD`）或 `--gate canary` 等价率 `<100%`；`46` `--seal` HMAC 校验失败。

## 5. 命令速查

```sh
autoskill version
autoskill doctor
autoskill serve [端口] [最大请求数]
autoskill project list
autoskill context [项目ID]
autoskill case lint-ast <文件或JSON>
autoskill record start <录制ID> <项目ID> <用例ID> "<目的>"
autoskill locator-lock <项目ID> <URL或路由...>
autoskill trie-plan <项目ID> [--routes ...] [--shrink-to N]
autoskill trie-autopilot <项目ID> [--max-routes K] [--resume <cursor>] [--yield-on-bug]
autoskill replay <项目ID> [<用例ID> <运行ID>] --mode standalone|trie [--gate canary]
autoskill inventory scan <项目ID> <页面ID> <完整URL>
autoskill kb search <项目ID> <关键词>
autoskill design validate <spec.json>
autoskill pw open <完整URL>
autoskill captcha <图片.png>
autoskill report <项目ID> [输出目录] [--seal]
```

## 6. 排障与安全红线

- **`doctor` 码 / 子命令**：`0` 就绪；`3` 无浏览器；`4` 目录不可写；`5` 无 `agent-browser`。其他常用子命令：`project add|delete`、`case list|show|delete`、`record step|steps|undo|cancel|stop|status`、`kb list|upsert|scrub|delete`、`design generate`、`pw snapshot|click|fill|select|press|hover|eval|reload|close`、`serve|ui`、`help`。
- **库与录制异常**：`db_read_failed`/`db_write_failed` 查 CLI 或 `/api/data/status`，禁直接 SQL 与清库；`recording_id_exists` 为 `recording` 则续录，否则换 ID；`invalid_step_in_batch` 按 `index` 整批重交；`duplicate_run_id` 换新 ID。
- **`pw` 黑名单拦截（`denied_playwright_command` / `denied_playwright_flag`）**：`validate_pw_command` 为黑名单（禁用 `install`、`uninstall`、`upgrade`、`update`、`doctor`、`skills`、`connect`、`dashboard`、`auth`、`state`、`cookies`、`storage`、`network`、`record`、`flow`、`mcp`、`chat`、`batch`、`pdf`、`har`、`download`、`profiles` 及 `--proxy`/`--cdp`/`--state`/`--profile`/`--session-name`/`--action-policy`/`--download-path`/`--config` 等参数）。严禁绕过；无法覆盖时 `autoskill pw close`（未完成录制则 `record cancel`）并记录未验证范围。
- **质量红线**：仅用 `autoskill` CLI，不换工具、不篡改断言、凭据仅用 `${ENV:NAME}`。
