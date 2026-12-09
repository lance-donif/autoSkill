---
name: autoskill
description: 离线测试闭环：读记忆复用、三级建 14 列用例、浏览器与接口实测、逐条冷启回放验真入库并出报告。
---

# autoSkill

固定 `--session` 单窗口，临时覆盖不改写保存的窗口偏好；凭据明文录制回放（可选 `secret`），不手写脚本绕过入库。省流看页：常规用 `snapshot -i`/`-c`；无 `@eN` 文字菜单用 `click "text=名称"`，自定义组件/悬停操作/隐藏上传框再调 `discover` 取 `click_target`（禁 `eval` 注入 `.click()`）。

- **DSH 通道（优先）**：首步 `autoskill_browser({args:["open","<网址>"]})` 自动绑项目 → 已有 `active` 用例全覆盖目标功能则调 `run.start` 复用；否则 `["snapshot","-i"]` 登录（验证码 `["captcha","auto","@eN"]`）并调 `case.submit`（`as_login:true`，带中文 `steps`/`expected`）存前置 → `plan.write` 建表 → 每测 1 条断言后立即 `case.submit`（免传 `actions`，草稿自动编译）。
- **CLI 通道**：查 `project list` / `context <项目>` / `cases <项目>`（已全覆盖直跑 `run <项目> [--headless]`，无 `DISPLAY` 桌面加 `--headless`）；新测 `project create --name <名> --url <网址>` → 提交登录前置（`as_login:true`）→ `plan write <项目> --file -` → 逐条 `autoskill case submit <项目> --file - --wait` 入库。

## 主工作流

1. **探页与上游造数**：隔离无关全局菜单，按「入口 → 子页 → 功能 → 用例」覆盖正常、异常、状态变化，以及有明确规则的有效／无效等价类和边界（上传拆格式/空或超限/移除）。缺上游数据时去上游创建并保持启用/上架态，存前置用例后即回原页（勿停用/删除上游数据）；进当前功能纵向子页调 `plan.append`（CLI `plan append <项目> --file -`）测完保存/启用/停用闭环；受阻平滑降级，未要求清理不回删。
2. **三级建表**：`plan write` 传 `{features:[{id:"F1",name:"...",kind:"action",scenarios:[{id:"S1",name:"...",type:"正常"},{id:"S2",name:"...",type:"异常"}]}],cases:[{id:"TC-001",module:"...",title:"...",preconditions:"已登录",covers:["S1"],steps:["1. ..."],expected:"1. ..."}],out_of_scope:[{target:"...",reason:"..."}]}`（可选 `--prd <文档>` 核公式）。
3. **逐条实测入库**：唯一字段实测与入库均用 `{{timestamp}}`/`{{random}}` 防冷启重放撞唯一性。DSH `case.submit` 传 `{plan:"TC-001",title:"...",steps:["1. ..."],expected:"1. ..."}`；CLI `case submit <项目> --file - --wait` 传 `{kind:"ui",plan:"TC-001",title:"...",steps:["1. ..."],expected:"1. ...",actions:[{action:"fill",target:"css=#name",value:"测{{timestamp}}"},{action:"click",target:"text=提交"}],assertions:[{assertion:"contains",target:"css=body",expected:"成功"}]}`（登录加 `as_login:true`，`target` 禁写 `@eN`），或 `qa start <项目> [--headless]` → `find/act/probe/verify` → `qa finish --title <名> --wait`。
4. **失败续测**：失败后继续不依赖该失败的功能；核对未执行、需重验或证据缺口，有可继续的项目就返回实测。
5. **终态验收**：DSH 调 `autoskill_read({resource:"report"})` 核 `ready`；CLI 跑 `plan show --strict`（`can_claim_done:true`）、`plan sync`、`report <项目>`、`autoskill knowledge write <项目> <路径> --file -`。`ready` 只表示报告文件就绪，不代表项目测试完成；不得用旧报告、局部通过或零用例报告代替全项目验收。

- `needs_login`：保持打开原 `--session`，不要 `record cancel` / 再 `record start`。

## 登录：

滑块用 `autoskill record start <项目> --headed`；恢复后保持原 `--host-session` 与 `--session`，先 `autoskill browser snapshot`、新页先 `autoskill browser tab list`（`browser_session` 不能拿它替换 `--session`）；手工登录只恢复当前浏览器。

## 接口候选

捕获的接口候选按需验真入库，产物交付 `autoSkill交付/`；细则查 `references/`。
