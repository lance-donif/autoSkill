---
name: autoskill
description: 离线测试闭环：读记忆、三级建 14 列用例、浏览器与接口实测、冷启回放验真入库并出报告。
---

# autoSkill

固定 `--session` 单窗口，临时覆盖不改写保存的窗口偏好；密码与凭据全程明文录制回放（可选 `secret`），禁手写脚本绕过入库。
DSH 原生快通道（全程纯文本零图片调用，兼容无视觉模型，无需查跑本地脚本或命令行）：第 1 步直接调 `autoskill_browser({ args: ["open", "<登录或被测网址>"] })` 自动匹配/新建项目并打开页面，紧接 `["snapshot", "-i"]` 填账号密码（验证码调 `["captcha", "auto", "@eN"]` 本地识别）秒级完成登录；遇到 `snapshot` 中无 `@eN` 编号的自定义菜单、标签或文字（如 `StaticText "项目开发"`），直接调 `["click", "text=项目开发"]` 或取 `["discover"]` 返回的 `click_target` 一步真鼠标点击并录制（禁靠 `eval` 注入 `.click()` 或退回 CLI）；进入目标页探页后调 `autoskill_task(operation="plan.write", ...)` 建 14 列表，跳入配置/详情/发布等新子页时先 `["discover"]` 再调 `autoskill_task(operation="plan.append", ...)` 增量补齐用例，严格遵循「执行一条用例就保存一次」：每执行完 1 条用例并断言后立即调 `case.submit` 冷启保存到用例库，确认 `published_ids` 非空、用例库条数递增后再执行下一条（严禁连跑多条后补交，全量闭环后自动关窗）。

## 主工作流

1. DSH 原生首步直调 `autoskill_browser` 打开网址自动绑项目并登录（纯终端环境用 `autoskill context` 读记忆与靶向范围：`target_scope` 隔离千页系统无关模块与全局菜单，复用共享登录，严禁横向漫游非目标菜单）；对目标页及各层纵向子页先跑 `snapshot -c` 与 `discover`（获取自定义点击、无 `@eN` 菜单的 `click_target`、卡片 Hover 按钮、隐藏上传框及 `required_playbooks` 必测清单），按「入口 → 子页 → 功能 → 用例」覆盖正常、异常、状态变化，以及有明确规则的有效／无效等价类和边界（上传须拆格式/空或超限/移除多维用例）。创建后若进配置/发布页严禁退回列表，须用 `plan.append` 追加子页用例并走完保存、发布/启用、停用/下架全状态闭环；受阻平滑降级，未要求清理时严禁回删主流程测试数据。
2. `plan write` 传 `{features,cases,out_of_scope}`（支持 `covers:[...]` 实现 1 用例 = N 场景闭环覆盖且保持 Excel `C` 列原名、`M` 列留痕，可选 `--prd <文档>` 开启 Track-A 公式提取核对，无 PRD 时自动走 Track-B 页内自洽/分页防截断校验；唯一字段用 `{{timestamp}}` / `{{random}}`），按返回的 `dag_plan`、`report_track` 处理 `coverage_warnings` 后立即实测。
3. 已知定位用 `qa batch`；变体用 `autoskill case submit <项目> --file - --wait` 冷启入库；未知页走 `qa start/find/act/probe/verify/finish --wait`。
4. 失败后继续不依赖该失败的功能；核对未执行、需重验或证据缺口，有可继续的项目就返回实测。
5. `plan show --strict`、`plan sync`、`autoskill knowledge write`。`ready` 只表示报告文件就绪，不代表项目测试完成；不得用旧报告、局部通过或零用例报告代替全项目验收。

- `needs_login`：保持打开原 `--session`，不要 `record cancel` / 再 `record start`。

## 登录：

滑块用 `autoskill record start <项目> --headed`；恢复后保持原 `--host-session` 与 `--session`，先 `autoskill browser snapshot`、新页先 `autoskill browser tab list`（`browser_session` 不能拿它替换 `--session`）；手工登录只恢复当前浏览器。

## 接口候选

交付 `autoSkill交付/`，细则按需读 `references/`。
