# DeepSeek Harness 接入依据与验证边界

官方项目：`deepseek-ai/deepseek-harness`

## autoSkill Swarm 第一步：Windows 桌面宿主核实（2026-12-10）

核实版本为本机 DeepSeek Harness Desktop **0.2.2-rc.5**。在临时目录加载该安装包中的真实 SDK，用隔离的测试会话运行。调用来源和主会话重送另用离线模型驱动完整回合。用户提供的桌面截图已确认探针标签打开并显示宿主传入的会话 ID。成员页跳转仍待实机验证。原有 `0.2.2-rc.1` 测试保持独立。

| 能力 | 核实结果 | 对 Swarm 的影响 |
| --- | --- | --- |
| 辨认 Skill 和调用来源 | **SDK 已运行。** 显式输入 `/autoskill` 与 `/mock-other`，注入的 `user/message` 分别有对应的 `source.name`，且 `source.kind` 均为 `skill-invocation`。模型主动加载时，在助手消息、`tool/call`、成功的 `tool/result` 之间核对 `skill` 的参数和调用 ID。程序直接执行工具也会触发结果钩子。 | 可以只识别 autoSkill。用户主动选择与模型加载是两条路径；同一回合可同时出现。用助手发出的工具调用判断模型来源。桌面选择器最终发出哪个事件仍需采样。 |
| 请求重送与去重 | **SDK 已运行。** 主会话 `sessionController.prompt` 同一 `requestId` 并发重送、完成后重送及关闭 JSONL 会话再恢复后重送，均只产生一次注入。另一回合换新 ID 发送相同文本，可见第二次注入。成员 `subagents.prompt` 以同一 `requestId` 并发重送，返回两个不同的 `messageId`，原始消息携带相同 `source.rpcId`。 | 宿主没有经验证的跨入口通用去重键。可用「会话 ID + 事件序号」识别已落盘事件的重读；按原始请求 ID 处理成员重送。两次同名输入若在同一步合并，可能只注入一次。模型 `callId` 跨回合可重复；PTC 子调用还需区分 `subCallId`。不能按注入 ID 或 Skill 名直接计团队数。 |
| 识别与跳转到成员 | **归属已运行，跳转待点击。** 真实子会话的 `header.parentSession`、`subagents.rootOf(agent).id` 和团队开关可读。同一根会话可承载多次独立调用。桌面自带成员组件使用 `uiWorkspace.openSession({ parentSessionId, childSessionId, mode })`。 | 可定位本地成员及其父会话。探针 0.0.3 的右栏读取当前会话的 subagentCatalog，显示已有本地成员的名称和 ID；成员列表和跳转地址已用夹具验证，真实桌面切换待验。外部成员不在本次导航验证范围内。 |
| 会话右栏注册和打开 | **右栏标签和会话 ID 渲染已通过桌面实测。** 内置组件通过 `sidebarRightTabs.register` 注册标签类型，再用相同 ID 为 `sidebar.right.pane.tab` 注册内容。`sidebarRight.openTabIn(sessionId, kind)` 的实现依赖已挂载的会话布局。 | 探针 0.0.2 在客户端启用时通过标签类型的 `guide` 注册「autoSkill 宿主探针」。空白会话即可从右栏“开始”页打开；原有结果卡按钮仍可用于验证第二种入口。普通 Markdown 链接、非当前会话打开、面板恢复均未获得实机证据。 |
| 团队帖子 | **任务和定向消息已运行。** 通过 `agentTeams.listTasks` 读回刚创建的任务。通过 `subagents.sendMessage` 发送后，收件成员的 `agent/inbox/spliced` 能读回同一消息 ID、发送会话和内容；任务数保持原值。所查 `agentTeam` 投影未提供统一公开帖子列表。 | 原生能力够做点对点投递。尚无经验证的全队公开帖子读取接口。若要实现 Board，可由插件单独记录明确发到公共板的帖子、收件人和序号，仅将定向投递用作通知。成员私聊保留在原会话。 |
| 待命、提及与恢复 | **运行中已观察到唤醒。** 成员空闲后收到定向消息，其日志出现新的 `turn/start` 与 `turn/end`，最终回到 `idle`。宿主循环在状态切换时发出 `agent/status`。 | 可用定向投递唤醒空闲成员。输入普通 `@名字` 是否触发同一路径、重启后未驻留成员能否收到提醒，仍待桌面验证。`idle` 本身不能区分等任务、等人、额度不足。 |
| 额度耗尽与恢复 | **只验证了错误分类。** 真实 SDK 将额度不足文字与限流文字区分。内置 DeepSeek 提供方将 402 或额度错误映射为 `QUOTA`，普通 429 映射为 `RATE_LIMIT`。未验证全队额度耗尽或补充额度后的主动通知。 | 有明确额度错误时可记录暂停原因。若宿主无恢复通知，由用户显式恢复；一次普通 429 不作为额度耗尽。没有通过消耗真实额度制造故障。 |

### 重跑 SDK 检查

Windows 使用 Node.js 24。将对应安装版本的 `resources/app.asar` 中的 `dsh/` 解包至临时目录，合并 `resources/app.asar.unpacked/dsh/` 中的原生模块；将目录指向包含 `package.json` 和 `node_modules` 的那一层。下面第一行替换为本机的解包路径。

```powershell
$env:AUTOSKILL_DSH_DESKTOP_SDK_ROOT = '<rc.5 解包后的 dsh 目录>'
node --test --test-name-pattern='rc.5 桌面 SDK' tests/dsh-sdk-tools.test.mjs
```

仓库两项 rc.5 回归覆盖 Skill 身份、重处理、真实模型工具执行器、团队任务、定向投递及空闲唤醒、成员请求重送、额度分类和探针服务端回执。主会话请求恢复、模型归因和 PTC 的结果来自本轮单独运行的隔离 SDK 核实。旧版 `AUTOSKILL_DSH_SDK_ROOT` 用于 rc.1；输出 `SKIP` 不能作为通过记录。[SDK 测试与临时桌面探针](../tests/dsh-sdk-tools.test.mjs)

### 需要在 DSH 桌面配合的操作

1. 在仓库根目录执行 `node tests/dsh-sdk-tools.test.mjs --write-desktop-probe`，记下输出的临时目录。在 DSH 插件管理器的安装框粘贴输出的完整目录路径（选包含 package.json 的目录）。需要单文件时，在该目录执行 `npm pack --ignore-scripts`，把生成的 .tgz 文件的绝对路径粘贴到同一安装框。直接填写 package.json 文件路径会报“路径不是有效包”。安装探针，启用后按宿主提示重新加载。使用新的测试会话。探针显示会话、帖子及调用标识，不显示提示词和消息正文。
2. **先验证默认入口。** 确认插件版本为 0.0.3，打开一个空白会话，展开右侧栏，在“开始”页点「autoSkill 宿主探针」。若当前显示其他标签页，打开右栏的新标签页进入“开始”。预期出现「右栏探针」和当前会话 ID，消息列表仍为空。
3. 如需另验调用来源，分两轮从桌面选择 **autoSkill**、**mock-other**，随后在同一会话输入「只调用 mock_host_probe」。展开工具结果，分别记录 `origin=skill-invocation` 的 `skill`、事件序号、会话 ID。再用普通文字要求模型加载 autoSkill，检查成功的工具调用；若经 PTC，保留宿主工具详情。验证桌面传输重送需要从发送侧重试**原请求 ID**。重新输入相同文字会产生独立请求；若客户端无法重送同一 ID，请标为未测。
4. 验证成员跳转时，直接在已有本地成员的协调者会话打开右栏，记下当前会话 ID 和目标成员 ID，点击成员名称。在目标页打开同一探针，核对当前 ID 与目标成员 ID 相同；用宿主导航切回协调者，再核对原 ID。空会话显示「暂无成员」。此项可独立执行，无需完成上一步、发送消息或创建成员。
5. 给待命成员发送带唯一 Mock 标记的定向消息，再试普通 `@成员名`。记录成员是否开始新回合、发送和接收的消息 ID。若桌面另有全队公开帖子视图，记录入口和该帖的可见范围。仅在已有额度错误时记录错误类型及恢复后是否收到通知。提供 DSH 版本、探针卡和右栏或成员页的截图即可。核实后从 DSH 移除临时探针。

## 插件做什么

把 `skills/autoskill` 注册为 DSH 技能，启动本机仪表盘，在侧边栏注册两个面板（仪表盘、定时任务），并将工作区及宿主上下文传给技能。面板内容是 `http://127.0.0.1:<端口>` 的页面。

仪表盘进程同时是「后台服务」：DSH 把智能体的命令放在沙箱里执行时，autoskill 命令会把自己转交给这个在沙箱外的进程执行（见 `skills/autoskill/references/commands.md`「在受限沙箱里」）。

`host-adapter.mjs` 还负责处理持久 `host_outbox`：将定时任务回执交给指定 DSH 会话，保存投递意图，调用宿主 prompt，确认 flush 并回传收据。未知投递先查询宿主证据，不盲目重发。消息送达与 workflow/业务完成分开记录。

插件不另配模型 SDK 或密钥，AI 推理由 DSH 宿主承担。录制由智能体按 `SKILL.md` 调用 CLI；确定性 UI/API/原生执行由独立 Node.js 24 进程处理。autoSkill scheduler 是唯一时钟，DSH adapter 不创建第二份周期计划，但维护和判定任务会进入 DSH 会话。宿主需正在运行，这不包含唤醒电脑或启动已退出的 DSH。

## 依据的接口

- `packages/skill/skill/src/index.ts`：`ctx.skills.register`、`SkillRegistration` 与 `resourceBase`。
- `packages/client/modules/README.md`：`package.json` 的 `dsh.client` 与 `./client` 导出。
- `packages/client/tsdown.client.ts`：`window.__ModuleLoader__.load({ id, factory })`。
- `packages/client/ui-schedule/src/client/index.ts`、`ui-layout/src/client/index.ts`：`main` 槽位与 `sidebar.panellist` 的注册方式。
- `packages/bundle/sdk-app/cordis.patch.yml`：Bundle patch 的 `insert` 格式。
- DSH `0.2.2-rc.1` 的 `SessionController.resolveAgent/create/prompt`、会话 inbox/events 与 `sessions.flush`：工作会话定位、持久投递及恢复依据。实际调用封装见 `plugin/host-adapter.mjs`。

## 本轮服务与适配器验证（2026-11-13）

`tests/plugin.test.mjs` 9 项与 `tests/host-adapter.test.mjs` 7 项通过：技能注册、启动参数、运行时/面板、工作区传播，以及 prompt/flush、投递日志、重试和未知状态恢复。DSH 是 SDK 形状的替身，没有把测试替身当作真实宿主。


v2.2.1 全项目回归：Python 486 项通过、无失败或跳过，Node 16 项和三项静态检查通过（历史详细报告已归档于仓库 Git 历史）。

## 升级后的内嵌页面缓存（v2.2.2）

使用者确认过：外部浏览器 8787 显示新版 Apple UI，DSH 显示旧 UI，清缓存后恢复。旧实现只有 API 禁止缓存，HTML/CSS/JS 使用固定 URL，不能根据包内容正确就推断已加载的 WebView 页面已经更新。

v2.2.2 每次插件激活生成新的 iframe 加载标识，同次普通重渲染保持 URL 不变；服务端以整个 UI 的内容 hash 为 CSS/JS 和模块依赖统一命名空间，入口及静态资源不存储缓存。真实 Chromium 在同一上下文保留旧缓存的验收通过，Cookie 和 localStorage 保留。

DSH 0.2.2-rc.1 的 ModuleLoader 会缓存已加载的模块，替换时先失效/预取再刷新，服务端 entry revision 使用文件时间信息。升级仍需宿主重新加载新版插件模块，或重启 DSH；已经运行的旧客户端不会凭空获得新逻辑。本轮验证使用真实浏览器和产品服务/客户端、最小 SDK 形状宿主，没有宣称新版缓存机制已在真实 DSH WebView 完成实机验收。

## 对话框原生任务进度与报告交付

固定核对 DSH `0.2.2-rc.1` 的官方源码：输入框上方的 TodoDock 由 `todo_write` 的完整 `todos` 数组驱动。按使用者要求，autoSkill 不再自动创建这类宿主待办，也不发送任务通知或注册输入框任务框。阶段与进度保存在内部持久工作流，用户可主动进入仪表盘查看。DSH 自身的权限与系统提示保持原样。

插件为入口 Skill 和定时投递加入共同指引：后台执行，不自动弹出进度或切换面板；原生工具结果仅保留默认折叠的内联记录，用户点击后可查看断言、打开报告或核验下载。Excel、简短 Markdown 与 Bug Markdown 生成、读回核验后仍按宿主实际文件交付能力处理。`present` 仅记录当前宿主能访问的普通文件路径，不复制文件。任务报告与执行结果按各自任务保存；旧版两份报告完成补齐前不能假称第三份已交付。

Node 检查覆盖指引注入、用户用例 Skill 保留与原有宿主适配合同；不是 DSH 真机模型调用或原生卡片验收。通用 Skill 和离线渲染不依赖 DSH。

## Linux x64 / ARM64 与统信 UOS

Release 提供 Windows x64、Linux x64、Linux ARM64 三个包，UOS ARM64 使用 Linux ARM64 包。插件按 CPU 选择 `vendor/linux-x64/node/bin/node` 或 `vendor/linux-arm64/node/bin/node`；源码部署可使用系统 Node 24。Linux / UOS 先运行 `sh setup-linux.sh`。Node / DSH 为宿主依赖，不包含在技能包中。

agent-browser、Playwright、Chrome for Testing 均有 Linux ARM64 程序。官方依据和系统库要求见 [平台与第三方支持](../docs/平台与第三方支持.md)，安装见 [Linux-DSH](../docs/Linux-DSH.md)。

当前 Debian 13 x64 的两种浏览器本机启动通过。ARM64 原生 runner 只组装和检查包，没有 UOS ARM64 真机或 UOS DSH 验收；默认沙箱智能体也仍未验收。不能把 Ubuntu ARM64 组装成功写成 UOS 已通过。

## 历史 Linux DSH Web 验证（2026-11-12）

在当前 Linux x64 安装官方 npm `@deepseek-ai/dsh@0.2.2-rc.1`，用 `link:/workspace/autoSkill` 安装插件，真实宿主启动仪表盘；在真实 Web 页面点击两个侧栏入口，确认 iframe 内仪表盘和定时任务页面显示正常。已选择 `/workspace/autoSkill` 工作区。

命令通过宿主启动的后台服务完成 `project list`、`record start`，受控登录页返回 `needs_login`。这是明确设置 `AUTOSKILL_BRIDGE=on` 的命令行验证，不是 DSH 智能体或默认沙箱验证。随后已配置并选中 HappyCoding 的 `deepseek-v4.1-flash`，但真实 DSH 连接检查被环境代理 CONNECT 403 拒绝，没有执行技能任务。

Linux 源码部署说明：[docs/Linux-DSH.md](../docs/Linux-DSH.md)。当前工作区已移除站点白名单和代理围栏，历史报告中的网络拦截结论属于旧版本。百度实测受当前环境系统代理 403 阻断，不能声称通过。

## 真实宿主中的情况（2026-11-12，DSH 桌面版）

DSH 以 `link:` 方式安装本地目录并调用了插件入口：安装阶段通过；启用阶段因所选目录没有运行时而失败（已修正包的目录结构和报错文字）。改选完整包目录重装后启用成功：DSH 的操作记录为 applied，仪表盘进程由 DSH 启动并使用包内运行时，使用者确认可用。

## 智能体在 DSH 沙箱里调用技能（2026-11-12）

使用者在 DSH 桌面版里让智能体用这个技能测试一个公网站点，没有成功：沙箱里的命令写不了技能自己的数据目录（`project list` 直接以退出码 1 报数据库错误），写不了 `~/.agent-browser`，Chrome 起不来，HTTPS 不通；给了完全访问权限之后，又因为目标页面的脚本要 28 秒才下载完，超过浏览器工具固定的 25 秒等待而报错。

针对这次记录做的修改：受限进程把命令转交给后台服务；所有失败都以 JSON 输出；页面加载等待改为最长 90 秒且可配置；首个 snapshot 等页面画出元素；跳到登录页时明确提示。

**这些修改没有在 DSH 的沙箱里实测。** 开发侧的验证方式是：让一个进程无法创建 `.agent-browser` 目录、或无法写数据目录，确认它把整套录制与回放交给了后台服务并成功。DSH 沙箱是否允许访问本机回环端口，开发侧没有办法确认；使用者的记录显示沙箱里普通 HTTP 是通的。

## 未验证

2026-11-12 已在真实 Linux DSH Web 打开两个面板，不再属于“完全没有真实宿主验证”。未完成的是：默认沙箱中的智能体技能全链路，本轮定时维护/独立 judge/动态多轮的真实模型驱动闭环，热更新及其他 DSH 版本兼容性。桌面版显示细节也未逐项复核。

Windows/UOS 未做本轮新功能实机验收。历史升级器方式已移除；当前采用外置完整数据目录，不能用旧方案通过记录替代现行数据迁移或其他平台验收。

仪表盘面板使用浏览器本机的回环地址；远程访问 DSH Web 时，还需将仪表盘端口（默认 8787）转发到浏览器所在机器的相同端口。

## 原生工具、任务卡与外置数据（2026-11-13）

插件注册 `autoskill_read`、`autoskill_task` 原生工具、只读 pre-step 摘要、会话任务绑定和持久请求回执。任务卡、侧栏和输入区任务入口使用当前会话，取消响应未知时先查询同一请求；报告下载先核验对应任务的三份文件。仪表盘地址由已认证宿主元数据提供，已在真实 Linux DSH Web 中核对非默认端口、双会话隔离、取消恢复和报告入口。

上述界面验收使用真实 DSH 0.2.2-rc.1、真实浏览器及本地协议模型夹具。它验证宿主交互与工具链，未验证远程模型自主执行；远程模型请求被当前环境代理 CONNECT 403 拒绝。

程序目录与数据目录独立，默认 Windows `%USERPROFILE%\autoSkill-data`、Linux/UOS `$HOME/autoSkill-data`；插件 `workspace` 或 `AUTOSKILL_WORKSPACE` 显式配置优先。插件等服务确认实际数据根后注册该目录中的用例 Skill。更新程序继续复用这一目录，不运行升级脚本。旧数据首次通过内置「数据管理」导入到空目标，然后配置 `workspace` 并重新加载插件；导入回执不代表当前宿主已经切换。详细操作见[升级与数据保留](../docs/升级与数据保留.md)。
