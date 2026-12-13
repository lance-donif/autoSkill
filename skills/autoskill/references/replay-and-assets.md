# 接口验证、回放与资产

- **API 冷启验证**：仅捕获业务通信（HTTP/WS/SSE/上传下载），过滤静态资源与预检。`record stop` 基线非业务预期，`api_new/api_reused` 不代替 `published_ids`，`api_uncompiled` 列未编译请求。
- **独立 HTTP 验真**：API 须冷会话独立验证：`autoskill run <项目> --candidate <ID> --api-only --inputs <文件>`（动态值 `{{RAND}}`），异步接口用 `extensions.postconditions` + `depends_on` 验后置。
- **稳定性状态机与回归调度**：用例按 `Draft → Recorded → Verified → Stable` 晋级（异常标 `Flaky`/`Broken`/`Blocked`）；无模型回归按 `prerequisite → last_failed → last_blocked → directly_impacted → dependency_impacted → reusable` 分层调度。
- **资产与清理**：支持 `export postman|scripts`、`pack [--full]`、`import`、`sync scan|status|export|import`、`delete case|run`（核对 `deleted/pending/errors`，禁删败充过）。
- **交付与窗口**：正式表取 `delivery_excel`（或 `task-report --deliver-to`）；窗口优先级 `--headed|--headless` > `AUTOSKILL_HEADED` > 保存偏好。
