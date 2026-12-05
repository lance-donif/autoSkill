---
name: autoskill-ts
description: Node.js 22 LTS + TypeScript 统一自动化测试技能：原生 Playwright（UI+API 同会话、默认 1080p 视口与随包浏览器）、CRUD 深度门禁、AST 静态检查、预聚合看板、并发压测与零泄露单 ZIP 同步。
---

# autoSkill (Node.js 22 + TypeScript)

## 核心原则
1. **标准 Playwright JS/TS 代码即用例**：每条用例放在 `cases/draft/`，导出 `meta` 与 `export async function test_<id>(ctx)`。
2. **UI + API 一体化与多环境解耦**：`ctx.page` 与 `ctx.api` 共享登录态与 Cookie；禁止硬编码 `http://`/`https://`，统一用 `ctx.uiUrl("/path")`、`ctx.apiUrl("/endpoint")`、`ctx.var()`、`ctx.secret()`；跨步骤传值用 `ctx.share()` / `ctx.get()`。
3. **默认 1080p 与内置设置联动**：默认 `1920x1080` 视口与随包浏览器；`autoskill settings --browser system` 自动检测本机 Chrome/Edge，`--headed`/`--headless` 控制窗口显示。

## 标准命令
- `autoskill init --name <名> --url <UI地址> [--api-url <API前缀>] [--insecure-tls]`
- `autoskill spec --file <spec.json> [--strict]`（输出 14 列 Excel 并开启 CRUD 深度门禁）
- `autoskill explore [--url <路径>] [--env <环境>]`
- `autoskill lint` / `autoskill verify [--env <环境>] [--scope all|draft|verified]`
- `autoskill export --format postman|selenium --output <文件>`
- `autoskill load --url <路径> --users 10 --duration 5`
- `autoskill schedule add --env <环境> --interval 60`
- `autoskill sync export --output bundle.zip` / `autoskill sync import bundle.zip`
- `autoskill serve --port 8787`
