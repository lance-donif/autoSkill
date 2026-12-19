# autoSkill

**让 AI 帮你完成开发后的端到端测试，并把跑通的用例沉淀下来——下次直接零 Token 复测。**

改完代码不想手动点页面，又担心一直让 AI 测太费 Token？`autoSkill` 用一套统一的命令行（CLI）把“AI 探路测试 → 交付正式报告 → 沉淀无模型自动化资产”串成闭环。

- **在线交互预览**：[打开 GitHub Pages 预览](https://lance-donif.github.io/autoSkill/preview/dashboard.html)
- **离线包下载**：[最新 Release](https://github.com/lance-donif/autoSkill/releases/latest)（开箱即用，内置 Node.js 24、Chrome for Testing、Playwright、ONNX 验证码与压测运行时，支持 Windows x64 / Linux x64 / Linux ARM64）

---

## 核心三件事

### 1. 让 AI 自动测（UI + 接口）
把代码改动、需求文档或测试地址交给 AI，它会通过统一 CLI 自动设计并执行测试。
- 支持站内搜索、元素候选回退、原始预期锁定，减少误判。
- 支持多会话隔离（`--session`），多个需求并行测试互不干扰。

### 2. 自动交出正式“成绩单”
测完直接把结果输出到 `autoSkill交付/` 目录，不用手工整理：
- **14 列 Excel 测试用例表**、**Markdown 测试简报** 与 **Bug 清单**。
- 真实保留 `Pass` / `Fail` / `Blocked` / `NotRun` / `Flaky` / `Unverified` 各项计数，失败时自动打包错误现场。

### 3. 跑通即沉淀，以后不用再调 AI
- 经冷启回放验证通过的 UI 与接口用例，会自动入库复用，后续回归测试**零 AI Token 消耗**。
- 支持多环境 / 多账号切换、接口压测、定时巡检，并通过项目知识库沉淀业务流与路由经验。

---

## 无模型回放（省 Token 核心能力）

沉淀下来的用例可以脱离大模型独立运行，按需在回放设置中切换执行方式：
- **灵活选择路径**：支持原用例、纯 UI、纯接口或混合路径。
- **并发与串联**：独立流程可用环境账号池并发跑；有依赖关系的步骤按顺序自动传值。
- **长任务与对话检查**：同一对话每轮只检查新回复，支持等待耗时长的任务完成。
- **可选录制**：私有 Jev 仅用于可选的录制导航。

> 详细用法见：[流程配置与验证示例](skills/autoskill/references/flow.md)

---

## 快速开始（离线包）

- **Windows**：解压即用。
- **Linux / UOS**：先参考 [Linux-DSH.md](docs/Linux-DSH.md) 运行 `sh setup-linux.sh`。

### 1. 启动与自检

```bat
autoskill\autoskill.cmd dashboard        # 打开本地仪表盘 [http://127.0.0.1:8787](http://127.0.0.1:8787)
autoskill\autoskill.cmd verify           # 校验随包文件清单
autoskill\autoskill.cmd doctor --launch  # 实测启动随包浏览器
```

### 2. 交给 AI 开始测试

在 AI 对话中把 `autoskill` 目录交给智能体（DSH 中先发 `/autoskill-use`），直接给出测试地址或需求即可。

常用高层命令参考：

```sh
autoskill --session "需求测试" context <URL或项目名>
autoskill --session "需求测试" plan write <项目> --file 用例.json --expected-cases 1
autoskill --session "需求测试" qa start <项目> --plan TC-001
autoskill --session "需求测试" qa find <关键词>
autoskill --session "需求测试" qa act --click <目标>
autoskill --session "需求测试" qa probe <原预期短语>
autoskill --session "需求测试" qa verify --contains <原预期短语>
autoskill --session "需求测试" qa finish --title "用例标题" --wait
```

> **数据与安全**：数据默认保存在程序目录外的 `%USERPROFILE%\autoSkill-data`（Linux/UOS 为 `$HOME/autoSkill-data`），后续升级只需直接替换程序目录；账号凭据绝不会写入报告与错误包。

---

## 目录与文档

- [skills/autoskill/SKILL.md](skills/autoskill/SKILL.md) — AI 技能主契约
- [命令手册](skills/autoskill/references/commands.md) — 完整 CLI 命令与参数
- 进阶指南：[设计与需求维护](docs/设计与需求维护.md) · [接口压测使用](docs/接口压测使用.md) · [升级与数据保留](docs/升级与数据保留.md) · [平台与第三方支持](docs/平台与第三方支持.md)
- [交付验证报告](reports/交付验证报告.md) — 历史验收边界与发布校验记录

---

## 开发与检查

本地开发需要 **Node.js 24+**，详细规范见 [AGENTS.md](AGENTS.md)：

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --dir .github/landmines install --frozen-lockfile --ignore-scripts
pnpm run lint:ts           # TypeScript 7.1.2 严格检查（禁止 any / 非可擦除语法 / 断链导入）
pnpm run typecheck         # tsrs --noEmit
pnpm run check -- --full   # 与 Linux CI 同一入口，含 Biome、Landmines 和 Tear
pnpm test                  # 单独运行测试
```
