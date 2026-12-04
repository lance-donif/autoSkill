# DeepSeek Harness 接入依据与验证边界

官方项目：https://github.com/deepseek-ai/deepseek-harness

## 插件做什么

为本机数据目录启动 autoSkill v3 看板进程，向 DSH 注册一个技能、三个工具、四个已认证路由和一个命令，并在侧边栏注册两个面板（看板、定时巡检）。面板上半部分是 v3 真实状态的摘要，下半部分 iframe 看板页面。

插件不持有任何业务状态：没有任务绑定、工作流阶段、投递队列、幂等回执或报告重试。v3 的模型是「一个数据目录 = 一个项目」，所有答案都来自 `autoskill_v3` 的 SQLite 状态库、文件系统与浏览器会话。

看板进程同时是定时巡检的时钟：到期的 schedule 由它自己冷启执行，DSH 侧不排第二份周期计划。

## 依据的接口

- `packages/skill/skill/src/index.ts`：`ctx.skills.register`、`SkillRegistration` 与 `resourceBase`。
- `packages/client/modules/README.md`：`package.json` 的 `dsh.client` 与 `./client` 导出。
- `packages/client/tsdown.client.ts`：`window.__ModuleLoader__.load({ id, factory })`。
- `packages/client/ui-layout/src/client/index.ts`：`main` 槽位、`sidebar.panellist` 与 `ctx.layout.selectPanel`。
- `packages/client/ui-conversation`：`conversation.hero.options` 槽位与 `useConversation`。
- `packages/client/ui-tool`：`tool.call.toolview` 槽位。
- `packages/bundle/sdk-app/cordis.patch.yml`：Bundle patch 的 `insert` 格式。
- `ctx.tools.register`（`ToolDefinition`：`parameters` / `output` / `execute` / `presentCall` / `presentResult` / `presentationMeta` / `isConcurrencySafe`）。
- `ctx.connection.fetch.register`（已认证路由代理）与 `ctx.commands.register`。
- `agent.inject`（`skill-invocation` 来源）与 `ctx.workingDirectory.ensure`。

## 宿主层模块

| 文件 | 职责 |
| --- | --- |
| `index.mjs` | 解析运行时、拉起看板、等待 `/api/status` 的实例号匹配、注册技能/工具/路由/命令 |
| `runtime.mjs` | 数据目录、Python 解析（含 `AUTOSKILL_DEV_PYTHON`）、Skill 读取、JSONL 运行日志 |
| `service.mjs` | `/api/host/*` 的薄客户端；错误统一映射为 `{code, message}` |
| `tools.mjs` | `autoskill_read` / `autoskill_task` / `autoskill_browser` 与结果信封 |
| `routes.mjs` | 面板用的已认证代理路由与报告下载 |
| `commands.mjs` | 无参 `/autoskill-v3` |
| `guidance.mjs` | 注入技能正文的宿主约定（v3 语义） |
| `client.js` | 侧边栏面板与工具卡片 |

## 验证边界

- `tests/plugin.test.mjs` 用替身 fetch 验证服务层与工具信封：路由、方法、参数校验、错误映射、浏览器会话命名与请求头。它不等同于真实 DSH 宿主验收。
- `autoskill_v3/test_autoskill_v3.py` 覆盖 v3 核心；宿主面由本地起真实看板进程后逐个接口实测（state / cases / specs / runs / report / bugs / schedules / load-tests / sync / browser）。
- 升级或改动宿主层后仍需在目标 DSH 里实际加载一次插件：确认技能注册、三个工具可调用、面板能连上看板、`/autoskill-v3` 能注入技能。DSH 的 ModuleLoader 会缓存已加载模块，替换插件后需要重新加载或重启宿主。
