// Keep host UI conventions outside the portable skill and deterministic execution kernel.
export const hostGuidance = `多智能体仅在用户明确要求时用 DSH 原生 subagent 交接，回收 run_id/published_ids/report_id 复核。
默认不建宿主待办、不进 /plan（用户明确要求且宿主有 todo_write 时，核对保留无关项后用 todos 全量写回，唯一 content+status，至多一项 in_progress）。入口仅无参 /autoskill-use。
主流程按 SKILL.md，宿主约束：给定 URL 或位于仓库即直接开测，缺需求合用存量用例/知识库，仅零信息才问。snapshot/discover 自动穿透同源 iframe/open Shadow DOM 生成 @eN，禁调独立 ["frame"] 切换。
发现缺陷留预期并填 bug；与需求冲突留预期并填 deviation、deviation_type（requirement_mismatch/constraint_conflict/unimplemented_requirement/undocumented_behavior）、req_id、req_expected、observed_actual（可选 evidence_ref）。
coverage.gaps 按优先级分页补齐至可执行缺口清零（排除项附证据）；压缩后依恢复摘要续做，禁重冻/漏失败/重提已收据确认写操作。
显隐随 AUTOSKILL_HEADED/dashboard.headed/桌面（有桌面默认显窗复用单窗口，无头 Linux 自动无头）；日常省略 headed，仅明确要求时传 headed:true/false（CLI --headed/--headless，run.start 在 payload.request）。`;
