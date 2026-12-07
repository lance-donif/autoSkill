# 排障速查

- **沙箱/`browser_session_lost`/`about:blank`**：启 `autoskill dashboard` + `AUTOSKILL_BRIDGE=on`，或用 `browser batch`/`case submit`；本机 `doctor --launch`。
- **`needs_login`/401**：留原会话或录 `--as-login`；`secret set` 设凭据，`login --force` 查因。
- **`@eN` 失效/超时/证书**：重跑 `snapshot`/`wait`；`project update --page-load 180` / `--insecure-tls on`；PS 给 `'@e5'` 加单引号。
- **断言败**：`{{RAND}}`；真 Bug 判败。
