# autoSkill

**单一 Blood CLI（`bsqlite` + `http` + `@playwright/cli`）驱动的 Web / API 自动化测试、录制回放与知识库工具。**

无需常驻后端即可通过统一 CLI 完成建项目、控件盘点、录制用例、UI / API 回放与失败知识沉淀；需要图形界面时按需启动极薄 `serve`/`ui` 托管纯 HTML/CSS/JS 前端。

- **在线静态预览**：[打开 GitHub Pages 预览](https://lance-donif.github.io/autoSkill/preview/dashboard.html)

---

## 目录结构

- **`cli/`**：唯一 Blood 包 `autoskill_bin`，直连 `bsqlite`（`autoskill.db`）存储与知识库（`kb`），内置 Blood `http` 客户端做原生 API 回放，经 [`microsoft/playwright-cli`](https://github.com/microsoft/playwright-cli)（`@playwright/cli`）转发所有浏览器操作。
- **`frontend/`**：纯 HTML/CSS/JS 仪表盘静态资源（零 TypeScript，由 `serve`/`ui` 托管并转发 `/api/*`）。
- **`skills/autoskill/`**：面向 AI 的技能文档（`SKILL.md` 与 `references/`）、CLI 入口脚本（`autoskill` / `autoskill.cmd` / `autoskill.ps1`）与内置靶场示例（`examples/shop-demo` 等）。

---

## 环境要求与安装

- **Blood** `0.0.25`（+ `clang` + `lld`）
- **Node.js** `>=24` 与 **pnpm**（用于安装 `@playwright/cli` 浏览器子进程）
- 本地 Chromium / Chrome（可通过 `AUTOSKILL_BROWSER_PATH` 指定可执行文件路径）

```sh
pnpm install --frozen-lockfile --ignore-scripts
blood pkg fetch
```

---

## 快速开始

### 1. 环境自检

```sh
./skills/autoskill/autoskill doctor
# 或显式通过 blood 运行：
blood run autoskill_bin.main -- doctor
```

> 若 `blood` 不在 `PATH`，设置 `BLOOD_HOME=/tmp/blood-home`、`BLOOD_CC=clang` 并调用 `/tmp/blood-home/bin/blood`。数据库路径默认 `<tmp>/autoskill-blood-data/autoskill.db`，可通过 `AUTOSKILL_DATA_DIR` 覆盖。

### 2. 常用命令

```sh
# 建项目 / 查看项目
autoskill project add shop-demo "星选商城" http://127.0.0.1:8792
autoskill project list

# 页面控件盘点 & 浏览器直控（转发给 playwright-cli）
autoskill inventory scan shop-demo home http://127.0.0.1:8792/
autoskill pw open http://127.0.0.1:8792/
autoskill pw snapshot
autoskill pw close

# 录制与回放 UI 用例（支持 fill/select 使用 ${ENV:NAME} 占位符运行时展开）
autoskill record start r1 shop-demo c_home "首页冒烟"
autoskill record step r1 goto http://127.0.0.1:8792/
autoskill record step r1 assert_visible css body
autoskill record stop r1
autoskill replay shop-demo c_home run_ui_1

# 新增与回放原生 API 用例（必须包含响应体断言）
autoskill case add-api shop-demo api_health "健康检查" GET http://127.0.0.1:8792/api/status 200 ok
autoskill replay shop-demo api_health run_api_1

# 知识库检索（失败回放会自动脱敏归档到 failure 分类）
autoskill kb search shop-demo failure

# 按需启动本地仪表盘（默认 http://127.0.0.1:8787）
autoskill serve 8787 0
```

> 凭据占位符 `${ENV:NAME}` 仅在回放执行时从环境变量展开（支持 API 请求头/体与 UI `fill`/`select`），不会明文写入知识库；`AUTOSKILL_PW_SESSION` 可用于隔离并发浏览器会话。

---

## 文档导航

- [skills/autoskill/SKILL.md](skills/autoskill/SKILL.md) — AI 技能主契约
- [命令手册](skills/autoskill/references/commands.md) — 完整 CLI 命令与参数
- [AGENTS.md](AGENTS.md) — 架构边界、Blood 语法铁律与协作规范

---

## 检查与测试

```sh
blood check
blood lint
blood test
blood test --engine vm --seeds 0:50 -k "pbt:"
```
