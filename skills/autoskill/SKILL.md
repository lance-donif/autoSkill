---
name: autoskill
description: 用 autoSkill 做网页与接口测试、无模型回归和正式交付。先复用资产，盘点并冻结新用例，绑定实测、冷启验真，生成 14 列 Excel、覆盖率报告与 Bug 清单。
---

# autoSkill

DSH 只用原生工具，终端见 CLI。任务内复用会话。无写授权只读，回放也核范围。凭据可能明文落盘，勿写进说明、知识或回复。

## DSH 调用约定

- `autoskill_browser({args:["open","<网址>"]})` 绑定项目。数组传 `args`；默认省 `session`、`project_id`，勿填宿主 ID、`dsh-*` 或中文名。
- `autoskill_task({operation:"coverage.status",request_id:"q1",payload:{}})`。新调用换键，查 `request_state` 与 `data`。
- 超时或缺字段用原键 `autoskill_read({resource:"operation",query:{request_id}})` 查 `data.request_state` 和 `data.data`；完成勿重发，`unknown` 查无副作用后原键同参重试。

### 1. 复用还是补测

打开后 `["snapshot"]`，查 `saved_cases`、`coverage.status`。回归先 `regression.prepare`，已有 `active` 直接回放，仅补测新增、变更和失败项。

- `autoskill_task({operation:"run.start",request_id:"r1",payload:{request:{family:"replay",case_ids:["TC-UI-001"]}}})`。填实际 ID，全量省 `case_ids`，看窗口加 `headed:true`。
- 取 `run_id` 调 `autoskill_read({resource:"run",query:{run_id}})`。`Queued/Running` 续查勿重启；终态核失败与阻塞，纯回归转第 5 步。

### 2. 定范围、登录、盘点

- 外部用例或需求先 `scope.set` 传 `{file:"<绝对路径>"}`；返 `document` 按 `next_offset` 用原文件和新 `offset` 读完，再传 `{items:["验证…"]}`。已有清单勿覆盖，沿用 `scope.remaining` 编号。
- 首次登录后断言落地页，提交唯一登录前置
  `autoskill_task({operation:"case.submit",request_id:"l1",payload:{as_login:true,title:"账号登录",steps:["1. 登录"],expected:["1. 进入首页"]}})`。文字验证码 `["captcha","auto","@eN"]`，禁外部视觉。
- 先看 `changes/messages`；小页完整返回直接操作，大页省中间行用 `["snapshot","--grep","关键词"]`、`["snapshot","--offset","100","--limit","50"]` 或 `["snapshot","-s","<CSS>"]` 按需查，遇 `stale_ref` 重取快照。
- 弹窗 `["dialog","dismiss"]` 或 `accept`；无编号 `["click","text=名称"]`，悬停或隐藏上传查 `["discover"]`。禁 eval、脚本点击和截图绕行。
- 各模块、子页和弹窗调 `inventory.scan` 传实测 `{url,module,visible_controls:[{feature_id,role,label,selector}]}`，`inventory.next` 查漏。盘点枚举、等价类和边界，未知约束注原因。

### 3. 先冻结再执行

1. `design.generate` 后 `design.append` 传 `{features,scenarios,cases}` 补漏。场景含 `scenario_id,feature_id,type,expected`，按钮测成功和失败，按需补边界、权限与状态转换。
   每例写 `case_id,feature_id,scenario_id,module,title,preconditions,steps,expected`，预期取自需求；排除列 `out_of_scope:[{target,reason}]`。
2. `autoskill_task({operation:"design.review",request_id:"d1",payload:{freeze:true}})` 须见 `approved:true`、`READY`、`design_version`、`design_hash`。
   未过查 `coverage.gaps` 的 `gaps.by_priority`；大量缺口用 `coverage.gaps` 传 `feature_ids`/`priority`/`cursor` 分页查。冒烟也须冻结，禁探索代执行或事后补预期。
3. 新增功能重审冻结，变更重验。压缩后按 `project_id,task_id,phase,design_version,design_hash,frozen_case_ids,failed_cases,write_receipts` 续做，勿重复冻结。

### 4. 一例一验一提交

- 从干净状态按冻结编号操作，草稿乱用 `["restart"]`。获准全测按新增（唯一 `{{random}}`，截断 `{{random_head:N}}`）→ 查同值/排除/清空 → 编辑 → 状态配置 → 异常/边界/取消删除 → 确认删除。刷新核落库、库存、金额和状态，勿只看 Toast。
- 断言如 `["assert","contains","@eN","预期"]`。对话每轮先 `["wait","ai","arm",".assistant",".done"]`，发后 `["wait","ai","3600"]` 再 `["assert","reply_contains","预期"]`。
- 断言后即交草稿，禁传 `actions/assertions`：
  `autoskill_task({operation:"case.submit",request_id:"s1",payload:{case_id:"TC-001",module:"订单",title:"验证订单状态",steps:["1. 重开详情"],expected:["1. 显示已支付"]}})`
  清单用 `item:1`（填 `n`）沿用原文。不测登录但需登录仍交 `as_login:true`；全站免登录才加 `no_login:true`。真缺陷留断言加 `"bug":"实际现象"`，禁改松预期。
- 核 `[回放]` 与 `published_ids`；空列表勿报通过，按[排障](references/troubleshooting.md)区分待验、复用与失败。

### 5. 核对并交付

补测后按第 1 步回归。核 `coverage.status`、`coverage.gaps` 后调 `report.build`；`coverage_incomplete` 先补缺口，确不能测才传 `{reason:"原因"}`。

仅 `complete` 算完成，`incomplete` 披露 `incomplete_reasons`。按 `[交付]` 分报覆盖率、入库、缺陷与待修项。

用本次 `data.report_id` 和 `data.report.task_id` 调 `autoskill_read({resource:"report",query:{report_id,task_id}})`。
仅 `host_files.status` 为 `verified` 时把 `host_files.present_input` 交宿主 `present`，成功后才称已交付 `autoSkill交付/` 下 14 列 Excel、覆盖率报告和 Bug 清单。

## 非 DSH 终端

按[CLI 命令与设计示例](references/commands.md)固定 `--session`，先查项目与资产。登录用 `record start <项目> --as-login`；业务先 `plan write` 冻结再 `record start <项目> --plan <TC-编号>`。
均须 `check` 后 `record stop --title <名> --wait`，禁事后传 `--design`。回归后核覆盖率与完整报告。

## 按需读取（勿开局全量读取）

- [UI 定位、断言与批量提交](references/browser-recording.md) · [流程、并发与逐轮回复](references/flow.md)
- [用例拆分与工作簿](references/test-cases/SKILL.md) · [API、回放与资产](references/replay-and-assets.md)
- [失败取证与知识](references/diagnosis-knowledge.md) · [状态与报告恢复](references/state-contract.md)
