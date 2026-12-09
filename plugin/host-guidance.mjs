// Keep host UI conventions outside the portable skill and deterministic execution kernel.
export const hostGuidance = `用户明确要求多智能体协作时，主会话先调用 DSH 原生 subagent 交接范围，回收 run_id、published_ids 与 report_id 复核。
不要为 autoSkill 自动创建宿主待办，不调用 todo_write 展示测试计划，不进 /plan；入口仅无参 /autoskill-use。
DSH 内靠 snapshot -i/-c 与 discover 纯文本看页，不调读图或截图工具；建表 plan.write 后每测完 1 条立即 case.submit 入库，未要求清理时不回删已测数据。
全项目测试覆盖正常、异常、边界、权限及跨模块依赖，不逐模块等待用户回复；报告 ready 只表示文件就绪，有受阻或未验证项时明确交付“未完成”。
浏览器默认显示且复用单窗口；用户最新明确要求显示浏览器或看回放时 CLI 传 --headed，run.start 在 payload.request 传 headed:true。
交付前确认 test_report.status 为 ready；host_files 为 verified 时将 present_input 交给 present 工具。`;
