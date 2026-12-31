# autoSkill

**单一 Blood CLI（`bsqlite` + `http` + `agent-browser`）驱动的 Web / API 自动化测试、录制回放与知识库工具。**

无需常驻后端即可通过统一 CLI 完成建项目、控件盘点、录制用例、UI / API 回放与失败知识沉淀；需要图形界面时按需启动极薄 `serve`/`ui` 托管纯 HTML/CSS/JS 前端。

- **在线静态预览**：[打开 GitHub Pages 预览](https://lance-donif.github.io/autoSkill/preview/dashboard.html)

---

## 目录结构

- **`cli/`**：唯一 Blood 包 `autoskill_bin`，直连 `bsqlite`（`autoskill.db`）存储与知识库（`kb`），内置 Blood `http` 客户端做原生 API 回放，经 [`vercel-labs/agent-browser`](https://github.com/vercel-labs/agent-browser)（`agent-browser`）驱动所有浏览器操作。
- **`frontend/`**：纯 HTML/CSS/JS 仪表盘静态资源（零 TypeScript，由 `serve`/`ui` 托管并转发 `/api/*`）。
- **`autoSkill/`**：面向 AI 的技能目录（精简发现入口 `SKILL.md` + `references/` + 运行时脚本与内置靶场示例；发布包内直接附带纯原生 `autoskill.exe`/`autoskill` 单文件二进制，无 `.cmd`/`.ps1` 包装壳，完整手册由 `autoskill skills get <core|trie|api|design|troubleshoot>` 内嵌输出）。

---

## 环境要求与安装

- **Blood** `0.0.28`（+ `clang` + `lld`）
- **Node.js** `>=24` 与原生 **`agent-browser`**（离线脚本与浏览器自动化子进程）
- 本地 Chromium / Chrome（可通过 `AUTOSKILL_BROWSER_PATH` 指定可执行文件路径）

```sh
# 首次联网安装时允许获取本地缓存缺少的依赖
pnpm install --frozen-lockfile --ignore-scripts --config.offline=false
blood pkg fetch
# 源码模式提前编译并缓存 CLI，减少首次执行用例的等待
blood run autoskill_bin.main -- version
```

---

## 快速开始

### 1. 环境自检与查看内置 Skill 手册

```sh
./scripts/autoskill-dev.sh doctor
./scripts/autoskill-dev.sh skills list
# 或直接编译为原生单文件运行：
blood build autoskill_bin.main --dev -o autoSkill/autoskill
./autoSkill/autoskill doctor
```

> 若 `blood` 不在 `PATH`，设置 `BLOOD_HOME` 和 `BLOOD_CC=clang`。数据库路径默认 `<tmp>/autoskill-blood-data/autoskill.db`，可通过 `AUTOSKILL_DATA_DIR` 覆盖。

### 2. 录制、回放与截图

以下用 `autoskill` 指代发布包内的原生单文件 `autoSkill/autoskill`（Linux）或 `autoSkill\autoskill.exe`（Windows），源码开发态可用 `./scripts/autoskill-dev.sh` 或 `blood run autoskill_bin.main --`。需要进度界面时，复用宿主仪表盘，或在独立终端用相同的数据目录运行 `autoskill serve 8787 0`，打开 [本地总览](http://127.0.0.1:8787/#/dashboard)。

`record` 保存步骤，`pw` 操作当前页面。下例假定示例站点运行在 8792 端口，须按页面快照替换目标选择器。总览从 `record start` 起显示任务，回放时自动更新进度。运行 ID 必须唯一。

```sh
autoskill project list
# 项目不存在时创建
autoskill project add shop-demo "星选商城" http://127.0.0.1:8792
autoskill record start r1 shop-demo c_home "核对首页标题并截图"
autoskill record step r1 goto http://127.0.0.1:8792/
autoskill pw open http://127.0.0.1:8792/
autoskill pw snapshot
autoskill record step r1 assert_text css h1 "星选商城"
autoskill record step r1 screenshot css h1
autoskill record step r1 assert_visible css h1
autoskill record stop r1
autoskill pw close
autoskill replay shop-demo c_home run_ui_1
autoskill report shop-demo ./reports
```

回放结果的 `screenshots` 列出相对数据目录的 PNG 路径。可在总览和执行详情下载原图。报告包括 `测试用例.xlsx`、`测试简报.md` 和 `Bug清单.md`。批量录制的 `label` 用作步骤说明，详见[回放与资产说明](autoSkill/references/replay-and-assets.md)。

### 3. 接口用例和页面盘点

```sh
autoskill inventory scan shop-demo home http://127.0.0.1:8792/

# 新增与回放原生 API 用例（必须包含响应体断言）
autoskill case add-api shop-demo api_health "健康检查" GET http://127.0.0.1:8792/api/status 200 ok
autoskill replay shop-demo api_health run_api_1
autoskill report shop-demo ./reports

# 知识库检索（失败回放会自动脱敏归档到 failure 分类）
autoskill kb search shop-demo failure
```

> 凭据占位符 `${ENV:NAME}` 仅在回放执行时从环境变量展开（支持 API 请求头/体与 UI `fill`/`select`），不会明文写入知识库；`AUTOSKILL_PW_SESSION` 可用于隔离并发浏览器会话。

---

## 文档导航

- [autoSkill/SKILL.md](autoSkill/SKILL.md) — AI 技能主契约
- [回放与资产说明](autoSkill/references/replay-and-assets.md) — 回放、报告与资产目录说明
- [AGENTS.md](AGENTS.md) — 架构边界、Blood 语法铁律与协作规范

---

## 检查与测试

```sh
blood check
blood lint
blood test
blood test --engine vm --seeds 0:50 -k "pbt:"
```

### 形式化验证

在 PATH 中准备 Lean 4.19.0（只用核心库）、Blood 0.0.28、clang、lld 和 Node.js 24，执行 `blood pkg fetch` 后运行 `bash scripts/check-formal.sh`。脚本在临时目录编译证明与 CLI，使用独立的临时 SQLite 数据库。

| 模型（位于 `formal/`） | 证明范围 | 实现检查 |
| --- | --- | --- |
| Skills | 过期录制、终态统计和失败分类 | `tests/skills-model.test.mjs` 执行报表导出 |
| Dsh | 启动条件、子进程归属、至多一次 SIGTERM | `tests/dsh-model.test.mjs` 调用插件，模拟探测和子进程 |
| Frontend | 唯一进度游标、截图、并发启动合并与重试、路由守卫短路 | `tests/frontend-model.test.mjs` 与 `tests/navigation-model.test.mjs` |
| Api | HTTP 响应分类、条件请求和预取失效 | `tests/api-model.test.mjs` 模拟 fetch 与时钟 |
| Routes | 项目集合、单项目与未匹配路径的方法分派 | `cli/model_routes_tests.blood` |
| Security | 来源检查优先级、写入授权与拒绝时的状态 | `cli/model_security_tests.blood` |
| Store | 删除项目时七个子集合的顺序与隔离 | `cli/model_store_tests.blood` |
| Record | 双录制终态、关闭顺序和脚本选择 | `cli/model_record_tests.blood` |
| Replay | 终态、首尾动作与中间步骤的合法性 | `cli/model_replay_tests.blood` |
| Schedule | UTC 与上海固定偏移下每天或每周单日的下一触发时间 | `cli/model_schedule_tests.blood` |

`ProjectApi.lean` 组合 Security、Routes 与 Api，证明访问检查一致性及客户端收到错误时模型保持项目状态。它还生成 36 组预期结果，`scripts/check-project-api.mjs` 经前端 `api()` 请求本地服务，核对 HTTP 状态、项目名称及修订号。该矩阵以已存在的项目和未配置令牌的服务为前提。令牌分支另由 Blood 测试覆盖。

Lean 证明针对各文件中定义的模型及前提。实现检查在有限输入上核对行为，未证明所有实现路径与模型等价。静态接口扫描由 `scripts/check-api-contracts.mjs` 单独执行。

### 按测试任务验证

`bash scripts/check-tasks.sh tools` 查询 npm 最新版本并在项目之外安装实测版本。完整任务使用 Blood 0.0.28、Node 24、Lean 4（TaskLifecycle 已在 4.19.0 和 4.37.1 检查）、Graphviz、Chromium 和项目指定的 `agent-browser`（通过 `AUTOSKILL_BROWSER_CLI_BIN` 指定）。使用独立的输出目录，脚本会写入开发版二进制、用例草稿和图。

```sh
export AUTOSKILL_BROWSER_PATH="$(command -v chromium)"
export TASK_OUT="$(mktemp -d)"
bash scripts/check-tasks.sh all
export AUTOSKILL_BLOOD_BIN="$TASK_OUT/autoskill-blood"
SEED=424242 REPLAY=0:0 bash scripts/check-tasks.sh replay edit
SEED=424242 REPLAY=0:0 bash scripts/check-tasks.sh replay invalid
```

- `replay` 可选 `lifecycle`、`edit`、`invalid`、`async`，默认每项 40 轮。失败时用 fast-check 输出的 seed 和 path 重放收缩后的反例。收缩在该生成器范围内进行。上面两条命令在旧版 a2ade70 上分别复现手动任务修改间隔后显示旧文本、接受 0 分钟间隔的问题。修复后应通过。
- `tasks.svg` 和 `tasks.json` 展示真实 `serve` 入口的任务状态图、最短前缀及各边的请求和返回码。BFS 每次从空数据库重建项目，按空、手动、暂停、启用四种状态合并，只扩展每个状态的首条路径。每步对照前端 API、导出快照、SQLite 和预期状态，导入后应保留任务内容并解除调度。只覆盖一个项目、一个任务及指定的九种动作。
- Quint 模拟状态轨迹。Z3 和 Lean 检查规则更新、修订号及相关模型性质。异步调度仅控制前端 startOperation 的调用与完成顺序。独立的 `browser` 任务用真实浏览器，先注入预览故障，再正常运行两次，检查中断、提交次数、截图和刷新后结果。
- `cases.json` 是整数等价类、边界值和 L4 组合的设计样本。可执行 `autoskill context p | node autoSkill/scripts/design-cases.mjs scripts/task-check/interval.json --context` 读取项目 p 的知识。只处理 `design-example` 类别中形如 `{"field":"minutes","value":15}` 的结构化示例，跟踪新增草稿的来源。单次采纳率为新增输入对应的知识条数除以本次读到的项目知识条数，空库返回 null。该值无法代表历史使用率、通过率或缺陷检出率。
