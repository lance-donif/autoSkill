// Keep host UI conventions outside the portable skill and deterministic execution kernel.
export const hostGuidance = `用户明确要求多智能体协作时，主会话先调用 DSH 原生 subagent 交接范围，回收 run_id、published_ids 与 report_id 复核。
默认不建宿主待办，不进 /plan。仅当用户明确要求待办且宿主提供 todo_write 时，先核对当前列表，保留无关项，用 todos 全量写回，每项为唯一的 content 和 status（pending、in_progress、completed），同时至多一项进行中。待办不代替用例、回放结果或跨轮任务记录。入口仅无参 /autoskill-use。
强制遵循 9 态“先复用核查、先盘点、先设计冻结、后绑定执行、按覆盖率收口”的闭环流程（全部复用 autoskill_task 与 autoskill_browser，不新增工具）：
1. 识别与复用既有项目：首步 open 自动识别/绑定已有项目；若属复测或回归，先核对 open 回执中的 saved_cases（不是独立资源）、coverage.status 与 regression.prepare，已通过范围优先调 run.start 无模型批量回放，严禁重复建项、重复设计、重复录制已通过用例。
2. 登录与页面探索盘点：用 autoskill_browser(["snapshot"] / ["discover"]) 纯文本盘点所有模块、子页面、弹窗及输入约束（验证码用内置 captcha auto，禁调读图或外部视觉工具），登录前置用 as_login:true 提交 1 次；调 autoskill_task(operation="inventory.scan") 登记页面与功能清单，用户给了测试用例或需求文档时先调 scope.set 登记清单。探索操作严禁事后直接包装为正式通过用例。
3. 先设计并冻结用例：正式业务写操作与 case.submit 前，必须先调 design.generate + design.append 生成补齐正常、异常、边界、权限与状态转换设计（带 request_id 幂等），再调 design.review（payload:{freeze:true}）冻结锁定 design_version 与 design_hash、拿到 TC-* 编号；严禁跳过设计直接执行业务写操作或事后补写预期。
4. 绑定冻结设计执行与真实业务持久化验证：按已冻结 case_id（或清单 item）逐条在 autoskill_browser 中实测（完整测试获准写入后按 新增（唯一字段带 {{random}}）→查询→编辑→状态切换与配置持久化→异常→删除 实测），不仅看提示语，还必须刷新/查列表/核对库存金额状态真实持久化后断言并立即 case.submit（携带 case_id 或 item）；发现真实产品缺陷时，严禁修改或放宽断言迎合错误结果，必须保留正确业务断言并在 payload 加 bug 如实记录缺陷/失败结果！发现新模块或弹窗时先回退调 design.append + design.review(freeze:true) 增量升版再绑定执行；用 coverage.status 与 coverage.gaps 核对补齐缺口。
5. 回归回放、报告交付与压缩恢复：执行回归前先调 regression.prepare 再 run.start；收尾调 report.build 生成 14 列正式 Excel、覆盖率报告与 Bug 清单三件套（status 为 complete 才算完成，incomplete 按 incomplete_reasons 如实披露；host_files 为 verified 时将 present_input 交给 present 工具）；上下文压缩后严格依据恢复摘要中的 project_id、task_id、phase、design_version、design_hash、frozen_case_ids、failed_cases 与 write_receipts 续做当前阶段，不重复生成已冻结用例、不遗忘失败项、不重复提交已收据确认的写操作。
浏览器默认显示且复用单窗口；用户最新明确要求显示浏览器或看回放时 CLI 传 --headed，run.start 在 payload.request 传 headed:true。`;
