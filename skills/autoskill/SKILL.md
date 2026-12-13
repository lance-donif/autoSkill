---
name: autoskill
description: 强制先设计后执行的离线自动化测试闭环：识别复用已有项目与无模型批量回归、探页盘点模块与输入约束、先设计并冻结用例、绑定设计编号实测并冷启回放验真入库、收尾交付 14 列正式 Excel 与覆盖率报告。
---

# autoSkill

跨轮固定 `--session` 与 `--host-session` 单窗口（临时覆盖不改写偏好）；凭据明文录制回放（可选 `secret`）。

## 核心红线（违反即失败）

- **先冻结后执行**：禁跳过设计盲测、禁无 `--plan <TC-编号>` 启动录制、禁事后传 `--design` 补预期、禁将探索动作包装为通过用例。
- **禁迎合缺陷**：真实产品缺陷（报错、算错、未落库、越界未拦截）严禁改松断言；保留正确预期并带 `"bug":"实际现象"` 提报。
- **禁重复造轮子**：已有 `active` 用例优先无模型批量回放（DSH `run.start` / CLI `run --headless`），不重复建项、设计与重录。
- **禁错参与越界**：默认省 `project_id`（禁传 `dsh-*` 或中文名）；验证码统一用 `captcha auto @eN`（禁外部视觉）；显式 `case submit` 禁写 `@eN`；禁 `eval` `.click()` 或手写脚本绕过入库。

## DSH 原生主路径（优先，勿退回终端 CLI）

全程调 `autoskill_browser`、`autoskill_task`、`autoskill_read`。
- 新调用换唯一 `request_id`（`s1`/`s2`…）；同参数超时或中断先调 `autoskill_read({resource:"operation",query:{request_id}})` 查回执或沿用原键重试，禁换键重发写操作（亦支持查 `context|run|report`）。

### 1. 打开与回归复用
- 首步 `autoskill_browser({args:["open","<网址>"]})` 识别/绑定项目，查 `saved_cases`、`coverage.status` 与 `regression.prepare`。
- 回归优先调 `autoskill_task({operation:"run.start",request_id:"r0",payload:{request:{family:"replay"}}})`（要求看窗口加 `headed:true`），仅补测失败、受影响与新增项。

### 2. 登录前置与全量盘点
- **唯一登录前置**（设计冻结前提 1 次，重登自动复用）：
  `autoskill_task({operation:"case.submit",request_id:"s0",payload:{title:"账号登录",as_login:true,steps:["1. 登录"],expected:["1. 进入系统"]}})`
- **页面探索**：`["snapshot"]`（局部 `"-s","<CSS>"`）看元素，核对 `changes` 与 `messages`；遇 `dialog` 先 `accept`/`dismiss`。
- **控件与验证码**：无 `@eN` 菜单用 `click "text=名称"`；悬停/隐藏上传调 `["discover"]` 取 `click_target`；跨 iframe 自动录 `frame_enter`/`frame_exit`；验证码用 `["captcha","auto","@eN"]`。
- **模块与约束**：配合 `inventory.scan` 与 `inventory.next` 盘点模块、子页、弹窗及约束（等价类、有依据边界值、枚举、状态流转；无依据注原因）。

### 3. 先设计并冻结用例（正式写操作硬闸门）
1. `autoskill_task({operation:"design.generate",request_id:"dg1",payload:{}})` 生成初始设计；
2. `autoskill_task({operation:"design.append",request_id:"da1",payload:{features:[...],scenarios:[...],cases:[...]}})` 补齐正常/异常/边界/权限/状态用例；
   每条含 `case_id`、`feature_id`、`scenario_id`、`module`、`title`、`preconditions`、`steps`、`expected`；
3. `autoskill_task({operation:"design.review",request_id:"dr1",payload:{freeze:true}})` 冻结锁定 `design_version`、`design_hash` 与 `TC-*`（进 `READY`）。
- 外部用例表或需求文档调 `scope.set`（`{file:"<绝对路径>"}` 或 `{items:["验证..."]}`）同步冻结；受限或范围外项入 `out_of_scope` 注原因，禁删范围。
- 冒烟先冻结最小设计；共享后台未授权只读；主文档 5xx 或空白页如实报阻塞。

### 4. 绑定实测与冷启验真
- 每条从干净态开始（关残留弹窗，乱了用 `["restart"]`；启用 Jev 时连续导航用 `["auto","进入商品列表"]`）。
- 获准写入模块按序覆盖：
  1. **新增**：唯一字段填 `前缀{{random}}`/`{{timestamp}}`，刷新查落库；
  2. **查询**：搜同一 `{{random}}`，验命中、排除无关项与清空恢复；
  3. **编辑**：改后刷新或重开详情核实新值持久化；
  4. **状态与配置**：删除前验允许/禁止流转及配置保存重进保持；
  5. **异常与边界**：空值、重名、越界、无权限、取消删除；
  6. **删除**：放最后执行，刷新验移除与统计扣减一致。
- **真实业务断言（禁只看 Toast）**：刷新或查列表验库存/金额/状态持久化，用 `["assert","contains","@eN","预期"]` 等断言；AI 对话每轮先 `["wait","ai","arm",".assistant",".done"]`，发送后 `["wait","ai","3600"]` 与 `["assert","reply_contains","预期"]`。
- **当场冷启验真**：每断言完 1 条立即调 `case.submit` 绑定 `case_id:"TC-001"`（或清单 `item:1`，DSH 免传 `actions`/`assertions`）：
  `autoskill_task({operation:"case.submit",request_id:"s1",payload:{case_id:"TC-001",module:"模块",title:"验证...",steps:["1. ..."],expected:["1. ..."]}})`
- 看 `[回放]` 确认入库；报 `[未入库告警]`（`published_ids` 为空）须修复，真缺陷带 `"bug":"实际现象"` 提交，禁冒充通过。
- **升版与恢复**：新子页/弹窗先 `design.append` + `design.review(freeze:true)` 升版（修改项须重验，未改有效）；
- **压缩恢复**：按 `[压缩恢复状态]` 的 `project_id`、`task_id`、`phase`、`design_version`、`design_hash`、`frozen_case_ids`、`failed_cases`、`write_receipts` 续做。

### 5. 收尾回放与三件套交付
- 依次调 `regression.prepare`、`run.start`（`family:"replay"`），核对 `coverage.status` 与 `coverage.gaps` 后调 `autoskill_task({operation:"report.build",request_id:"r1",payload:{}})`。
- `coverage_incomplete` 时补缺口（确无该功能传 `payload:{reason:"原因"}`）；`complete` 才算完成，`incomplete` 按 `incomplete_reasons` 披露；调 `autoskill_read({resource:"report"})` 核验 `verified` 后把 `present_input` 交宿主 `present`。
- 照 `[交付]` 汇报入库数、覆盖率与缺陷，交付 **14 列正式 Excel（含附表）+ 覆盖率报告 `.md` + Bug 清单 `.md`** 至 `autoSkill交付/`。

## CLI 路径（仅非 DSH 终端环境）

1. 带相同 `--session`/`--host-session` 查 `project list`、`context`、`cases`、`plan coverage`；回归先 `plan retest` + `run <项目> --headless`，新项目才 `project create`。
2. 登录：`record start <项目> --as-login` → 登录（`browser captcha auto @eN`，滑块 `--headed`）→ `check` → `record stop --title "账号登录" --wait`；用 `browser snapshot`/`discover` 盘点。
3. 冻结：`plan write <项目> --file -`（增量 `plan append`）提交 `{features,scenarios,cases,out_of_scope}` 锁定 `TC-*`。
4. 实测：`record start <项目> --plan <TC-编号>` → `browser ...`（`{{random}}`/`{{timestamp}}`）→ `autoskill check ...` 断言 → `record stop --title <名> --wait`（或 `case submit --plan <TC-编号> --file - --wait`）。
5. 交付：`plan coverage` → `plan show --strict` → `run <项目> --headless` → `report <项目> --full`（仅外部阻塞加 `--allow-partial`），交付三件套至 `autoSkill交付/`。

## 按需查阅参考文档

- [CLI 命令速查](references/commands.md)：参数、沙箱桥接与设计 JSON
- [UI 录制与自动化](references/browser-recording.md)：定位、7 阶段回放与 10 类断言
- [14 列用例规范](references/test-cases/SKILL.md)：分组、`covers` 与三张附表
- [流程回放](references/flow.md)：混合串联、并发与 AI 长任务
- [接口验证、回放与资产](references/replay-and-assets.md)：API 冷启、稳定性与回归顺序
- [失败诊断与知识闭环](references/diagnosis-knowledge.md)：取证与知识库
- [状态契约与报告恢复](references/state-contract.md)：9 态、真证据与报告重试
- [排障速查](references/troubleshooting.md)：错误码、遮挡、登录与 iframe
