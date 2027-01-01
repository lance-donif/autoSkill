---
name: autoskill
description: "Use autoSkill native CLI to execute high-quality web functional testing, record and replay reliable UI test cases, triage bugs, and export test reports, cases, and bug lists. Applies to end-to-end web functional verification and regression runs. Do NOT use for API testing, load testing, pure code review, or bypassing third-party CAPTCHAs."
---

# autoSkill

原生单文件 Web 自动化测试 CLI（Windows：`autoSkill/autoskill.exe`，Linux：`autoSkill/autoskill`，无 `.cmd`/`.ps1` 包装壳）。自动发现同级 `vendor/`、`frontend/` 与 `marrow_run`，共享 `AUTOSKILL_DATA_DIR`（默认 `<tmp>/autoskill-blood-data`）。

## Start here

本文件是极简发现入口，完整流程与命令参数由原生二进制内嵌输出，确保指令永不与当前版本失步。开始测试前先加载核心手册：

```sh
autoskill skills get core
autoskill skills get core --full
```

## Core loop

```sh
autoskill doctor
autoskill context
autoskill pw open "https://example.org/"
autoskill pw snapshot -i -c -u
autoskill pw diff snapshot
autoskill replay <项目ID> <用例ID> <运行ID>
autoskill case export <项目ID> <用例ID> playwright --out case.spec.mjs
autoskill report <项目ID>
```

- 探查优先 `pw snapshot -i -c -u`（或 `-s "<表单/弹窗>"`）、提交后用 `pw diff snapshot` 看变化、`pw get count "<css>"` 验唯一性，再用 `record step` 固化稳定定位器（禁把 `@eN` 写入步骤）；复杂用例须覆盖多步闭环（通常 `>= 6` 步：登录/关遮罩 → 填表提交 → `wait_url`/`wait_idle`/`reload` 持久化校验 → `screenshot` 置于末步断言前 → 末步断言）。
- 核对完整状态、编号或金额时，定位到单独的结果元素，用 `assert_text_exact` 精确比对（忽略首尾空白，保留币种等符号）。`assert_text` 只检查是否包含关键词，会把“未提交成功”也匹配为“提交成功”。
- 仅退出码 `0` 且 `status=passed` 算通过；定位器写错修正重录时直接复用原 `<用例ID>`（只换 `<录制ID>`/`<运行ID>`）或 `case delete` 清理废弃草稿；只把真实影响用户操作/报错/数据异常/越权记入 `Bug清单.md`（用户操作正常时的静态 HTML 细节不算 Bug）；最后执行 `autoskill report <项目ID>` 导出三件套。

## Specialized skills

按任务场景按需拉取专题手册（离线可用）：

```sh
autoskill skills list
autoskill skills get trie
autoskill skills get api
autoskill skills get design
autoskill skills get troubleshoot
```

- `trie`：G3-R2-10 纯无 Hook 前缀树巡航（`locator-lock`、`trie-plan`、`trie-autopilot`、`--seal` 与退出码 `2`、`42–45`）
- `api`：原生接口契约测试与只读 GET 压测（另见静态速查 [接口与压测](references/replay-and-assets.md)）
- `design`：主动用例设计（等价类、边界值、L4/L9 正交、两两覆盖）与知识库检索
- `troubleshoot`：`doctor` 退出码、数据库/录制异常排查与 `pw` 安全黑名单

## Hard rules

- **单一入口与真实判定**：只用 `autoskill` CLI，勿直调 `scripts/*.mjs`；禁止换工具或篡改断言凑绿灯。
- **凭据与验证码红线**：`pw fill` 用 `"$VAR"`，`record step` 必用单引号 `'${ENV:VAR}'`，禁明文入库/日志/截图/报告；`captcha <img>` 仅限自有靶场，第三方验证码即停。
- **ID 与参数规范**：ID 限 `[A-Za-z0-9._-]{1,64}`（禁 `.`/`..`）；网址及特殊参数加引号；并发浏览器设 `AUTOSKILL_PW_SESSION` 隔离。
