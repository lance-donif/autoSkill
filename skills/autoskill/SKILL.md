---
name: autoskill
description: 离线测试闭环：读记忆、三级建 14 列用例、浏览器与接口实测、冷启回放验真入库并出报告。
---

# autoSkill

固定 `--session` 单窗口，临时覆盖不改写保存的窗口偏好；密码与凭据全程明文录制回放（可选 `secret`），禁手写脚本绕过入库。
DSH 原生 `autoskill_browser` 每步返回实时状态（未建 Excel 表超步数或未入库堆叠均会物理硬拦截），建表直接调 `autoskill_task(operation="plan.write", ...)`，验真入库调 `autoskill_task(operation="case.submit", ...)`（全量闭环后自动关闭浏览器）。

## 主工作流

1. `autoskill context` 读记忆与用例（返回 `dag_plan` 与 `report_track`）；探页先用 `snapshot -c` 与 `browser discover`（自动扫自定义点击、卡片/行 Hover 悬停按钮、更多菜单、文件上传、弹窗与 iframe），再按「入口 → 子页 → 功能 → 用例」覆盖正常、异常、状态变化，以及有明确规则的有效／无效等价类和边界。通用业务对象须跑完**全生命周期闭环**（向上游按需造数、次级分类默认复用；创建提交后若进入配置/编排/详情页，严禁直接退回列表，必须继续走完保存、发布/上架、启用/停用等全部已定义状态）；无权限/无入口/无支付时平滑降级为当前可测范围，默认不清理测试数据。
2. `plan write` 传 `{features,cases,out_of_scope}`（支持 `covers:[...]` 实现 1 用例 = N 场景闭环覆盖且保持 Excel `C` 列原名、`M` 列留痕，可选 `--prd <文档>` 开启 Track-A 公式提取核对，无 PRD 时自动走 Track-B 页内自洽/分页防截断校验；唯一字段用 `{{timestamp}}` / `{{random}}`），按返回的 `dag_plan`、`report_track` 处理 `coverage_warnings` 后立即实测。
3. 已知定位用 `qa batch`；变体用 `autoskill case submit <项目> --file - --wait` 冷启入库；未知页走 `qa start/find/act/probe/verify/finish --wait`。
4. 失败后继续不依赖该失败的功能；核对未执行、需重验或证据缺口，有可继续的项目就返回实测。
5. `plan show --strict`、`plan sync`、`autoskill knowledge write`。`ready` 只表示报告文件就绪，不代表项目测试完成；不得用旧报告、局部通过或零用例报告代替全项目验收。

- `needs_login`：保持打开原 `--session`，不要 `record cancel` / 再 `record start`。

## 登录：

滑块用 `autoskill record start <项目> --headed`；恢复后保持原 `--host-session` 与 `--session`，先 `autoskill browser snapshot`、新页先 `autoskill browser tab list`（`browser_session` 不能拿它替换 `--session`）；手工登录只恢复当前浏览器。

## 接口候选

交付 `autoSkill交付/`，细则按需读 `references/`。
