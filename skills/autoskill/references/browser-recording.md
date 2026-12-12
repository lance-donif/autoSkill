# UI 录制与自动化

- **动作**：`snapshot -i`/`-c -s "#main" -d 4`/`--delta`；已知定位加 `--no-snapshot`。动态值 `{{RAND}}`，密码与凭据直接明文（兼容 `secret:名`）。`dialog accept|dismiss` 点击前声明；支持 `upload`、`tab`、`frame|shadow` 及 `back/forward/drag/scroll/focus` 透传（截图禁 `body/html`）。
- **定位**：`@eN|testid=|label=|placeholder=|role=|text=|css=|xpath=`；断言 `visible|hidden|enabled|disabled|count|min_count|text|contains|not_contains|value|checked|attribute|url|url_contains|title`。
- **`qa batch`**：`[{"action":"fill","target":"testid=t","value":"1"},{"action":"click","target":"testid=b"},{"check":"contains","target":"h1","expected":"成"}]`
- **`case submit --wait`**：`[{"plan":"TC-002","title":"拒","start_url":"/p","actions":[{"action":"fill","target":"testid=t","value":"1"}],"assertions":[{"assertion":"contains","target":"testid=e","expected":"错"}]}]`

## 录制可复用的自动登录

`secret set` → `record start <项目> --as-login` → `fill` `secret:U/P`（文字码 `browser captcha @图 @框`，滑块 `--headed`）→ `check url_contains` → `record stop --title "登录" --design '{"module":"登录","preconditions":"未登录且账号有效","steps":["输入有效凭据并登录"],"expected":"进入授权首页"}' --wait`；跨源 `["auth-transfer","<B>"]`。
