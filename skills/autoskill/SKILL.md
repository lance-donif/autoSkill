---
name: autoskill
description: "用 Blood CLI 执行网页操作、定位截图、UI 录制与回放、接口测试、回归、控件盘点、压测、失败排查和报告导出。单张网页截图也适用。"
---

所有测试操作只用 autoSkill Blood CLI。`autoskill` 指宿主指定的入口，独立使用本目录的 `autoskill` 或 `autoskill.cmd`。所有命令共用 `AUTOSKILL_DATA_DIR`。命令不支持或失败时按[排障](references/troubleshooting.md)处理，不切换工具。

新测试先执行 `autoskill project list`，按站点复用项目。仅缺少时执行 `autoskill project add 项目ID "名称" 基址`。新增用例用独立 ID，避免覆盖。

## 网页与截图

1. 立即执行 `autoskill record start 录制ID 项目ID 用例ID "测试目的"`、`autoskill record step 录制ID goto 网址`、`autoskill pw open 网址`。显示进度时复用仪表盘，独立运行在另一终端启动 `autoskill serve 8787 0`。
2. 用 `autoskill pw snapshot --raw` 确认页面。用 `autoskill pw click 当前引用` 操作。检查退出码和页面变化，成功后才用 `autoskill record step` 记录稳定定位。失败先排障，禁止继续追加后续步骤。见[录制](references/browser-recording.md)。
3. 截图先断言标题或图注，再用 `autoskill record step 录制ID screenshot css "唯一选择器"`。末步用 `assert_text` 或 `assert_visible`。见[截图示例](references/flow.md)。
4. 执行 `autoskill record stop 录制ID` 和 `autoskill pw close`，继续回放。

## 其他任务

接口测试用 `autoskill case add-api` 校验状态码和响应内容。已有用例用 `autoskill case show 项目ID 用例ID` 核对后直接回放。见[接口与压测](references/replay-and-assets.md)、[环境与凭据](references/environments-and-accounts.md)。仅查询、盘点、导出时执行[对应命令](references/commands.md)。

## 回放与交付

每次执行 `autoskill replay 项目ID 用例ID 新运行ID`。仅退出码为 0 且 `status` 为 `passed` 才算通过。失败查 `reason` 和 `autoskill kb search 项目ID failure`。截图从 `screenshots` 读取相对数据目录的路径，核对原图。失败保留证据，独立用例继续。

测试结束无论成败都执行 `autoskill report 项目ID 输出目录`。按 `files` 交付测试用例、简报、Bug 清单及所需原图。说明运行 ID、失败步骤和未验证项。
