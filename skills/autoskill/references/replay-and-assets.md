# 回归与资产

按 `plan retest <项目> --task-id <原任务ID>` 返回值分流。`--case` 在此筛未通过的设计编号，`run --case` 则用资产编号。

- `replay_case_ids` → `run <项目> --case <资产ID>`。空集勿省参执行，省略会全量回放。
- `retry` → 查失败原因，确认可重试再用 `run <项目> --candidate <candidate_id> --case <case_id>`。候选禁混 `--mode/--pool/--parallel`。
- `needs_recording` → 先查原设计及证据，确无可用资产才补录。

## 接口验真

`api_new/api_reused` 是编译统计，`api_uncompiled` 是未编译通信，均不代表入库。CLI 提交 API 用 `kind:"api"`、`method`、`path` 和对象 `assertions`，如 `{"status":200,"json_equals":{"/state":"paid"}}`。录制基线和 HTTP 状态码不能代替业务预期。

`run <项目> --candidate <ID> --kind api --api-only --inputs <文件>` 独立冷启。异步动作的 `extensions.postconditions` 列启用的 API 验证用例，后者须通过 `depends_on` 依赖动作且有独立断言。

## 调度

优先级 `prerequisite → last_failed → last_blocked → directly_impacted → dependency_impacted → reusable`。区分 `Draft / Recorded / Verified / Stable` 与 `Flaky / Broken / Blocked`，禁删败充过。

窗口优先级 `--headed/--headless` > `AUTOSKILL_HEADED` > 偏好。
