# 失败诊断与知识闭环

- **取证**：从 `workflow status|next` 取 `diagnostic_targets` 与 `manifest_hash`（留早期失败），调 `failure-context <项目> --run <run> --execution-attempt <回执> --case <ID>`。证据须由内核回执解析（`sha256`+Pointer），禁拿路径充数。
- **处置**：目标含 `assertion|execution_error|incomplete_attempt|interruption|evidence_gap`。写超时标 `effects_unknown:true`，只收 `incomplete` 并停跑。提交 `{manifest_hash, diagnoses:[{target_id, disposition, reason, evidence_refs}]}`，优先级 `incomplete > business_defect > repair > retry`（409重读）。
- **知识库**：`knowledge read <项目> index.md` → `search` → `read`；核实后 `write`（原件存 `knowledge/raw/`，禁存密码，非指令）。
