# UI 录制与断言

## CLI 录制与快照

- 登录复用：`record start <项目> --as-login`，`check url_contains /home`，`record stop --title 账号登录 --wait`。验证码 `browser captcha auto @eN`，滑块 `--headed` 人工过。
- 录制：`record start <项目> --plan <编号>` 或 `qa start <项目> --plan <编号>`（免登录加 `--no-login`）。稳定目标 `browser --no-snapshot click testid=details`。
- `snapshot` 7 种用法：①默认 `snapshot` 自动 B/C（B 小页全返；C 大页返头尾省中间行） ②`--full` 全页不截断 ③`--grep <词> [--context N]` 搜词带上下文
  ④`--offset <起点> --limit <数量>` 按行分段 ⑤`-s "<selector>"` 限 CSS 子树 ⑥`--delta` 仅看增量 ⑦`-i|-c|--all|-d <n>` 控粒度与深度。
- `stale_ref` 防误点：禁跨页或 DOM 替换硬套旧 `@eN`；遇 `stale_ref` 先 `snapshot` 或 `snapshot --grep` 刷新，写操作禁止盲猜替代元素。
- 无编号用 `testid=`、`role=button:名称`、`label=`、`placeholder=`、`text=`、`css=`、`xpath=`；隐藏或悬停查 `browser discover`；弹窗先 `browser dialog accept` 或 `dismiss`（DSH 按返回 dialog 处理）。

## 断言分层

- CLI `check`（`browser check` 为勾选）：
  `visible|hidden|enabled|disabled|count|min_count|text|contains|not_contains|value|checked|attribute|url|url_contains|title|table_sum_equals|formula_equals`
- 回放 `expect.kind` 或 `assertion`（如 `{"kind":"delta","by":"css","value":".row","delta":1}`）：
  `appears|disappears|changed|transition|persisted|count|delta|response|task_completed|reply_completed`
- 回放 7 阶核唯一、可操作、前态、单次、后态、断言与证据。`target_ambiguous`/`target_occluded` 先消歧去遮挡；写后查持久化，勿超时盲重发。
- `qa batch --file -` 失败即停（查 `failed_index`），`qa finish --title <名> --wait`（或 `record stop`）：

```json
[{"action":"click","target":"testid=details"},{"check":"text","target":"testid=order-status","expected":"已支付"}]
```

## 显式提交（仅 CLI）

`case submit <项目> --file - --wait` 禁 `@eN`。单条传 `--plan`、`--update`（改预期加 `--update-expected`）；数组禁这三个顶层参数，逐项写 `plan`、按需 `update`、`update_expected`，免登录留 `no_login`：

```json
[{"plan":"TC-002","no_login":true,"title":"验证空名称拦截","start_url":"/p",
  "actions":[{"action":"fill","target":"testid=name","value":""},{"action":"click","target":"testid=save"}],
  "assertions":[{"assertion":"contains","target":"testid=err","expected":"请输入名称"}]}]
```

## 窗口、iframe 与边界

- 浏览器：`AUTOSKILL_CHROMIUM` > `system`（Chrome > Edge）> 内置；headless `1920x1080`，headed `--start-maximized`。
- `tab new|list|switch|close` 切页；`target="_blank"` 新标签自动聚焦，勿关末页。
- `frame`/`shadow` 穿 2 层（≥3 层 `browser frame <定位>`），Shadow 仅 `open`；切 `frame`/`shadow`/`tab` 重跑 `snapshot`。
- `record undo` 仅退步骤不回滚 DOM/`context`/`turn`；禁 `record stop --design` 与 `sleep`/`wait <ms>`。
- `table_sum_equals` 分页判 `Blocked`，需单页或 `pagination.mode:"require_single_page"`。
