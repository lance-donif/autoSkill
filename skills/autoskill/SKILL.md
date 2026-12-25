---
name: autoskill
description: "Use when testing web/API apps or running regression: 网页/接口测试、多环境免重录回归；复用资产，冻设计，冷启验真，交Excel/覆盖/Bug。"
metadata:
  author: lance-donif
  tags:
    - testing
    - qa
    - playwright
    - api-testing
    - regression
---

# autoSkill

仅原生工具，禁外部Playwright/截图验态。给URL或仓库即开测，缺需求合用存量/知识，仅零信息才问。凭据禁入文档/回复（账号池/`${ENV:NAME}`/`${TOTP:NAME}`）。

主线：`open→snapshot→inventory.scan→next→design.generate→append→review(freeze:true)→run-cases→提交→回放→gaps清零→report.build→present`。禁解HTML，禁跳冻结。

## Purpose

Record web/API user flows once, freeze equivalence/boundary test design, replay deterministically across environments without AI, and export Excel reports, coverage, and bugs.

## Prerequisites

- Node.js `>= 24` and Playwright Chromium (`AUTOSKILL_CHROMIUM` if non-default).
- Store credentials via account pools, `${ENV:NAME}`, or RFC 6238 `${TOTP:NAME}` — never paste secrets into docs or replies.

## Instructions

## DSH 调用约定

- `autoskill_browser({args:["open","<网址>"]})`绑项目（切`binding.put`/`binding.select`）；`args`数组，省`session`/`project_id`，禁宿主ID/中文。
- `autoskill_task({operation:"coverage.status",request_id:"q1",payload:{}})`，新键查`request_state`/`data`；取消`run.cancel`，重报`report.retry`。
- 超时原键`autoskill_read({resource:"operation",query:{request_id}})`查`data.request_state`/`data.data`；完成勿重，`unknown`核无副作用再原键重试。

### 1. 复用、知识库与多环境

读`open`回执`saved_cases`/`knowledge`，查`["snapshot"]`/`coverage.status`。回归先`regression.prepare`，`active`直放，仅补新/变/败。

- 按需`autoskill_read({resource:"knowledge",query:{q:"词"}})`（`toc:true`/`file`+`section_id`/`heading`）；
  写`autoskill_task({operation:"knowledge.upsert",request_id:"k1",payload:{file:"quirks.md",title:"T",content:"C"}})`。
- `autoskill_task({operation:"run.start",request_id:"r1",payload:{request:{family:"replay",case_ids:["TC-UI-001"]}}})`；全量省`case_ids`，显窗`headed:true`；
  跨环境传`environment_id`/`account_id`/`inputs`/`force_login`重定URL/`url_contains`与账号（禁`--url`充新环境，[多环境](references/environments-and-accounts.md)）。
- `run_id`查`autoskill_read({resource:"run",query:{run_id}})`；`Queued/Running`续查，终态核败，纯回归转5。

### 2. 定范围、登录、盘点

完整测试等异步加载，分页去重列入口；每批逐页实测入口及子页功能再开下批，禁先全量导航；导航单列，可达不算功能。分批盘点→等价类代表值、边界内外→冻结→执行。枚举逐项，开关开/关。
交互页执行动作并核后态，只验正文不算；走初始前态→输入切换→提交触发→后态多步闭环，禁零交互、仅静态标题或按钮文本。逐例断实际结果，禁用焦点/Esc/离页代验。
无控件(`display`)验表格/图alt。空白核预期，未登记入口计缺口。禁猜URL，未清零禁中途暂停或询问继续。

- 限量勿扩/重调scope.set。文件`scope.set` `{file:"<路径>"}`；返`document`按`next_offset`续读原文件`offset`，再传`{items:["验证…"]}`，沿用`scope.remaining`。
- 登录验落地关窗，交1次`autoskill_task({operation:"case.submit",request_id:"l1",payload:{as_login:true,title:"登录",steps:["1. 登录"],expected:["1. 进首页"]}})`。验证码`["captcha","auto","@eN"]`指输入框勿指图。
- 看`changes/messages`。已知目标`["snapshot","--grep","词"]`勿重复翻页；`["snapshot","--offset","50","--limit","50"]`/`["snapshot","-s","<CSS>"]`；`stale_ref`刷。
- 弹窗`["dialog","dismiss"]`/`accept`；无号`["click","text=名称"]`，隐藏`["discover"]`；同源iframe/open Shadow由`snapshot`直取`@eN`（禁`frame`命令）；`occluded:true`滚入或点固定列；异常`["diag","--recent","20"]`。
- 拖拽`["drag","css=#from","css=#to"]`断言落点。
- 各页`inventory.scan`传`{url,module,visible_controls:[{feature_id,role,label,selector}]}`或`{urls:[...]}`（`visible_controls`仍会同步提取同源入口至`entry_ledger`），`inventory.next`取`next_unscanned_urls`。不同入口禁共用`feature_id`。

### 3. 冻结

冻结前写明控件、输入与可观察预期。禁套模板去重，不适用列依据。

1. `design.generate`后`design.append`传`{features,scenarios,cases}`。场景`scenario_id,feature_id,type,method,expected`；`method:"equivalence"`/`"boundary"`，负例`expect_outcome:"reject"`。
   用例`case_id,feature_id,scenario_id,module,title,preconditions,steps,expected`；排除`out_of_scope:[{target,reason}]`。
2. `autoskill_task({operation:"design.review",request_id:"d1",payload:{freeze:true}})`见`approved:true`/`READY`/`design_version`/`design_hash`；
   `batch_only`/`full_gate_passed:false`禁收工，`approved:false`查`validation.issues`。`coverage.gaps`看`gaps.by_priority`，传`feature_ids`/`priority`/`cursor`分页。冒烟必冻。
3. 新增重冻，变更重验。压缩续`project_id,task_id,phase,design_version,design_hash,frozen_case_ids,failed_cases,write_receipts,remaining_pages,blocked_reason`。

### 4. 执行

- 钻取(`compact=true`,禁`full=true`):L0`coverage.status`→`tree[]`→L1`node_id`/`route`/`feature_id`查`coverage.gaps`→L2`inventory.next`→`ep_bva_card`→L3`read(run)`仅`failed_or_blocked`。
- 每例`["open","<网址>","--plan","TC-001"]`绑号，乱`["restart"]`。按独立用例分拆：新增(`{{random}}`/`{{random_head:N}}`/`{{RAND}}`/`{{VAR}}`)→查→改→状态→异常/取消删除→确删，写后刷新核落库（禁增删改塞单条）。
- 首选(≥2步):`autoskill_browser({args:["steps"],stdin:'[["open","<网址>","--plan","TC-001"],["fill","@e1","值"],["click","@e2"],["assert","contains","@e3","预期"]]'})`。
- 多例:`autoskill_browser({args:["run-cases"],stdin:'[{"case_id":"TC-001","start_url":"<网址>","no_login":true,"browser_steps":[...],"case_steps":["1. 查前态","2. 提交","3. 验后态"],"expected":["3. 成功"]}]'})`。
- 整句`["assert","contains","text=预期","预期"]`，局部`["assert","contains","@eN","预期"]`，值`["assert","value","@eN","abc"]`，跳转`["assert","url_contains","/done"]`。
- 对话`["wait","ai","arm",".assistant",".done"]`→发→`["wait","ai","3600"]`→`["assert","reply_contains","预期"]`。
- 步骤写控件名，禁`css=`/`xpath=`/`actions`/`assertions`：
  `autoskill_task({operation:"case.submit",request_id:"s1",payload:{case_id:"TC-001",feature_id:"F01",scenario_id:"S01",module:"订单",title:"验支付",steps:["1. 查初态","2. 提交","3. 核后态"],expected:["2. 提示支付成功","3. 刷新后仍为已支付"]}})`
  清单`item:1`；不测登录但需登录`as_login:true`，登录前/公开页`no_login:true`。缺陷`"bug":"现象"`，留预期。
  偏差填`deviation:true`+`deviation_type`(`requirement_mismatch`/`constraint_conflict`/`unimplemented_requirement`/`undocumented_behavior`)+`req_id`/`req_expected`/`observed_actual`/`evidence_ref`。
- 核`[回放]`/`published_ids`（空列表勿报通过），[排障](references/troubleshooting.md)。续`inventory.next`至清零。

### 5. 交付

查`coverage.status`/`coverage.gaps`；可执行缺口继续补测，清零且`can_stop:true`后`report.build`；若受外部条件阻塞无法继续，传`{reason}`仅记录`blocked_reason`并生成`status:"incomplete"`报告（不会签发`complete`）。
逐例核断言/证据/回放与`checklist.remaining`；未测/阻塞/缺证禁报全过，`incomplete`披`incomplete_reasons`。
取`data.report_id`/`data.report.task_id`查`autoskill_read({resource:"report",query:{report_id,task_id}})`；
`host_files.status`=`verified`交`host_files.present_input`给`present`（`autoSkill交付/`Excel/覆盖/Bug）。

## 非 DSH 终端

[CLI](references/commands.md)定`--session`；登录`record start <项目> --as-login`；探页后`plan write`→逐条`record start <项目> --plan <TC-编号>`→`browser`/`check`→`record stop --title <名> --wait`（或`case submit --wait`），禁无`--plan`写操作与`--design`。

## 按需读取

- [多环境](references/environments-and-accounts.md) · [UI 录制](references/browser-recording.md) · [流程对话](references/flow.md) · [工作簿](references/test-cases/SKILL.md)
- [API与资产](references/replay-and-assets.md) · [取证与知识](references/diagnosis-knowledge.md) · [状态恢复](references/state-contract.md)

## Scripts

| Script | Platform | Purpose |
| --- | --- | --- |
| `./autoskill` | Linux / macOS | Native CLI entry point (`record`, `browser`, `check`, `run`, `plan`) |
| `autoskill.ps1` | Windows (PowerShell) | Native CLI wrapper for PowerShell |
| `autoskill.cmd` | Windows (CMD) | Native CLI wrapper for Command Prompt |
| `scripts/qa.mjs` | Cross-platform | QA helper script invoked by the skill workflow |

## Examples

```bash
# Quick CLI flow: create project, freeze plan, record, replay
./autoskill project create --name my-app --url https://example.com
./autoskill project update my-app --page-guards '[{"id":"cookie","kind":"dismiss_modal","enabled":true,"trigger":"both","overlay_selector":"[role="dialog"]","text_match":"cookies","dismiss_text":"Reject"}]'
./autoskill run my-app --case TC-UI-001 --headless
```

## Limitations

- Native CLI does not implement `browser steps` or `browser type`; use individual calls (`fill`/`press`/`click`).
- Do not use external Playwright scripts or screenshot checks to verify UI state.

## Troubleshooting

| Error | Cause | Solution |
| --- | --- | --- |
| `stale_ref` / `target_occluded` | DOM churn or cookie/survey overlay | Re-run `snapshot` or register a `dismiss_modal` rule via `--page-guards` |
| `缺少凭据 <NAME>` | Missing `${ENV:NAME}` or `${TOTP:NAME}` secret | Run `./autoskill secret set <NAME>` before replay |
| `ENAMETOOLONG` on `--page-guards` | Older CLI expected a file path | Pass a JSON file path or upgrade to the build supporting inline JSON |

More details: [troubleshooting](references/troubleshooting.md).
