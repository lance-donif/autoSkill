# 排障

- 首次从源码运行会编译 CLI，可在安装依赖后执行一次 `blood run autoskill_bin.main -- version`。已有离线包时直接运行包内的 `autoskill`。
- 前端没有看到录制时，执行 `record status <项目>`，检查仪表盘和 CLI 是否共用 `AUTOSKILL_DATA_DIR`，并清除无关的项目筛选。将 `serve` 放在独立终端运行。
- `step_screenshot_failed` 时，用 `pw snapshot` 或 `pw eval` 检查目标 CSS 是否匹配一个可见元素。检查回放结果的 `screenshots` 获取已完成的截图路径。
- `doctor` 非零退出码：`3` 未找到浏览器（设置 `AUTOSKILL_BROWSER_PATH`）；`4` 数据库目录不可写（检查 `AUTOSKILL_DATA_DIR`）；`5` 未找到 `playwright-cli`（确认已安装依赖或设置 `AUTOSKILL_PW_BIN`）。
- `duplicate_run_id`：每次 `replay` 必须使用全新的 `run_id`，防止覆盖历史结论。
- `api_oracle_status_only`（退出码 `2` / HTTP `422`）：`kind: "api"` 用例必须包含 `expect_contains` 或 `expect_json_key` 等响应体断言，不允许仅校验状态码。
- `no_finalized_recording`：UI 用例需先执行 `record stop|finish <id>` 封板后才能 `replay`。
- `replay_requires_valid_steps_initial_http_navigation_and_final_assertion`：首步必须是 HTTP/HTTPS `goto`，末步必须是 `assert_visible` 或 `assert_text`。
- `denied_playwright_command` / `denied_playwright_flag`：`pw` / `run-pw` 拦截了危险子命令、禁用参数（如 `--insecure`/`--proxy`/`--config`）或 shell 元字符。
- `assert_visible_failed` / `assert_text_failed`：真实页面断言未通过，错误信息已脱敏（不含页面原文）；可查看 `kb search <project> failure` 或使用 `pw snapshot` 检查最新元素定位。
- `serve` 返回 `403`：仅允许 `127.0.0.1` / `localhost` / `[::1]` 的 Host/Origin；静态路径禁止 `..` 与编码穿越。
- `serve` 返回 `401`：已设置 `AUTOSKILL_HOST_TOKEN`，写请求需携带 `Authorization: Bearer <token>`。
