---
name: autoskill
description: 强制先设计后执行的离线自动化测试闭环：识别复用已有项目与无模型批量回归、探页盘点模块与输入约束、先设计并冻结用例、绑定设计编号实测并冷启回放验真入库、收尾交付 14 列正式 Excel 与覆盖率报告。
---

# autoSkill

固定 `--session` 单窗口（跨轮保持相同 `--session` 与 `--host-session`），临时覆盖不改写保存的窗口偏好；凭据明文录制回放（可选 `secret`），严禁手写脚本绕过入库、严禁跳过设计盲测、严禁事后补写预期。

## DSH 原生主路径（优先，勿退回终端 CLI）

1. **打开与识别已有项目（严禁重复建项、重复设计、重复录制已通过用例）**：
   - 首步 `autoskill_browser({args:["open","<网址>"]})` 自动识别或绑定项目（默认省略 `project_id`，严禁传 `dsh-*` 会话 ID 或中文名）。
   - **复测与回归优先**：查看返回中的 `saved_cases`、状态栏进度，以及 `autoskill_task` 的 `coverage.status` / `regression.prepare`。已有 `active` 用例覆盖的范围优先调 `run.start` 无模型批量回放，只补测失败项、受影响项和新增未覆盖项，绝不重复建项、不重复设计、不重复录制已通过用例。
2. **登录前置与页面探索盘点（验证码用内置 `captcha auto`，禁外部视觉）**：
   - 用 `["snapshot"]` 看整页文字和可交互元素（局部加 `"-s","<CSS 选择器>"`）；每次动作看返回的 `changes`（新增 `@eN` 可直接用）与 `messages`（页面提示），遇 `dialog` 先 `["dialog","accept"]` 或 `["dialog","dismiss"]`；无 `@eN` 文字菜单用 `click "text=名称"`，自定义组件/悬停/隐藏上传调 `["discover"]` 取 `click_target`（禁 `eval` 注入 `.click()`）；跨 iframe 自动录制 `frame_enter`/`frame_exit`；验证码统一用内置 `["captcha","auto","@eN"]`（严禁调用外部读图/视觉工具或手拼缺 `image` 的 `captcha`）。
   - **全量功能盘点**：用 `snapshot` + `discover` 配合 `autoskill_task({operation:"inventory.scan",request_id:"inv1",payload:{...}})` 逐层盘点所有模块、子页面、详情、弹窗及输入约束（有效/无效等价类、有依据的边界内外值、枚举选项、允许与禁止的状态转换；无边界依据时注明原因）。探索阶段允许只读导航看页，但**绝不允许把探索阶段录制的操作事后直接包装提交为正式通过用例**。
   - **登录前置（全项目唯一 1 条，允许在正式业务设计冻结前提交）**：登录成功后提交 1 次（浏览器关闭重开重登后可照常再调，自动复用已有登录用例不重复入库）：
     `autoskill_task({operation:"case.submit",request_id:"s0",payload:{title:"账号登录",as_login:true,steps:["1. 输入账号密码并登录"],expected:["1. 登录成功进入系统"]}})`
3. **先设计并冻结用例（正式业务写操作与提交的硬前置闸门）**：
   - **结构化设计生成、追加与冻结**：在发送任何正式业务写操作或正式 `case.submit` 前，必须先完成测试设计并冻结，锁定 `design_version` 与 `design_hash`，拿到 `TC-*` 编号：
     1. `autoskill_task({operation:"design.generate",request_id:"dg1",payload:{}})` 基于盘点清单生成初始结构化设计；
     2. `autoskill_task({operation:"design.append",request_id:"da1",payload:{idempotency_key:"da1",features:[...],scenarios:[...],cases:[...]}})` 补齐各模块的正常、异常、边界、权限与状态转换用例（含完整 `case_id`、`feature_id`、`scenario_id`、`module`、`title`、`preconditions`、`steps`、`expected`）；
     3. `autoskill_task({operation:"design.review",request_id:"dr1",payload:{freeze:true}})` 校验并冻结设计（进入 `READY` 阶段）。
   - **外部用例表或需求文档**：用户给了用例文件或需求说明时，调 `autoskill_task({operation:"scope.set",request_id:"c1",payload:{file:"<绝对路径>"}})` 或 `payload:{items:["验证..."]}` 登记并同步冻结清单。不在本次范围或受权限限制的功能明确记入 `out_of_scope` 说明原因，严禁悄悄删范围。
   - **冒烟与共享环境**：冒烟同样先为抽测的核心路径冻结最小设计再执行；共享后台未经授权只读，不造数、不删除、不触发外部业务；主文档 5xx 或无页面如实报阻塞，严禁将错误页录成通过用例。
4. **绑定冻结设计执行与真实业务持久化验证（严禁修改断言迎合缺陷）**：
   - 每条用例从页面干净初始态开始（先关上一条残留弹窗，操作乱了用 `["restart"]` 重做本条；启用 Jev 时连续点菜单进页可用 `["auto","进入商品列表"]`）。获准写入的完整测试每个模块按以下顺序逐条执行：
     1. **新增**：唯一字段填 `前缀{{random}}` 或 `{{timestamp}}`（如 `["fill","@eN","测试商品{{random}}"]`），保存后刷新或查列表核实落库；
     2. **查询**：搜索同一个 `测试商品{{random}}`，同时核对命中目标与排除无关项、清空条件后恢复列表；
     3. **编辑**：修改刚新增的数据并保存，刷新或重开详情核实新值持久化；
     4. **状态切换与配置项**：在删除前逐一覆盖允许/禁止的状态转换（启用/停用、上架/下架、提交/撤回）及每项配置（修改→保存→重进页面断言值仍在）；
     5. **异常与边界**：覆盖必填为空、重名唯一性冲突、越界值、无权限、取消删除等分支；
     6. **删除**：放最后执行（确认弹窗点确定），刷新列表核实数据已移除且统计扣减一致。
   - **真实业务断言（拒绝只看 Toast 或页面标题）**：不仅核对提示语，还必须刷新页面、回查列表、核对库存/金额/状态持久化，用 `autoskill_browser({args:["assert","contains","@eN","预期"]})` 等完成业务断言；AI 对话每轮发送前 `["wait","ai","arm",".assistant",".done"]`，发送后 `["wait","ai","3600"]` 与 `["assert","reply_contains","原需求预期"]`。
   - **绑定 `case_id` 提交并当场冷启回放验真**：每做完 1 条断言，立即绑定冻结设计的 `case_id`（或清单 `item:<编号>`）调 `case.submit`（`request_id` 依次用 `s1`、`s2`…，DSH 免传 `actions`/`assertions`）：
     `autoskill_task({operation:"case.submit",request_id:"s1",payload:{case_id:"TC-001",module:"所属模块",title:"验证...",steps:["1. ..."],expected:["1. ..."]}})`
     查看返回 `[回放]` 行确认冷启动回放通过并入库。执行期间发现新子页或新弹窗时，先调 `design.append` + `design.review(freeze:true)` 增量升版设计，再绑定新 `TC-*` 执行（修改了设计的用例必须在新 `design_version` 下重新验证，旧版结果不能冒充新版通过；未修改的已验证用例保持有效）。
   - **真实缺陷诚实记录红线**：断言未通过时，若页面功能正常仅选择器写错可修正定位重试；**一旦确认是真实产品缺陷（如报错、金额库存算错、刷新后未持久化、越界值未拦截），严禁修改或放宽断言去迎合错误结果**！必须保留正确的业务预期断言，并在 `case.submit` 的 `payload` 中加 `"bug":"实际错误现象"` 如实提交失败/缺陷结果进入 Bug 清单。
   - **上下文压缩恢复**：对话发生压缩或中断重连后，严格按 `[压缩恢复状态]` 中的 `project_id`、`task_id`、`phase`、`design_version`、`design_hash`、`frozen_case_ids`、`failed_cases` 与 `write_receipts` 续做当前阶段，不重复生成已冻结用例、不遗忘失败项、不重复发送已有幂等收据的写操作。批量串联、接口联动与长任务细则查 [流程回放](references/flow.md)。
5. **收尾批量回放与三件套交付**：
   - 回归复核先调 `regression.prepare` 再 `run.start`；核对 `coverage.status` 与 `coverage.gaps` 无遗漏后调 `autoskill_task({operation:"report.build",request_id:"r1",payload:{}})`。
   - 返回 `status:"coverage_incomplete"` 时按提示补齐缺口（确属范围外或无该功能时在 `payload:{reason:"原因"}` 如实说明）；`status:"complete"` 才算完成，`status:"incomplete"` 时按 `incomplete_reasons` 如实说明未完成范围。
   - 照 `[交付]` 行如实汇报入库条数、覆盖率指标与产品缺陷，交付 **14 列正式 Excel 用例 + 覆盖率测试报告 `.md` + Bug 清单 `.md`** 至 `autoSkill交付/`。

## CLI 路径（仅非 DSH 终端环境，同样强制先设计后执行）

1. **识别与复用已有项目**：全程带相同 `--session <ID>`（及 `--host-session <ID>`）。先查 `autoskill project list`、`autoskill context <项目>`、`autoskill cases <项目>`、`autoskill plan coverage <项目>`；若属复测/回归（`autoskill plan retest <项目>`），优先跑 `autoskill run <项目> --headless` 无模型批量回放，绝不重复建项、不重复设计、不重复录制已通过用例；仅全新项目执行 `autoskill project create --name <名> --url <网址>`。
2. **登录前置与页面盘点**：
   - 录制登录前置：`autoskill record start <项目> --as-login`（滑块加 `--headed`；文字验证码用内置 `autoskill browser captcha auto @eN`，禁外部视觉；遇 `needs_login` 保持原 `--session`，勿 `record cancel`）→ `autoskill browser ...` 输入登录 → `autoskill check ...` 断言登录态 → `autoskill record stop --title "账号登录" --wait`。
   - 页面探索盘点：通过 `browser snapshot` 与 `browser discover` 盘点所有模块、子页面、弹窗及输入约束；缺失上游前置数据时先去上游建好并保持启用/上架态，未要求清理不回删。
3. **先设计并冻结计划表（拿到 `TC-*` 编号）**：
   - 正式业务录制前，必须先用 `autoskill plan write <项目> --file -`（发现新模块增量补充用 `autoskill plan append <项目> --file -`）写入包含 `features`、`scenarios`、`cases`、`out_of_scope` 的三级结构化设计并冻结，拿到 `TC-001` 等用例编号（每条含完整 `id`、`scenario`、`module`、`title`、`preconditions`、`steps`、`expected`）。
4. **绑定 `--plan <TC-编号>` 执行、真实持久化断言与冷启回放验真**：
   - **硬闸门红线**：**严禁无 `--plan` 启动正式业务录制、严禁录制结束时才首次选择 `--plan` 编号、严禁使用已禁用的 `record stop --design` 事后补写设计**！
   - 标准单条闭环：`autoskill record start <项目> --plan <TC-编号>` → `autoskill browser ...` 执行操作（唯一字段填 `{{random}}`/`{{timestamp}}`）→ 用顶层 `autoskill check ...` 做真实业务持久化断言（刷新/查列表/核对库存金额状态；**发现真实产品缺陷时严禁修改断言迎合错误结果，必须保留正确业务断言如实暴露失败/缺陷**）→ `autoskill record stop --title <标题> --wait` 冷启动回放验真入库。
   - 显式 JSON 提交：`autoskill case submit <项目> --plan <TC-编号> --file - --wait` 同样必须绑定已冻结编号并传稳定定位（`target` 禁写 `@eN`）的 `actions`/`assertions`。捕获的接口候选按需验真入库；命令参数与录制语法细则查 [CLI 命令速查](references/commands.md) 与 [UI 录制与自动化](references/browser-recording.md)。
5. **批量复核与正式报告交付**：执行 `autoskill plan coverage <项目>`、`autoskill plan show <项目> --strict` 核对覆盖缺口，运行 `autoskill run <项目> --headless` 批量复核，最后执行 `autoskill report <项目> --full`（仅遇真实外部阻塞才加 `--allow-partial` 并如实披露受阻/未完成范围）及按需 `autoskill knowledge write <项目> <路径> --file -`，交付 **14 列正式 Excel、覆盖率报告与缺陷清单** 至 `autoSkill交付/`。
