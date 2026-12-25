# AGENTS.md

用户的建议有时可能不正确，所以请先核实问题本身。请在 95% 置信区间内做定量分析推测。

## 项目环境与常用命令

- **技术栈**：Node.js `>=24`（原生执行 `.mts` 类型擦除）、**TypeScript `7.1.2`**（`strict: true` + `erasableSyntaxOnly: true`）、**pnpm `12.30.1`**、oxlint `1.98.0`（接入 `tsrs-lint` 类型感知后端）、DeepSeek Harness 插件（`dsh-plugin-autoskill`）
- **包管理器**：统一使用 `pnpm`（禁止新增 `package-lock.json`，使用 `pnpm install` / `pnpm run`）
- **TypeScript 静态检查**：`pnpm run lint:ts`（零依赖严格校验，CI 门禁） / `pnpm run typecheck`（`tsrs --noEmit`） / `pnpm run lint:oxlint`（`oxlint --type-aware .`）
- **规则检查**：`pnpm run check:fast`（仅检查改动文件） / `pnpm run check`（全量检查）
- **静态检查**：`pnpm run lint:landmines`
- **单元测试**：`pnpm run test:unit:fast` / `pnpm run test:unit`（单文件调试：`node --test <file>`）
- **全量测试**：`pnpm test`
- **冒烟与专项校验**：`pnpm run verify:node24` / `pnpm run verify:mock-platform`

## 核心编码原则（参考 X / GitHub 热门 Karpathy 4 原则）

### 1. 先思考再编码（Think Before Coding）

- **不要静默假设，不要隐藏困惑，主动说明权衡。**
- 动手前显式列出你的假设；存在多种合理解释时先列出选项，不要自行猜一个就开工。
- 如果存在更简单的实现路径，直接提出并适当反驳过度复杂的方案。
- 遇到不明确的关键点先停下来说明并确认。

### 2. 极简优先（Simplicity First）

- **用最少的代码解决当前问题，拒绝任何投机性设计。**
- 不添加需求之外的功能、配置项或“未来扩展性”。
- 不为仅使用一次的逻辑抽抽象层，不为不可能发生的场景写冗余错误处理。
- 自检标准：资深工程师看了会不会觉得“过度复杂”？如果会，重写简化（能用 50 行写完就不要写 200 行）。

### 3. 外科手术式修改（Surgical Changes）

- **只动必须修改的代码，只清理你自己改动产生的垃圾。**
- 修改现有代码时，不要顺手“优化”相邻代码、注释或格式，不要重构没坏的东西。
- 保持仓库原有代码风格，即使你个人偏好不同。
- 发现无关的死代码时，仅在回复中提及，不要擅自删除；但要清理你本次改动导致未使用的导入、变量或函数。
- 自检标准：diff 中的每一行改动都应直接对应本次任务需求。

### 4. 目标驱动执行（Goal-Driven Execution）

- **将任务转化为可验证的成功标准，循环执行直到验证通过。**
- 修 Bug：先写/定位能稳定复现问题的测试，再修复直到通过。
- 加校验或新功能：明确边界用例与预期输出，跑通对应测试。
- 重构：确保重构前后测试均通过，分步小步验证，不要把验证全堆到最后。
- 对多步任务先给出简洁的“步骤 → 验证”计划。

> 例外：对于错别字修正、显而易见的单行改动等极小任务，可跳过繁琐推理，直接精准完成。

## 行动边界

- **Always（始终执行）**
  - 完成代码修改后，运行与改动相关的最小验证命令（如 `pnpm run check:fast`、`pnpm run test:unit:fast`），如实报告结果。
  - 若任务涉及跨平台逻辑，留意 `win32` 与 `linux` 兼容性。
- **Ask First（先确认）**
  - 新增或升级依赖（`package.json` / `pnpm-lock.yaml`）。
  - 修改 `.github/workflows`、发布脚本或大范围跨模块重构。
  - 删除已有公开接口、配置文件或数据文件。
- **Never（禁止）**
  - 提交任何密钥、Token、`.env` 或凭据文件到仓库。
  - 对 `main` 分支执行强推（`git push --force`）。
  - 未经要求大面积格式化或改动与任务无关的文件。

## 兼容性约束

- 不要保留向后兼容性，避免冗余双轨逻辑与历史包袱。
- Skill 变更需通过 `Checks + Hill-climbing` 二元校验与 holdout 对比。
- 改动代码或测试后运行 `node scripts/sync-github-ci.mts` 保持 GitHub CI 配置同步。

## TypeScript 与静态检查规则（零容忍）

- **严禁使用 `any`**：禁止 `: any`、`as any`、`<any>`、`any[]`、`Array<any>`、`Promise<any>`、`Record<K, any>` 等任何显式或隐式 `any`；外部未知输入统一使用 `unknown` 并通过类型守卫收窄。
- **严禁绕过类型检查**：禁止使用 `@ts-ignore` 与 `@ts-nocheck`。
- **Node 24 原生兼容**：所有 `.mts` 模块必须遵守 `erasableSyntaxOnly: true`（禁止 `enum` 与 `namespace`，统一使用 `as const` 对象 + 联合类型与 ES Modules）。
- **工具链兼容性**：当前锁定最新 `tsrs@7.1.0`（Oxc TypeScript Rust 编译器，内置 TS 7.1.2 类型检查；`typescript-eslint@8.76.0` 尚只声明支持 `<6.1.0`）；显式 `any`、禁用指令、非可擦除语法与断链相对导入统一由 `pnpm run lint:ts`（`scripts/check-ts-strict.mts`）与 `pnpm run typecheck`（`tsrs --noEmit`）强制校验。
