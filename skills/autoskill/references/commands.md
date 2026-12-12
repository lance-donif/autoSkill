# CLI 命令速查

[流程、并发和逐轮回复断言](flow.md)

前置：`--session <ID>` `--runtime-context <令牌>` `--host-session <ID>`；JSON 输出（退出 `0/1/2`）。

- `context` `<项目>` | `project` `list|create --name <名> [--url]|update|env|account`
- `knowledge` `list|read|search|write <项目> [文件] [--file -]` | `secret` `list|set <名> <值>|delete`
- `plan` `write|append <项目> --file -`（`{features,cases,out_of_scope}`，按子页增量追加用 `plan append`）| `coverage|show [--strict]|link|mark|sync|retest`
- `case` `submit <项目> --file - [--plan|--update] [--wait]` | `cases` `<项目> [--kind ui|api]` | `delete` `case|run`
- `qa` `start [--plan]|find|act|batch --file -|probe|verify --contains|finish --title <名> [--wait]`
- `record` `start [--as-login|--no-login|--plan|--headed|--headless]|status|undo|cancel|stop --title <名> [--wait]`
- `browser` `[--no-snapshot|--delta]` `open|reload|click|fill|select|check|press|upload|dialog|captcha|tab|frame|shadow|links|get|is|describe|wait|screenshot|batch|snapshot [-i|-c|-s|-d|--delta]`
- `check` `<类型> [目标] [期望] [--attribute|--timeout|--stable-for]` | `login` `<项目> [--force]` | `captcha` `<图>`
- `run` `<项目> [--case <ID>]... [--kind ui|api] [--candidate <ID>] [--mode selected|ui|api|mixed] [--pool --parallel 2] [--async]` | `run-status` `<ID> [--brief] [--wait]`
- `report` `<ID>` | `task-report` `<ID> [--retry]` | `failure-context` `<项目|ID> [--case]` | `verify`
- `export` `postman|scripts <项目>` | `pack` `[--full] [--out]` | `import` `<zip>` | `sync`
- `schedule` `list|add|remove|run` | `dashboard` `[--port]` | `settings` | `data` `status|migrate` | `doctor` `[--launch]` | `logs` | `demo`
