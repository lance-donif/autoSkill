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

# 3. 并行分片全量非浏览器单测 / 提交前完整检查（共享 V8 缓存 + 并行规则 DAG）
npm run test:fast
node scripts/check-rules.mjs --strict-iteration --fast
node scripts/check-rules.mjs --strict-iteration --git --full

# 4. 常用单项验证
npm run verify:node24                                        # Node 24 核心冒烟
npm run verify:cli-matrix                                    # 全量 70 条 CLI 命令全局参数位置与解析矩阵
node --test tests/host-safety-encoding-discover.test.mjs     # 宿主安全JobObject、DSH无损JSON(双克隆指纹兜底)与零图片契约、真实Chromium自定义菜单发现反例防误报E2E、前置硬门禁+自动关窗与多编码单测
node --test tests/incremental-patch.test.mjs                 # 跨平台轻量增量包构建、SHA-256防篡改覆盖与仪表盘上传入口单测
node --test tests/agent-studio-range.test.mjs                # 3层智能体工作台仿真靶场（门户侧边栏、Hover卡片、上传矩阵、隐藏复选框与全状态流转）E2E
node --test tests/control-playbooks.test.mjs                 # 控件→5类必测标准套路自动展开、全局导航剥离与防浅层水用例审计单测
node --test tests/progressive-plan-append.test.mjs           # 渐进式按页追加建表 plan.append、纵向新子页路由感知与历史入库绑定无损保留单测
node --test tests/thousand-page-scope.test.mjs               # 千页级企业系统单模块会话路由隔离、跨页全局菜单自动降噪与存量用例靶向筛选单测
node --test tests/dsh-flow-repro.test.mjs                    # DSH 直测流程回归（增删改查分类、随机值固定与反向模板化、request_id 复用、门禁出口、页面视图体积上限、会话摘要去重）单测
node --test tests/dsh-crud-e2e.test.mjs                      # 真实 Chromium 按模型视角走完 登录+验证码→新增→编辑→查询→删除→report.build（三件套、14 列校验、二次冷启回放、Bug 开关）
node --test tests/dsh-compaction-toggle.test.mjs             # 「DSH 压缩优化」开关：128K/256K/1M 三档阈值换算、宿主配置写入与失败原因回报、仪表盘「回放设置」菜单 Chromium E2E
node --test tests/swarm-full-lifecycle-e2e.test.mjs          # Swarm全链路真实Chromium联合验收（千页隔离+剧本探测+三层plan.append+隐藏复选框+冷启回放入库+14列Excel+自动关窗）
npm test                                                     # 全量回归测试（tests/*.test.mjs）
npm run lint:landmines                                       # Oxlint 规则检查
node scripts/code-review.mjs check                           # 10 条仓库/接口/UI/Mock/防假落地安全审查规则
node scripts/audit-skill-full.mjs                            # Skill、正交设置与录制契约
node --test tests/dashboard-e2e.test.mjs                     # 仪表盘 Chromium E2E
node --test tests/dashboard-schedule-range-e2e.test.mjs      # 定时巡检竞态、配置继承及当地日期边界 Chromium E2E
node --test tests/cli-functional-regressions.test.mjs tests/cli-wire-regressions.test.mjs # CLI 执行状态、跨卷报告及 HTTP 传输回归
AUTOSKILL_QA_NEWMAN=/absolute/path/to/newman node --test tests/cli-json-body.test.mjs tests/postman-cli-contracts.e2e.mjs tests/postman-environment-export.test.mjs # Newman 真回放与导出兼容
node --test tests/schedule-disabled-create.e2e.test.mjs tests/share-folder-knowledge-sync-e2e.test.mjs # 暂停态创建、分享目录与知识冲突 CLI E2E
node --test tests/cli-unicode-pages.test.mjs tests/cli-constant-schema.test.mjs # Unicode 分页与精确 JSON Schema
node --test tests/cli-inline-query-update.test.mjs tests/cli-json-difference.test.mjs tests/current-published-results-e2e.test.mjs # 内联参数更新、对象差异及现行用例证据；报告与同步按已发布定义选择最新回放
node --test tests/cli-save-postconditions.test.mjs # 异步后置验证执行与保留
node --test tests/external-failure-archive-e2e.test.mjs       # 仅归档失败回放，外置诊断不复制原始响应
node --test tests/delete-prerequisite-e2e.test.mjs tests/schedule-update-preservation.e2e.test.mjs # 保护被引用的前置用例及暂停规则的更新时间
node --test tests/rejected-sync-atomic-e2e.test.mjs # 单项目和多项目导入失败不留局部改动
AUTOSKILL_QA_NEWMAN=/absolute/path/to/newman node --test tests/postman-draft-tuple.e2e.mjs # 真 Newman 验证可移植的响应元组
AUTOSKILL_CHROMIUM=/absolute/path/to/chromium node --test tests/cli-button-image-name.test.mjs tests/cli-table-header-roles.test.mjs tests/cli-disabled-checkbox.test.mjs tests/cli-action-deadline.test.mjs # 原生可访问名称、表头、禁用控件和动作超时
AUTOSKILL_CHROMIUM=/absolute/path/to/chromium node --test tests/cli-export-restock.test.mjs # Chromium 导出回放补库存断言
AUTOSKILL_CHROMIUM=/absolute/path/to/chromium node --test tests/cli-export-dialog.test.mjs tests/cli-decimal-formula.test.mjs tests/cli-paged-verdict.test.mjs tests/cli-report-locale.test.mjs # 浏览器导出对话框与表格断言
node --test tests/runoob-guardrails.test.mjs                 # 找路回退/预期锁/截图防呆 E2E
node --test tests/shop-demo.test.mjs                         # 星选商城靶场与 10 个 Bug 开关单测
node --test tests/ui-automation-actions.test.mjs             # 上传/弹窗/启用禁用/否定断言与导出回归
node --test tests/case-quality-guardrails.test.mjs           # 真实 testid 采集预检与断言防呆单测
node --test tests/coverage-gate.test.mjs                     # 功能点→场景→用例三级拆分与覆盖率警告单测
node tests/dashboard-cls-mcp.mjs --measure                   # 仪表盘与预览 CLS 稳定性
node scripts/build-pages-preview.mjs                         # 重新生成 GitHub Pages 静态预览

# 5. Biome 2.6.7 静态检查（PowerShell 需先设 $env:NPM_CONFIG_OFFLINE='false'）
npx -y @biomejs/biome@2.6.7 check

# 6. 本地启动 CLI / 仪表盘 / 示例靶场
node skills/autoskill/app/autoskill/main.mjs --help
node skills/autoskill/app/autoskill/main.mjs dashboard --port 8787
node skills/autoskill/examples/shop-demo/server.mjs --port 8792 --bugs all
node skills/autoskill/examples/agent-studio/server.mjs --port 8793 --login --bugs delete_noop,edit_not_saved  # 智能体工作台靶场（可选登录+验证码与 Bug 开关）

# 7. 本地 DSH 驱动：不依赖 DSH，原样暴露模型看到的三个工具（盲测/复现用）
node scripts/dsh-harness.mjs prompt                                   # 输出模型能看到的全部引导（SKILL + 宿主引导 + 工具契约）
node scripts/dsh-harness.mjs serve --workspace <临时目录> [--idle-ttl-ms N] [--pace-ms N] [--headed]
node scripts/dsh-harness.mjs call autoskill_browser '{"args":["open","http://127.0.0.1:8793/"]}'
node scripts/dsh-harness.mjs stop
```

环境变量：`AUTOSKILL_BROWSER_IDLE_TTL_MS`（浏览器空闲关窗时长，默认 30 分钟）、`AUTOSKILL_CHROMIUM`（指定 Chromium）、`AUTOSKILL_AGENT_BROWSER`（指定录制器）、`AUTOSKILL_BROWSER=system`（回放用系统 Chrome）、`AUTOSKILL_DSH_SDK_ROOT`（启用真实 DSH SDK 集成测试）。

## 硬性铁律（仅保留脚本无法替代的部分）

1. **每次迭代更新 `AGENTS.md`**：改动功能、命令或约束时同步精简/更新本文件；凡可机械判定的约束一律写进 `scripts/check-rules.mjs`、`scripts/review_rules/` 或 `tests/`，不堆文字。
2. **分支与发布**：远端只保留 `main`；发布时同步版本号到 `package.json`、`package-lock.json` 和 `skills/autoskill/app/autoskill/server/app.mjs`，推 `v*` 标签由 `.github/workflows/release.yml` 构建并验收 Windows x64 / Linux x64 / Linux ARM64 离线包。
3. **产品三件事与边界**：autoSkill 聚焦（1）AI 调封装 CLI 写并执行测试，（2）交付 14 列 Excel 用例与 Markdown 报告/Bug 清单，（3）复盘沉淀 UI/接口自动化用例与项目知识库。流程细节以 [SKILL.md](skills/autoskill/SKILL.md) 为准。
4. **语言、明文凭据与 UI**：CLI/仪表盘/Skill/文档用中文，`skills/autoskill/app/autoskill/` 内代码注释用英文；**密码与各类凭据全程直接明文填写、录制、落盘入库与回放，不加密、不做自动脱敏转义、不拦截明文保存**；UI 仅使用 `tokens.css` 变量与紧凑布局，交互改动同步跑 Chromium E2E。
5. **严禁任何非 Mock 地址与账号密码**：仓库内（源码、单测、示例靶场、静态预览、文档、报告、`.xlsx` 证据及 Git 提交记录）**禁止出现任何真实或第三方业务域名、非本机回环 IPv4、非 Mock 账号密码/密钥或个人邮箱**。所有测试与示例地址必须使用本机回环（`127.0.0.1` / `localhost` / `::1`）或 RFC 保留 Mock 域名（`*.example` / `*.example.com` / `*.example.org` / `*.example.net` / `*.invalid` / `*.test` / `*.localhost`）；所有示例与单测账号、密码、Token 及邮箱必须以 `mock` 显式命名（如 `mock_user`、`MockPass!001`、`mock-token-001`、`mock_user@example.test`）。仅构建拉包脚本、锁文件、标准 XML/JSON Schema 及本仓库 `github.com/lance-donif/autoSkill`（含 `lance-donif.github.io/autoSkill`）允许按路径白名单引用基础设施域名，由 [scripts/review_rules/mock-only.mjs](scripts/review_rules/mock-only.mjs) 强制拦截。
6. **如实验收（ISTQB）**：汇报测试范围、通过/失败/跳过计数与环境限制，不用模拟或局部通过冒充整体验收；保持 `biome.json` 与 `.oxlintrc.json` 强度，不做无关批量格式化。
7. **严禁假落地与多智能体作弊**：任何新增生产模块必须真实接入 CLI/Server/Replay 主调用链（严禁“只写工具函数 + 单测自嗨”的零入度死代码孤岛）；任何新增 IR 动作/断言必须在 `ir.mjs`、`replay/ui.mjs`、`replay/codegen.mjs` 三端同步闭环；交付类改动必须跑通真实工作簿/报告校验器（如 `validate-test-cases.mjs`）而非只测中间数组；多智能体开发必须遵循「隔离 Worktree 并行编码 → 主链路接线门禁（[scripts/review_rules/no-fake-wiring.mjs](scripts/review_rules/no-fake-wiring.mjs)） → 零上下文独立审查员对照原始需求逐项验收」闭环。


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
| 多阶段并行动态工作流编排（Discover → Parallel Audit → Verify） | [scripts/run-workflow.mjs](scripts/run-workflow.mjs) / [dynamic-workflow.mjs](skills/autoskill/app/autoskill/dynamic-workflow.mjs) |
| 严禁非 Mock 域名、非回环 IPv4、非 Mock 账号密码/密钥与个人邮箱 | [scripts/review_rules/mock-only.mjs](scripts/review_rules/mock-only.mjs) |
| 严禁生产模块假落地孤岛与 IR 动作/断言三端未闭环（多智能体防作弊门禁） | [scripts/review_rules/no-fake-wiring.mjs](scripts/review_rules/no-fake-wiring.mjs) |
| 零 Python 残留、锁文件固定版本、CI 引用、API/UI/紧凑导航 | [scripts/code-review.mjs](scripts/code-review.mjs)（`scripts/review_rules/`） |
| CSS `tokens.css`、CLI 文档覆盖、英文注释、LF/空格 | [tests/conventions.test.mjs](tests/conventions.test.mjs) |
| Skill 契约、正交设置、1080p、SQLite WAL/索引 | [scripts/audit-skill-full.mjs](scripts/audit-skill-full.mjs) |
| 找路回退、粘性原预期、目标元素截图防呆 | [tests/runoob-guardrails.test.mjs](tests/runoob-guardrails.test.mjs) |
| 三级拆分、控件采集与覆盖率阻断门禁 | [tests/coverage-gate.test.mjs](tests/coverage-gate.test.mjs) |
| UI 用例非空 actions/断言与字段别名归一（`type`/`kind`/`selector`/`value`）、登录前置与冷启阻塞原因透传、显式 `actions` 入库清草稿与 `plan`/`submit` 浏览器保活、`plan write` 覆盖门禁、`strict` 门禁 `SMOKE_CASES`/`COVERAGE_GAP`、完整计划才可出报告、`from_browser_draft` / `requirements.json` 自愈 | [tests/case-quality-guardrails.test.mjs](tests/case-quality-guardrails.test.mjs) / [tests/coverage-gate.test.mjs](tests/coverage-gate.test.mjs) |
| 25 项用户可触发核心 Bug 全真 E2E 回归（含跨源 `open` 与 `A->B->A` 切换、`plan.append` 写配额清零、5 套定位器统一、`GET /api/cases` 批处理缓存、`GET /api/status` 缓存、`wakeWorkers` 即时唤醒、深色对比度与 390px 移动端防溢出、`login_draft` 落盘、`click/snapshot` URL 同步、`click` 单条即存拦截、`non_product_issue` 禁清空草稿与禁误放行、`stillSignedIn` 防假重登、真 Bug 闭环自动关窗、`design_*` 报告自动读取、`pre-step` 上下文去重、YAML 引号与 `invocation`、`engineIdentity` 缓存、监视文件 FIFO 淘汰、`role=button[name="..."]` 与 `codegen` 分页总数、UI `B06`/`B07`） | [tests/real-user-bugs-e2e.test.mjs](tests/real-user-bugs-e2e.test.mjs) |
| 第 3 波 9 项用户可触发核心 Bug 全真 E2E 回归（`replay/api` `merge_cookies` 新登录 Cookie 覆盖旧录制 Cookie、中文金额/数量单位解析、`formula_equals`/`table_sum_equals` 读取表单 `<input>` 值、`settleFocus` 数组深度比较消除 1.5s 假卡顿、`wait_hidden`/`hidden` 元素卸载容错、`upload` 缺失变量精确归类、`Tabs.sync` 瞬时空 URL 容错、`POST /api/load-tests` `mode=performance` 兼容 `iterations`、Dashboard 用例编辑器支持 `upload`/`dialog`/`not_contains`/`enabled`/`disabled`） | [tests/wave3-user-bugs-e2e.test.mjs`, `tests/wave4-user-bugs-e2e.test.mjs](tests/wave3-user-bugs-e2e.test.mjs) |
| 静态预览与 CLS/Core Web Vitals 稳定性 | [tests/dashboard-cls-mcp.mjs](tests/dashboard-cls-mcp.mjs) / [tests/dashboard-e2e.test.mjs](tests/dashboard-e2e.test.mjs) |
| 多需求交付目录迁移与工作簿防误覆盖保护（子目录已存在工作簿时拒覆盖并避让未追踪目录，即使传入 `--overwrite-delivery` 亦不替换旧工作簿） | [tests/plans-delivery.test.mjs](tests/plans-delivery.test.mjs) |
| DeepSeek V4 (128K) 主 Skill 与 DSH 宿主引导去重瘦身、双宿主路由正交分流及 `plan.write`/`case.submit` 最小合法 JSON 载荷契约 | [skills/autoskill/SKILL.md](skills/autoskill/SKILL.md) / [tests/plugin.test.mjs](tests/plugin.test.mjs) |
| DSH `invocation` 双布尔字段（`userInvocable`/`modelInvocable`）与技能注册失败原子回滚 | [plugin/index.mjs](plugin/index.mjs) / [tests/plugin.test.mjs](tests/plugin.test.mjs) |
| DeepSeek-V4-Flash 128K 量化版 Skill 拆分、浅层 `payload` Schema、报错 `[最小合法示例]` 自愈、多处 `plan.write` 骨架统一校验、`browserConfig.chrome()` 系统浏览器回退、`HostService.task()` 同操作 `validation_error` 重试放行与 `case.submit` 零入库 `[未入库告警]` | [plugin/host-tools.mjs](plugin/host-tools.mjs) / [tests/plugin.test.mjs](tests/plugin.test.mjs) |
| `#/cases` 展示待验真/阻塞/未通过候选用例（`GET /api/cases?include_candidates=1`）、详情抽屉（`GET /api/candidates/{id}/cases/{cid}`）与一键重跑转正（`POST /api/candidates/{id}/rerun`） | [skills/autoskill/app/ui/js/pages/cases.js](skills/autoskill/app/ui/js/pages/cases.js) / [tests/server-api.test.mjs](tests/server-api.test.mjs) / [tests/dashboard-e2e.test.mjs](tests/dashboard-e2e.test.mjs) |
| 无计划直测闭环：移除 `#/case-plans` 设计页与 `plan_required` 前置门禁；登录用例全项目唯一去重（1 条）；DSH `case.submit` 秒级暂存并在收尾 `report.build` 执行唯一 1 次 `trigger='candidate'` 冷启验真（`#/runs` 保持为空，仅通过用例入正式库，失败留作候选并输出 14 列 Excel + 测试报告 `.md` + Bug 清单 `.md`） | [tests/direct-test-workflow-e2e.test.mjs](tests/direct-test-workflow-e2e.test.mjs) / [tests/dashboard-e2e.test.mjs](tests/dashboard-e2e.test.mjs) |
| DSH 直测跑通与增删改查完整性：数据链（`{{random}}` 本轮固定 + 实际值反向模板化 + 后续用例自动挂 `setup_cases`）、按已录动作判定增删改查并在状态栏点名缺口、`report.build` 缺口只退回 1 次且同键可重入（验真超时续等/受阻重试）、顶层 `status`/`incomplete_reasons` 如实状态、登录重复提交自动复用、空闲 30 分钟关窗且任何调用都续期、连续 3 次浏览器超时转 `BLOCKED` 放行、模型工具面隐藏 `plan.*`、他会话旧计划不再拉回计划流程、仅有框架点击监听的裸元素（Vue 3 `_vei` / React props / Vue 2 组件根）进快照拿到 `@eN`、`snapshot`/`discover` 返回瘦身到 DSH 修剪阈值（8,192 字符）以下、会话摘要仅在实质变化时重发 | [tests/dsh-flow-repro.test.mjs](tests/dsh-flow-repro.test.mjs) / [tests/dsh-crud-e2e.test.mjs](tests/dsh-crud-e2e.test.mjs) / [scripts/dsh-harness.mjs](scripts/dsh-harness.mjs) |
| 「回放设置」里的「DSH 压缩优化」开关与 128K / 256K / 1M 三档（`PUT /api/settings` 的 `dsh_compaction`）：插件每 5 秒读取选择，经 DSH 自带 `configEditor` 改写 `compaction-basic` 的 `headroomTokens`/`maxTokens`（16K/8K、32K/16K、64K/32K），关闭时只撤销本功能写入的值，结果经 `POST /api/host/compaction-state` 回报并显示在菜单里 | [plugin/host-compaction.mjs](plugin/host-compaction.mjs) / [tests/dsh-compaction-toggle.test.mjs](tests/dsh-compaction-toggle.test.mjs) |

## 未完成任务

- **真实 DSH + 内网站点确认（本地靶场已通过，需人工在 DSH 内复核）**：同一句需求在真实 DSH 跑一遍，重点看每步是否还触发 DSH 压缩（DSH 默认在 `min(0.8×窗口, 窗口−输出上限−65536)` 处开始压缩，127K 窗口、32K 输出上限的模型只有约 2.9 万 token，基础提示词就占 1.7 万，越线后每步都压缩；已加「DSH 压缩优化」开关改 `headroomTokens`，但写入宿主配置这一步只用替身验证过，需在真实 DSH 里打开开关后确认菜单显示“已在 DSH 生效”且不再每步压缩）、Vue 2 普通元素上的 `@click` 仍无法识别（只能靠 `cursor`/类名启发）、验证码与真实弹窗遮挡、浏览器重开后是否仍变慢（本地未能复现，已用“连续 3 次超时转阻塞放行”兜底）、30 分钟空闲时长是否够用。
- **Windows 本机无法运行的假浏览器用例**：`tests/single-track-autoclose.test.mjs`、`tests/progressive-plan-append.test.mjs`、`tests/swarm-full-lifecycle-e2e.test.mjs` 用无扩展名脚本冒充 `agent-browser`，Windows `spawn` 报 ENOENT（干净 HEAD 同样失败），仅 Linux/CI 可跑。

- **星选商城零上下文盲测（R4–R6 归档与 R6 补跑待续）**：已完成并归档 R1–R3（[R1–R3 报告](reports/星选商城盲测报告-R1-R3.md)），并已落地 R4–R6 与 R1 试跑暴露的核心执行层修复（SQLite 瞬态只读安全重试、生产端 `case submit` 保留项目 `auth`、`captcha` 精确重试与断开自愈、`browser --no-snapshot/--delta` 前置参数归一与日志脱敏、盘符路径拦截、`run --async` 异步回放、`koffi` 直读 `MachineGuid`）；R4–R6 脱敏证据归档、R1–R6 汇总报告与 R6 零上下文盲测补跑留待下一独立阶段，详情见 [盲测方案](docs/blind-test-protocol.md) 与 [R3 PRD](docs/blind-test-checkout-order-prd.md)。
