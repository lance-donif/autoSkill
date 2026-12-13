# Selenium 单句盲测问题记录

2026-12-13，基线 `8e9cffc`。本轮尚未通过全站验收。

业务输入只有「完整测试」和 Selenium 示例目录入口，未附加用例数量、路径或操作提示。使用 DSH 0.2.2-rc.5 headless、autoSkill 插件和系统 Chromium。独立无历史子智能体经本地消息桥选择工具，DSH 实际调用工具。没有接入线上 DeepSeek 推理，消息桥的零值用量不可作为 Token 统计。审计端另行盘点的页面不计入盲测成绩。

## 可复现问题与处理

| 编号 | 触发方式与现象 | 修正及核验位置 |
| --- | --- | --- |
| S01 | 扫描多个页面时只登记根页，导致子页控件遗漏或归属错位 | 批量扫描逐页保存并合并提交。`inventory-consistency.test.mjs` 校验归属和重复扫描 |
| S02 | 展示内容、导航链接和动作按钮都生成输入或分页义务 | 按控件语义分配义务。`design-engine-matrix.test.mjs` 复核适用范围 |
| S03 | 设计从 1907 扩到 2023 条时，已持久化设计投影被外部清单上限拒绝 | 区分内部设计投影与外部提交，后者仍限量。`flow.test.mjs` |
| S04 | 设计评审失败时插件摘要缺少具体原因，智能体无法定位待修字段 | 失败摘要保留至多三条错误和下一步。`dsh-context.test.mjs` |
| S05 | 打开 frameset 页面后默认 body 快照失败，页面加载时的 alert 也可能阻塞读取 | 支持 frameset，记录并关闭单按钮 alert，confirm 和 prompt 留给调用方。`flow.test.mjs` |
| S06 | 引用快照中的普通文本元素时元素坐标解包有误，定位或断言失败 | 读取真实边界框并验证相邻提示不会串读。`flow.test.mjs` |
| S07 | 冻结后直接点击链接，提交可能触发 EXPLORATION_PACKAGING_FORBIDDEN。原先 open 附带 --plan 也未实际绑定 | 执行前校验冻结编号，提交校验同一编号，清空或消费草稿时清除绑定。`lifecycle-design-gate.test.mjs` |
| S08 | 只发布首条后，覆盖矩阵以用例库替换完整设计，且漏读嵌套场景绑定 | 按原计划编号合并。第三轮数据库副本核对得到 1 条通过、253 条待测，执行覆盖 0.39%。`coverage-evidence-workbook.test.mjs` |
| S09 | 改动已入库用例的预期后，矩阵仍将旧结果标记通过 | 从执行记录传递版本及内容哈希，旧证据改计待验证。`coverage-evidence-workbook.test.mjs` |

## 未关闭的问题

- 首轮尝试按模板生成 2023 条，未取得正式执行证据。第三轮截至 23:24:15 UTC 有 94 次 case.submit 调用，仅 1 条入口用例入库。调用量含失败和待验，不代表通过数。此轮启动时还没有 S06–S09 的全部修正。
- cn-test.html 出现点击已完成但等待导航超时，重录可继续。draggableLists.html 两次快照未匹配到 body 或 frameset。尚需区分页面加载、文档结构与工具等待问题。
- 盘点得到 254 个入口。导航记录单列，不用于凑足 300 条独立功能用例。后续从全新 DSH 会话验证所有入口、子页面功能、适用等价类及边界，逐项核对实际断言、证据与回放。任何遗漏、阻塞、缺证或应回放项未通过均不达标。

## 复验

用 `node scripts/audit-skill-checks.mjs` 和 `node scripts/audit-skill-full.mjs` 核对技能约定和留出集。用 Node 24 与系统 Chromium 跑上述单测。技能检查与单测通过仅说明相应回归成立，不能替代真实单句端到端验收。
