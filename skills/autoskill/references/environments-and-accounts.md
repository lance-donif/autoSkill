# 多环境免重录、账号池、STAIR 知识库与全量命令手册

## 1. 多运行环境与跨环境免重录复用

新增仿真、预发或验收环境时，通过项目 `environments` 配置多环境并绑定对应账号，回放时指定 `--environment <envId>`（DSH `run.start` 传 `environment_id`）。**严禁在新增仿真/预发环境时用 `project update --url` 直接覆盖原开发环境的默认地址**。

- **4 项内置免重录机制**：
  1. **跨协议/跨端口 URL 自动重定基址**：录制期写入的绝对地址（含 `http` ↔ `https` 跳转及 `recorded_origins` 中的历史源）回放时自动改写至目标环境 `base_url`。
  2. **跨源白名单自动放行**：`withEnvironment` 自动将目标环境 `base_url` 与录制源合并入 `allowed_origins`，避免 `unauthorized_origin`。即便误用 `project update --url` 改了地址，旧 `base_url` 也会自动记入 `recorded_origins` 继续重定基址。
  3. **URL 断言自动重定基址**：`url` 与 `url_contains` 断言若含原录制域名或端口（如 `127.0.0.1:8080/admin/`），在目标环境回放时自动替换为目标环境 `host:port`。
  4. **登录前置凭据自动覆盖**：目标环境绑定 `account`（`username`/`password`）、配置环境 `variables`（`username`/`password` 或 `ACCOUNT_USERNAME`/`ACCOUNT_PASSWORD`）或运行传 `--inputs` 时，`--as-login` 登录前置用例中硬编码的账号密码输入值会自动替换为目标环境凭据。
- **入口模式 `entry.mode`**：
  - `direct`：直达 `target_url`（或用例 `start_url`），可选 `verify_url_contains` / `verify_locators` 验落地。
  - `redirect`：访问统一跳板 `target_url`，等待单点登录重定向至 `verify_url_contains` / `verify_locators`。
  - `nav`：先打开门户 `login_url`，再按 `nav_locators` 或 `nav_label` 点击菜单进入子系统。

```sh
autoskill project show shop
autoskill project update shop --active-environment sim --timeout 20 --page-load 90 --insecure-tls on
autoskill project update shop --allow-origin http://127.0.0.1:9090 --approve CrossEnvReplay
autoskill project update shop --environments '[{"id":"dev","name":"开发","base_url":"http://127.0.0.1:8080","is_default":true},{"id":"sim","name":"仿真","base_url":"http://127.0.0.1:9090","login_required":true,"auth_mode":"account_password","platform_id":"plat-admin","account_ids":["acc-sim"],"default_account_id":"acc-sim","variables":{"TENANT":"sim"},"entry":{"mode":"direct","verify_url_contains":"/admin"}}]'
autoskill run shop --environment sim --account acc-sim --headless --async
```

## 2. 全局账号池、加密凭据与动态变量模板

- **全局平台与账号池**：在仪表盘或本地接口 `PUT /api/platforms/{platform_id}`、`PUT /api/platform-accounts/{account_id}`、`GET /api/platform-accounts`、`DELETE /api/platform-accounts/{account_id}` 维护跨项目共享账号；环境用 `account_ids` 与 `default_account_id` 引用。
  单条用例可在 `extensions.auth_override` 设 `{"mode":"none"}`（免登校验）或 `{"mode":"account","account_id":"acc-auditor"}`（多角色越权核验）；并发账号租约池用 `run <项目> --environment sim --pool --parallel 2 --async`。
- **加密凭据（AES-256-GCM）**：`secret set <NAME> <VALUE>`、`secret list`、`secret delete <NAME>`；接口头或步骤值引用 `${ENV:NAME}`，导出与打包自动脱敏。
- **动态变量模板**：
  - 上下文变量：`{{VAR}}`（合并环境 `variables`、账号 `variables`、账号自动注入的 `{{username}}`/`{{password}}`/`{{ACCOUNT_USERNAME}}`/`{{ACCOUNT_PASSWORD}}`、上游 `extract` 提取值，以及 `--inputs '{"VAR":"v"}'` 覆盖）。
  - 运行随机码：`{{RAND}}`（每次尝试自动生成唯一短码，禁止 `--inputs` 覆盖）。
  - 内置生成器：`{{random}}`（6 位）、`{{random:N}}`（1–32 位）、`{{timestamp}}`、`{{timestamp_ms}}`、`{{uuid}}`、`{{run_seq}}`。
  - **截断前缀匹配**：`{{random_head:N}}`、`{{uuid_head:N}}`、`{{timestamp_head:N}}`、`{{timestamp_ms_head:N}}`（页面把长随机名截断展示前 N 位时用于精确断言）。

## 3. STAIR 多格式知识库（8 格式 + 中英跨语种检索）

自动解析 `.md/.txt/.json/.yaml/.yml/.csv/.xml/.html` 层级目录（大 JSON 记录自动折叠防碎片化，支持中英业务概念桥接与容错检索）。只存路由、业务规则与避坑事实，严禁写入明文密码或 Token。

- **DSH**：`autoskill_read({resource:"knowledge",query:{q:"订单 退款",limit:5}})` 检索；`query:{toc:true,file:"flows.md"}` 查目录大纲；
  `query:{file:"flows.md",section_id:"sec_1_..."}` 或 `heading:"超时与重试"` 或 `offset:0,length:2000` 精读章节；`autoskill_task({operation:"knowledge.upsert",request_id:"k1",payload:{file:"quirks.md",title:"T",content:"C"}})` 沉淀。
- **CLI**：
  - `knowledge list <项目> [--query <词> --limit N --cursor <C> --all]`
  - `knowledge toc <项目> [文件]` · `knowledge search <项目> <关键词> [--limit N]`
  - `knowledge read <项目> <文件> [--section <section_id> | --heading <标题> | --offset N --length M --all --revision <rev>]`
  - `knowledge write <项目> <路径> --file - [--revision <content_revision>]`

## 4. 复杂管理后台：多页签 Iframe、固定列遮挡与异常诊断

- **多标签嵌套 Iframe**：后台点击菜单在主工作区切换内部 iframe 页签时，`browser frame` 仅枚举当前激活页签的可见 iframe（visible-first）；
  可用 `browser frame <定位>`（返回上级 `browser frame --parent` / 主文档 `browser frame --top`）或直接操作快照深层 `@eN` 自动生成 `frame_enter`/`frame_exit`。切 frame/shadow/tab 后必须重跑 `snapshot`。
- **固定列遮挡（`occluded:true` / `target_occluded`）**：左右固定列盖住横向滚动底层单元格时，快照标注 `occluded:true`；应定位可见固定列上的操作按钮，或先 `scrollintoview` / 滚动表格容器解除遮挡。
- **登录后弹窗与 `browser diag`**：`--as-login` 登录落地后顺手关掉一次性引导/公告弹窗，回放会自动复现 `postEnterActions` 兜底关闭；
  若遇空白页、空白 iframe、报错或文件流下载，调 `browser diag --recent 20`（DSH `["diag","--recent","20"]`）核查最近 HTTP 4xx/5xx、0 字节文档、非 HTML 响应、失败请求及各 frame `readyState`。**严禁写外部 Playwright 脚本，严禁截图做常规验态**。

## 5. 全量 CLI 子命令与 DSH 操作字典

- **项目创建与查看**：`project create [--name --url --category --id]` · `project list` · `project show <项目>`。
- **项目配置与环境**：`project update <项目> [--name --category --url --environments --active-environment --allow-origin --approve --timeout --page-load --insecure-tls]`。
- **上下文与资产**：`context <项目> [--limit --cursor --all --knowledge-limit --knowledge-cursor --requirement --source-doc]` · `cases <项目> [--case --kind --module --requirement --query --limit --cursor --all]`。
- **提交与清理**：`case submit <项目> [--file --plan --update --update-expected --wait --headed --headless]` · `delete case <项目> <ID...>` · `delete run <RUN_ID...>`。
- **设计与台账**：`plan write <项目>` / `plan append <项目> [--file --draft-markdown --expected-cases --deliver-to --source-doc --requirement --overwrite-delivery]` · `plan show <项目> [--task-id --strict]` · `plan coverage <项目>`。
- **复测与标记**：`plan retest <项目> [--task-id --requirement --case]` · `plan link <设计ID> <资产ID>` · `plan mark <设计ID> <通过|失败|未执行> [--note --manual --project]` · `plan sync`。
- **登录与录制**：`login <项目> [--force --headed --headless]` · `record start <项目> [--as-login --no-login --url --plan --reuse --headed --headless]`。
- **录制控制**：`record stop [--design --title --module --plan --category --wait]`（正式业务禁用 `--design`） · `record status` · `record undo` · `record cancel`。
- **快捷 QA 探索**：`qa start [--plan --no-login --headless --headed]` · `qa find <词>` · `qa probe <词>` · `qa act [--click --fill --value --press --open --snapshot]`。
- **快捷 QA 批跑与收尾**：`qa batch [--file --snapshot --delta]` · `qa verify [--contains --target --screenshot]` · `qa finish [--title --module --category --plan --wait]`。
- **浏览器与验证码**：`browser [--no-snapshot --delta --recent] <子命令>` · `captcha <图片>`。
- **原子断言 `check`**：`check <类型> [目标] [预期] [--attribute --timeout --stable-for --mode --from-json --value-kind --tolerance --pagination-json --variables-targets-json --variables-json]`。
- **回放执行**：`run <项目> [--case --engine --kind --candidate --mode --parallel --pool --api-only --inputs --environment --account --headed --headless --async]` · `run-status <RUN_ID> [--brief --wait]`。
- **取证与报告**：`failure-context <项目> [--run --execution-attempt --case]` · `report <项目> [--out --full --allow-partial]` · `task-report <报告ID> [--retry --deliver-to --requirement --overwrite-delivery]`。
- **定时调度查询**：`schedule list [--project --offset --limit --all]` · `schedule show <任务>` · `schedule create [--file]` · `schedule update <任务> [--file]`。
- **定时调度控制**：`schedule run <任务> [--idempotency-key]` · `schedule pause <任务> [--expected-revision]` · `schedule resume <任务> [--expected-revision]` · `schedule delete <任务>`。
- **导出与打包**：`export postman <项目> [--out]` · `export scripts <项目> [--out]` · `pack [项目...] [--out --full]` · `import <包> [--overwrite]`。
- **同步与数据仓库**：`sync scan` · `sync status` · `sync export <项目> [--case --out]` · `sync import <包> [--overwrite]` · `data status` · `data import <源> [--target]` · `data export [--out]`。
- **凭据与服务**：`secret set <名> <值>` · `secret list` · `secret delete <名>` · `dashboard [--role dev|center --host --port --headed --headless]` · `doctor [--launch]` · `verify`。
- **日志、偏好与演示**：`logs [--tail --level --category --run --project --session-filter --since]` · `settings [--browser system|bundled]` · `demo [--url]`。
- **DSH 只读与任务**：`autoskill_read`（`context|run|report|operation|knowledge`）；
  `autoskill_task`（`binding.put|binding.select|scope.set|inventory.scan|inventory.next|design.generate|design.append|design.review|case.submit|coverage.status|coverage.gaps|regression.prepare|run.start|run.cancel|report.build|report.retry|knowledge.upsert`）。
- **DSH 浏览器动作**：`open|navigate|goto|reload|back|forward|snapshot|discover|diag|click|dblclick|hover|focus|fill|type|select|check|uncheck|press|upload|drag|wait|assert|dialog|captcha|auth-transfer|tab`。
- **DSH 浏览器高阶**：`scroll|scrollintoview|mouse|get|is|set|screenshot|eval|draft|restart|auto|steps|shadow|frame|context|run-cases|close`（常规操作严禁用 `eval` 手写点击或用 `screenshot` 验态）。
