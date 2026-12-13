# UI 录制与自动化

- **前置绑定硬闸门**：正式录制启动须带 `record start <项目> --plan <TC-编号>`（或 `qa start --plan`），结束用 `record stop --title "<名>" --wait` 冷启验真；禁盲录或事后传 `--design`。
- **探页与交互**：用 `snapshot -i`/`-c -s "#main" -d 4`/`--delta` 及 `discover` 盘点自定义控件、`:hover` 悬停栏与隐藏上传；已知定位加 `--no-snapshot`，动态值用 `{{random}}`/`{{timestamp}}`/`{{RAND}}`。
- **弹窗、验证码与透传**：`dialog accept|dismiss` 点击前声明；验证码用内置 `browser captcha auto @eN`（禁外部视觉）；支持 `upload`、`tab`、`frame|shadow` 及 `back/forward/drag/scroll/focus`（截图禁 `body/html`）。
- **定位与 7 阶段回放契约**：支持 `@eN|testid=|label=|placeholder=|role=|text=|css=|xpath=`；回放校验唯一性（`target_ambiguous`）与遮挡（`target_occluded`），写操作单次提交禁自动重发。
- **CLI `check` 与 10 类声明式断言**：
  - CLI `check`：`visible|hidden|enabled|disabled|count|min_count|text|contains|not_contains|value|checked|attribute|url|url_contains|title|delta|table_sum_equals|formula_equals`；
  - 声明式契约：`appears|disappears|changed|transition|persisted|count|delta|response|task_completed|reply_completed`；
  - 写操作须 `reload` 或查列表核实持久化；真缺陷禁改松断言。
- **`qa batch`（已 `qa start --plan TC-001`）**：
  ```json
  [{"action":"fill","target":"testid=t","value":"测试{{random}}"},{"action":"click","target":"testid=b"},{"check":"contains","target":"h1","expected":"保存成功"}]
  ```
- **`case submit --wait` 与安全更新**：`target` 禁写 `@eN`；更新传 `--update <ID>`（改预期须加 `--update-expected`，禁把真 Bug 改绿）：
  ```json
  [{"plan":"TC-002","title":"拦截空名称","start_url":"/p","actions":[{"action":"fill","target":"testid=t","value":""},{"action":"click","target":"testid=save"}],"assertions":[{"assertion":"contains","target":"testid=err","expected":"请输入名称"}]}]
  ```

## 自动登录前置

登录前置可在设计冻结前独立录制（全项目唯一 1 条）：
- `secret set`（可选）→ `autoskill record start <项目> --as-login` → 输入登录（文字验证码 `autoskill browser captcha auto @eN`，滑块加 `--headed`）；
- `autoskill check url_contains /home` → `autoskill record stop --title "账号登录" --wait`；跨源传递用 `["auth-transfer","<目标源>"]`。
