# UI 录制与断言

## CLI 录制与快照

- 登录：`record start <项目> --as-login`（落地关引导弹窗），`check url_contains /home`，`record stop --title 登录 --wait`。验证码 `browser captcha auto @eN`，滑块 `--headed`。
- 录制：`record start <项目> --plan <号>` 或 `qa start|find|probe|act|batch|verify|finish`（`--no-login`）。稳定目标 `browser --no-snapshot click testid=details`。
- `snapshot`：①默认自动 B/C ②`--full` ③`--grep <词> [--context N]` ④`--offset <起点> --limit <数量>` ⑤`-s "<selector>"` ⑥`--delta` ⑦`-i|-c|--all|-d <n>`。
- 跨页/DOM 替换禁复用 `@eN`；`stale_ref` 先 `snapshot` 刷新，写操作禁盲猜。模板支持 `{{VAR}}`/`{{RAND}}`/`{{random_head:N}}`/`${ENV:NAME}`。
- 无号用 `testid=|role=button:名|label=|placeholder=|text=|css=|xpath=`；隐藏查 `browser discover`；弹窗 `browser dialog accept|dismiss`。
- 固定列 `occluded:true` 点固定列或 `scrollintoview`；空白/下载查 `browser diag --recent 20`；禁外部脚本、截图验态及直接解析静态 HTML 源码推断断言。

## 断言分层

- CLI `check`：`visible|hidden|enabled|disabled|count|min_count|text|contains|not_contains|value|checked|attribute|url|url_contains|title|table_sum_equals|formula_equals`
- 回放契约：`appears|disappears|changed|transition|persisted|count|delta|response|task_completed|reply_completed`
- 回放 7 阶核唯一/可操作/前态/单次/后态/断言/证据；`target_ambiguous`/`target_occluded` 先消歧，写后核落库。
- `qa batch --file -` 失败即停，`qa finish --title <名> --wait`：

```json
[{"action":"click","target":"testid=details"},{"check":"text","target":"testid=order-status","expected":"已支付"}]
```

## 显式提交（仅 CLI，有控件页至少含 1 个改变状态的动作）

`case submit <项目> --file - --wait` 禁 `@eN`。单条传 `--plan`/`--update`（`--update-expected`）；数组禁顶层参数，逐项写 `plan`/`update`/`update_expected`/`no_login`：

```json
[{"plan":"TC-002","no_login":true,"title":"验证空名称拦截","start_url":"/p",
  "actions":[{"action":"fill","target":"testid=name","value":""},{"action":"click","target":"testid=save"}],
  "assertions":[{"assertion":"contains","target":"testid=err","expected":"请输入名称"}]}]
```

## 窗口、iframe 与边界

- 浏览器：`AUTOSKILL_CHROMIUM` > 内置 > 系统 Chrome/Edge；headless `1920x1080`，headed 最大化。
- `tab new|list|switch|close`；`_blank` 新标签自动聚焦。
- `browser frame` 进入 iframe；`browser context parent`/`top` 返回上级/主文档；`frame`/`shadow` 穿2层，Shadow `open`；切换重跑 `snapshot`。
- `record undo` 不回滚 DOM/`context`；禁 `record stop --design` 与 `sleep`/`wait <ms>`；取消删除先 `dismiss` 再 `accept`。
- `table_sum_equals` 分页需单页或 `pagination.mode:"require_single_page"`。
