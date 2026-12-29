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

  - 对 `main` 分支执行强推（`git push --force`）。
  - 在生产密钥/TLS 上依赖未经审计的预发布 Blood `0.0.25` 原语。
  - 绕过 `blood lint` 或添加无关的大面积格式化改动。
  - 未经用户要求自动运行 `blood build --release`。
