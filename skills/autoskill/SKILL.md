---
name: autoskill
description: 离线直测闭环：读取记忆复用、无计划按上下文自由实测、逐条保存并当场回放入库、收尾交付三件套报告。
---

# autoSkill

固定 `--session` 单窗口，临时覆盖不改写保存的窗口偏好；凭据明文录制回放（可选 `secret`），不手写脚本绕过入库。

## DSH 原生主路径（优先，勿退回终端 CLI）

1. **打开与绑项**：首步 `autoskill_browser({args:["open","<网址>"]})` 自动建/绑项目（默认省略 `project_id`，严禁传 `dsh-*` 会话 ID 或中文名）。
2. **复用检查**：已有 `active` 用例全覆盖目标功能时，直接调 `run.start`。
3. **探页与登录（全项目唯一 1 条）**：用 `["snapshot"]` 看整页文字和可点元素（只看一块加 `"-s","<CSS 选择器>"`）；每个动作返回的 `changes` 是页面刚发生的变化（新行里的 `@eN` 可直接用）、`messages` 是页面弹出的提示，`changes` 为“页面没有变化”说明这一步没生效，据此判断成败，不必每步重新快照；返回里有 `dialog` 说明浏览器确认框挡住了页面，先 `["dialog","accept"]`（确定）或 `["dialog","dismiss"]`（取消）再继续（无 `@eN` 文字菜单用 `click "text=名称"`，自定义组件/悬停/隐藏上传调 `discover` 取 `click_target`，禁 `eval` 注入 `.click()`）；跨 iframe 操作会自动录制 `frame_enter`/`frame_exit`；AI 对话每轮先标记回复起点，再发送并等待本轮结束（见下文）；验证码用 `["captcha","auto","@eN"]`（禁手拼缺 `image` 的 `captcha` 动作）。登录成功后提交 1 次；浏览器被关闭后重新 `open` 并重新登录的，登录成功后照常再调一次（自动复用已有登录用例，不会重复入库）：
   `autoskill_task({operation:"case.submit",request_id:"s0",payload:{title:"账号登录",as_login:true,steps:["1. 输入账号密码并登录"],expected:["1. 登录成功进入系统"]}})`
4. **定测试范围（按任务范围选择，不建宿主待办）**：
   - **给了测试用例文件**：`autoskill_task({operation:"scope.set",request_id:"c1",payload:{file:"<用例表的绝对路径>"}})`，系统读出每条用例登记成清单；之后按状态栏点名的编号逐条执行，每条断言后 `case.submit` 只需带 `item:<编号>`（标题、步骤、预期沿用原文）。
   - **给了需求文档或改动说明**：文件同样用 `scope.set` 的 `file` 读出文字（对话里直接贴的就不用读），把每个功能点列成标题（一条正常、一条异常，受影响的老功能各回归一条），再调 `scope.set` 并带 `items:["验证...","验证..."]` 登记。
   - **中断后接着做**：重新 `open` 同一个网址，返回里的 `saved_cases` 是已经保存的用例、状态栏有清单进度，接着没测的往下做，已保存的不重测。
   - **冒烟、简单看看，或只给网址且范围不明确**：先看实际入口和登录后页面，按用户最常用路径抽取少量不同功能。登录成功、核心列表展示、查询后结果符合条件、清空条件后恢复等各有独立验收点，按实际可见功能取舍。逐条验证、保存并回放，先交付冒烟结果，写明未覆盖范围。共享后台只读，未经授权不造数、删除或触发外部业务。主文档 5xx、网络超时或没有可操作页面时如实报阻塞，不能把错误页录成通过用例。
   - **明确完整测试**：先用 snapshot 和 discover 逐层盘点模块、子页面、详情、设置及控件，按独立业务结果列清单。每个输入核对有效与无效等价类、有依据的边界内外值；枚举覆盖选项，状态覆盖允许和禁止的转换。无边界依据时说明原因。DSH 用 scope.set 登记并逐项提交，终端按 [完整测试](references/commands.md) 建表、增补与核对覆盖。既有用例须对照清单查漏。
   登记了清单就以清单为准（状态栏倒数“清单已测 3/12”）；没有清单时状态栏点名还没测的操作和页面功能，照着补。点名里不在本次范围的不用测，收尾时在 `report.build` 的 `payload.reason` 写明。
5. **只执行本次范围内的功能（以下增删改查顺序适用于获准写入的完整测试）**：每做完下面 1 项，就用 `autoskill_browser({args:["assert","contains","@eN","预期"]})` 核实结果，并立即调用 `case.submit` 保存 1 条（`module` 全程沿用同一名称，`request_id` 依次用 s1、s2、s3…；DSH 免传 `actions`/`assertions`，自动取本条录到的操作）；每条用例从页面初始状态开始（先关掉上一条留下的弹窗），操作乱了用 `["restart"]` 重做本条；启用 Jev 时连续点菜单、标签进页面可用 `["auto","进入商品列表"]` 一次走完（照常录制，遇到输入框、删除/提交类按钮或已到目标就停下交回）：
   `autoskill_task({operation:"case.submit",request_id:"s1",payload:{module:"所属模块",title:"验证...",steps:["1. ..."],expected:["1. ..."]}})`
   1. **新增**：名称等唯一字段填 `前缀{{random}}`（如 `["fill","@eN","测试数据{{random}}"]`），保存后断言新数据出现。
   2. **查询**：搜索框填同一个 `测试数据{{random}}`（本轮内它始终是刚才新增的那个值），断言结果里有它。
   3. **编辑**：修改刚新增的那条数据并保存，断言成功提示或新值。
   4. **删除**：删除刚新增的那条数据（确认弹窗点确定），断言提示已删除或列表里已没有它。
   5. **状态切换与各项配置**：同一条数据能切的每个状态各测一条（发布/下线、启用/停用、提交/撤回等，切完断言状态文字变了）；配置页的每一项配置各测一条（改这一项→保存→重新进入页面断言值还在）。这一步在删除之前做，删除放最后。
   6. **异常**：再补必填为空、重名、取消删除等，各自断言提示后提交。
   每次 `case.submit` 会当场重新回放这条用例，结果在返回的 `[回放]` 行：通过即已入用例库；提示“这条还没保存”时照提示改一次（重新断言，或 `["restart"]` 后重做）再提交。
   断言没通过的用例不能直接保存：页面其实正常就改对断言再提交；确认是产品缺陷才在 payload 加 `"bug":"实际现象"` 提交，它会进 Bug 清单。
   导航作为业务步骤，进入后检查数据或操作结果；仅在用户明确要求验证入口时独立测试导航。只核对标题不能代表功能完成。
   AI 对话每轮发送前用 `["wait","ai","arm",".assistant",".done"]`（换成真实回复与完成标记 CSS），发送后用 `["wait","ai","3600"]` 和 `["assert","reply_contains","原需求预期"]`。只验本轮，超时先核对，禁止重发或放宽断言。

   批量回放、接口与页面联动、账号池或长任务先读 [流程回放](references/flow.md)。仅按已确认的业务路径串联，接口失败不得换 UI 掩盖。
6. **收尾三件套交付**：全部测完后调 `report.build`：
   `autoskill_task({operation:"report.build",request_id:"r1",payload:{}})`
   返回 `status:"coverage_incomplete"` 表示还有没测的：按返回的 `scope`（清单里没测的）、`missing`（增删改查）和 `untested_controls`（页面上没用过的功能）补测后再调；不在本次范围或页面确实没有该功能时再调一次并写 `payload:{reason:"原因"}`。返回 `status:"complete"` 才算完成；`status:"incomplete"` 时按 `incomplete_reasons` 处理或如实说明。
   补验还没验证的用例（通过进正式用例库，不污染执行记录页），自动关闭浏览器；向用户汇报时照返回的 `[交付]` 行如实说明入库条数、产品缺陷和没通过回放的用例。交付 **14 列 Excel 用例 + 测试报告 `.md` + Bug 清单 `.md`** 至 `autoSkill交付/`。

## 主工作流

1. **实测与造数（仅限允许写入的功能测试，冒烟范围同上）**：隔离无关全局菜单，优先覆盖当前上下文内的核心增删改查、正常与异常分支（上传拆格式/空或超限/移除）。缺上游数据时去上游创建并保持启用/上架态，存前置用例后即回原页（勿停用/删除上游数据）；受阻平滑降级，未要求清理不回删。
在终端录制 UI 时，每条用例使用 `record start <项目>`（登录用例加 `--as-login`），`browser snapshot` 定位，`browser click @eN` 等执行，`check visible <目标>` 等断言，`record stop --title <标题> --design <设计JSON> --wait` 保存并关闭窗口。已建表用 --plan <编号> 代替 --design；缺少断言或设计时原地补齐再提交。下一条重新启动录制。终端断言使用顶层 `check`，`["assert", ...]` 仅用于 DSH。保留原命令退出码，分别核对 UI 与接口回放结果。
2. **CLI 通道（仅非 DSH 终端环境）**：先查 `project list` / `context <项目>` / `cases <项目>`（已全覆盖直跑 `run <项目> [--headless]`）；新测依次跑 `project create --name <名> --url <网址>` → 按上方终端步骤录制登录前置和业务用例 → 逐条回放入库 → `run <项目> --headless` 批量复核 → `report <项目>`（完整测试加 `--full`，未通过时继续补测或明确交付未完成范围）、`autoskill knowledge write <项目> <路径> --file -`。
3. **唯一字段与显式入库**：唯一字段实测与入库均用 `{{timestamp}}`/`{{random}}` 防冷启重放撞唯一性；仅非 DSH 的 CLI `case submit <项目> --file - --wait` 需传显式 `actions`/`assertions`（`target` 禁写 `@eN`）。
4. **失败续测与终态验收**：失败后继续不依赖该失败的功能；DSH 确认 `report.build` 返回 `status:"complete"` 且 `delivery` 三件套路径就绪；状态栏出现“阻塞放行”时不再重试，调 `report.build` 交付已有成果并如实说明。

- `needs_login`：保持打开原 `--session`，不要 `record cancel` / 再 `record start`。

## 登录：

滑块用 `autoskill record start <项目> --headed`；恢复后保持原 `--host-session` 与 `--session`，先 `autoskill browser snapshot`、新页先 `autoskill browser tab list`（`browser_session` 不能拿它替换 `--session`）；手工登录只恢复当前浏览器。

## 接口候选

捕获的接口候选按需验真入库，产物交付 `autoSkill交付/`；细则查 `references/`。
