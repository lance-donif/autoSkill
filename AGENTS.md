# AGENTS.md

## 分支与交付

- 远端只保留 main。开发可使用本地分支或 worktree，验证后以快进方式推送 origin/main。
- 清理远端旧分支前，检查是否有未合入提交、开放 PR 和并发更新。需要保留的未合入历史可按仓库惯例保存为 archive/ 标签。
- 提交和推送前检查远端更新；有冲突、验证失败或需要改写已发布历史时先处理并确认，不强推 main。

## 工作约定

- 在授权范围内完成并验证交付。测试按 ISTQB 原则如实报告范围、证据、状态计数和限制，不用局部或模拟通过代替整体验收。
- 优先复用现有实现并保持调用契约。用户要求、仓库约定或确有回归缺口时补测试。
- CLI、仪表盘、Skill 和用户文档用中文；Python 注释和文档字符串用英文。
- UI 使用现有 tokens 和紧凑布局，只保留必要的标签、导航、操作和反馈；交互改动同步验证对应 Chromium E2E。

## 开发与验证

Python 3.12、uv、Node 22+；依赖使用 uv.lock 和仓库声明的 Node 工具版本。 初始化依赖运行 `uv sync --locked`。

```sh
python -m unittest discover -s tests -p "test_*.py"
node --test tests/*.test.mjs
python scripts/code_review.py check --rule repository
python scripts/validate_review.py --list
npm run lint:landmines
PYTHONPATH=skills/autoskill/app python -m autoskill --help
PYTHONPATH=skills/autoskill/app python -m autoskill dashboard --port 8787
```

- AUTOSKILL_CHROMIUM 指定 Chromium；AUTOSKILL_AGENT_BROWSER 指定录制器。独立 Selenium 导出校验需要 Selenium 和 ChromeDriver。
- Linux 可见窗口测试需要 X11；AUTOSKILL_DSH_SDK_ROOT 启用 SDK 集成检查。汇报浏览器和宿主验证时列明跳过项。
- 保持 ruff.toml 和 biome.json 的检查强度；必要的局部豁免应标注规则和原因。
- 不对已有文件做无关的批量格式化。验证范围以 .github/workflows/lint.yml、tests/test_conventions.py 和实际改动为准。

## 产品与架构契约

### 命令与状态

- CLI 每次只输出一个 JSON 对象。退出码 0 表示查询成功、入队或通过，1 表示同步运行或断言失败，2 表示命令错误或受阻。
- /api/bridge 转交时隔离工作区、宿主会话与浏览器会话。CLI 和仪表盘共用 task_state.py 的任务、证据、报告和交付状态。正式失败必须保留证据及原业务预期。

### 测试与交付

- 被测范围、冒烟力度、用例设计、录制和复测流程以 skills/autoskill/SKILL.md 为准。用户指定确认点时停在确认点。
- 同一站点对应同一项目。需求阶段允许先创建无 URL 项目；同一会话和相同来源文档重写时复用已有设计。
- 对外用例使用 14 列 Excel，保留初版，按项目和需求交付至 autoSkill交付/。处理被占用或人工编辑的文件时使用冲突回执，避免静默覆盖。
- 任务报告使用冻结快照。Excel、测试简报和 Bug 清单均可读后才标为 ready；报告按实际 Pass、Fail、Blocked、NotRun、Flaky、Unverified 统计。

### 录制与回放

- 录制由 agent-browser 执行；同任务复用会话和浏览器窗口，普通失败先在原页面恢复。候选必须冷启回放通过后才能入库。
- Playwright 默认使用内置浏览器，可用 AUTOSKILL_BROWSER=system 显式选择系统 Chrome。显示偏好由 dashboard.headed 和单次运行参数控制。公网站点默认验证 HTTPS，私网按项目策略处理。
- 运行在排队时冻结用例、依赖、环境输入和引擎。修改 IR 动作或断言须同步校验 schema、录制、回放驱动、脚本导出和 Skill。

### 数据与权限

- 项目、用例和账号以 SQLite 为运行时数据源，继续支持旧 JSON 导入与分享导出。缓存和执行锁按平台、环境和账号隔离。
- 变量优先级为运行显式输入、前置提取、环境变量。缺失变量须在预检阻断；运行随机值冻结于本次执行。
- 产品保留现有凭据设置交互和用例按定义执行的契约。凭据不得进入日志、报告、运行历史、项目列表或错误包。
- 同步包仅导入通过用例，保留中心环境和账号的默认合并策略。冲突按用例、环境和登录配置分别处理；失败或受阻可交付脱敏错误 ZIP。

### 仪表盘

- 项目旁切换环境和账号，沿用项目设置抽屉与共享主题。执行记录显示实际环境、账号、状态计数、步骤证据和错误包入口。
- 性能与压力测试保留不同入口及运行语义；Locust 为压测组件。

## 发布

- 统一维护 package.json、pyproject.toml、skills/autoskill/app/autoskill/__init__.py 和 uv.lock 中的版本信息。
- 使用 .github/workflows/release.yml 的 v* 标签或手动发布入口。维护现有 Windows x64、Linux x64、Linux ARM64 离线包和校验凭据；以工作流声明的验证为准。
