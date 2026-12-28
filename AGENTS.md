# AGENTS.md

用户的建议有时可能不正确，所以请先核实问题本身。请在 95% 置信区间内做定量分析推测。

## 项目结构（单一 Blood 包 + Skills + 纯前端三块架构）

- **`cli/`**：**唯一 Blood 包 `autoskill_bin`**（无独立 `backend/` 目录），直连 `bsqlite`（`autoskill.db`）存储与知识库（`kb`），内置 `http` 客户端做原生 API 接口回放，经 [`microsoft/playwright-cli`](https://github.com/microsoft/playwright-cli)（`@playwright/cli`）转发所有浏览器操作，并提供极薄 `serve`/`ui` 子命令托管 `frontend/` 并转发 `/api/*` 请求。
- **`skills/`**：`skills/autoskill/` 存放面向 AI 的技能文档（`SKILL.md` 与 `references/`）、入口脚本与靶场示例；`skills/blood/` 存放 Blood 官方指南。
- **`frontend/`**：纯 HTML/CSS/JS 前端静态资源（零 TypeScript，由 `cli/` 的 `serve`/`ui` 子命令托管）。
- **根级配置**：`workspace.blood`（仅 `members: ["cli"]`）与 `package.lock`（仅 `bsqlite` 与 `http` 及其传递依赖共 6 个官方包）；`scripts/check.sh` 与 `scripts/verify-replay.ps1` 为校验脚本；`preview/` 为离线静态预览页。

> 除 `frontend/` 外严禁新增任何 `.ts` / `.mts` / `.cts` / `.tsx` 代码（当前全仓零 TS 文件）；严禁重新引入 `playwright-core`、独立 `backend/` 目录或无真实消费方的零 IO `*_protocol.blood` / `/eval` 镜像层。

## 工具链与常用命令

- **核心技术栈**：Blood `0.0.25` + `clang` + `lld` + Node.js `>=24` & `@playwright/cli`（仅用于 `playwright-cli` 浏览器子进程）
- **环境变量**：若 `blood` 不在 `PATH`，使用 `BLOOD_HOME=/tmp/blood-home`、`BLOOD_CC=clang` 与 `/tmp/blood-home/bin/blood`；数据库目录通过 `AUTOSKILL_DATA_DIR` 指定（默认 `<tmp>/autoskill-blood-data`）
- **自动升级 Blood（规则）**：发现本机 `blood --version` 与仓库 `package.lock` / 文档中的版本不一致时（例如 `blood test` 报 `package.lock ... ref pin expected refs/tags/vX.Y.Z`），先自动运行 `blood pkg update` 把 `package.lock` 升级到当前工具链版本，再同步更新 `AGENTS.md`、`README.md`、`cli/main.blood` 版本横幅、`skills/blood/`（官方技能快照）与 CI `BLOOD_VERSION`；不要停留在旧版本（如 `0.0.23`）。Windows 上 native 构建/测试需注入 VS Build Tools 的 `LIB`/`INCLUDE`（或使用 Developer PowerShell），不要因缺 `kernel32.lib` 放弃验证。
- **拉取依赖**：`blood pkg fetch`
- **静态检查与门禁**：`blood check` / `blood lint`（或 `./scripts/check.sh gate`）
- **单元测试**：`blood test`（或 `./scripts/check.sh test`）
- **VM 属性测试（PBT）**：`blood test --engine vm --seeds 0:50 -k "pbt:"`
- **非 release 运行**：`blood run autoskill_bin.main -- <subcommand> ...`（**除非用户明确要求，不要自动跑 `blood build --release`**）
- **Blood 语法铁律**：详见 `skills/blood/SKILL.md`（仅 `//`/`///` 注释、无 `let mut`、无尾分号、显式 `pub`/`priv`、显式 capability `needs { ... } fails { ... }`）

## 核心编码原则（Karpathy 4 原则）

### 1. 先思考再编码（Think Before Coding）

- **不要静默假设，不要隐藏困惑，主动说明权衡。**
- 动手前显式列出你的假设；存在多种合理解释时先列出选项，不要自行猜一个就开工。
- 如果存在更简单的实现路径，直接提出并适当反驳过度复杂的方案。
- 遇到不明确的关键点先停下来说明并确认。

### 2. 极简优先（Simplicity First）

- **用最少的代码解决当前问题，拒绝任何投机性设计。**
- 不添加需求之外的功能、配置项或“未来扩展性”；按真实调用链按需迁移。
- 不为仅使用一次的逻辑抽抽象层，不为不可能发生的场景写冗余错误处理。
- 资深工程师看了会不会觉得“过度复杂”？如果会，重写简化。

### 3. 外科手术式修改（Surgical Changes）

- **只动必须修改的代码，只清理你自己改动产生的垃圾。**
- 修改现有代码时，不要顺手“优化”相邻代码、注释或格式，不要重构没坏的东西。
- 保持仓库原有代码风格，即使你个人偏好不同。
- 发现无关的死代码时仅在回复中提及，不要擅自删除；清理你本次改动导致未使用的代码。

### 4. 目标驱动执行（Goal-Driven Execution）

- **将任务转化为可验证的成功标准，循环执行直到验证通过。**
- 修 Bug：先定位能稳定复现问题的测试，再修复直到通过。
- 加功能/校验：明确边界用例与预期输出，跑通对应测试与 `blood lint`。
- 重构：分步小步验证，确保 `blood check`、`blood lint`、`blood test` 与 VM PBT 均通过。

## 行动边界

- **Always（始终执行）**
  - 完成 Blood 代码修改后，运行 `blood check`、`blood lint` 与相关测试（`blood test` / VM PBT），如实报告结果。
  - 若任务涉及跨平台逻辑，留意 `win32` 与 `linux` 兼容性。
- **Ask First（先确认）**
  - 新增或升级依赖（`package.lock` / `package.json` / `pnpm-lock.yaml`）。
  - 修改 CI 工作流、发布脚本或大范围跨模块重构。
  - 删除已有公开接口、配置文件或数据文件。
- **Never（禁止）**
  - 提交任何密钥、Token、`.env` 或凭据文件到仓库。
  - 对 `main` 分支执行强推（`git push --force`）。
  - 在生产密钥/TLS 上依赖未经审计的预发布 Blood `0.0.25` 原语。
  - 绕过 `blood lint` 或添加无关的大面积格式化改动。
  - 未经用户要求自动运行 `blood build --release`。
