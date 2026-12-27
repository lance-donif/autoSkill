# 录制、接口编写与回放主流程

1. **环境检查**：运行 `doctor` 确认浏览器、`AUTOSKILL_DATA_DIR` 可写及 `playwright-cli` 就绪。
2. **创建项目**（直写 `autoskill.db`，无需先开 `serve`）：
   - `project add shop-demo "星选商城" http://127.0.0.1:8792`
3. **编写或录制用例**：
   - **UI 用例**：`record start <id> <project> <case> <title>` → `record step ...` → `record stop <id>`（幂等，自动编译 `playwright-cli` 命令脚本并登记用例）。
   - **API 用例**：`case add-api <project> <case> <title> <method> <url> <expect_status> <expect_contains> [body_json]`（拒绝仅状态码弱断言）。
4. **执行回放并验真**：
   - `replay <project> <case> <run_id>`：通过返回退出码 `0`；失败返回 `1` 并自动将脱敏失败原因沉淀至知识库 `failure` 分类；无效参数/重复 `run_id`/弱断言返回 `2`。
5. **查看知识库、报告或仪表盘**：
   - 知识库：`kb search <project> <query>`
   - 按需打开前端：`serve 8787 0` → 访问 `http://127.0.0.1:8787/`；报告接口 `GET /api/projects/<id>/report?part=markdown|bugs`。
