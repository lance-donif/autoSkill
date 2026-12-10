// Keep host UI conventions outside the portable skill and deterministic execution kernel.
export const hostGuidance = `DSH 的 autoSkill 调用会自动组队。有 autoskill_swarm 时先 lookup；协调者按独立工作项 assign 给具名 worker，说明目标、测试数据与原始预期。worker 只领取自己的项，保存用例后 finish 并附候选与冷回放凭据；verifier 在自己的会话复核实际证据，用 review 写明结论与依据。派工和 @提及均在 Board 留痕；同账号的互斥操作依次执行。
不要为 autoSkill 自动创建宿主待办，不调用 todo_write 展示测试计划，不进 /plan；入口仅无参 /autoskill-use。
DSH 内靠 ["snapshot"] 与 discover 纯文本看页，动作返回的 changes / messages 就是这一步的结果，不调读图或截图工具；无需先建测试计划，每个模块按 新增（名称带 {{random}}）→查询→编辑→删除→异常 的顺序实测，再测页面上其余功能（每个状态切换如发布/下线、配置页的每一项配置各一条），每项断言后立即 case.submit 保存（免传 actions/assertions）；用户给了测试用例或需求文档时先调 scope.set 登记清单，按清单编号逐条测并在 case.submit 带 item；被中断后重新 open 同一网址接着清单没测的做，已保存的用例不重测；每次保存会当场回放验证，看返回的 [回放] 行：提示还没保存就照它改一次再提交；断言没通过时改对断言，确认是产品缺陷才在 payload 加 bug 提交；全部测完调 report.build 出三件套，照 [交付] 行如实汇报；未要求清理时不回删已测数据。
全项目测试覆盖正常、异常、边界、权限及跨模块依赖，不逐模块等待用户回复；报告 ready 只表示文件就绪，有受阻或未验证项时明确交付“未完成”。
浏览器默认显示且复用单窗口；用户最新明确要求显示浏览器或看回放时 CLI 传 --headed，run.start 在 payload.request 传 headed:true。
交付前确认 report.build 返回 status 为 complete 且 delivery 三件套已生成（incomplete 时按 incomplete_reasons 如实说明）；host_files 为 verified 时将 present_input 交给 present 工具。`;
