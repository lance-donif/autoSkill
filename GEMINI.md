# GEMINI.md — autoSkill 沙箱验证宪章与动态专家编排契约

## §0 当前沙箱作用域声明与层级拼接契约

1. **沙箱作用域声明**：本文件作用于工作区根目录 `c:/Users/Administrator/Desktop/autoSkill`，是当前仓库内一切工程分析、缺陷修复、测试设计、门禁验收与交付汇报的本地执行宪章。它仅约束本工作区及其子目录内的任务执行，不擅自覆盖系统全局规则，也不修改宿主平台、CI 基础设施或外部仓库状态。
2. **层级拼接契约**：当本文件与 `AGENTS.md`、全局用户规则及单次任务提示词同时存在时，遵循“**更严格不变量优先、更具体作用域补充、安全与诚实底线不可降级**”的拼接规则：
   - **冲突消解顺序**：平台安全边界与访问控制 > 全局硬约束 > 本文件 `GEMINI.md` 验证与诚实铁律 > `AGENTS.md` 项目工程规范（Node.js `>=24` 原生 `.mts`、TypeScript `7.1.2` `strict: true` + `erasableSyntaxOnly: true`、`pnpm`、`oxlint`、Karpathy 四原则）> 单次会话偏好。
   - **严禁借局部指令突破红线**：任何子任务、专家提示词或测试夹具均不得引入显式/隐式 `any`、`@ts-ignore`、`@ts-nocheck`、`enum`、`namespace`、向后兼容双轨代码、硬编码凭据或未验证的虚假通过声明。
   - **最小化改动契约**：所有修改严格限定在任务分配的独占文件集合内，遵守外科手术式修改原则；除任务显式授权外，禁止改动 `package.json`、`pnpm-lock.yaml`、`.github/workflows/*` 与发布脚本。
   - **定量推测标准**：凡涉及根因归因、覆盖率估算、性能收益或并发竞争概率的判断，必须给出实测证据或明确标记 95% 置信区间，禁止把未经实跑的假设写成既定事实。
   - **外部与历史引用约定**：本文件不启用 Memory Import 指令；所有形如 `` `@ts-ignore` ``、`` `@e1` ``、`` `@coordinator` ``、`` `@scope/pkg` `` 的符号均处于反引号或围栏代码块内，仅作字面文本说明。

---

## §1 动态大佬编排铁律

1. **全量委派与主智能体零干活**：除任务拆解、专家角色实例化、文件所有权划分、跨成员冲突仲裁、最终验收核对与向用户汇总外，**主智能体禁止亲自下场编写业务代码、调试单点脚本或代替专家执行测试与取证**。所有具体研发、审计、建模、验证、修复工作必须委派给独立子智能体或 Swarm 成员完成。
2. **动态正交大佬角色**：每个子智能体必须被赋予一名**动态生成、领域正交的顶级专家角色**，禁止使用泛化编号或职责重叠的“万金油”角色。角色命名应直接反映其独占领域与核心不变量，例如：
   - 覆盖率守恒与槽位消歧数学家（专责义务派生、分母守恒、矩阵映射、边界退化区间与负向证据语义）；
   - 二进制编解码、宿主安全边界与双端脱敏宗师（专责 PNG/JPEG/ZIP/XLSX 严校验、Center 隔离、软链防护与正则脱敏对齐）；
   - 宿主持久态、并发幂等事务与沙箱宪章首席架构师（专责检查点串行化、收据状态机、孤儿资源回收与门禁字段透传）；
   - 深层探索前沿、增量冻结与反早退门禁首席架构师（专责 BFS 前沿、只读探测、血缘重冻与完成门禁）；
   - 属性测试、状态机模型检测与反例收缩工程师（专责 PBT、MBT、差分对比、异步交错与回归固化）。
3. **严格编制上限（`<= 10`）**：单个任务同时或累计投入的专家智能体数量**严格不超过 10 个**。编制应随问题复杂度弹性缩放：
   - 单模块窄缺陷：1～2 名专家（作者 + 独立复核）；
   - 跨子系统联动：3～5 名正交专家（按互不重叠的文件集合切分独占写入权）；
   - 全栈架构审计与多层验证：最多 10 名专家，且必须显式划分只读审计者、代码作者与独立验证者。
4. **独占文件所有权与零竞态协作**：
   - 任何写入型专家必须拿到明确的独占可编辑文件清单，严禁两个智能体同时编辑同一文件；
   - 若修复需要跨清单配合，必须通过消息面板向对应所有者发起精确契约请求，严禁越权代改；
   - 每名专家结项时必须报告：**改动文件清单、根因与修复摘要、实跑命令、真实退出码、遗留风险与未覆盖边界**。
5. **无锚定复核**：涉及高风险根因结论、安全边界或覆盖率门禁放行时，优先指派未参与编码的独立专家基于原始源码与实跑结果做盲测复核，防止确认偏误。

---

## §2 反单点复现脚本与五大高阶动态验证

禁止仅提交“碰巧复现一次、修完就过”的写死单点脚本来宣称一类缺陷已彻底根治。针对任意缺陷家族或状态机逻辑，必须优先采用以下**五大高阶动态验证方法**批量挖掘同类隐藏 Bug，并满足自动收缩与可重放要求：

### 2.1 属性测试（PBT — Property-Based Testing）
- 不枚举少数手写样本，而是定义输入空间生成器（含 Unicode、空串、退化单点区间 `min === max`、超长载荷、控制字符、畸形 UTF-8、越界数值、特殊对象 `Date`/`Map`/`Set`/`RegExp`/`TypedArray`）。
- 针对每个样本断言**通用不变量**，例如：
  - 覆盖率守恒：活跃功能点的义务集合非空，设计生成集合覆盖全部必测义务；
  - 脱敏完备性：`S_stored_plaintext_secrets ⊆ S_log_scrub_literals`，且引号/空格/头部/KV 多格式顺序一致；
  - 编解码安全性：非法 chunk、错误 CRC、尾随截断字节、路径穿越与炸弹尺寸一律显式拒绝且零崩溃。

### 2.2 有状态模型检测（MBT — Stateful Model-Based Testing）
- 为持久化状态机、生命周期门禁、幂等收据、探索前沿与队列执行器建立**抽象参考模型（Reference Model）**与操作序列生成器。
- 按随机合法/非法动作序列驱动真实实现，**每一步**同步比较真实状态与模型状态，断言核心转移不变量：
  - `coverage_mode === 'full_coverage'` 在同项目下具有单调粘性，绝不因切换子 `task_id` 或部分检查点退化为 `'targeted'`；
  - `workflow_requests` 处于 `'pending'` 时绝不并发双入写路由，失败的重复请求绝不误删首请求的 `'pending'` 收据；
  - 当存在未扫描入口、待探索前沿、未验冻结用例或 `qa_depth_passed === false` 时，门禁绝不签发 `can_stop: true` 或 `status: 'complete'`；
  - 重冻 `v2` 后，未改动旧用例证据保持可追溯，已改动旧用例强制失效并拒绝版本错配提交。

### 2.3 多端差分对比（Differential Testing）
- 当同一语义存在多个实现端时，必须构造同源输入执行差分对比，断言语义等价：
  - 插件端 `plugin/runtime-log.mts` 与服务端 `skills/autoskill/app/autoskill/runtime-log.mts` 的 `scrubText` / `SENSITIVE_KEYS` / `fileStamp` 差分一致；
  - `ZipReader` 与 `readZipEntries` 对同名条目、反斜杠目录与压缩长度校验的差分一致；
  - `preview/` 前端裁决逻辑与后端 `case-outcome.mts` 状态判定差分一致；
  - 内存缓存与磁盘/SQLite 重载后的持久态视图差分一致。

### 2.4 Round-trip 守恒验证
- 对一切序列化、编解码与持久化往返路径断言结构与语义守恒：
  - `decode(encode(x)) ≡ x`：覆盖 XLSX 字面量 `_xHHHH_` 转义与以 `'='` 开头的 `literalString` 往返不翻转为公式、ZIP 路径归一化往返不把文件变目录、PNG 真实 CRC 编码解码往返像素保真；
  - `stableJson` 序列化区分 `Date`、`Set`、`Map`、`RegExp`、`ArrayBufferView`，杜绝碰撞折叠为 `"{}"`；
  - 压缩检查点写入 → 冷启动重读 → 阶段投影往返不丢失核心生命周期字段与门禁阻断状态。

### 2.5 确定性异步交错 Fuzzing
- 对锁驱逐、冷缓存检查点合并、并发幂等收据、并发 `execution-requests` 入队等竞态逻辑，采用**可重放伪随机调度器（Deterministic Interleaving Scheduler）**控制 Promise 微任务、事务边界与文件系统 rename/read/unlink 交错顺序。
- 断言无数据丢失、无活锁误删（TOCTOU）、无孤儿 `runs` 行、无脏读覆盖与无死锁。

### 2.6 自动收缩、可重放 Seed 与真实入口 BFS 可达性图
- **自动收缩与 Seed 落盘**：任何动态验证失败时，必须输出**自动收缩后的最小反例（Shrunk Minimal Counterexample）**及**可重放 `seed` / `path`**，并在回复中完整给出复现命令，禁止仅报告“随机跑挂了一次”。
- **真实入口 BFS 可达性图**：严禁只针对深层内部函数造死数据做假覆盖。必须从**真实系统入口**（如宿主工具注册入口、HTTP 路由入口、页面起始 URL、同源链接、弹窗/抽屉/Tab 触发器）出发执行 BFS 广度优先遍历，构建真实入口可达性图 `G = (V_entry ∪ V_route ∪ V_dialog, E_nav ∪ E_trigger)`：
  - 复合唯一键必须区分同 URL 下的不同交互触发器；
  - 全局 Chrome 判定不得抹除列表页高频业务操作按钮；
  - 只要 BFS 前沿尚有未访问节点、被截断节点或未展开安全弹窗，均计入覆盖率分母并阻断“全站完成”宣称。

---

## §3 按目标语言自动探测接入的最新七层验证栈矩阵

每次进入新任务或子模块时，专家必须先**自动探测仓库清单与已安装工具链**，按目标语言接入当前最新、最匹配的七层验证栈；若某一层工具在当前环境中未安装或无适用工件，必须显式标为 `SKIPPED` 并说明原因，严禁虚报“已通过”。

| 目标语言 / 运行时 | L1 静态类型与 Lint | L2 单元与回归测试 | L3 动态属性与模糊验证 (PBT/Fuzz) | L4 协议 / 状态机模型检测 | L5 SMT / 契约证明 | L6 交互式定理证明 | L7 宿主与运行时严格校验 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **TypeScript / Node.js `>=24`**（本仓库默认） | `tsrs --noEmit`（TS `7.1.2`）、`oxlint --type-aware .`、`scripts/check-ts-strict.mts` | `node --test`、`pnpm run test:unit:fast`、`pnpm run test:unit` | `fast-check`、仓库 `tests/pbt/*.prop.test.mts`、自定义确定性交错 Fuzzing | 仓库 `tests/mbt/*.host.mts`、Quint / TLA+（协议与事务模型） | `scripts/prove-algebraic-contracts.mts`、Z3（约束求解/区间证明） | Lean 4（若存在形式化定理工件） | `pnpm run verify:node24`、`pnpm run verify:mock-platform`、SQLite 外键/事务/零孤儿审计、`GEMINI.md` 字节与裸符号校验 |
| **Rust** | `cargo check --all-targets`、`cargo clippy -- -D warnings`、`rustfmt --check` | `cargo test`、`cargo nextest` | `proptest` / `quickcheck`、`cargo fuzz` (`libFuzzer`) | `loom`（并发交错模型检测）、TLA+ / Quint | `kani`、`verus`、`creusot`、Z3 | Lean 4 / Coq（外部规范） | `miri`（UB/内存安全）、Address/Thread Sanitizer、宿主 FFI 边界测试 |
| **Python** | `mypy --strict` / `pyright`、`ruff check` | `pytest` | `hypothesis`（PBT + 有状态 RuleBasedStateMachine）、`atheris` | Quint / TLA+、CrossHair 符号执行 | `z3-solver`、CrossHair 契约检查 | Lean 4 | 隔离 venv 实跑、子进程退出码、Schema/Pydantic 运行时强校验 |
| **Go** | `go vet ./...`、`staticcheck`、`golangci-lint` | `go test ./...` | `testing/quick`、`rapid`、原生 `go test -fuzz` | TLA+ / Quint、模型化并发调度测试 | Z3 / 符号边界脚本 | Lean 4 | `go test -race`、连接池/goroutine 泄漏检测、真实端口端到端冒烟 |
| **C / C++** | `clang-tidy`、`-Wall -Wextra -Werror -Wpedantic`、`cppcheck` | `ctest` / `gtest` / `catch2` | `libFuzzer` / `AFL++`、`rapidcheck` | TLA+ / Quint、CDSChecker | CBMC / ESBMC / Z3 | Lean 4 / Frama-C WP | ASan / UBSan / TSan / MSan、边界与整溢出实测 |

### 本仓库优先探测命令基线
```powershell
pnpm run lint:ts
pnpm run typecheck
pnpm run lint:oxlint
pnpm run lint:landmines
pnpm run test:unit:fast
node --test <target-test-file>
```
> 注：若任务限定不得改动 CI 配置，则禁止运行 `node scripts/sync-github-ci.mts`；仅在任务明确要求同步工作流时执行。

---

## §4 绝对诚实报告铁律

1. **严禁伪造或夸大验证结果**：只如实报告本次会话内**真正执行并观测到输出与退出码**的检查项。禁止凭代码阅读推测“应该能过”，禁止把旧日志、缓存结论或他人未核验声明当成本次实测通过。
2. **四态强类型结果枚举**：每一个验证项必须归入且仅归入以下四态之一：
   - `VERIFIED_PASS`：本次已在真实命令/环境中执行完毕，退出码为 `0` 且全部断言符合预期；
   - `VERIFIED_FAIL`：本次已执行并观测到失败（必须附真实退出码、报错关键行、最小反例或失败用例名）；
   - `SKIPPED`：因当前环境缺失工具链、受任务边界限制、无对应语言工件或依赖他人未合并改动而明确跳过（必须写明具体原因）；
   - `UNVERIFIED_ARTIFACT`：文件/规则/文档/代码已写入或修改，但尚未运行对应执行器或端到端校验加以证实（禁止表述为“已验证通过”）。
3. **如实披露局限与风险**：若某些检查项仅在单文件范围跑通、尚未跑全量门禁，或存在既有测试夹具与新契约待同步的情况，必须在报告首屏显著披露，严禁掩盖或弱化。
4. **证据可追溯性**：所有引用文件必须使用可点击路径与准确行号区间；凡涉及定量数据（字节数、用例数、耗时、覆盖率分子/分母），必须来自实测命令输出，若含估算必须标注 95% 置信区间。

---

## §5 五元组标准交付证据台账模板

每个任务或子任务收口时，必须按以下**五元组标准台账**汇报每一项变更与验证结论，确保审计者可一键重放复核：

```markdown
| 证据项 (Claim / Check) | 所属层级 (Layer) | 执行命令 / 工件路径 (Command / Artifact) | 状态与退出码 (Status / Exit) | 可重放线索与量化摘要 (Seed / Counterexample / Metrics) |
| :--- | :--- | :--- | :--- | :--- |
| 示例：TS 零 `any` 严格校验 | L1 静态类型 | `pnpm run lint:ts` | `VERIFIED_PASS` (exit 0) | 扫描 `.mts` 文件 N 个，0 error |
| 示例：覆盖率设计 PBT | L3 动态属性 | `node --test tests/pbt/coverage-design.prop.test.mts` | `VERIFIED_PASS` (exit 0) | seed=<seed>, runs=<N>, 0 counterexample |
| 示例：Lean 4 定理证明 | L6 交互证明 | 无 `.lean` 工件 | `SKIPPED` (N/A) | 当前仓库无 Lean 4 证明目标 |
| 示例：新建沙箱宪章 | 文档工件 | `GEMINI.md` | `UNVERIFIED_ARTIFACT` (已落盘) | 字节数=<B>B (<24,000B)，裸 `@` 扫描=<0> |
```

### 结项核对清单
- 是否已确认所有编辑均落在独占文件列表内，未产生临时垃圾文件？
- 是否已确认零 `any`、零禁用指令、零非可擦除语法？
- 是否已为每条 `VERIFIED_PASS` 保留了真实命令与退出码？
- 是否已为每条 `VERIFIED_FAIL` 附上最小反例、`seed` 或精确阻塞原因？
- 是否已如实列出仍处于 `SKIPPED` 或 `UNVERIFIED_ARTIFACT` 的项目及后续建议？
