---
name: autoskill
description: 网页与接口测试、无模型回归。复用资产，冻结设计，实测并冷启验真，交付 Excel、覆盖率和 Bug 清单。
---

# autoSkill

DSH/CLI 仅用原生工具复用会话，禁写外部 Playwright 脚本。无写授权只读，回放核范围。凭据勿写入说明、知识或回复。

## DSH 调用约定

- `autoskill_browser({args:["open","<网址>"]})` 绑定项目。数组传 `args`，省 `session`、`project_id`，勿填宿主 ID 或中文名。
- `autoskill_task({operation:"coverage.status",request_id:"q1",payload:{}})`。新调用换键，查 `request_state` 与 `data`。
- 超时或缺字段用原键 `autoskill_read({resource:"operation",query:{request_id}})` 查 `data.request_state` 和 `data.data`；完成勿重发，`unknown` 核无副作用后原键重试。

### 1. 复用与补测

读 `open` 回执的 `saved_cases`（非资源）与 `knowledge`，再查 `["snapshot"]`、`coverage.status`。回归先 `regression.prepare`，已有 `active` 直接回放，仅补新增、变更和失败项。

- 按需 `autoskill_read({resource:"knowledge",query:{q:"词"}})`（或 `file`）；沉淀 `autoskill_task({operation:"knowledge.upsert",request_id:"k1",payload:{file:"quirks.md",title:"T",content:"C"}})`。
- `autoskill_task({operation:"run.start",request_id:"r1",payload:{request:{family:"replay",case_ids:["TC-UI-001"]}}})`。填资产ID，全量省 `case_ids`，显窗加 `headed:true`。
- 取 `run_id` 调 `autoskill_read({resource:"run",query:{run_id}})`。`Queued/Running` 续查勿重启；终态核失败与阻塞，纯回归转第 5 步。

### 2. 定范围、登录、盘点

完整测试等异步加载，分页去重列全入口。每批逐页实测入口及子页功能再开下批，禁先跑全量导航；导航单列，可达不算功能。分批盘点→等价类代表值、边界及内外→冻结→执行。枚举逐项测，开关测开和关。
交互页执行动作并核后态，只验正文不算；须走初始前态→多控件输入或切换→提交或触发→因果后态多步闭环，禁零交互、仅验静态标题或按钮文本。逐例断言实际结果，禁用焦点、Esc、离页消失代验证。
无控件验表格值、图alt。空白核预期，未登记入口计缺口。禁猜未验证URL，未清零禁中途暂停或询问继续。

- 限量勿扩项或重复 scope.set。文件先 `scope.set` 传 `{file:"<路径>"}`；返 `document` 按 `next_offset` 传原文件与 `offset` 读完，再传 `{items:["验证…"]}`。沿用 `scope.remaining` 编号。
- 登录验落地页，前置交一次
  `autoskill_task({operation:"case.submit",request_id:"l1",payload:{as_login:true,title:"账号登录",steps:["1. 登录"],expected:["1. 进入首页"]}})`。验证码 `["captcha","auto","@eN"]`，@eN 指输入框，勿指图。
- 看 `changes/messages`。已知目标 `["snapshot","--grep","词"]`，勿重复翻页。分页 `["snapshot","--offset","50","--limit","50"]` 或 `["snapshot","-s","<CSS>"]`。`stale_ref` 刷新快照。
- 弹窗 `["dialog","dismiss"]` 或 `accept`；无编号 `["click","text=名称"]`，悬停/隐藏查 `["discover"]`，网络/空白查 `["diag"]`。禁 eval、外部脚本及截图常规验态。
- 拖拽 `["drag","css=#from","css=#to"]`或@eN，断言落点变化。
- 各页 `inventory.scan` 传 `{url,module,visible_controls:[{feature_id,role,label,selector}]}` 或 `{urls:[...]}` 并发实扫，`inventory.next` 查漏与 `next_unscanned_urls`。不同入口禁共用 `feature_id`。未知约束注原因。

### 3. 冻结

冻结前逐例写明控件、输入或动作、可观察的具体预期。禁套模板凑数，按目标去重，不适用项列依据。

1. `design.generate` 后 `design.append` 传 `{features,scenarios,cases}` 补漏。场景 `scenario_id,feature_id,type,method,expected`，据实测成功、失败、权限及状态转换。
   分区 `method:"equivalence"`，边界 `method:"boundary"`，负例加 `expect_outcome:"reject"`。
   用例 `case_id,feature_id,scenario_id,module,title,preconditions,steps,expected`；排除列 `out_of_scope:[{target,reason}]`。
2. `autoskill_task({operation:"design.review",request_id:"d1",payload:{freeze:true}})` 须见 `approved:true`、`READY`、`design_version`、`design_hash`。
   `approved:false` 查原键修 `validation.issues`。`coverage.gaps` 看 `gaps.by_priority`，传 `feature_ids`/`priority`/`cursor` 分页查。冒烟也须冻结，禁探索代执行。
3. 新增重审冻结，变更重验。压缩后按 `project_id,task_id,phase,design_version,design_hash,frozen_case_ids,failed_cases,write_receipts` 续做，勿重冻。

### 4. 执行

- 每例 `["open","<网址>","--plan","TC-001"]` 绑冻结号。草稿乱用 `["restart"]`。全测按新增（`{{random}}`/`{{random_head:N}}`）→查同值/排除/清空→编辑→状态→异常/边界/取消删除→确认删除。刷新核落库。
- 单例串跑 `autoskill_browser({args:["steps"],stdin:'[["open","<网址>","--plan","TC-001"],["fill","@e1","值"],["click","@e2"],["assert","contains","@e3","预期"]]'})`。
- 整批 `autoskill_browser({args:["run-cases"],stdin:'[{"case_id":"TC-001","start_url":"<网址>","no_login":true,"browser_steps":[...],"case_steps":["1. 查前态","2. 填值提交","3. 验后态"],"expected":["3. 成功"]}]'})` 冷启入库。
- 整句 `["assert","contains","text=预期","预期"]`，局部 `["assert","contains","@eN","预期"]`；值 `["assert","value","@eN","abc"]`，跳转 `["assert","url_contains","/done"]`。
- 对话每轮先 `["wait","ai","arm",".assistant",".done"]`，发后 `["wait","ai","3600"]` 再 `["assert","reply_contains","预期"]`。
- 步骤写控件名，禁 `css=`、`xpath=`。断言后交草稿，禁传 `actions/assertions`：
  `autoskill_task({operation:"case.submit",request_id:"s1",payload:{case_id:"TC-001",feature_id:"F01",scenario_id:"S01",module:"订单",title:"验支付",steps:["1. 查初态","2. 选方式提交","3. 核后态"],expected:["3. 已支付"]}})`
  清单 `item:1` 沿用原文。不测登录但需登录交 `as_login:true`；登录前校验及公开页用 `no_login:true`。真缺陷留断言加 `"bug":"实际现象"`，禁放宽预期。
- 核 `[回放]` 与 `published_ids`；空列表勿报通过，按[排障](references/troubleshooting.md)分待验/复用/失败。每批完续取 `inventory.next` 开下批，无剩余且缺口清零再出报告。

### 5. 交付

查 `coverage.status`、`coverage.gaps`。可执行缺口继续补测，清零后回归再调 `report.build`。`coverage_incomplete` 无法测才传 `{reason:"原因"}`。

按入口逐例核断言、证据和回放，查 `checklist.remaining`。未测、阻塞、缺证或回放失败禁报全过。仅 `complete` 算完成，`incomplete` 披露 `incomplete_reasons`。按 `[交付]` 分报覆盖率、入库、缺陷与待修项。

取 `data.report_id` 和 `data.report.task_id` 调 `autoskill_read({resource:"report",query:{report_id,task_id}})`。
仅 `host_files.status` 为 `verified` 时把 `host_files.present_input` 交宿主 `present`，成功才称交付 `autoSkill交付/` 下 14 列 Excel、覆盖率报告和 Bug 清单。

## 非 DSH 终端

[CLI](references/commands.md) 固定 `--session`，禁写外部 Playwright 脚本，禁截图常规验态（用 `snapshot`/`browser diag`/`check`）。
登录 `record start <项目> --as-login`；业务/冒烟 `plan write` 后 `record start <项目> --plan <TC-编号>`，`check` 后 `record stop --title <名> --wait`，禁 `--design`。

## 按需读取

- [UI 录制与断言](references/browser-recording.md) · [流程与对话](references/flow.md)
- [用例拆分与工作簿](references/test-cases/SKILL.md) · [API、回放与资产](references/replay-and-assets.md)
- [失败取证](references/diagnosis-knowledge.md) · [状态恢复](references/state-contract.md)
