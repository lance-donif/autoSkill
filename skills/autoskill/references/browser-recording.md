# 录制步骤

每行前加 `autoskill record step 录制ID`。定位方式优先用 `testid`、`css`，也支持 `label`、`placeholder`、`text`、`role`、`xpath`。快照引用只用于当前页面探索，页面变化后重新获取。快照可能简写链接，用 `autoskill pw eval` 核实实际属性，勿从显示文本推测选择器。

```text
goto 网址
click 方式 目标
fill 方式 目标 值
select 方式 目标 值
press 按键
reload
dialog accept
dialog dismiss
dismiss_modal
assert_text 方式 目标 预期文字
assert_visible 方式 目标
screenshot css 选择器
```

首步用完整 HTTP 或 HTTPS 地址。首选能区分成功和失败的文字断言，避免只验证页面容器。原生弹窗用 `dialog`，提示层用 `dismiss_modal`。同源嵌套框架可按层定位，例如 `#outer >> #inner >> button`。截图限单一可见元素，不传文件名或框架链。

已确认的多步用 `autoskill record steps 录制ID 文件绝对路径` 追加。文件为 UTF-8 JSON 数组，空字段填空串。`label` 用于前端和报告，只写公开业务动作。

```json
[
  {"action":"click","by":"testid","target":"save","value":"","label":"保存设置"},
  {"action":"assert_text","by":"css","target":"[role=status]","value":"保存成功","label":"核对保存结果"}
]
```
