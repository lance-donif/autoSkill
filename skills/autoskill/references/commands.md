# CLI 命令速查

目录用 `./autoskill`（Win 用 `autoskill.cmd`）。固定 `AUTOSKILL_SESSION` 或加 `--session <ID>`（勿放 `browser` 后），沿用 `--runtime-context`、`--host-session`。

## 先查再录

- `project list` 查项目；无匹配 `project create --name <名> --url <网址>` 取 `created.id`。
- 查 `context <URL或项目>`、`cases <项目> --kind ui`（`--limit`、`--cursor`）与 `plan coverage <项目>`。
- 已有设计 `plan retest <项目>` 按 `matches` 选 `--task-id <ID>`，见[回归分流](replay-and-assets.md)。
- 无 `--plan` 的 `record start <项目>` 仅探页（异路径加 `--url <网址>`），用 `browser snapshot`、`browser discover`，`record cancel` 弃稿。[登录与录制](browser-recording.md) `--as-login` 与 `--plan` 互斥。

## 最小示例

免登录 shop 已支付订单（`--file -` 读标准输入）：

```sh
autoskill --session qa1 plan write shop --file - <<'EOF'
{
  "features":[{"id":"F1","name":"订单状态","module":"订单","kind":"display","controls":["order-status"],
    "scenarios":[{"id":"S1","type":"正常","name":"重开已支付订单"}]}],
  "cases":[{"id":"TC-001","scenario":"S1","module":"订单","title":"验证支付状态",
    "preconditions":"订单已支付","steps":["1. 刷新订单详情"],"expected":["1. 状态显示已支付"]}],
  "out_of_scope":[]
}
EOF
autoskill --session qa1 record start shop --plan TC-001 --no-login
autoskill --session qa1 browser reload
autoskill --session qa1 check text testid=order-status 已支付
autoskill --session qa1 record stop --title 验证支付状态 --wait
```

`plan write` 读[三级设计](test-cases/SKILL.md)，增量 `plan append <项目> --file -`。单例 `case submit <项目> --file - --plan <编号> --wait`，更新 `--update <资产ID>`，改预期加 `--update-expected`。

## 查结果

- `run <项目> --case <资产ID> --headless --async`（可多 `--case`），`run-status <运行ID> --brief --wait`（去 `--brief` 看明细），`timed_out` 查原 ID。
- `failure-context <项目> --run <run_id> --execution-attempt <execution_attempt_id> --case <case_id>` 见[失败取证](diagnosis-knowledge.md)。
- `plan coverage <项目>` → `plan show <项目> --strict` → `report <项目> --full` 查 `scope.complete`（阻断加 `--allow-partial`）。`task-report <报告ID> --deliver-to <目录>` 交付。

## 在受限沙箱里

`autoskill doctor --launch` 诊断；获准宿主跑 `autoskill dashboard`，沿用绑定或设 `AUTOSKILL_BRIDGE=on`。查子命令 `--help`。

## CMD 与 PowerShell（退出码 0/1/2/3）

- 退出码：`0` 过，`1` 未过，`2` 参数/阻塞/超时，`3` 缺运行时。`--runtime-context` 桥接、`--host-session` 宿主、`--session` 任务。
- PowerShell 禁 `<<'EOF'`（改 `@'...'@ |`），`'@e5'` 与 `$` 加单引号；PS 5.1 设 `$OutputEncoding=[Text.UTF8Encoding]::new($false)`，看 `$LASTEXITCODE`。
