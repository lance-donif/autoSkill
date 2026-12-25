# CLI 命令速查

`./autoskill`（Win `autoskill.ps1`/`cmd`），固定 `AUTOSKILL_SESSION` 或 `--session <ID>`（勿放 `browser` 后），沿用 `--runtime-context`/`--host-session`/`--input-base`。见[多环境手册](environments-and-accounts.md)。

## 项目、多环境与盘点

- `project list` · `project show` · `project create --name <名> --url <网址>`。
- `project update <项目> --environments <JSON> --active-environment <env>`（含 `--page-guards <JSON文件或内联JSON> --allow-origin --approve --timeout --page-load --insecure-tls`；禁改 `--url`）。
- 查 `context <项目>`、`cases <项目> --kind ui`（`--limit --cursor`）、`plan retest <项目> --task-id <ID>`（见[回归](replay-and-assets.md)）。
- 知识库：`knowledge list` · `knowledge toc` · `knowledge search` · `knowledge read`（`--section/--heading`） · `knowledge write`。
- 无 `--plan` 的 `record start <项目>` 仅短探（`--url`），用 `browser snapshot|discover|diag --recent 20`，`record status`、`record cancel`；禁外部脚本与截图验态。[录制](browser-recording.md) `--as-login` 与 `--plan` 互斥。原生 CLI 不支持 `browser steps` 与 `browser type`，请逐条调用或用 `fill`/`press`。

## 最小示例

全站盘点冻结（有控件禁只交 `reload+text`；功能/状态/校验/负向优先，禁 `css=body` `contains`，用容器+count/delta）：

```sh
autoskill --session qa1 plan write shop --file - <<'EOF'
{"features":[{"id":"F1","name":"新建标签","module":"商品","kind":"action","controls":["新增"],"scenarios":[{"id":"S1","type":"成功","name":"有效保存"},{"id":"S2","type":"失败","name":"空名拦截"}]}],
"cases":[{"id":"TC-001","scenario":"S1","module":"商品","title":"新建标签并刷新持久化","preconditions":"在标签列表页","steps":["1. 点击【新增】打开弹窗","2. 在名称框输入“热销”","3. 点击【确定】提交","4. 刷新页面核对列表"],"expected":["1. 弹出新增标签表单","3. 弹窗关闭且列表显示“热销”","4. 刷新后“热销”仍存在"]},
{"id":"TC-002","scenario":"S2","module":"商品","title":"新建标签空名提交拦截","preconditions":"在标签列表页","steps":["1. 点击【新增】打开弹窗","2. 保持名称为空点击【确定】"],"expected":["1. 弹出新增标签表单","2. 提示必填且弹窗未关闭、未新增记录"]}],"out_of_scope":[]}
EOF
autoskill --session qa1 record start shop --plan TC-001 --no-login
autoskill --session qa1 browser click role=button:新增
autoskill --session qa1 browser fill placeholder=请输入名称 热销
autoskill --session qa1 browser click role=button:确定
autoskill --session qa1 browser reload
autoskill --session qa1 check contains testid=tag-table 热销
autoskill --session qa1 record stop --title 新建标签并刷新持久化 --wait
```

读[三级设计](test-cases/SKILL.md)，增量 `plan append <项目> --file -`，`plan link`/`mark`/`sync`。
提交 `case submit <项目> --file - --plan <号> --wait`(`--update`/`--update-expected`)；`qa start`/`find`/`probe`/`act`/`batch`/`verify`/`finish`；`login <项目> --force`。

## 回放与运维

- `run <项目> --case <ID> [--environment <env> --account <acc> --inputs <JSON>] --headless --async`，`run-status <ID> --brief --wait`。
- `failure-context <项目> --run <run_id> --execution-attempt <execution_attempt_id> --case <case_id>`[取证](diagnosis-knowledge.md)。
- `plan coverage <项目>`→`plan show <项目> --strict`→`report <项目> --full`(`--allow-partial`)，`task-report <ID> --deliver-to <目录>`(`--retry`)。
- `secret set|list|delete`·`schedule list|show|create|update|run|pause|resume|delete`。
- `export postman|scripts`·`pack`·`import`·`sync scan|status|export|import`。
- `data status|import|export`·`delete case|run`·`verify`·`logs`·`settings --browser`·`demo`。

## 在受限沙箱里

`autoskill doctor --launch`；宿主 `autoskill dashboard`，沿用绑定或 `AUTOSKILL_BRIDGE=on`。

## CMD 与 PowerShell（退出码 0/1/2/3）

- 退出码：`0`过 `1`未过 `2`阻塞 `3`缺运行时。`--runtime-context`/`--host-session`/`--session`。
- PowerShell 禁 `<<'EOF'`（改 `@'...'@ |`），`'@e5'`/`$` 单引号；PS5.1 设 `$OutputEncoding=[Text.UTF8Encoding]::new($false)`，查 `$LASTEXITCODE`。
