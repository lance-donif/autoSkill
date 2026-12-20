# CLI 命令速查

`./autoskill`（Win `autoskill.cmd`），固定 `AUTOSKILL_SESSION` 或 `--session <ID>`（勿放 `browser` 后），沿用 `--runtime-context`/`--host-session`/`--input-base`。全量参数见[多环境手册](environments-and-accounts.md)。

## 项目、多环境与盘点

- `project list` · `project show` · `project create --name <名> --url <网址>`。
- `project update <项目> --environments <JSON> --active-environment <env>`（含 `--allow-origin --approve --timeout --page-load --insecure-tls`；新增仿真环境禁改 `--url`）。
- 查 `context <项目>`、`cases <项目> --kind ui`（`--limit --cursor`）、`plan retest <项目> --task-id <ID>`（见[回归](replay-and-assets.md)）。
- 知识库：`knowledge list` · `knowledge toc` · `knowledge search` · `knowledge read`（`--section/--heading`） · `knowledge write`。
- 无 `--plan` 的 `record start <项目>` 仅短探（`--url`），用 `browser snapshot|discover|diag --recent 20`，`record status`、`record cancel`；禁外部脚本与截图验态。[录制](browser-recording.md) `--as-login` 与 `--plan` 互斥。

## 最小示例

全站盘点冻结（有控件禁只交 `reload+text`；功能/状态/校验/负向优先，禁 `css=body` `contains`，用容器+count/delta）：

```sh
autoskill --session qa1 plan write shop --file - <<'EOF'
{"features":[{"id":"F1","name":"搜订单","module":"订单","kind":"action","controls":["search"],"scenarios":[{"id":"S1","type":"成功","name":"命中"},{"id":"S2","type":"失败","name":"空词"}]}],
"cases":[{"id":"TC-001","scenario":"S1","module":"订单","title":"搜索订单","preconditions":"有订单","steps":["1. 填词点搜索"],"expected":["1. 列表含订单A"]},{"id":"TC-002","scenario":"S2","module":"订单","title":"空词拦截","preconditions":"首页","steps":["1. 空词点搜索"],"expected":["1. 提示填词"]}],"out_of_scope":[]}
EOF
autoskill --session qa1 record start shop --plan TC-001 --no-login
autoskill --session qa1 browser fill testid=keyword 订单A
autoskill --session qa1 browser click testid=search
autoskill --session qa1 check contains testid=result-list 订单A
autoskill --session qa1 record stop --title 搜索订单 --wait
```

读[三级设计](test-cases/SKILL.md)，增量 `plan append <项目> --file -`，`plan link`/`mark`/`sync`。
提交 `case submit <项目> --file - --plan <号> --wait`(`--update`/`--update-expected`)；`qa start`/`find`/`probe`/`act`/`batch`/`verify`/`finish`；`login <项目> --force`。

## 回放与运维

- 钻取(`compact=true`,禁`full=true`):L0`coverage.status`→`tree[]`；L1`node_id|route|feature_id`→`coverage.gaps`；L2`inventory.next`→`ep_bva_card`(核`remaining_pages`/`can_complete`)；L3`read(run)`。
- 门禁：`batch_only`/`full_gate_passed:false`禁收工；压缩带`remaining_pages,blocked_reason`；`coverage_incomplete`逐页附`blocked_reason`。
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
