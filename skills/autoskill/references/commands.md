# CLI 命令速查

[流程、并发和逐轮回复断言](flow.md)

前置：固定携带 `--session <ID>` `--runtime-context <令牌>` `--host-session <ID>`；JSON 输出（退出码 `0/1/2`）。

- `context` `<项目>` | `project` `create --name <名> [--url]|list|show|update`
- `knowledge` `list|read|search|write <项目> [文件] [--file -]` | `secret` `list|set <名> [值]|delete`
- `plan` `write|append <项目> --file -`（冻结/追加 `{features,scenarios,cases,out_of_scope}`）| `coverage <项目>|show [--strict]|link|mark|sync|retest`
- `case` `submit <项目> --plan <TC-编号> --file - [--update <ID> [--update-expected]] [--wait]` | `cases` `<项目> [--kind ui|api]` | `delete` `case|run`
- `qa` `start <项目> --plan <TC-编号> [--headless|--headed]|find|act|batch --file -|probe|verify --contains|finish --title <名> [--wait]`
- `record` `start <项目> [--as-login | --plan <TC-编号>] [--no-login|--headed|--headless]|status|undo|cancel|stop --title <名> [--wait]`（禁事后补设计）
- `browser` `[--no-snapshot|--delta]` `open|reload|click|fill|select|check|press|upload|dialog|captcha|tab|frame|shadow|links|get|is|describe|wait|screenshot|batch|snapshot [-i|-c|-s|-d|--delta]|discover`
- `check` `<类型> [目标] [期望] [--attribute|--timeout|--stable-for]` | `login` `<项目> [--force]` | `captcha` `<图>`
- `run` `<项目> [--case <ID>]... [--kind ui|api] [--candidate <ID>] [--mode selected|ui|api|mixed] [--pool --parallel 2] [--async]` | `run-status` `<ID> [--brief] [--wait]`
- `report` `<项目> [--full] [--allow-partial]` | `task-report` `<ID> [--retry] [--deliver-to <目录>]` | `failure-context` `<项目> --run <ID> --execution-attempt <次> --case <ID>` | `verify`
- `export` `postman|scripts <项目>` | `pack` `[--full] [--out]` | `import` `<zip>` | `sync` `scan|status|export|import`
- `schedule` `list|show|create|update|run|pause|resume|delete` | `dashboard` `[--port]` | `settings` | `data` `status|import|export` | `doctor` `[--launch]` | `logs` | `demo`

## 在受限沙箱里

沙箱禁写数据目录或禁启浏览器时，在宿主启动 `autoskill dashboard`，命令凭 `--runtime-context` 或 `AUTOSKILL_BRIDGE=on` 自动转交本机后台服务执行并返回 JSON。

## 最小闭环示例

```sh
autoskill plan write shop --file - <<'EOF'
{
  "features": [{
    "id": "F001", "name": "商品查询", "module": "商品管理", "kind": "query",
    "controls": ["search-input", "search-btn"],
    "scenarios": [{ "id": "S001", "type": "正常", "name": "按商品名筛选并支持清空恢复" }]
  }],
  "cases": [{
    "id": "TC-001", "scenario": "S001", "module": "商品管理", "title": "按名称查询商品",
    "preconditions": "已登录且存在匹配与不匹配商品",
    "steps": ["输入已知商品名并点击查询"],
    "expected": ["列表仅显示匹配商品"]
  }],
  "out_of_scope": []
}
EOF
autoskill record start shop --plan TC-001
autoskill browser fill @e3 "已知商品名"
autoskill browser click @e4
autoskill check contains testid=product-table "已知商品名"
autoskill record stop --title "按名称查询商品" --wait
```
