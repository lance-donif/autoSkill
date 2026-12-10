# autoSkill

让 AI 帮你在开发后完成端到端测试：通过统一 CLI 执行测试、交付正式报告，并把通过的用例沉淀为可重复运行的自动化资产，减少后续 AI token 消耗。

- **在线交互预览**：[打开 GitHub Pages 预览](https://lance-donif.github.io/autoSkill/preview/dashboard.html)
- **离线包下载**：[最新 Release](https://github.com/lance-donif/autoSkill/releases/latest)（内置 Node.js 24、Chrome for Testing、agent-browser、Playwright、ONNX 验证码与压测运行时，支持 Windows x64 / Linux x64 / Linux ARM64）

## 核心三件事

1. **AI 通过 CLI 执行测试**：根据代码改动、需求或提示词设计并执行 UI / 接口测试，支持站内搜索、候选回退、原始预期锁定与多会话隔离（`--session`）。
2. **交付正式用例与报告**：自动生成 14 列 Excel 测试用例表、Markdown 测试简报与 Bug 清单（输出至 `autoSkill交付/`），保留真实 Pass / Fail / Blocked / NotRun / Flaky / Unverified 计数与失败错误包。
3. **沉淀资产与知识库**：冷启回放通过的 UI 与接口用例自动入库复用（无需再调 AI），支持多环境/多账号切换、接口压测、定时巡检，并用项目知识库保存业务流与路由知识。

## 快速开始（离线包）

Windows 解压即用；Linux / UOS 先按 [Linux-DSH.md](docs/Linux-DSH.md) 运行 `sh setup-linux.sh`。

```bat
autoskill\autoskill.cmd dashboard        # 打开本地仪表盘 http://127.0.0.1:8787
autoskill\autoskill.cmd verify           # 校验随包文件清单
autoskill\autoskill.cmd doctor --launch  # 实测启动随包浏览器
```

在 AI 对话中把 `autoskill` 目录交给智能体（DSH 中先发 `/autoskill-use`），直接给出测试地址或需求即可。常用高层命令：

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

数据默认保存在程序外的 `%USERPROFILE%\autoSkill-data`（Linux/UOS 为 `$HOME/autoSkill-data`），升级只需替换程序目录；凭据绝不进入报告与错误包。

## 目录与文档

- [skills/autoskill/SKILL.md](skills/autoskill/SKILL.md) — AI 技能主契约
- [命令手册](skills/autoskill/references/commands.md) — 完整 CLI 命令与参数
- [设计与需求维护](docs/设计与需求维护.md) · [接口压测使用](docs/接口压测使用.md) · [升级与数据保留](docs/升级与数据保留.md) · [平台与第三方支持](docs/平台与第三方支持.md)
- [交付验证报告](reports/交付验证报告.md) — 历史验收边界与发布校验记录

## 源码目录索引

| 目录 | 职责与入口 |
| --- | --- |
| 宿主插件 | [宿主插件契约](./plugin/README.md)说明技能注册、模型工具和宿主 HTTP 接口。包还通过 `./client` 导出客户端入口。[package.json:exports] |
| 技能包 | [目录索引](./skills/README.md)连接模型使用的技能说明、CLI 与仪表盘入口。 |
| 工程脚本 | [工程脚本契约](./scripts/README.md)记录检查与构建入口，其中[测试入口](./scripts/run-tests.mjs)对应 `npm test`。[package.json:scripts.test] |
| 静态预览 | [仪表盘预览](./preview/dashboard.html)使用[预览构建器](./scripts/build-pages-preview.mjs)生成的页面和样例数据。 |

本轮独立源码审读仅覆盖部分目录。插件契约列出了尚待复核的文件。运行引擎、仪表盘、静态预览、技能示例与参考工具的分区审读因限流或并发名额不足中断。

### 运行约束

- 包要求 Node.js 24 或以上版本。[package.json:engines.node]
- 一批技能注册中途抛错时，插件按注册的逆序调用已收集的清理函数。[plugin/index.mjs:registerSkills]

### 运行时副作用

- 启动仪表盘服务会创建 HTTP 服务器并监听配置的主机和端口。[skills/autoskill/app/autoskill/server/app.mjs:serve]
- 写测试报告时，程序先写入同目录的临时文件并核对内容，重命名到目标路径后再次读回核对。[skills/autoskill/app/autoskill/task-markdown.mjs:writeText]

## 开发与检查

需要 Node.js 24+，详见 [AGENTS.md](AGENTS.md)：

```sh
npm ci --offline=false --ignore-scripts
npm run check     # 一键运行全部规则与契约检查
npm test          # 全量自动化回归测试
```
