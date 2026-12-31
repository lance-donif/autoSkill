# AGENTS.md

用户的建议有时可能不正确，所以请先核实问题本身。请在 95% 置信区间内做定量分析推测。

## 沟通风格

- **先说结论，简洁大白话**：先用一句话讲清问题本质，再用简短分点逐条说明（不要写长段落）。
- **默认去术语化**：默认不堆文件路径、行号、commit 号、函数名或源码细节；只在用户追问或需要核对证据时再展开。

## 项目结构（单一 Blood 包 + Skills + 纯前端三块架构）

- **`cli/`**：**唯一 Blood 包 `autoskill_bin`**（无独立 `backend/` 目录），直连 `bsqlite`（`autoskill.db`）存储与文件知识库（`kb`），内置 `http` 客户端做原生 API 接口回放，经 [`agent-browser`](https://github.com/vercel-labs/agent-browser)（`AUTOSKILL_BROWSER_CLI_BIN`）转发所有浏览器操作，并提供极薄 `serve`/`ui` 子命令托管 `frontend/` 并转发 `/api/*` 请求。
- **`autoSkill/`**：独立自包含的面向 AI 技能目录（`SKILL.md`、`references/`、入口脚本、运行时脚本、验证码模型与靶场示例；发布包内还包含主程序、`vendor/` 与 `frontend/`，可单独拷走作为独立 Skill 使用）；`skills/blood/` 存放 Blood 官方指南。
- **`frontend/`**：纯 HTML/CSS/JS 前端静态资源（零 TypeScript，由 `cli/` 的 `serve`/`ui` 子命令托管）。
- **根级配置**：`workspace.blood`（仅 `members: ["cli"]`）与 `package.lock`（`bsqlite`、`http` 及其传递依赖共 7 个官方包，锁定 `v0.0.28`）；`scripts/check.sh`、`scripts/check-api-contracts.mjs`、`scripts/check-formal.sh`、`scripts/check-tasks.sh` 与 `scripts/verify-replay.ps1` 为校验脚本。

> 除 `frontend/` 外严禁新增任何 `.ts` / `.mts` / `.cts` / `.tsx` 代码（当前全仓零 TS 文件）；严禁重新引入 `@playwright/cli`、`playwright-core`、独立 `backend/` 目录或无真实消费方的零 IO `*_protocol.blood` / `/eval` 镜像层。

## 工具链与常用命令

- **核心技术栈**：Blood `0.0.28` + `clang` + `lld` + Node.js `>=24.15.0` + `agent-browser`（浏览器子进程，通过 `AUTOSKILL_BROWSER_CLI_BIN` 指定）
- **环境变量**：若 `blood` 不在 `PATH`，使用 `BLOOD_HOME=/tmp/blood-home`、`BLOOD_CC=clang` 与 `/tmp/blood-home/bin/blood`；数据库目录通过 `AUTOSKILL_DATA_DIR` 指定（默认 `<tmp>/autoskill-blood-data`）
- **拉取依赖**：`blood pkg fetch`
- **静态检查与门禁**：`blood check` / `blood lint`（或 `./scripts/check.sh gate`）
- **单元测试**：`blood test`（或 `./scripts/check.sh test`）
- **VM 属性测试（PBT）**：`blood test --engine vm --seeds 0:50 -k "pbt:"`
- **非 release 运行**：`blood run autoskill_bin.main -- <subcommand> ...`（**除非用户明确要求，不要自动跑 `blood build --release`**）
- **Blood 语法铁律**：详见 `skills/blood/SKILL.md`（仅 `//`/`///` 注释、无 `let mut`、无尾分号、显式 `pub`/`priv`、显式 capability `needs { ... } fails { ... }`）

## 本地调试、日志与提速规范

- **不动内核不重编**：改 `frontend/`、`plugin/`、`skills/` 均无需重编 `autoskill-blood.exe`（0 秒编译，重启/刷新即可生效）；改 `cli/*.blood` 先跑局部校验，确认通过后再编 exe。
- **带进度条增量编译**：本地编 exe 统一用 `.\scripts\build-exe.ps1`（默认 `--dev --opt 0 --lto off --self-profile` + 按空闲内存自动限流 `BLOOD_JOBS` 防分页抖动 + 每 2 秒打印阶段与内存；切勿在低空闲内存时拉满 16 核或同时并发跑多个 `blood` 进程导致缓存锁竞争）。
- **三层极速测试（替代日常硬跑 10 分钟全量 gate）**：
  - **L0 内环（秒级）**：`.\scripts\test-fast.ps1 -Tier L0`（按改动文件跑 `blood check` + `--engine vm` 局部单测或并行纯 JS 契约单测）。
  - **L1 冒烟（数十秒）**：`.\scripts\test-fast.ps1 -Tier L1`（`blood test --engine vm --seeds 0:1 -k "pbt:"` 替代 `--engine native` 避免冷编测试程序，配合并行 JS 单测与回放契约）。
  - **L2 门禁（交付前跑一次）**：`.\scripts\test-fast.ps1 -Tier L2`（完整 `check`/`lint`/`test` + 50-seed VM PBT）。
- **统一脱敏日志定位**：插件以管道采集后端 `stdout`/`stderr` 与内嵌 worker `stderr`，脱敏写入 `<AUTOSKILL_DATA_DIR>/logs/autoskill-server.jsonl`（5MB 自动轮转）并在 DSH 仪表盘卡片直显；本地排障用 `.\scripts\dev-logs.ps1 -Follow`（或设 `AUTOSKILL_LOG_LEVEL=info|debug` 查看全部 API 请求耗时）。
- **Windows 本地必查两项**：1）全局 npm 安装的 `agent-browser` 需指向原生 `agent-browser-win32-x64.exe`（入口脚本与插件已自动探测，`autoskill doctor` 返回 exit `0`）；2）旧版 `legacy_kv`（`user_version=0`）库需先执行 `db migrate` 升级为 v2 WAL 格式，避免写操作报 `migration_required`。
- **提示词资产**：Blood / E2E / DSH 调试与智能体水平验收提示词统一维护在 `docs/prompts/local-debug-prompts.md`。

## 禁止事项

- 对 `main` 分支执行强推（`git push --force`）。
- 在生产密钥/TLS 上依赖未经审计的预发布 Blood 原语。
- 绕过 `blood lint` 或添加无关的大面积格式化改动。
- **Blood 项目不需要使用 SpannerCG**：禁止在本仓库调用 `spannercg` 进行检索、建索引或 `sync`（即使根目录存在遗留的 `spannercg.json` / `.spannercg/`）；跨文件检索与语义核查直接使用 `blood map` / `blood show` / `blood check` / `blood lint` 与 `rg` / `git grep`。
