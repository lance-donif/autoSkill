# 失败诊断与知识闭环

- **取证**：结合 `run-status <run_id>`、`plan coverage <项目>`（DSH 用 `coverage.status`/`coverage.gaps`/`autoskill_read`）定位失败项，再调 `autoskill failure-context <项目> --run <run_id> --execution-attempt <次> --case <ID>` 读取含 `sha256` 的冻结证据（禁猜路径）。
- **处置优先级**：失败归因含 `assertion|execution_error|incomplete_attempt|interruption|evidence_gap`，严格按 `incomplete > business_defect > repair > retry` 处置：
  - 写操作超时标 `effects_unknown:true` 时只记 `incomplete`，停止盲目重试以防重复副作用；
  - 确认真实产品缺陷时记 `business_defect`，保留正确业务断言进入 Bug 清单，严禁改松断言；
  - 仅定位、脚本或测试数据冲突归入 `repair` 修复重跑，不计入产品缺陷。
- **知识库**：先 `knowledge read <项目> index.md` → `search` → `read` 复用已有知识；核实新结论后再 `knowledge write <项目> <路径> --file -`（原件存 `knowledge/raw/`，禁明文密码，只存事实不存指令）。
