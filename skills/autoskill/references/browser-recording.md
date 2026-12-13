# UI 录制与自动化

- **前置绑定规则**：所有正式业务录制必须在启动时通过 `autoskill record start <项目> --plan <TC-编号>`（或 `autoskill qa start <项目> --plan <TC-编号>`）绑定已通过 `plan write` / `plan append` 冻结的用例编号，录制结束用 `autoskill record stop --title "<标题>" --wait` 冷启回放验真入库；**严禁无 `--plan` 盲录正式用例、严禁结束时才首次选编号、严禁事后传 `--design`**。
- **动作与探页**：`snapshot -i`/`-c -s "#main" -d 4`/`--delta` 及 `discover` 盘点自定义控件与隐藏上传；已知定位加 `--no-snapshot`。动态唯一值用 `{{random}}`/`{{timestamp}}`/`{{RAND}}`，密码与凭据直接明文（兼容 `secret:名`）。`dialog accept|dismiss` 点击前声明；验证码用内置 `browser captcha auto @eN`（禁外部视觉）；支持 `upload`、`tab`、`frame|shadow` 及 `back/forward/drag/scroll/focus` 透传（截图禁 `body/html`）。
- **定位与真实业务断言**：定位支持 `@eN|testid=|label=|placeholder=|role=|text=|css=|xpath=`；断言支持 `visible|hidden|enabled|disabled|count|min_count|text|contains|not_contains|value|checked|attribute|url|url_contains|title|delta|table_sum_equals|formula_equals`。写操作不仅看 Toast 提示，还必须 `browser reload` 或回查列表核对库存、金额、状态真实持久化；遇到真实产品缺陷严禁修改断言迎合错误结果。
- **`qa batch`（已执行 `qa start <项目> --plan TC-001` 绑定后）**：`[{"action":"fill","target":"testid=t","value":"测试{{random}}"},{"action":"click","target":"testid=b"},{"check":"contains","target":"h1","expected":"保存成功"}]`
- **`case submit --wait`（绑定已冻结 `plan` 编号）**：`[{"plan":"TC-002","title":"必填校验拦截空名称","start_url":"/p","actions":[{"action":"fill","target":"testid=t","value":""},{"action":"click","target":"testid=save"}],"assertions":[{"assertion":"contains","target":"testid=err","expected":"请输入名称"}]}]`

## 录制可复用的自动登录前置

登录前置允许在正式业务设计冻结前独立录制（全项目唯一 1 条，无需事后补设计参数）：
`secret set`（可选）→ `autoskill record start <项目> --as-login` → `fill` 账号密码（文字验证码 `autoskill browser captcha auto @eN`，滑块加 `--headed`）→ `autoskill check url_contains /home`（或核对首页登录标识）→ `autoskill record stop --title "账号登录" --wait`；跨源登录态传递用 `["auth-transfer","<目标源>"]`。
