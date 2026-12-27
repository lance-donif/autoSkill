# 录制与回放主流程（Blood 单 CLI）

1. 启动内置商城（或目标站点）与 Blood 本地服务。
2. `POST /api/projects` 创建项目。
3. `POST /api/recordings/start` → `POST /api/recordings/step`（IR 自动校验）→ `POST /api/recordings/finish`（自动编译回放脚本并登记 `case_id`）。
4. `POST /api/runs/start` → 回放脚本 → `POST /api/runs/finish`（失败原因自动脱敏归档到知识库 `/api/knowledge`）。
5. `GET /api/projects/<id>/report`（JSON 汇总/缺陷）或 `?part=markdown` / `?part=bugs`（Markdown 报告与缺陷清单）。
