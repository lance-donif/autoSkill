---
name: autoskill
description: 离线直测闭环：读取记忆复用、无计划按上下文自由实测、逐条暂存、收尾整批验真入库并交付三件套报告。
---

# autoSkill

固定 `--session` 单窗口，临时覆盖不改写保存的窗口偏好；凭据明文录制回放（可选 `secret`），不手写脚本绕过入库。

## DSH 原生主路径（优先，勿退回终端 CLI）

1. **打开与绑项**：首步 `autoskill_browser({args:["open","<网址>"]})` 自动建/绑项目（默认省略 `project_id`，严禁传 `dsh-*` 会话 ID 或中文名）。
2. **复用检查**：已有 `active` 用例全覆盖目标功能时，直接调 `run.start`。
3. **探页与登录（全项目唯一 1 条）**：用 `snapshot -i`/`-c` 看页（无 `@eN` 文字菜单用 `click "text=名称"`，自定义组件/悬停/隐藏上传调 `discover` 取 `click_target`，禁 `eval` 注入 `.click()`）；验证码用 `["captcha","auto","@eN"]`（禁手拼缺 `image` 的 `captcha` 动作）。登录成功后提交 1 次；浏览器被关闭后重新 `open` 并重新登录的，登录成功后照常再调一次（自动复用已有登录用例，不会重复入库）：
   `autoskill_task({operation:"case.submit",request_id:"s0",payload:{title:"账号登录",as_login:true,steps:["1. 输入账号密码并登录"],expected:["1. 登录成功进入系统"]}})`
4. **每个模块按固定顺序走完增删改查（无需先写计划）**：每做完下面 1 项，就用 `autoskill_browser({args:["assert","contains","@eN","预期"]})` 核实结果，并立即调用 `case.submit` 暂存 1 条（`module` 全程沿用同一名称，`request_id` 依次用 s1、s2、s3…；DSH 免传 `actions`/`assertions`，自动编译并清草稿）：
   `autoskill_task({operation:"case.submit",request_id:"s1",payload:{module:"所属模块",title:"验证...",steps:["1. ..."],expected:["1. ..."]}})`
   1. **新增**：名称等唯一字段填 `前缀{{random}}`（如 `["fill","@eN","测试数据{{random}}"]`），保存后断言新数据出现。
   2. **查询**：搜索框填同一个 `测试数据{{random}}`（本轮内它始终是刚才新增的那个值），断言结果里有它。
   3. **编辑**：修改刚新增的那条数据并保存，断言成功提示或新值。
   4. **删除**：删除刚新增的那条数据（确认弹窗点确定），断言提示已删除或列表里已没有它。
   5. **异常**：再补必填为空、重名、取消删除等，各自断言提示后提交。
   状态栏“下一步”会点名还缺哪项操作，照着补；断言不通过是发现了缺陷，照常 `case.submit`，它会进 Bug 清单。
5. **收尾整批验真与三件套交付**：全部测完后调 `report.build`：
   `autoskill_task({operation:"report.build",request_id:"r1",payload:{}})`
   返回 `status:"coverage_incomplete"` 表示增删改查没测完：按 `missing` 补测后再调；页面确实没有该功能时再调一次并写 `payload:{reason:"原因"}`。返回 `status:"complete"` 才算完成；`status:"incomplete"` 时按 `incomplete_reasons` 处理或如实说明。
   自动执行唯一 1 次冷启回放验真（通过进正式用例库，失败留作候选；不污染执行记录页），自动关闭浏览器并交付 **14 列 Excel 用例 + 测试报告 `.md` + Bug 清单 `.md`** 至 `autoSkill交付/`。

## 主工作流

1. **实测与造数**：隔离无关全局菜单，优先覆盖当前上下文内的核心增删改查、正常与异常分支（上传拆格式/空或超限/移除）。缺上游数据时去上游创建并保持启用/上架态，存前置用例后即回原页（勿停用/删除上游数据）；受阻平滑降级，未要求清理不回删。
2. **CLI 通道（仅非 DSH 终端环境）**：先查 `project list` / `context <项目>` / `cases <项目>`（已全覆盖直跑 `run <项目> [--headless]`）；新测依次跑 `project create --name <名> --url <网址>` → 提交登录前置（`as_login:true`）→ 逐条 `autoskill case submit <项目> --file - --wait` 入库 → `report <项目>`、`autoskill knowledge write <项目> <路径> --file -`。
3. **唯一字段与显式入库**：唯一字段实测与入库均用 `{{timestamp}}`/`{{random}}` 防冷启重放撞唯一性；仅非 DSH 的 CLI `case submit <项目> --file - --wait` 需传显式 `actions`/`assertions`（`target` 禁写 `@eN`）。
4. **失败续测与终态验收**：失败后继续不依赖该失败的功能；DSH 确认 `report.build` 返回 `status:"complete"` 且 `delivery` 三件套路径就绪；状态栏出现“阻塞放行”时不再重试，调 `report.build` 交付已有成果并如实说明。

- `needs_login`：保持打开原 `--session`，不要 `record cancel` / 再 `record start`。

## 登录：

滑块用 `autoskill record start <项目> --headed`；恢复后保持原 `--host-session` 与 `--session`，先 `autoskill browser snapshot`、新页先 `autoskill browser tab list`（`browser_session` 不能拿它替换 `--session`）；手工登录只恢复当前浏览器。

## 接口候选

捕获的接口候选按需验真入库，产物交付 `autoSkill交付/`；细则查 `references/`。
