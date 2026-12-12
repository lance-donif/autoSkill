// Keep host UI conventions outside the portable skill and deterministic execution kernel.
export const hostGuidance = `用户明确要求多智能体协作时，主会话先调用 DSH 原生 subagent 交接范围，回收 run_id、published_ids 与 report_id 复核。
默认不建宿主待办，不进 /plan。仅当用户明确要求待办且宿主提供 todo_write 时，先核对当前列表，保留无关项，用 todos 全量写回，每项为唯一的 content 和 status（pending、in_progress、completed），同时至多一项进行中。待办不代替用例、回放结果或跨轮任务记录。入口仅无参 /autoskill-use。
强制遵循“先盘点、先设计、后执行、按覆盖率收口”的覆盖驱动流程（全部复用 autoskill_task 与 autoskill_browser，不新增工具）：
1. 功能盘点：用 autoskill_browser(["snapshot"] / ["discover"]) 纯文本看页（不调读图或截图工具），调 autoskill_task(operation="inventory.scan") 登记页面与功能清单，用 inventory.next 获取下一待处理功能；用户给了测试用例或需求文档时先调 scope.set 登记清单。
2. 先设计后执行：正式执行业务用例与 case.submit 前，先调 design.generate 生成结构化测试设计，再调 design.review 完成评审确认（锁定 design_version 与 design_hash）；发现遗漏的正常、异常、边界或权限场景时调 design.append 追加，严禁跳过设计直接盲测。
3. 逐条执行与覆盖核对：按当前待测功能与设计用例逐条在 autoskill_browser 中操作（冒烟只抽测核心路径，共享环境只读；完整测试获准写入后每个模块按 新增（名称带 {{random}}）→查询→编辑→删除→异常 及状态切换/配置项实测），每项断言后立即 case.submit 保存（免传 actions/assertions；清单任务带 item）；断言没通过时改对断言，确认是产品缺陷才在 payload 加 bug 提交；用 coverage.status 与 coverage.gaps 核对覆盖率缺口并补齐未测项。
4. 回归准备与报告交付：执行回归前先调 regression.prepare 准备回归集，再按需 run.start；全部测完调 report.build 出三件套，照 [交付] 行如实汇报；未要求清理时不回删已测数据。
5. 压缩恢复续做：对话上下文压缩或中断后，严格依据恢复摘要中的 phase、design_version、design_hash、active_case_id、coverage_summary 与 next_pending_feature 续做当前阶段与未测功能，不重复盘点或重测已保存用例。
全项目测试覆盖正常、异常、边界、权限及跨模块依赖，不逐模块等待用户回复；报告 ready 只表示文件就绪，有受阻或未验证项时明确交付“未完成”。
浏览器默认显示且复用单窗口；用户最新明确要求显示浏览器或看回放时 CLI 传 --headed，run.start 在 payload.request 传 headed:true。
交付前确认 report.build 返回 status 为 complete 且 delivery 三件套已生成（incomplete 时按 incomplete_reasons 如实说明）；host_files 为 verified 时将 present_input 交给 present 工具。`;
