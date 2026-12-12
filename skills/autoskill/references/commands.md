# CLI 命令速查

[流程、并发和逐轮回复断言](flow.md)

前置：`--session <ID>` `--runtime-context <令牌>` `--host-session <ID>`；JSON 输出（退出 `0/1/2`）。

- `context` `<项目>` | `project` `list|create --name <名> [--url]|update|env|account`
- `knowledge` `list|read|search|write <项目> [文件] [--file -]` | `secret` `list|set <名> <值>|delete`
- `plan` `write|append <项目> --file -`（`{features,cases,out_of_scope}`，按子页增量追加用 `plan append`）| `coverage|show [--strict]|link|mark|sync|retest`
- `case` `submit <项目> --file - [--plan|--update] [--wait]` | `cases` `<项目> [--kind ui|api]` | `delete` `case|run`
- `qa` `start [--plan]|find|act|batch --file -|probe|verify --contains|finish --title <名> [--design <JSON>] [--wait]`
- `record` `start [--as-login|--no-login|--plan|--headed|--headless]|status|undo|cancel|stop --title <名> [--plan <编号>|--design <JSON>] [--wait]`
- `browser` `[--no-snapshot|--delta]` `open|reload|click|fill|select|check|press|upload|dialog|captcha|tab|frame|shadow|links|get|is|describe|wait|screenshot|batch|snapshot [-i|-c|-s|-d|--delta]`
- `check` `<类型> [目标] [期望] [--attribute|--timeout|--stable-for]` | `login` `<项目> [--force]` | `captcha` `<图>`
- `run` `<项目> [--case <ID>]... [--kind ui|api] [--candidate <ID>] [--mode selected|ui|api|mixed] [--pool --parallel 2] [--async]` | `run-status` `<ID> [--brief] [--wait]`
- `report` `<ID> [--full] [--allow-partial]` | `task-report` `<ID> [--retry]` | `failure-context` `<项目|ID> [--case]` | `verify`
- `export` `postman|scripts <项目>` | `pack` `[--full] [--out]` | `import` `<zip>` | `sync`
- `schedule` `list|add|remove|run` | `dashboard` `[--port]` | `settings` | `data` `status|migrate` | `doctor` `[--launch]` | `logs` | `demo`

## 完整测试

1. 先查项目上下文、已有用例和失败记录。复测先重跑失败项，核对后按范围批量回放。完整测试要对照实际页面盘点，不按已有用例数推断覆盖率。
2. 用 `plan write <项目> --file -` 输入 JSON。功能点、场景、用例逐级关联。每条用例含 id、scenario、title、module、preconditions、steps、expected。按页面发现用 `plan append` 补充。不可写或权限受限的功能记录原因，不能从范围中悄悄删除。
3. 对每个场景做业务断言，如查询同时检查命中与排除，清空后恢复列表。用 `record stop --title <标题> --plan TC-001 --wait` 关联对应行。未建表的单项任务用下方内联设计。前置条件、步骤、预期均须来自需求或可核对的业务规则。不得包含明文凭据。
4. 执行 `plan coverage <项目>`、`plan show <项目> --strict`、`report <项目> --full`。按缺口继续补测。只有遇到真实阻塞时才使用 `--allow-partial` 交付部分结果。完整检查退出 1 表示覆盖未确认，需列出遗漏和受阻范围。用例通过率和登记范围的覆盖率分别报告。

```sh
record stop --title '按名称查询商品' --design '{"module":"商品","preconditions":"列表包含匹配与不匹配的商品","steps":["输入已知商品名并查询"],"expected":"仅返回匹配商品"}' --wait
```
