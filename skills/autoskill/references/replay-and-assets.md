# 回归与资产

`plan retest <项目> --task-id <原ID>`（`--case` 筛设计号）：`replay_case_ids` 调 `run <项目> --case <资产ID>`；`retry` 调 `run <项目> --candidate <candidate_id> --case <case_id>`；`needs_recording` 补录。
跨环境传 `--environment <env> [--account <acc>]` 免重录重定 URL/`url_contains` 并覆盖登录账号（禁改 `--url`）。

## 接口验真

冻结场景后 `case submit <项目> --file - --wait`（凭据 `${ENV:NAME}`，`secret set|list|delete`）：

```json
{"kind":"api","plan":"TC-001","module":"订单","title":"验证支付状态",
 "method":"GET","path":"/orders/1","assertions":{"status":200,"json_equals":{"/state":"paid"}}}
```

入库看 `published_ids`；独立冷启 `--candidate <ID> --kind api --api-only --inputs <文件>`。异步用 `extensions.postconditions`（`depends_on` 独立断言）。`observed_api` 仅候选，正式须 `json_equals`（如 `"/data/id"`）或 `schema`。

## 调度与同步

- `prerequisite → last_failed → last_blocked → directly_impacted → dependency_impacted → reusable`；`Draft → Recorded → Verified → Stable`（`Flaky/Broken/Blocked`）。Chrome/Edge 1920x1080。
- `schedule list|show|create|update|run|pause|resume|delete` · `export postman|scripts` · `pack [--full]` · `import [--overwrite]` · `sync scan|status|export|import` · `data status|import|export` · `delete case|run`。
