---
name: autoskill
description: 网页与接口测试、多环境免重录回归。复用资产，冻结设计，冷启验真，交付 Excel/覆盖率/Bug。
---

# autoSkill

仅用原生工具复用会话，禁外部 Playwright 脚本，禁截图验态。无写授权只读，回放核范围。凭据禁入说明、知识或回复（账号池/`${ENV:NAME}`）。

主路径：`open→snapshot→inventory.scan→next→design.generate→append→review(freeze:true)→run-cases→提交→回放→gaps清零→report.build→present`。禁解HTML源码，禁跳冻结。

## DSH 调用约定

- `autoskill_browser({args:["open","<网址>"]})` 自动绑项目（切绑 `binding.put`/`binding.select`）。传数组 `args`，省 `session`、`project_id`，禁填宿主ID或中文名。
- `autoskill_task({operation:"coverage.status",request_id:"q1",payload:{}})`。新调换键，查 `request_state` 与 `data`；取消用 `run.cancel`，重出报 `report.retry`。
- 超时用原键 `autoskill_read({resource:"operation",query:{request_id}})` 查 `data.request_state` 和 `data.data`；完成勿重发，`unknown` 核无副作用再原键重试。

### 1. 复用、知识库与多环境

读 `open` 回执的 `saved_cases` 与 `knowledge`，查 `["snapshot"]`、`coverage.status`。回归先 `regression.prepare`，`active` 直接回放，仅补新增、变更和失败项。

- STAIR 按需读 `autoskill_read({resource:"knowledge",query:{q:"词"}})`（或 `toc:true`，`file` 配 `section_id`/`heading`）；
  沉淀调 `autoskill_task({operation:"knowledge.upsert",request_id:"k1",payload:{file:"quirks.md",title:"T",content:"C"}})`。
- `autoskill_task({operation:"run.start",request_id:"r1",payload:{request:{family:"replay",case_ids:["TC-UI-001"]}}})`。全量省 `case_ids`，显窗 `headed:true`；
  跨环境传 `environment_id`/`account_id`/`inputs`/`force_login` 免重录重定 URL/`url_contains` 覆盖账号（禁改 `--url` 充新环境，见[多环境](references/environments-and-accounts.md)）。
- 取 `run_id` 调 `autoskill_read({resource:"run",query:{run_id}})`。`Queued/Running` 续查勿重启；终态核失败，纯回归转5。

### 2. 定范围、登录、盘点

完整测试等异步加载，分页去重列入口。每批逐页实测入口及子页功能再开下批，禁先跑全量导航；导航单列，可达不算功能。分批盘点→等价类代表值、边界内外→冻结→执行。枚举逐项测，开关开和关。
交互页执行动作并核后态，只验正文不算；走初始前态→多控件输入切换→提交触发→后态多步闭环，禁零交互、仅验静态标题或按钮文本。逐例断言实际结果，禁用焦点、Esc、离页代验。
无控件(`display`)验表格值、图alt。空白核预期，未登记入口计缺口。禁猜未验证URL，未清零禁中途暂停或询问继续。

- 限量勿扩/重调 scope.set。文件先 `scope.set` `{file:"<路径>"}`；返 `document` 按 `next_offset` 续读原文件与 `offset`，再传 `{items:["验证…"]}`，沿用 `scope.remaining`。
- 登录验落地（关引导窗），交一次 `autoskill_task({operation:"case.submit",request_id:"l1",payload:{as_login:true,title:"登录",steps:["1. 登录"],expected:["1. 进首页"]}})`。验证码 `["captcha","auto","@eN"]` 指输入框勿指图。
- 看 `changes/messages`。已知目标 `["snapshot","--grep","词"]` 勿重复翻页；`["snapshot","--offset","50","--limit","50"]` 或 `["snapshot","-s","<CSS>"]`；`stale_ref` 刷。
- 弹窗 `["dialog","dismiss"]`/`accept`；无号 `["click","text=名称"]`，隐藏查 `["discover"]`；`["frame"]` 仅列激活页可见 iframe，固定列 `occluded:true` 滚入或点固定列；空白/异常查 `["diag","--recent","20"]`。
- 拖拽 `["drag","css=#from","css=#to"]` 断言落点。
- 各页 `inventory.scan` 传 `{url,module,visible_controls:[{feature_id,role,label,selector}]}` 或 `{urls:[...]}`，`inventory.next` 查 `next_unscanned_urls`。不同入口禁共用 `feature_id`。

### 3. 冻结

冻结前写明控件、输入与可观察的具体预期。禁套模板去重，不适用列依据。

1. `design.generate` 后 `design.append` 传 `{features,scenarios,cases}`（禁绕冻）。场景 `scenario_id,feature_id,type,method,expected`；分区 `method:"equivalence"`，边界 `method:"boundary"`，负例 `expect_outcome:"reject"`。
   用例 `case_id,feature_id,scenario_id,module,title,preconditions,steps,expected`；排除 `out_of_scope:[{target,reason}]`。
2. `autoskill_task({operation:"design.review",request_id:"d1",payload:{freeze:true}})` 见 `approved:true`、`READY`、`design_version`、`design_hash`；
   `batch_only`/`full_gate_passed:false` 禁收工，`approved:false` 查 `validation.issues`。
   调 `coverage.gaps` 看 `gaps.by_priority`，传 `feature_ids`/`priority`/`cursor` 分页查。冒烟亦须冻结。
3. 新增重冻，变更重验。压缩按 `project_id,task_id,phase,design_version,design_hash,frozen_case_ids,failed_cases,write_receipts,remaining_pages,blocked_reason` 续。

### 4. 执行

- 钻取(`compact=true`,禁`full=true`):L0`coverage.status`→`tree[]`→L1带`node_id`/`route`/`feature_id`查`coverage.gaps`→L2`inventory.next`→`ep_bva_card`→L3`read(run)`仅`failed_or_blocked`。
- 每例`["open","<网址>","--plan","TC-001"]`绑号，乱用`["restart"]`。新增(`{{random}}`/`{{random_head:N}}`/`{{RAND}}`/`{{VAR}}`)→查询→编辑→状态→异常/取消删除→确认删除，刷新核落库。
- 默认首选(≥2步):`autoskill_browser({args:["steps"],stdin:'[["open","<网址>","--plan","TC-001"],["fill","@e1","值"],["click","@e2"],["assert","contains","@e3","预期"]]'})`。
- 多条冻结用例优先：`autoskill_browser({args:["run-cases"],stdin:'[{"case_id":"TC-001","start_url":"<网址>","no_login":true,"browser_steps":[...],"case_steps":["1. 查前态","2. 提交","3. 验后态"],"expected":["3. 成功"]}]'})`。
- 整句 `["assert","contains","text=预期","预期"]`，局部 `["assert","contains","@eN","预期"]`，值 `["assert","value","@eN","abc"]`，跳转 `["assert","url_contains","/done"]`。
- 对话每轮先 `["wait","ai","arm",".assistant",".done"]`，发后 `["wait","ai","3600"]` 再 `["assert","reply_contains","预期"]`。
- 步骤写控件名，禁 `css=`、`xpath=`，禁传 `actions/assertions`：
  `autoskill_task({operation:"case.submit",request_id:"s1",payload:{case_id:"TC-001",feature_id:"F01",scenario_id:"S01",module:"订单",title:"验支付",steps:["1. 查初态","2. 提交","3. 核后态"],expected:["3. 已支付"]}})`
  清单 `item:1`。不测登录但需登录用 `as_login:true`；登录前及公开页用 `no_login:true`。真缺陷加 `"bug":"现象"` 留预期。
- 核 `[回放]` 与 `published_ids`（空列表勿报通过），按[排障](references/troubleshooting.md)处理。续取 `inventory.next` 至缺口清零再出报。

### 5. 交付

查 `coverage.status`、`coverage.gaps`。可执行缺口继续补测，清零后 `report.build`；`coverage_incomplete` 逐页附 `blocked_reason` 传 `{reason}`。
逐例核断言、证据和回放，查 `checklist.remaining`。未测、阻塞、缺证禁报全过；`incomplete` 披露 `incomplete_reasons`。
取 `data.report_id` 和 `data.report.task_id` 调 `autoskill_read({resource:"report",query:{report_id,task_id}})`；
仅 `host_files.status`=`verified` 将 `host_files.present_input` 交 `present`，交 `autoSkill交付/` 下 Excel/覆盖率/Bug。

## 非 DSH 终端

[CLI](references/commands.md) 固定 `--session`（多环境/`schedule`/`secret`/`export/pack/sync`/`qa`）。
登录 `record start <项目> --as-login`；业务 `plan write` 后 `record start <项目> --plan <TC-编号>`，`check` 后 `record stop --title <名> --wait`，禁 `--design`。

## 按需读取

- [多环境](references/environments-and-accounts.md) · [UI 录制](references/browser-recording.md) · [流程对话](references/flow.md) · [工作簿](references/test-cases/SKILL.md)
- [API与资产](references/replay-and-assets.md) · [取证与知识](references/diagnosis-knowledge.md) · [状态恢复](references/state-contract.md)
