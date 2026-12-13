# 回归与资产

`plan retest <项目> --task-id <原任务ID>` 的 `--case` 筛未通过的设计编号。`run --case` 用资产编号。

- `replay_case_ids` → `run <项目> --case <资产ID>`。空集跳过，省参会全量回放。
- `retry` → 排障后确认安全再 `run <项目> --candidate <candidate_id> --case <case_id>`。候选禁混 `--mode/--pool/--parallel`。
- `needs_recording` → 查设计与证据，无资产才补录。

## 接口验真

先冻结正常与异常场景。`case submit <项目> --file - --wait` 示例中 `plan` 填设计编号。正式表须有业务模块。`status` 用整数，另验业务字段。

```json
{"kind":"api","plan":"TC-001","module":"订单","title":"验证支付状态",
 "method":"GET","path":"/orders/1","assertions":{"status":200,"json_equals":{"/state":"paid"}}}
```

`api_new/api_reused` 仅计编译，`api_uncompiled` 未编译。入库看 `published_ids`。候选独立冷启用 `run <项目> --candidate <ID> --kind api --api-only --inputs <文件>`。

异步动作用 `extensions.postconditions` 列启用的 API 验证用例，后者以 `depends_on` 依赖动作并独立断言。

## 调度

`prerequisite → last_failed → last_blocked → directly_impacted → dependency_impacted → reusable`

`Draft → Recorded → Verified → Stable`。异常分 `Flaky / Broken / Blocked`，禁删败充过。

窗口优先级 `--headed/--headless` > `AUTOSKILL_HEADED` > 偏好。

- `observed_api` 仅观察候选；正式 `api` 须补 `json_equals`（JSON Pointer 如 `"/data/id"`）或 `schema`。

## 导出与同步

- `export postman|scripts`、`pack [--full]`（去 `SENSITIVE_KEYS`）、`import`（`overwrite` 先删原项目）、`sync scan|status|export|import`（仅 `passed`）。
