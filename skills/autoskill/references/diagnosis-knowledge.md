# 失败取证与知识库

1. `run-status <run_id>` 去 `--brief`，取 `case_id` 和 `state.scope.attempt_id`。
2. `autoskill failure-context <项目> --run <run_id> --execution-attempt <execution_attempt_id> --case <case_id>`，核 `receipt_sha256`、`failed_steps`、`assertions`、`missing_artifacts`。
3. `effects_unknown:true`、中断或缺证记 `incomplete` 禁止重试；缺陷记 `business_defect`；脚本记 `repair`；瞬态 `retry`。

## STAIR 多格式知识

索引 8 格式目录与中英检索，禁存凭据：DSH 读 `knowledge`（`q`/`toc`/`file`/`section_id`/`heading`）或 `knowledge.upsert`；CLI `knowledge list|toc|search|read|write`（`--section|--heading|--offset|--length|--revision`）。
