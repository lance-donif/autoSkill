---
name: autoskill
description: "用 autoSkill Blood CLI 打开网页、定位内容、截图、编写和回放 UI 或 API 测试用例，并在仪表盘查看进度和导出测试报告。"
metadata:
  author: lance-donif
  tags: [testing, qa, blood, regression]
---

# autoSkill

下文的 `autoskill` 代表宿主给出的本机入口，或本目录下的 `autoskill`（Windows 用 `autoskill.cmd`）。下列子命令都通过该入口执行。CLI 和仪表盘须共用同一个 `AUTOSKILL_DATA_DIR`。浏览器操作统一用 `autoskill pw`。

## 网页任务，包括单张截图

1. 拿到网址就执行 `project list`，复用匹配的项目，缺少时执行 `project add <项目> "<名称>" <站点地址>`。立即用新录制 ID 执行 `record start <录制> <项目> <用例> "<业务目的>"`，再执行 `record step <录制> goto <网址>` 和 `pw open <网址>`。首屏操作无需等待全站盘点或通读参考文档。
2. 需要前端时，复用宿主的仪表盘。独立运行时在另一终端执行 `serve 8787 0`，打开 `http://127.0.0.1:8787/#/dashboard`。服务在前台常驻，将它与录制分开执行。总览自动显示录制和回放进度。
3. 用 `pw snapshot`、`pw click <定位>`、`pw eval <表达式>` 核实目标。每确认一个操作就用 `record step` 追加，或用 `record steps <录制> <文件.json>` 批量追加带中文 `label` 的步骤。`pw` 操作当前浏览器，`record` 保存可回放步骤，两者分别执行。
4. 截图前断言标题或图注，执行 `record step <录制> screenshot css "<唯一选择器>"`，最后用 `assert_text` 或 `assert_visible` 验证目标。执行 `record stop <录制>`、`pw close`、`replay <项目> <用例> <新运行ID>`。核对真实结果和原图，截图位于数据目录的 `screenshots/<运行ID>/step-<从1开始的步号>.png`。
5. 每次任务都执行 `report <项目> <输出目录>`，交付 `测试用例.xlsx`、`测试简报.md`、`Bug清单.md` 及所需截图。标明运行 ID、通过或失败的断言、未覆盖范围。失败时用 `kb search <项目> failure` 排查，修正后换新 ID 回放，保留失败记录。

## 用例设计

- 以用户指定的页面、操作和预期结果确定范围。全站回归用 `inventory scan` 逐页盘点，按风险覆盖正常路径、异常输入、边界值和关键状态变化。
- 接口用 `case add-api <项目> <用例> "<标题>" <方法> <地址> <预期状态码> "<响应关键字>"`，验证业务内容后同样回放和导出。仅在任务涉及接口时新增接口用例。
- 标题和步骤描述用业务语言。定位串只写入定位字段。凭据通过 `${ENV:NAME}` 在回放时注入，截图和报告避开敏感内容。

按需查阅 [示例](references/flow.md)、[命令](references/commands.md)、[定位与录制](references/browser-recording.md)、[回放](references/replay-and-assets.md)、[环境与账号](references/environments-and-accounts.md)、[排障](references/troubleshooting.md)。
