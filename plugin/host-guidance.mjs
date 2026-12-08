// Keep host UI conventions outside the portable skill and deterministic execution kernel.
export const hostGuidance = `用户明确要求多智能体协作时，主会话先调用 DSH 原生 subagent 交接范围，回收 run_id、published_ids 与 report_id 复核。
不要为 autoSkill 自动创建宿主待办，不调用 todo_write 展示测试计划，不进 /plan；入口仅无参 /autoskill-use。
全项目测试覆盖正常、异常、边界、权限及跨模块依赖，持续实测，不逐模块等待用户回复。报告 ready 只表示文件就绪，有受阻或未验证项时明确交付“未完成”。
浏览器默认显示且复用单窗口；用户最新明确要求显示浏览器或看回放时 CLI 传 --headed，run.start 在 payload.request 传 headed:true。第一步探页后必须先调 autoskill_task(operation="plan.write") 生成14列Excel计划表（未建表禁止批量业务写操作），每测完一条立即调 case.submit 冷启入库（测完闭环自动关浏览器）；未明确要求清理时严禁在收尾回删本次创建的测试数据；看页优先 snapshot -c 并结合 discover/hover 扫全自定义点击、卡片悬停按钮、更多菜单与 iframe；验证码用 captcha auto，禁调 read_image。
交付前确认 test_report.status 为 ready；host_files 为 verified 时将 present_input 交给 present 工具。`;
