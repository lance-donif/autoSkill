# CLI 命令速查

技能目录用 `./autoskill`（Windows 用 `autoskill.cmd`），下文省略前缀。固定 `AUTOSKILL_SESSION` 或在子命令前加 `--session <ID>`，勿放在 `browser` 后。宿主提供 `--runtime-context`、`--host-session` 时沿用。

## 先查再录

- `project list` 查项目。无匹配才 `project create --name <名> --url <网址>`，用返回的 `created.id`。
- 查 `context <URL或项目>`、`cases <项目> --kind ui`（`--limit`、`--cursor` 分页）和 `plan coverage <项目>`。
- 已有设计用 `plan retest <项目>`，按 `matches` 选 `--task-id <ID>`，见[回归分流](replay-and-assets.md)。
- 无 `--plan` 的 `record start <项目>` 仅探页（子路径与项目默认入口不同时加 `--url <网址>`）。用 `browser snapshot`、`browser discover`，`record cancel` 丢弃草稿。[登录与正式录制](browser-recording.md)的 `--as-login` 和 `--plan` 互斥。

## 最小示例

假设 `autoskill` 在 PATH，免登录项目 shop 入口为已支付订单。按实际页面替换数据与定位，逐条核对结果。`--file -` 读标准输入。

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

`plan write` 读[三级设计](test-cases/SKILL.md)，场景嵌在功能下。增量用 `plan append <项目> --file -`。显式单例用 `case submit <项目> --file - --plan <编号> --wait`，更新加 `--update <资产ID>`，仅需求变更才加 `--update-expected`。

## 查结果

- `run <项目> --case <资产ID> --headless --async` 可重复 `--case`。逐个 `run-status <运行ID> --brief --wait`，去掉 `--brief` 看明细。`timed_out` 查原 ID，禁直接重发。
- `failure-context <项目> --run <run_id> --execution-attempt <execution_attempt_id> --case <case_id>` 见[失败取证](diagnosis-knowledge.md)。
- `plan coverage <项目>` → `plan show <项目> --strict` → `report <项目> --full`。查退出码与 `scope.complete`。仅环境阻断才加 `--allow-partial` 并披露未测项。`task-report <报告ID> --deliver-to <目录>` 复制交付件。

## 在受限沙箱里

启动失败用 `autoskill doctor --launch` 诊断。在获准宿主运行 `autoskill dashboard`，沿用宿主绑定或设 `AUTOSKILL_BRIDGE=on`。其他参数查子命令 `--help`。

## CMD 与 PowerShell（退出码 0/1/2/3）

- 退出码：`0` 通过，`1` 门禁/用例未过，`2` 参数/阻塞/超时，`3` 缺运行时。`--runtime-context` 桥接、`--host-session` 宿主、`--session` 任务。
- PowerShell 禁 `<<'EOF'`（改 `@'...'@ |` 或 `.json`），`'@e5'` 加引号，含 `$` 用单引号；PS 5.1 设 `$OutputEncoding=[Text.UTF8Encoding]::new($false)`，看 `$LASTEXITCODE`。
