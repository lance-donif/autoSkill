# 失败取证

1. `run-status <run_id>` 去掉 `--brief`，在目标 `results[]` 取 `case_id` 和 `state.scope.attempt_id`（本次尝试 ID）。
2. `autoskill failure-context <项目> --run <run_id> --execution-attempt <execution_attempt_id> --case <case_id>`。三个 ID 必须同源。核对 `receipt_sha256`、`failed_steps`、`assertions`、`missing_artifacts`。仅作历史证据。
3. `effects_unknown:true`、中断、未完成或缺证据记 `incomplete`，禁止自动重试。确认缺陷记 `business_defect`，保留预期。定位、脚本或数据问题记 `repair`。确认安全的瞬态错误才 `retry`。

## 复用知识

DSH 自动沉淀路由、流与坑点，按需读 `knowledge` 或 `knowledge.upsert`；CLI 用 `knowledge search/read/write`（`--offset`、`--length`、`--revision <content_revision> --file -`），只存事实禁存凭据。
