# AGENTS.md

用户的建议有时可能不正确，所以请先核实问题本身。请在 95% 置信区间内做定量分析推测。

## 沟通风格

- **先说结论，简洁大白话**：先用一句话讲清问题本质，再用简短分点逐条说明（不要写长段落）。
- **默认去术语化**：默认不堆文件路径、行号、commit 号、函数名或源码细节；只在用户追问或需要核对证据时再展开。

## 项目结构（单一 Blood 包 + Skills + 纯前端三块架构）

- **`cli/`**：**唯一 Blood 包 `autoskill_bin`**（无独立 `backend/` 目录），直连 `bsqlite`（`autoskill.db`）存储与文件知识库（`kb`），内置 `http` 客户端做原生 API 接口回放，经 [`agent-browser`](https://github.com/vercel-labs/agent-browser)（`AUTOSKILL_BROWSER_CLI_BIN`）转发所有浏览器操作，并提供极薄 `serve`/`ui` 子命令托管 `frontend/` 并转发 `/api/*` 请求。
- **`autoSkill/`**：独立自包含的面向 AI 技能目录（仿 `agent-browser` 精简发现入口 `SKILL.md`、`references/`、运行时脚本、验证码模型与靶场示例；发布包内直接放入唯一原生二进制 `autoskill.exe`/`autoskill`（无 `.cmd`/`.ps1` 壳，完整手册由 `autoskill skills list|get` 内嵌输出）及 `vendor/`、`frontend/`，可单独拷走作为独立 Skill 使用）；`skills/blood/` 存放 Blood 官方指南。
- **`frontend/`**：纯 HTML/CSS/JS 前端静态资源（零 TypeScript，由 `cli/` 的 `serve`/`ui` 子命令托管）。
- **根级配置**：`workspace.blood`（仅 `members: ["cli"]`）与 `package.lock`（`bsqlite`、`http` 及其传递依赖共 7 个官方包，锁定 `v0.0.28`）；`scripts/check.sh`、`scripts/check-api-contracts.mjs`、`scripts/check-formal.sh`、`scripts/check-tasks.sh` 与 `scripts/verify-replay.ps1` 为校验脚本。

> 除 `frontend/` 外严禁新增任何 `.ts` / `.mts` / `.cts` / `.tsx` 代码（当前全仓零 TS 文件）；严禁重新引入 `@playwright/cli`、`playwright-core`、独立 `backend/` 目录或无真实消费方的零 IO `*_protocol.blood` / `/eval` 镜像层。

## 工具链与常用命令

- **核心技术栈**：Blood `0.0.28` + `clang` + `lld` + Node.js `>=24.15.0` + `agent-browser`（浏览器子进程，通过 `AUTOSKILL_BROWSER_CLI_BIN` 指定）
- **环境变量**：若 `blood` 不在 `PATH`，使用 `BLOOD_HOME=/tmp/blood-home`、`BLOOD_CC=clang` 与 `/tmp/blood-home/bin/blood`；数据库目录通过 `AUTOSKILL_DATA_DIR` 指定（默认 `<tmp>/autoskill-blood-data`）
- **拉取依赖**：`blood pkg fetch`（升级用 `blood pkg update` + `blood rewrite --to <ver>`）
- **静态检查与门禁**：`blood check` / `blood lint`（或 `./scripts/check.sh gate`；**`blood lint` 必须同时保持 `errors=0`、`warnings=0`、`advice=0`**，`./scripts/check.sh lint|gate` 已强制拦截非零建议数）
- **单元测试**：`blood test --timeout 30`（默认自动命中 verdict 缓存；排查慢用例用 `--slowest 15` 与 `BLOOD_TEST_PROFILE=1`）
- **50-seed 属性测试（PBT，质量不变且提速百倍）**：**默认用原生编译引擎** `BLOOD_TEST_TIMEOUT_MS=30000 blood test --engine native --seeds 0:50 -k "pbt:"`（`./scripts/check.sh pbt`，与 VM 相同的 39 项 × 50 seeds = 1,950 组用例，避免在字节码解释器里硬跑大循环；注意 `--seeds` 模式用环境变量 `BLOOD_TEST_TIMEOUT_MS` 设全局超时，不支持裸 `--timeout 30`；仅在需要 `--trace` 单步回放定位反例时改用 `--engine vm`）
- **非 release 运行**：`blood run autoskill_bin.main -- <subcommand> ...`（**除非用户明确要求，不要自动跑 `blood build --release`**）
- **编写 Blood 代码前必读 Blood Skill**：编写或修改任何 `.blood` 代码（含生产代码、测试与复现脚本）之前，**必须先阅读 `skills/blood/SKILL.md`**（按需查阅 `skills/blood/references/*.md` 与 `blood guide testing|packages|effects`），严禁凭猜测写 Blood 语法或手造 `std`/官方包已有的工具函数。
- **Blood `0.0.28` 语法与特性铁律**：详见 `skills/blood/SKILL.md` 与 `skills/blood/references/packages.md`（仅 `//`/`///` 注释、无 `let mut`、无尾分号、显式 `pub`/`priv`、显式 `needs { ... } fails { ... }`；大字符串拼接优先用 `std.bytes.Bytes.with_capacity`，热路径高频扫描先做 O(N) 字节预门控再走复杂匹配，所有 `BEGIN IMMEDIATE` 写事务必须走带退避重试的 `tw_begin_immediate_tx` / `store_open_tx_retry` 防止高并发 `db_busy` 超时，单测按需用 `std.sys.MemFs`/`std.sys.Clock.Test`）

## 本地调试、日志与极速防死锁规范

- **不动内核不重编**：改 `frontend/`、`plugin/`、`autoSkill/`、`skills/` 均无需重编 `autoskill-blood(.exe)`（0 秒编译，重启/刷新即可生效）；改 `cli/*.blood` 先跑局部 `blood check` + `blood test <file>`，确认通过后再编二进制。
- **单进程防锁与超时兜底**：切勿同时并发运行多个 `blood` 进程（避免 compiler store 缓存锁竞争）；常规 `blood test` 带 `--timeout 30`，带 `--seeds` 的 PBT 统一通过 `BLOOD_TEST_TIMEOUT_MS=30000` 兜底，防止异常用例无限挂起。
- **新增测试与复现脚本必须用 Blood 编写（先查 Blood 技能）**：所有新增的复现脚本、单元测试、属性测试与回归校验一律使用 Blood（`cli/verify_*_tests.blood`，通过 `blood test --timeout 30 <file>` 执行）；编写前先查阅 `skills/blood/SKILL.md` 与 `blood guide testing`，优先用 `std.test.TempDir`、`std.sys.Env.Test`、`std.sys.MemFs`、`std.sys.Stdio.Capture`、`http.Client.Stub`、`std.test.assert_eq` 与 `pkg/verify` 原生进程内测试（避免硬编码外部二进制或新增 `.js`/`.mjs` 复现脚本；仅现有历史前端/契约校验脚本继续保留）。
- **现有 Node 回归并行与防竞态铁律**：
  - 25 套 Node 回归均使用 `mkdtempSync` 独立数据目录 + `port: 0` 随机端口，统一用 **`node --test --test-concurrency=4`** 并行跑（比串行快 3～5 倍）；
  - 严禁在测试里用 `workspace: 'demo'` 等相对路径污染仓库根目录，严禁用盲目 `setTimeout(120)` 赌异步 worker 时序（必须用事件 Promise 门闩对齐状态），批量建库必须包在单次 `BEGIN ... COMMIT` 事务内。
- **三层极速测试（替代旧版 8 分钟 VM 硬跑）**：
  - **L0 内环（1～3 秒）**：`blood check` + `blood test --timeout 30 <改动文件>` 或 `node --test --test-concurrency=4 <相关测试>`（Windows 可用 `.\scripts\test-fast.ps1 -Tier L0`）。
  - **L1 冒烟（3～8 秒）**：`blood check` + `BLOOD_TEST_TIMEOUT_MS=30000 blood test --engine native --seeds 0:50 -k "pbt:"` + 并行纯 JS 契约单测（Windows 可用 `.\scripts\test-fast.ps1 -Tier L1`）。
  - **L2 全量门禁（交付前跑一次，约 20～30 秒）**：`./scripts/check.sh gate`（`check` + `lint` + 全量单测 267 项 + 50-seed 原生 PBT 1,950 组）+ `node --test --test-concurrency=4` 全量回归（Windows 可用 `.\scripts\test-fast.ps1 -Tier L2`）。
- **带进度条增量编译（Windows）**：本地编 exe 统一用 `.\scripts\build-exe.ps1`（默认 `--dev --opt 0 --lto off --self-profile` + 按空闲内存自动限流 `BLOOD_JOBS` 防分页抖动）。
- **统一脱敏日志定位**：插件以管道采集后端 `stdout`/`stderr` 与内嵌 worker `stderr`，脱敏写入 `<AUTOSKILL_DATA_DIR>/logs/autoskill-server.jsonl`（5MB 自动轮转）并在 DSH 仪表盘卡片直显；本地排障用 `.\scripts\dev-logs.ps1 -Follow`（或设 `AUTOSKILL_LOG_LEVEL=info|debug` 查看全部 API 请求耗时）。
- **Windows 本地必查两项**：1）全局 npm 安装的 `agent-browser` 需指向原生 `agent-browser-win32-x64.exe`（入口脚本与插件已自动探测，`autoskill doctor` 返回 exit `0`）；2）旧版 `legacy_kv`（`user_version=0`）库需先执行 `db migrate` 升级为 v2 WAL 格式，避免写操作报 `migration_required`。
- **提示词资产**：Blood / E2E / DSH 调试与智能体水平验收提示词统一维护在 `docs/prompts/local-debug-prompts.md`。

## 禁止事项

- 对 `main` 分支执行强推（`git push --force`）。
- 在生产密钥/TLS 上依赖未经审计的预发布 Blood 原语。
- 绕过 `blood lint` 或添加无关的大面积格式化改动。
- **Blood 项目不需要使用 SpannerCG**：禁止在本仓库调用 `spannercg` 进行检索、建索引或 `sync`（即使根目录存在遗留的 `spannercg.json` / `.spannercg/`）；跨文件检索与语义核查直接使用 `blood map` / `blood show` / `blood check` / `blood lint` 与 `rg` / `git grep`。
