# 异常处理

按返回的 `error` 或 `reason` 处理。失败后核对当前状态，只重试可安全重复的步骤。提交结果不明时先验证业务状态。

## 启动

- 入口不可用时核对宿主路径。`autoskill doctor` 退出码 3 检查 `AUTOSKILL_BROWSER_PATH`，4 检查数据目录写权限，5 检查 `AUTOSKILL_PW_BIN`。
- `db_read_failed`、`db_write_failed` 或 `workspace_changed` 时核对数据目录、权限和并发写入。重新查询后再决定是否重试，不清库。
- 仪表盘无进度时核对 `autoskill record status 项目ID`、数据目录和项目筛选。独立服务端口冲突用 `autoskill serve 0 0`，按返回的端口访问总览。

## 录制与回放

- `recording_id_exists` 时检查已有录制。同一任务续录，其他任务换新录制 ID。`duplicate_run_id` 仅换运行 ID。
- `invalid_step_in_batch` 按从零开始的 `index` 修正，整批未追加。单步录错用 `autoskill record undo 录制ID`，网页状态不会回退。
- `no_finalized_recording` 时核对项目和用例。补全首步导航和末步断言再结束录制。已结束的录制需修改时用原用例 ID 新建录制。
- 定位失败或超时用 `autoskill pw snapshot --raw` 核对页面、弹窗和目标数量。截图失败检查唯一可见元素和目录权限。无法继续时关闭浏览器，放弃未完成录制用 `autoskill record cancel 录制ID`。
- `denied_playwright_command` 或 `denied_playwright_flag` 时核对允许的参数，不绕过限制。

## 结果

- `api_oracle_status_only` 时补充业务响应断言。`invalid_load_limits` 时核对请求数和并发数。
- 断言失败用 `autoskill kb search 项目ID failure` 定位原因。区分产品缺陷、环境故障和定位错误，保留原预期。修正后用新运行 ID 回放。
- 导出失败检查项目、输出目录和写权限，只重试导出。报告汇总整个项目，不能据历史通过记录宣称本次成功。
