# 接口验证、回放与资产

- **API 冷启验证**：仅捕获业务通信（HTTP/WS/SSE/上传下载），过滤静态资源与预检。`record stop` 基线非业务预期，`api_new/api_reused` 不代替 `published_ids`，`api_uncompiled` 列未编译请求。API 须冷 HTTP 会话独立验证：`run <项目> --candidate <ID> --api-only --inputs <文件>`（动态值 `{{RAND}}`）；异步接口用 `extensions.postconditions` + `depends_on` 验后置。
- **回放与清理**：`run [--case|--kind api|--headless]`、`export postman|scripts`、`pack [--full]`、`import`、`delete case|run`（核对 `deleted/pending/errors`，禁删败充过）。
- **交付与窗口**：正式表取 `delivery_excel`；窗口优先级 `--headed|--headless` > `AUTOSKILL_HEADED` > 保存偏好。
