# 浏览器操作和录制

- 用 `autoskill pw open <网址>` 打开浏览器，`pw snapshot` 获取当前页面，`pw click <定位>` 操作，`pw eval <表达式>` 核对 DOM，`pw close` 释放会话。并行探索时给每组命令设置独立的 `AUTOSKILL_PW_SESSION`。
- `record start <录制> <项目> <用例> "<标题>" [会话名]` 创建录制。每次 `record step <录制> <动作> ...` 追加一步，或按[示例](flow.md)用 `record steps` 批量保存。可选 `label` 会出现在前端和报告中，只写公开的操作说明。
- 首步用 `goto <HTTP或HTTPS网址>`。常用动作有 `click <by> <目标>`、`fill|select <by> <目标> <值>`、`reload`、`press <键>`。用 `dialog accept|dismiss` 处理原生对话框，`dismiss_modal` 只用于关闭已确认的提示。
- 优先选稳定的 `testid`、`label`、`role` 或 `css`，还支持 `placeholder`、`text`、`xpath`、`ref`。快照中的临时引用在页面变化后可能失效。多层同源框架的普通定位可用 `#outer >> #inner >> button`。
- 截图用 `screenshot css <唯一选择器>`。选择图文所在的单个元素，截图不接受路径、跨框架定位或额外参数。先用文字断言确认上下文，再截图。末步必须是 `assert_text <by> <目标> <预期文字>` 或 `assert_visible <by> <目标>`。
- `record undo <录制>` 撤销最后一条记录，网页状态保持原样。`record cancel <录制>` 放弃录制。`record stop <录制>` 登记用例，之后修改需新建录制。
- 做覆盖率盘点时用 `inventory scan <项目> <页面ID> <网址>` 采集控件，用 `inventory list <项目>` 核对。
