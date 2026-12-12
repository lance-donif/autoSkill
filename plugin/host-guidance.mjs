// Keep host UI conventions outside the portable skill and deterministic execution kernel.
export const hostGuidance = `用户明确要求多智能体协作时，主会话先调用 DSH 原生 subagent 交接范围，回收 run_id、published_ids 与 report_id 复核。
默认不建宿主待办，不进 /plan。仅当用户明确要求待办且宿主提供 todo_write 时，先核对当前列表，保留无关项，用 todos 全量写回，每项为唯一的 content 和 status（pending、in_progress、completed），同时至多一项进行中。待办不代替用例、回放结果或跨轮任务记录。入口仅无参 /autoskill-use。
DSH 内靠 ["snapshot"] 与 discover 纯文本看页，动作返回的 changes / messages 就是这一步的结果，不调读图或截图工具；完整测试先盘点子页，用 scope.set 登记正常、异常、边界和状态转换，再逐项验证业务结果。冒烟只抽测实际可见的核心路径，共享环境只读。完整测试获准写入后每个模块按 新增（名称带 {{random}}）→查询→编辑→删除→异常 的顺序实测，再测页面上其余功能（每个状态切换如发布/下线、配置页的每一项配置各一条），每项断言后立即 case.submit 保存（免传 actions/assertions）；用户给了测试用例或需求文档时先调 scope.set 登记清单，按清单编号逐条测并在 case.submit 带 item；被中断后重新 open 同一网址接着清单没测的做，已保存的用例不重测；每次保存会当场回放验证，看返回的 [回放] 行：提示还没保存就照它改一次再提交；断言没通过时改对断言，确认是产品缺陷才在 payload 加 bug 提交；全部测完调 report.build 出三件套，照 [交付] 行如实汇报；未要求清理时不回删已测数据。
全项目测试覆盖正常、异常、边界、权限及跨模块依赖，不逐模块等待用户回复；报告 ready 只表示文件就绪，有受阻或未验证项时明确交付“未完成”。
浏览器默认显示且复用单窗口；用户最新明确要求显示浏览器或看回放时 CLI 传 --headed，run.start 在 payload.request 传 headed:true。
交付前确认 report.build 返回 status 为 complete 且 delivery 三件套已生成（incomplete 时按 incomplete_reasons 如实说明）；host_files 为 verified 时将 present_input 交给 present 工具。`;
