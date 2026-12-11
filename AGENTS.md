# AGENTS.md

Node.js 24（v24+）项目。规则尽量写在脚本里；**每次迭代完成前必须同步更新本文件**（新增命令、删掉过期规则、能脚本化的规则直接写进脚本）。

## 常用命令

```sh
# 1. 初始化依赖（含静态检查子目录）
npm ci --offline=false --ignore-scripts
npm ci --prefix .github/landmines --offline=false --include=dev --ignore-scripts

# 2. 一键运行动态工作流多阶段并行门禁 / 增量全门禁（约 5s）与全规则检查
npm run workflow
npm run check:fast
npm run check

# 3. 静态检查与预览构建
npm run lint:landmines                                       # Oxlint 规则检查
node scripts/code-review.mjs check                           # 10 条仓库/接口/UI/Mock/防假落地安全审查规则
node scripts/audit-skill-full.mjs                            # Skill、正交设置与录制契约
node scripts/build-pages-preview.mjs                         # 重新生成 GitHub Pages 静态预览

# 4. Biome 2.6.7 静态检查（PowerShell 需先设 $env:NPM_CONFIG_OFFLINE='false'）
npx -y @biomejs/biome@2.6.7 check

# 5. 本地启动 CLI / 仪表盘 / 示例靶场
node skills/autoskill/app/autoskill/main.mjs --help
node skills/autoskill/app/autoskill/main.mjs dashboard --port 8787
node skills/autoskill/examples/shop-demo/server.mjs --port 8792 --bugs all
node skills/autoskill/examples/agent-studio/server.mjs --port 8793 --login --bugs delete_noop,edit_not_saved  # 智能体工作台靶场（可选登录+验证码与 Bug 开关）

# 6. 本地 DSH 驱动：不依赖 DSH，原样暴露模型看到的三个工具（盲测/复现用）
node scripts/dsh-harness.mjs prompt                                   # 输出模型能看到的全部引导（SKILL + 宿主引导 + 工具契约）
node scripts/dsh-harness.mjs serve --workspace <临时目录> [--idle-ttl-ms N] [--pace-ms N] [--headed]
node scripts/dsh-harness.mjs call autoskill_browser '{"args":["open","http://127.0.0.1:8793/"]}'
node scripts/dsh-harness.mjs stop
```

环境变量：`AUTOSKILL_BROWSER_IDLE_TTL_MS`（浏览器空闲关窗时长，默认 30 分钟）、`AUTOSKILL_CHROMIUM`（指定 Chromium）、`AUTOSKILL_AGENT_BROWSER`（指定录制器）、`AUTOSKILL_BROWSER=system`（回放用系统 Chrome）、`AUTOSKILL_DSH_SDK_ROOT`（启用真实 DSH SDK 集成测试）、`AUTOSKILL_JEV_API_KEY`（TypeSafe Jev 密钥，优先于「回放设置」里保存的值；密钥不进仓库）。

## 硬性铁律（仅保留脚本无法替代的部分）

1. **每次迭代更新 `AGENTS.md`**：改动功能、命令或约束时同步精简/更新本文件；凡可机械判定的约束一律写进 `scripts/check-rules.mjs`、`scripts/review_rules/` 或 `tests/`，不堆文字。
2. **分支与发布**：远端只保留 `main`；发布时同步版本号到 `package.json`、`package-lock.json` 和 `skills/autoskill/app/autoskill/server/app.mjs`，推 `v*` 标签由 `.github/workflows/release.yml` 构建并验收 Windows x64 / Linux x64 / Linux ARM64 离线包。
3. **产品三件事与边界**：autoSkill 聚焦（1）AI 调封装 CLI 写并执行测试，（2）交付 14 列 Excel 用例与 Markdown 报告/Bug 清单，（3）复盘沉淀 UI/接口自动化用例与项目知识库。流程细节以 [SKILL.md](skills/autoskill/SKILL.md) 为准。
4. **语言、明文凭据与 UI**：CLI/仪表盘/Skill/文档用中文，`skills/autoskill/app/autoskill/` 内代码注释用英文；**密码与各类凭据全程直接明文填写、录制、落盘入库与回放，不加密、不做自动脱敏转义、不拦截明文保存**；UI 仅使用 `tokens.css` 变量与紧凑布局。
5. **严禁任何非 Mock 地址与账号密码**：仓库内（源码、单测、示例靶场、静态预览、文档、报告、`.xlsx` 证据及 Git 提交记录）**禁止出现任何真实或第三方业务域名、非本机回环 IPv4、非 Mock 账号密码/密钥或个人邮箱**。所有测试与示例地址必须使用本机回环（`127.0.0.1` / `localhost` / `::1`）或 RFC 保留 Mock 域名（`*.example` / `*.example.com` / `*.example.org` / `*.example.net` / `*.invalid` / `*.test` / `*.localhost`）；所有示例与单测账号、密码、Token 及邮箱必须以 `mock` 显式命名（如 `mock_user`、`MockPass!001`、`mock-token-001`、`mock_user@example.test`）。仅构建拉包脚本、锁文件、标准 XML/JSON Schema 及本仓库 `github.com/lance-donif/autoSkill`（含 `lance-donif.github.io/autoSkill`）允许按路径白名单引用基础设施域名，由 [scripts/review_rules/mock-only.mjs](scripts/review_rules/mock-only.mjs) 强制拦截。
6. **静态检查强度**：保持 `biome.json` 与 `.oxlintrc.json` 强度，不做无关批量格式化。
7. **严禁假落地与多智能体作弊**：任何新增生产模块必须真实接入 CLI/Server/Replay 主调用链（严禁“只写工具函数 + 单测自嗨”的零入度死代码孤岛）；任何新增 IR 动作/断言必须在 `ir.mjs`、`replay/ui.mjs`、`replay/codegen.mjs` 三端同步闭环；多智能体开发必须遵循「隔离 Worktree 并行编码 → 主链路接线门禁（[scripts/review_rules/no-fake-wiring.mjs](scripts/review_rules/no-fake-wiring.mjs)）」闭环。


## Efficient Code Reading & Editing (Prefer CLI Batching)
- **Reading**: Limit `read_file` to inspecting images/PDFs or skimming the overall structure of 1–2 unfamiliar files. When checking multiple files or targeted lines, do not chain `read_file` calls—locate line numbers with `git grep -n` first, then fetch only the relevant ranges in a single `run_command` (`sed -n`).
- **Editing**: Limit `edit_file` to small, localized changes (1–2 files, 1–2 hunks each). Never queue multiple `edit_file` calls for **3+ hunks in the same file** or across **3+ files**—use a single `python3 - <<'PY'` batch replacement script with uniqueness assertions instead.
- **Context Isolation & Dynamic Workflows (`/run-workflow`)**: Follow the Antigravity Dynamic Workflows architecture whenever a task splits across independent modules/files, staged `test -> fix -> verify` steps, or `Persistent Reviewer -> Parallel Fixers -> Same-Reviewer Confirm` loops:
  - **Five Primitives**: Use named phases (`phase(name)` + `log(...)`), `parallel(items, fn)` (order-preserving with fail-fast cancellation), `pipeline(items, fn)` (sequential stateful steps), `agent(prompt, schema, ...)` (strict JSON Schema output validation so file reads and test logs stay out of the main conversation), and `await trajectory(...)` when needed.
  - **Isolated Parallel Editing (`workspace="branch"`)**: Assign an isolated Git worktree per parallel coding agent so concurrent edits and `npm run check:fast` runs never overwrite each other.
  - **Persistent Multi-Turn Review Loop & Anti-Cheat Gate**: Keep the same zero-context Reviewer agent handle across phases (`Persistent Reviewer -> Parallel Worktree Fixers -> Same-Reviewer Re-verify`) and enforce [scripts/review_rules/no-fake-wiring.mjs](scripts/review_rules/no-fake-wiring.mjs) before re-verification so unwired modules or unimplemented IR branches never slip through.
  - **Repo Execution**: Use Antigravity `/run-workflow` in IDE/CLI (keep any saved `.py` scripts outside `skills/`, `scripts/`, and `tests/`, e.g. under `.antigravity/workflows/`, to honor the Node 24 zero-Python rule) or run the built-in Node 24 engine via `npm run workflow` ([scripts/run-workflow.mjs](scripts/run-workflow.mjs) + [dynamic-workflow.mjs](skills/autoskill/app/autoskill/dynamic-workflow.mjs)).

### Few-shot: Reading Multiple Locations
Bad: Calling `read_file` repeatedly across target files.
Good: Extracting exact line ranges in one command.
sh
sed -n '45,65p; 210,230p' apps/server/src/a.ts; echo '---'; sed -n '10,35p' apps/server/src/b.ts


### Few-shot: Multi-hunk / Multi-file Editing
Bad: Firing parallel `edit_file` calls against the same file or many files.
Good: Single-quoted heredoc (`<<'PY'` to prevent shell `$` / backtick expansion) with `assert count == 1`.
sh
python3 - <<'PY'
from pathlib import Path

def edit(path: str, reps: list[tuple[str, str]]) -> None:
    p = Path(path)
    s = p.read_text()
    for old, new in reps:
        assert s.count(old) == 1, f"{path}: count={s.count(old)} for {old[:80]!r}"
        s = s.replace(old, new, 1)
    p.write_text(s)

edit("apps/server/src/a.ts", [
    ('import { Foo } from "./Foo.ts";\n', ""),
    ("  readonly foo: Foo;\n", ""),
])
edit("apps/server/src/b.ts", [
    ("run(scope, foo)", "run(scope)"),
])
PY

## 规则对应脚本

| 规则类别 | 执行脚本 |
| --- | --- |
| 版本一致、文档链接、`AGENTS.md` 命令有效性、远端单分支 | [scripts/check-rules.mjs](scripts/check-rules.mjs) |
| TypeSafe Jev：DSH `["auto","目标"]` 连续点击（复用 click 录制链路，输入框、删除/提交类按钮、到达目标时交回）与回放自愈（仅操作步骤、置信度 ≥ 0.8、断言不自愈、不回写用例，运行详情标「AI 自愈」）；密钥在「回放设置」或环境变量 | [jev.mjs](skills/autoskill/app/autoskill/jev.mjs) / [jev-explore.mjs](skills/autoskill/app/autoskill/jev-explore.mjs) / [replay/heal.mjs](skills/autoskill/app/autoskill/replay/heal.mjs) |
| 多阶段并行动态工作流编排（Discover → Parallel Audit → Verify） | [scripts/run-workflow.mjs](scripts/run-workflow.mjs) / [dynamic-workflow.mjs](skills/autoskill/app/autoskill/dynamic-workflow.mjs) |
| 严禁非 Mock 域名、非回环 IPv4、非 Mock 账号密码/密钥与个人邮箱 | [scripts/review_rules/mock-only.mjs](scripts/review_rules/mock-only.mjs) |
| 严禁生产模块假落地孤岛与 IR 动作/断言三端未闭环（多智能体防作弊门禁） | [scripts/review_rules/no-fake-wiring.mjs](scripts/review_rules/no-fake-wiring.mjs) |
| 零 Python 残留、锁文件固定版本、CI 引用、API/UI/紧凑导航 | [scripts/code-review.mjs](scripts/code-review.mjs)（`scripts/review_rules/`） |
| CSS `tokens.css`、CLI 文档覆盖、英文注释、LF/空格 | [tests/conventions.test.mjs](tests/conventions.test.mjs) |
| Skill 契约、正交设置、1080p、SQLite WAL/索引 | [scripts/audit-skill-full.mjs](scripts/audit-skill-full.mjs) |
| 找路回退、粘性原预期、目标元素截图防呆 | [tests/runoob-guardrails.test.mjs](tests/runoob-guardrails.test.mjs) |
| 三级拆分、控件采集与覆盖率阻断门禁 | [tests/coverage-gate.test.mjs](tests/coverage-gate.test.mjs) |
| UI 用例非空 actions/断言与字段别名归一（`type`/`kind`/`selector`/`value`）、登录前置与冷启阻塞原因透传、显式 `actions` 入库清草稿与 `plan`/`submit` 浏览器保活、`plan write` 覆盖门禁、`strict` 门禁 `SMOKE_CASES`/`COVERAGE_GAP`、完整计划才可出报告、`from_browser_draft` / `requirements.json` 自愈 | [tests/case-quality-guardrails.test.mjs](tests/case-quality-guardrails.test.mjs) / [tests/coverage-gate.test.mjs](tests/coverage-gate.test.mjs) |
| 25 项用户可触发核心 Bug 全真 E2E 回归（含跨源 `open` 与 `A->B->A` 切换、`plan.append` 写配额清零、5 套定位器统一、`GET /api/cases` 批处理缓存、`GET /api/status` 缓存、`wakeWorkers` 即时唤醒、深色对比度与 390px 移动端防溢出、`login_draft` 落盘、`click/snapshot` URL 同步、连续未保存 `click` 只提醒不拦截、`non_product_issue` 禁清空草稿与禁误放行、`stillSignedIn` 防假重登、真 Bug 闭环自动关窗、`design_*` 报告自动读取、`pre-step` 上下文去重、YAML 引号与 `invocation`、`engineIdentity` 缓存、监视文件 FIFO 淘汰、`role=button[name="..."]` 与 `codegen` 分页总数、UI `B06`/`B07`） | [tests/real-user-bugs-e2e.test.mjs](tests/real-user-bugs-e2e.test.mjs) |
| 第 3 波 9 项用户可触发核心 Bug 全真 E2E 回归（`replay/api` `merge_cookies` 新登录 Cookie 覆盖旧录制 Cookie、中文金额/数量单位解析、`formula_equals`/`table_sum_equals` 读取表单 `<input>` 值、`settleFocus` 数组深度比较消除 1.5s 假卡顿、`wait_hidden`/`hidden` 元素卸载容错、`upload` 缺失变量精确归类、`Tabs.sync` 瞬时空 URL 容错、`POST /api/load-tests` `mode=performance` 兼容 `iterations`、Dashboard 用例编辑器支持 `upload`/`dialog`/`not_contains`/`enabled`/`disabled`） | [tests/wave3-user-bugs-e2e.test.mjs`, `tests/wave4-user-bugs-e2e.test.mjs](tests/wave3-user-bugs-e2e.test.mjs) |
| 静态预览与 CLS/Core Web Vitals 稳定性 | [tests/dashboard-cls-mcp.mjs](tests/dashboard-cls-mcp.mjs) / [tests/dashboard-e2e.test.mjs](tests/dashboard-e2e.test.mjs) |
| 多需求交付目录迁移与工作簿防误覆盖保护（子目录已存在工作簿时拒覆盖并避让未追踪目录，即使传入 `--overwrite-delivery` 亦不替换旧工作簿） | [tests/plans-delivery.test.mjs](tests/plans-delivery.test.mjs) |
| DeepSeek V4 (128K) 主 Skill 与 DSH 宿主引导去重瘦身、双宿主路由正交分流及 `plan.write`/`case.submit` 最小合法 JSON 载荷契约 | [skills/autoskill/SKILL.md](skills/autoskill/SKILL.md) / [tests/plugin.test.mjs](tests/plugin.test.mjs) |
| DSH `invocation` 双布尔字段（`userInvocable`/`modelInvocable`）与技能注册失败原子回滚 | [plugin/index.mjs](plugin/index.mjs) / [tests/plugin.test.mjs](tests/plugin.test.mjs) |
| DeepSeek-V4-Flash 128K 量化版 Skill 拆分、浅层 `payload` Schema、报错 `[最小合法示例]` 自愈、多处 `plan.write` 骨架统一校验、`browserConfig.chrome()` 系统浏览器回退、`HostService.task()` 同操作 `validation_error` 重试放行与 `case.submit` 零入库 `[未入库告警]` | [plugin/host-tools.mjs](plugin/host-tools.mjs) / [tests/plugin.test.mjs](tests/plugin.test.mjs) |
| `#/cases` 展示待验真/阻塞/未通过候选用例（`GET /api/cases?include_candidates=1`）、详情抽屉（`GET /api/candidates/{id}/cases/{cid}`）与一键重跑转正（`POST /api/candidates/{id}/rerun`） | [skills/autoskill/app/ui/js/pages/cases.js](skills/autoskill/app/ui/js/pages/cases.js) / [tests/server-api.test.mjs](tests/server-api.test.mjs) / [tests/dashboard-e2e.test.mjs](tests/dashboard-e2e.test.mjs) |
| 无计划直测闭环：移除 `#/case-plans` 设计页与 `plan_required` 前置门禁；登录用例全项目唯一去重（1 条）；DSH `case.submit` 当场做 1 次 `trigger='candidate'` 冷启回放（`#/runs` 保持为空，通过即入正式库；登录用例还没验过或显式传 `defer_verify:true` 时退回“先暂存、`report.build` 时整批验”），`report.build` 只补验剩下的并输出 14 列 Excel + 测试报告 `.md` + Bug 清单 `.md` | [tests/direct-test-workflow-e2e.test.mjs](tests/direct-test-workflow-e2e.test.mjs) / [tests/dashboard-e2e.test.mjs](tests/dashboard-e2e.test.mjs) |
| DSH 直测跑通与增删改查完整性：数据链（`{{random}}` 本轮固定 + 实际值反向模板化 + 后续用例自动挂 `setup_cases`）、按已录动作判定增删改查并在状态栏点名缺口、`report.build` 缺口只退回 1 次且同键可重入（验真超时续等/受阻重试）、顶层 `status`/`incomplete_reasons` 如实状态、登录重复提交自动复用、空闲 30 分钟关窗且任何调用都续期、连续 3 次浏览器超时转 `BLOCKED` 放行、模型工具面隐藏 `plan.*`、他会话旧计划不再拉回计划流程、仅有框架点击监听的裸元素（Vue 3 `_vei` / React props / Vue 2 组件根）进快照拿到 `@eN`、会话摘要仅在实质变化时重发；页面视图：`["snapshot"]` 默认是带文字的整页（上限随「DSH 压缩优化」档位：关 3,600 / 128K 8,000 / 256K、1M 16,000 字符，超限保留头尾并写明省略行数，页面没变不重发）、动作结果带 `changes`（按内容逐行比较，新行带可用 `@eN`）与 `messages`（一闪而过的提示）、同一控件内的遮挡改点遮挡物并照此录制、多个匹配优先点得到的那个、`text=` 去必填星号与唯一包含回退、未保存步骤只在进度行提醒不拦截、`["restart"]` 清掉本条并重载起始页、浏览器步骤只挂一行 `[进度]`；页面功能缺口：除增删改查四个动词外，按已访问页面上“没有任何已保存用例操作过的控件”（按钮/开关/标签页/下拉/输入框，去掉取消、分页、全局导航）点名 `page_gaps`，写进下一步提示、进度行和 `report.build` 的那一次退回（状态切换如发布/下线、配置页的每一项配置都靠它催）；浏览器原生弹窗：录制器一律带 `AGENT_BROWSER_NO_AUTO_DIALOG=1`（0.43.0 自带的自动确认会让页面挂住 30 秒并被换成空白页），“离开此网站？”与 `alert` 由服务端点掉并写进 `messages`，`confirm`/`prompt` 在结果的 `dialog` 字段交给模型用 `["dialog","accept"|"dismiss"]` 处理，录制时把 `dialog` 步骤排到触发它的动作之前（回放要先知道答案），DSH 动作后不再调 `get url`（弹窗打开时它会挂 30 秒） | [tests/dsh-flow-repro.test.mjs](tests/dsh-flow-repro.test.mjs) / [tests/dsh-crud-e2e.test.mjs](tests/dsh-crud-e2e.test.mjs) / [tests/dsh-page-view-e2e.test.mjs](tests/dsh-page-view-e2e.test.mjs) / [scripts/dsh-harness.mjs](scripts/dsh-harness.mjs) |
| 录到的就能回放（保存即验证）：DSH 录制只存 XPath（按 testid/id/占位文字/aria-label/自身文字/所属标签/弹窗或带 id 的祖先生成，逐个验证“只命中这一个元素”才记录，只在可见元素里唯一的带 `visible:true`，另附 1 条位置路径兜底）；同源 iframe 里的控件带 `context:[{kind:'frame'}]`，iframe 里的提示消息与整页文字同样读得到，`text=`/选择器点 iframe 里的元素走真实鼠标坐标（录制器的 `frame` 命令对同源 iframe 不可用），其余操作提示改用 `@编号`；列表把名称截短（随机串前几位 + 省略号）时录成 `{{random_head:N}}`（`ir.mjs` 与导出脚本同步支持）；`contains` 断言的目标已消失或写错时，按动作完成时出现过的提示或整页文字判定并改记为整页断言；断言没通过时进度行不再催保存，`case.submit` 拒收，除非 payload 带 `bug:"实际现象"`（记为产品缺陷，永不入正式库，进 Bug 清单）；保存时当场回放，返回 `verdict`（`passed` 入库 / `bug` / `redo` 撤回本次并保留本条操作让模型改一次 / `needs_fix` 第二次仍不过记为待修复 / `blocked`、`pending` 留到出报告时再验），模型侧只看到一行 `[回放]`；已保存未出报告时 `gate=PENDING_REPORT`、`can_stop=false`；`report.build` 返回 `outcome`（入库数、产品缺陷、没通过回放的用例）并渲染成 `[交付]` 行；增删改查判定在“录到的操作做得到”的前提下认标题里的动词（图标按钮、占位文字搜索框），只路过一次的页面不再点名没测的控件；回放定位上下文在页面跳转瞬间读取失败改为可重试；带 `plan` 绑定的提交保持旧约定（失败记为该计划用例的 Fail 结果，不走 `verdict`/`redo`） | [tests/dsh-replay-fidelity-e2e.test.mjs](tests/dsh-replay-fidelity-e2e.test.mjs) / [tests/dsh-crud-e2e.test.mjs](tests/dsh-crud-e2e.test.mjs) / [tests/fixtures/portal-range.mjs](tests/fixtures/portal-range.mjs) |
| 交付报告：结果表有“受阻”行且不再把受阻算进未执行、时间用本机时区、交付目录里的 Markdown 链接指向同目录的工作簿、没通过回放的用例单列在测试报告的「待修复用例（不是产品缺陷）」、项目交付的 Bug 清单只展开产品缺陷；测试报告“账号”取登录用例里填的账号（第一个不是密码/验证码的输入框），DSH 直测用例的“前置条件”自动写明“已按登录用例 X 登录系统（账号 …）”与沿用数据的前置用例，自动补的“账号登录前置”用例带真实步骤与预期；`#/cases` 步骤详情不显示任何定位（主定位与备选定位），只显示动作、控件名称、输入值与预期 | [task-markdown.mjs](skills/autoskill/app/autoskill/task-markdown.mjs) / [task-bugs.mjs](skills/autoskill/app/autoskill/task-bugs.mjs) / [tests/dashboard-e2e.test.mjs](tests/dashboard-e2e.test.mjs) |
| 测试清单与中断续测：`scope.set`（`POST /api/scope/set`）登记清单——`file` 传用户给的 `.xlsx` 用例表由服务端读成条目（标题/模块/前置/步骤/预期），`.docx`/`.md`/`.txt` 需求文档按 6,000 字符分页返回文字、由模型列成 `items` 再登记；`case.submit` 带 `item:<编号>` 勾选并沿用清单原文，不带时按标题匹配；状态栏倒数“清单已测 3/12”并给出下一条的步骤与预期；有清单时以清单为范围（不再点名增删改查与页面控件），`report.build` 首次按未测条目退回一次、无 `reason` 时记 `scope_remaining`；清单按项目存在 `.local/test-scope/`，新会话 `open` 同一网址时返回 `saved_cases` 并接着倒数，重登同一清单保留已勾选；会话没调 `report.build` 就中断时，浏览器空闲关窗后再静默同样时长（限 10 秒–10 分钟，期间任何调用都取消）才自动验真已保存用例并出报告，回来接着测的会话不受影响 | [test-scope.mjs](skills/autoSkill/app/autoSkill/test-scope.mjs) / [tests/dsh-flow-repro.test.mjs](tests/dsh-flow-repro.test.mjs) |
| 「回放设置」里的「DSH 压缩优化」开关与 128K / 256K / 1M 三档（`PUT /api/settings` 的 `dsh_compaction`）：插件每 5 秒读取选择，经 DSH 自带 `configEditor` 改写 `compaction-basic` 的 `headroomTokens`/`maxTokens`（16K/8K、32K/16K、64K/32K），关闭时只撤销本功能写入的值，结果经 `POST /api/host/compaction-state` 回报并显示在菜单里；桌面版 DSH 把 `compaction-basic` 置为停用、压缩走会话预设，开关改不到时直接回报中文原因且不再重试 | [plugin/host-compaction.mjs](plugin/host-compaction.mjs) / [tests/dsh-compaction-toggle.test.mjs](tests/dsh-compaction-toggle.test.mjs) |
| 设置页与数据管理页一键「清空用例与缓存」（`POST /api/data/clear` → `dataStore.clearData`）：弹窗确认范围后清空数据库用例/运行/结果/宿主绑定、`.local/*` 缓存与证据库、`autoSkill交付/`，并按选项清理 `projects/*`、`credentials.json` 与 `~/.autoskill/maintenance` 锁缓存（保留 `settings.json` 与 `data-root.json`，Windows 中文路径使用 `unlinkSync`/`rmdirSync` 递归删除规避 Node 24 `rmSync` 静默跳过） | [skills/autoskill/app/autoskill/data-store.mjs](skills/autoskill/app/autoskill/data-store.mjs) / [tests/data-sync-share.test.mjs](tests/data-sync-share.test.mjs) |
| `#/cases` XPath/CSS 控件名提取、`#/runs` 行与详情冗余提示清理、`最近执行` 胶囊等宽对齐、窄屏桌面顶部导航栏与手机端折叠切换 | [skills/autoskill/app/ui/js/pages/cases.js](skills/autoskill/app/ui/js/pages/cases.js) / [skills/autoskill/app/ui/css/base.css](skills/autoskill/app/ui/css/base.css) / [tests/ui-feedback-fixes-e2e.test.mjs](tests/ui-feedback-fixes-e2e.test.mjs) |
| 跨源 iframe（OOPIF）录制/读取/断言回退、`frame_enter`/`frame_exit` 自动插步与 AI 流式回复等待 `wait ai`（`wait_ai_idle`，实测耗时 + 120s 回放超时） | [skills/autoskill/app/autoskill/recorder/context.mjs](skills/autoskill/app/autoskill/recorder/context.mjs) / [skills/autoskill/app/autoskill/browser-draft.mjs](skills/autoskill/app/autoskill/browser-draft.mjs) / [tests/cross-origin-iframe-ai-wait-e2e.test.mjs](tests/cross-origin-iframe-ai-wait-e2e.test.mjs) |
| 路径前置（进入页面用例自动作为同页用例的 `setup_cases`，Excel/详情展开完整步骤）、空草稿 `open` 改起点、宿主会话 ID 归一化、零业务用例拦截（`report.build` 先拦 `unsaved_steps`，再按 `no_business_cases` 退回一次）、Iframe 节点断言改写 | [tests/dsh-path-reuse-e2e.test.mjs](tests/dsh-path-reuse-e2e.test.mjs) |
| 子框架续录前导与遮罩点击防呆：上一条用例保存后浏览器停在它点开的子 iframe（网址不变）时，草稿记下 `entry`（该用例从起始页回放的全部动作），下一条以 `frame_enter` 开头且没有挂路径/数据链前置时，`case.submit` 把“点开该 iframe 之前的动作”补到本条最前面（`open`/`restart`/`reload`/`close` 清掉 `entry`）；只在已打开的 iframe 里点击不再提示“已进入新页面”，也不再被当成「进入XX页」路径；`@eN` 按位置回退定位时跳过盖在上面的整页遮罩，被遮罩挡住的点击不再改点遮罩/弹窗正文并报成功，而是报错并点名弹窗标题与按钮；Layui 的 `layer.msg`/`layer.tips` 提示进 `messages` | [server/app.mjs](skills/autoSkill/app/autoSkill/server/app.mjs) / [browser-draft.mjs](skills/autoSkill/app/autoSkill/browser-draft.mjs) / [replay/dom.js](skills/autoSkill/app/autoSkill/replay/dom.js) / [recorder/dom-discover.mjs](skills/autoSkill/app/autoSkill/recorder/dom-discover.mjs) |
| 子 iframe 就绪等待与第二层 iframe：回放在进入子 iframe（`frame_enter`）后、以及每次点击/输入/按键前，对页面上每个可见且还没等过的子 iframe 等它加载完成（`load`，再等网络空闲最多 5 秒；每个 iframe 文档只等一次，单次动作最多 10 秒并给动作留 3 秒，一直轮询的 iframe 只等一次空闲），导出的 Playwright 脚本同步带这段等待；DSH 快照把第二层同源 iframe（如 Layui 弹窗里的表单页）里的控件追加在末尾，编号从 `@e900001` 起并带两层 iframe 路径，对这些编号或第二层里的 `text=`/选择器：点击/悬停按元素在顶层视口的位置走真实鼠标，输入/选择/勾选/按键/上传走已连接的页面，录成两层 `frame_enter`；`["snapshot","-s","@eN"]` 报错时提示改用 CSS 选择器 | [replay/playwright-driver.mjs](skills/autoSkill/app/autoSkill/replay/playwright-driver.mjs) / [replay/codegen.mjs](skills/autoSkill/app/autoSkill/replay/codegen.mjs) / [server/app.mjs](skills/autoSkill/app/autoSkill/server/app.mjs) / [recorder/session.mjs](skills/autoSkill/app/autoSkill/recorder/session.mjs) / [recorder/context.mjs](skills/autoSkill/app/autoSkill/recorder/context.mjs) |

| 数据链前置按原提交顺序展平保存：保留已验证的菜单/iframe 入口，复用同版本路径时不重复执行，前置回放详情保留动作轨迹。续录 iframe 时保留首个前置的起始页导航 | [server/app.mjs](skills/autoskill/app/autoskill/server/app.mjs) / [browser-draft.mjs](skills/autoskill/app/autoskill/browser-draft.mjs) / [replay/ui.mjs](skills/autoskill/app/autoskill/replay/ui.mjs) |
| 回放点击关闭弹窗：没有显式标签页变更记录时，已关闭的页面回到仍打开的所属窗口，后续步骤从其主页面重新定位 | [replay/playwright-driver.mjs](skills/autoskill/app/autoskill/replay/playwright-driver.mjs) |
| 多选下拉保留各个选项值，单选仍使用一个值 | [browser-draft.mjs](skills/autoskill/app/autoskill/browser-draft.mjs) / [server/app.mjs](skills/autoskill/app/autoskill/server/app.mjs) / [replay/selenium-export.mjs](skills/autoskill/app/autoskill/replay/selenium-export.mjs) |

## 未完成任务

- **真实 DSH + 内网站点确认（本地靶场已通过，需人工在 DSH 内复核）**：同一句需求在真实 DSH 跑一遍，重点看每步是否还触发 DSH 压缩（DSH 默认在 `min(0.8×窗口, 窗口−输出上限−65536)` 处开始压缩，127K 窗口、32K 输出上限的模型只有约 2.9 万 token，基础提示词就占 1.7 万，越线后每步都压缩；已加「DSH 压缩优化」开关改 `headroomTokens`，但写入宿主配置这一步只用替身验证过，需在真实 DSH 里打开开关后确认菜单显示“已在 DSH 生效”且不再每步压缩）、Vue 2 普通元素上的 `@click` 仍拿不到 `@eN`（带文字的快照里能看到文字，用 `text=` 点）、点“确定”后结果里是否带出校验文字 / 提示消息 / 弹窗消失（若页面什么都不显示只会得到“页面没有变化”，接口静默失败还看不到，需要再加失败请求反馈）、业务域这类被占位文字盖住的下拉框是否一次点开、配置页点“返回”出现“离开此网站？”后是否直接回到列表并在 `messages` 里看到“已自动选择离开”（本地回环页面已通过；非 DSH 的 CLI 录制路径在弹窗打开时仍可能卡在 `get url`）、“页面上还有 N 项没测”的点名是否把模型带去测发布/下线等状态切换和配置页的各项配置（本地未跑；点名里会混进不值得测的控件，配置项多时一轮调用数会明显变多，是否需要按页面/模块收窄待定）、每个动作多出的 1–2 秒（内部快照）是否可接受、验证码、浏览器重开后是否仍变慢（本地未能复现，已用“连续 3 次超时转阻塞放行”兜底）、30 分钟空闲时长是否够用、模型是否会在拿到用例表/需求文档后先调 `scope.set` 并在 `case.submit` 带 `item`（本地只用驱动脚本走通过，未经模型实测）、中断后新会话是否照 `saved_cases` 与清单进度续测而不重测、空闲关窗后的自动验真是否符合预期（默认在模型停下约 40 分钟后自己回放一遍已保存用例；若模型在这之后才回来，`report.build` 只验证并列出之后新保存的用例，报告和用例库仍是全部）。
- **保存即回放带来的待确认项（需在真实 DSH 里看）**：每次 `case.submit` 会用同一账号在另一个浏览器里重新登录回放——若被测系统只允许一个账号单点登录，正在录制的浏览器可能被踢下线（本地靶场无此限制，未验证；出现时可在 payload 传 `defer_verify:true` 退回收尾整批验）；每次保存多出一次回放的时间（本地 7–16 秒，带登录和验证码的真实系统会更长，数据链越长越慢）；回放会在被测系统里留下它自己新建的数据（删除用例的回放会删掉自己的那条）。
- **blind-test-r5 修复未经运行验证**：子框架续录前导、遮罩点击防呆、Layui 提示采集这三处改动只做了 `node --check`，没有跑过任何测试，也还没有回归用例（需补进 [tests/dsh-path-reuse-e2e.test.mjs](tests/dsh-path-reuse-e2e.test.mjs) 与 [tests/blind-test-fixes-e2e.test.mjs](tests/blind-test-fixes-e2e.test.mjs) 并实跑）。
- **blind-test-r6 修复未经运行验证**：上表“子 iframe 就绪等待与第二层 iframe”一行的全部改动只做了 `node --check`，没有跑过任何测试，也没有回归用例（需在 [tests/dsh-path-reuse-e2e.test.mjs](tests/dsh-path-reuse-e2e.test.mjs) 补：子 iframe 页面延迟绑定按钮事件时“点开弹窗 → 点弹窗按钮”能回放通过；第二层 iframe 表单能看到、能填、能回放）。r6 第 5 条用例回放失败的原因是按日志与截图推断的（进入刚创建的品牌管理 iframe 后 659 毫秒就点了「添加品牌」，页面脚本还没绑定事件，弹窗没打开），没有在该站点上重放确认。已知未覆盖：第三层及更深的 iframe、跨源的第二层 iframe 不会列进快照；第二层里的输入经已连接的页面执行，期间若页面弹出浏览器原生确认框会被自动取消；Layui 弹窗的 `layui-layer<N>` 序号在录制与回放中不一致时，带该 id 的备选定位会失效（首选的文字定位不受影响）；网络一直不空闲的可见子 iframe 会让它后面的第一个动作多等最多 5 秒。
- **本轮没做完的报告项**：以前中断的会话留下的未通过候选仍会混进本次报告的统计；`#/runs` 运行详情仍显示定位与“备选定位”（本轮只按要求去掉了 `#/cases` 步骤详情里的）。
- **桌面版 DSH 的压缩开关**：根配置里的 `compaction-basic` 是停用状态，实际压缩由会话预设里的同组配置决定，`configEditor` 改不到；现在菜单会直接说明这一点。压缩时机取决于 DSH 模型配置里的上下文窗口（填成模型真实大小即可），页面内容上限仍按所选档位生效。
