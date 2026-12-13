# UI 录制与断言

## CLI 录制

- 登录前置全项目复用。`record start <项目> --as-login`，登录后 `check url_contains /home` 验落地页，`record stop --title 账号登录 --wait`。文字验证码用 `browser captcha auto @eN`，滑块用 `--headed` 人工处理。
- `record start <项目> --plan <编号>` 或 `qa start <项目> --plan <编号>`，免登录加 `--no-login`。用 `browser snapshot -i` 或 `browser snapshot -c -s "#main" -d 4`。已知目标用 `browser --no-snapshot click testid=details`，变化后更新 `@eN`。
- 无编号用 `testid=`、`role=button:名称`、`label=`、`placeholder=`、`text=`、`css=` 或 `xpath=`。`browser discover` 找隐藏上传、悬停项。CLI 触发确认框前 `browser dialog accept` 或 `dismiss`，DSH 按返回的 dialog 处理。

## 断言分层

- CLI `check` 只接受以下类型，`browser check` 是勾选动作。
  `visible|hidden|enabled|disabled|count|min_count|text|contains|not_contains|value|checked|attribute|url|url_contains|title|table_sum_equals|formula_equals`
- 回放契约用动作的 `expect.kind` 或独立 `assertion`，如 `{"kind":"delta","by":"css","value":".row","delta":1}`。
  `appears|disappears|changed|transition|persisted|count|delta|response|task_completed|reply_completed`
- 回放核对定位唯一、可操作、动作前状态、单次执行、动作后状态、业务断言和证据。`target_ambiguous` 或 `target_occluded` 先消歧或移除遮挡。写入后重查持久化，勿因超时重复写。

`qa batch --file -` 输入示例，失败即停，查 `failed_index`。结束用 `qa finish --title <名> --wait`（record 路径用 `record stop`）。

```json
[{"action":"click","target":"testid=details"},{"check":"text","target":"testid=order-status","expected":"已支付"}]
```

## 显式提交（仅 CLI）

`case submit <项目> --file - --wait` 禁用临时 `@eN`。单对象可传 `--plan`、`--update`，需求变更才加 `--update-expected`。数组禁用这三个顶层参数，逐项写 `plan`、按需写 `update`、`update_expected`。仅免登录保留 `no_login`。

```json
[{"plan":"TC-002","no_login":true,"title":"验证空名称拦截","start_url":"/p",
  "actions":[{"action":"fill","target":"testid=name","value":""},{"action":"click","target":"testid=save"}],
  "assertions":[{"assertion":"contains","target":"testid=err","expected":"请输入名称"}]}]
```

## 窗口、iframe 与稳定性边界

- 浏览器：`AUTOSKILL_CHROMIUM` > `system`（Chrome > Edge）> 内置；headless 固定 `1920x1080`，headed `--start-maximized`。
- `tab new|list|switch|close` 切页；`target="_blank"` 新标签自动聚焦，勿关末页。
- `frame`/`shadow` 自动穿透 2 层（≥3 层用 `browser frame <定位>`），Shadow 仅 `open`；切 `frame`/`shadow`/`tab` 后重跑 `snapshot`。
- `record undo` 仅退步骤记录，不回滚 DOM/`context`/`turn`；禁 `record stop --design` 及固定 `sleep`/`wait <ms>` 断言。
- `table_sum_equals` 遇分页判 `Blocked`，需单页或 `pagination.mode:"require_single_page"`。
