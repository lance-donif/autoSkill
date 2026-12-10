# DeepSeek Harness 宿主插件

DSH 加载插件后，插件在本机启动 autoSkill 仪表盘，并把当前会话的浏览器操作、测试任务和报告查询转交给该实例。部署步骤见[安装与使用](./INSTALL.md)，宿主版本和实机验证范围见[兼容性说明](./COMPATIBILITY.md)。

## 接口

- 宿主通过 `apply(ctx, config)` 加载插件。仪表盘默认端口为 8787，可用 `config.port` 指定 1024 至 65535 的整数。用户调用 `/autoskill-use` 后，插件将技能正文注入当前智能体，由下一步对话使用。依据 `[index.mjs:apply]`、`[index.mjs:runtimeSpec]`、`[host-commands.mjs:registerCommands]`。
- 模型通过 `autoskill_browser` 操作浏览器，通过 `autoskill_task` 登记范围、保存用例或生成报告，通过 `autoskill_read` 查询上下文、运行、报告或请求状态。宿主服务保留计划操作，模型工具定义过滤 `plan.*`。依据 `[host-tools.mjs:toolDefinitions]`、`[host-operations.mjs:MODEL_TASK_OPERATIONS]`。
- 宿主连接提供五个入口：GET `/api/autoskill.host`、`/api/autoskill.context`、`/api/autoskill.read`、`/api/autoskill.report`，以及 POST `/api/autoskill.task`。客户端向 DSH 注册侧栏面板和查询、任务工具卡片。依据 `[host-routes.mjs:registerRoutes]`、`[client.js:exports.apply]`。

（独立审读未完成：缺口见下方「独立审读范围」的分块 A。）

## 不变量

- 启动时，只有 `/api/status` 返回的应用名称及实例标识与本次启动匹配，插件才注册技能、接入宿主。技能注册中途失败时按逆序撤销已注册项。依据 `[index.mjs:apply]`、`[index.mjs:registerSkills]`。
- 同一宿主会话和 `request_id` 的操作串行处理。普通请求复用同一键但更改参数会产生冲突；同操作的参数校验或选择失败允许修正后重试。`report.build` 和未显式携带动作的 `case.submit` 会重新读取服务端状态。依据 `[host-journal.mjs:HostJournal.serial]`、`[host-service.mjs:HostService.task]`。
- 终交报告须具备 Excel、测试简报及 Bug 清单的宿主可读文件，且各自的 SHA-256 与回执一致。核验通过后返回 `present_input` 和 `presented: false`，由当前智能体执行交付。依据 `[host-files.mjs:reportFiles]`、`[host-files.mjs:verifiedReportFile]`。

（独立审读未完成：缺口见下方「独立审读范围」的分块 A。）

## 副作用

- 插件启动和停止本地仪表盘子进程，并通过回环 HTTP 访问该实例。插件默认每 5 秒读取压缩设置；配置选择变化时尝试更新宿主的 `compaction-basic`，并向仪表盘回报结果。依据 `[index.mjs:apply]`、`[host-compaction.mjs:attachCompactionTuning]`。
- 请求回执写入工作区 `.local/host-operations/dsh/`，保存时先写临时文件再改名。运行日志根据日志级别追加到 `.local/logs/runtime.jsonl`；调用 `prepareSources` 时，宿主来源文件按内容摘要暂存到本机。依据 `[host-journal.mjs:HostJournal.save]`、`[runtime-log.mjs:emitRuntimeLog]`、`[host-files.mjs:prepareSources]`。
- 宿主适配器轮询待投递工作并向 DSH 会话投递消息。租约、收据和投递恢复流程见[宿主派发边界](./HOST-DELIVERY.md)。依据 `[host-adapter.mjs:HostAdapter.poll]`、`[host-adapter.mjs:HostAdapter.deliver]`。

（独立审读未完成：缺口见下方「独立审读范围」的分块 A。）

## 独立审读范围

分块 A 的独立审读连续两次遇到 HTTP 429，以下文件的逐行核验仍待补齐。上述条目引用的符号已经单独检查。

- `index.mjs:1-323`
- `client.js:1-463`
- `data-root.mjs:1-11`
- `host-adapter.mjs:1-252`
- `host-backend.mjs:1-28`
- `host-commands.mjs:1-23`
- `host-compaction.mjs:1-85`
- `host-context.mjs:1-98`

## 验证

在仓库根目录运行 `npm test`。按功能复查可查看[插件注册与工具契约](../tests/plugin.test.mjs)、[宿主投递](../tests/host-adapter.test.mjs)和[压缩设置](../tests/dsh-compaction-toggle.test.mjs)。
