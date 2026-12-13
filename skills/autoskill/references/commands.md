# CLI 命令速查

[流程、并发和逐轮回复断言](flow.md)

前置：固定携带 `--session <ID>` `--runtime-context <令牌>` `--host-session <ID>`；JSON 输出（退出码 `0/1/2`）。

- `context` `<项目>` | `project` `list|create --name <名> [--url]|update|env|account`
- `knowledge` `list|read|search|write <项目> [文件] [--file -]` | `secret` `list|set <名> <值>|delete`
- `plan` `write|append <项目> --file -`（写入/增量追加三级冻结设计 `{features,scenarios,cases,out_of_scope}`，产出 `TC-*` 编号、`design_version` 与 `design_hash`）| `coverage <项目>|show [--strict]|link|mark|sync|retest`
- `case` `submit <项目> --plan <TC-编号> --file - [--update <用例ID>] [--wait]` | `cases` `<项目> [--kind ui|api]` | `delete` `case|run`
- `qa` `start <项目> --plan <TC-编号> [--headless|--headed]|find|act|batch --file -|probe|verify --contains|finish --title <名> [--wait]`
- `record` `start <项目> [--as-login | --plan <TC-编号>] [--no-login|--headed|--headless]|status|undo|cancel|stop --title <名> [--wait]`（**严禁在 `record stop` / `qa finish` 事后补设计或结束时才首次选 `--plan` 编号**）
- `browser` `[--no-snapshot|--delta]` `open|reload|click|fill|select|check|press|upload|dialog|captcha|tab|frame|shadow|links|get|is|describe|wait|screenshot|batch|snapshot [-i|-c|-s|-d|--delta]|discover`
- `check` `<类型> [目标] [期望] [--attribute|--timeout|--stable-for]` | `login` `<项目> [--force]` | `captcha` `<图>`
- `run` `<项目> [--case <ID>]... [--kind ui|api] [--candidate <ID>] [--mode selected|ui|api|mixed] [--pool --parallel 2] [--async]` | `run-status` `<ID> [--brief] [--wait]`
- `report` `<项目> [--full] [--allow-partial]` | `task-report` `<ID> [--retry]` | `failure-context` `<项目|ID> [--case]` | `verify`
- `export` `postman|scripts <项目>` | `pack` `[--full] [--out]` | `import` `<zip>` | `sync`
- `schedule` `list|add|remove|run` | `dashboard` `[--port]` | `settings` | `data` `status|migrate` | `doctor` `[--launch]` | `logs` | `demo`

## 强制先设计后执行完整闭环

1. **先查复用与回归**：依次核对 `project list`、`context <项目>`、`cases <项目>`、`plan coverage <项目>`。复测/回归先跑 `plan retest <项目>` 与 `run <项目> --headless` 无模型批量回放，绝不重复建项、不重复设计、不重复录制已通过用例。
2. **登录前置与探页盘点**：登录前置用 `record start <项目> --as-login` → `check` → `record stop --title "账号登录" --wait`；用 `browser snapshot` / `browser discover` 盘点所有模块、子页面、弹窗及输入约束（验证码用内置 `browser captcha auto @eN`，禁外部视觉）。
3. **先建表冻结设计**：用 `plan write <项目> --file -` 提交 `{features,scenarios,cases,out_of_scope}` 三级设计并冻结，拿到 `TC-001` 等编号（每条含 `id`、`scenario`、`title`、`module`、`preconditions`、`steps`、`expected`；不得含明文凭据）。执行中发现新模块/弹窗用 `plan append <项目> --file -` 增量升版；不可写或权限受限项记入 `out_of_scope` 或 `plan mark` 说明原因，严禁悄悄删范围。
4. **启动绑定 `--plan` 执行与持久化断言**：正式用例必须先绑定再操作：`autoskill record start <项目> --plan TC-001` → 执行业务动作（唯一字段带 `{{random}}`/`{{timestamp}}`）→ 用 `autoskill check` 做真实业务持久化断言（不仅看提示，还要刷新/查列表/核对库存金额状态；查询同时核对命中、排除与清空恢复；**发现真实产品缺陷时严禁修改断言迎合错误结果，保留正确业务断言如实记录失败/缺陷**）→ `autoskill record stop --title "按名称查询商品" --wait` 冷启回放验真入库。
5. **覆盖门禁与报告交付**：执行 `plan coverage <项目>`、`plan show <项目> --strict`、`run <项目> --headless`、`report <项目> --full`（退出码 `1` 表示覆盖未闭环，继续补测；仅遇真实外部阻塞才用 `--allow-partial` 并明确列出遗漏与受阻范围），生成 14 列正式 Excel、覆盖率报告与缺陷清单（分别汇报用例通过率与登记范围覆盖率）。

```sh
autoskill plan write shop --file - <<'EOF'
{
  "features": [
    {
      "id": "F001",
      "name": "商品查询",
      "module": "商品管理",
      "controls": ["search-input", "search-btn"],
      "kind": "query",
      "scenarios": [
        { "id": "S001", "type": "正常", "name": "按已知商品名称精确筛选并支持清空恢复" }
      ]
    }
  ],
  "cases": [
    {
      "id": "TC-001",
      "scenario": "S001",
      "module": "商品管理",
      "title": "按名称查询商品",
      "preconditions": "已登录且商品列表包含匹配与不匹配的商品",
      "steps": ["输入已知商品名并点击查询", "核对结果列表仅返回匹配商品"],
      "expected": ["列表显示匹配商品且不包含不匹配商品"]
    }
  ],
  "out_of_scope": []
}
EOF
autoskill record start shop --plan TC-001
autoskill browser fill @e3 "已知商品名"
autoskill browser click @e4
autoskill check contains testid=product-table "已知商品名"
autoskill record stop --title "按名称查询商品" --wait
```
