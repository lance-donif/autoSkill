---
name: autoskill
description: "Use autoSkill CLI to execute high-quality web functional testing, record and replay reliable UI test cases, triage bugs, and export test reports, cases, and bug lists. Applies to end-to-end web functional verification and regression runs. Do NOT use for API testing, load testing, pure code review, or bypassing third-party CAPTCHAs."
---

# autoSkill

使用 autoSkill CLI（下文简写为 `autoskill`）完成高质量网页功能测试、用例录制与回放，并输出测试用例、测试报告与 Bug 清单。若上方已给出「本机 CLI 入口」，直接调用该路径；独立运行时按平台选用：

- Linux / macOS：`skills/autoskill/autoskill`
- Windows CMD（宿主默认）：`skills/autoskill/autoskill.cmd`
- Windows PowerShell：`skills/autoskill/autoskill.ps1`

所有命令共用 `AUTOSKILL_DATA_DIR`（未设置时默认 `<tmp>/autoskill-blood-data`）；`scripts/captcha-marrow.mjs` 与 `scripts/export-report.mjs` 由 CLI 内部调用，勿手动直调。

ID 规则：1 到 64 位英文字母、数字、点、下划线或连字符，不能是单独的点或双点。网址及含空格、括号、属性等号或特殊字符的参数必须用引号包住。

## 1. 初始化、环境与凭据

1. 按站点复用项目：先执行 `autoskill project list`，缺失时再执行 `autoskill project add <项目ID> "<名称>" <基址>`。
2. 明确覆盖范围：除主流程外，补充关键异常、边界值与状态变化；全站回归按范围逐页盘点控件，单页验证直接录制。
3. 复测已有用例先用 `autoskill case show <项目ID> <用例ID>` 核对步骤与预期；新增用例使用独立 ID，避免覆盖。
4. 需要实时进度时复用已有仪表盘；独立运行在另一终端启动 `autoskill serve 8787 0`（端口冲突用 `autoskill serve 0 0`）。
5. 环境与账号：执行 `autoskill context <项目ID>` 只读查看；回放沿用用例保存的地址。
6. 凭据占位：在 `fill` / `select` 步骤值中保留字面量 `${ENV:NAME}`；变量缺失会展开为空串，缺凭据时暂停依赖步骤并说明未验证范围。严禁将敏感值写入命令明文、截图、日志、知识库或报告。
7. 会话隔离：并发或多组浏览器操作分别设置 `AUTOSKILL_PW_SESSION`，同一组流程内保持不变。
8. 验证码红线：`autoskill captcha <图片路径.png>` 仅用于自有测试靶场样本；遇到第三方验证码或需人工授权时立即暂停该步骤并记录未验证范围，绝不绕过。

## 2. 探索、录制规则与定位策略

1. 先用 `autoskill pw` 实操并核对退出码与业务状态变化，**确认成功后**才用 `autoskill record step` 固化为可回放步骤。
2. 定位优先级：`testid` > 唯一 `css` > `label` / `placeholder` / `text` / `role` / `xpath`。
3. 快照引用只用于当前页面的 `pw` 探索，页面变化后重新执行 `autoskill pw snapshot --raw`；固化录制禁止写入快照引用。快照可能简写链接，用 `autoskill pw eval` 核实真实属性，不要从显示文本猜测选择器。
4. 断言须能区分业务成败（避免只验容器存在）；首步必须为完整 HTTP/HTTPS 的 `goto`，末步必须为 `assert_text` 或 `assert_visible`。
5. 原生弹窗用 `dialog accept` / `dialog dismiss`，页面遮罩提示层用 `dismiss_modal`；同源嵌套框架按层定位（如 `#outer >> #inner >> button`）；可选证据截图限单一可见元素，不传文件名或框架链。

### 录制步骤语法

```sh
autoskill record step <录制ID> goto "https://example.org/"
autoskill record step <录制ID> click <方式> "<目标>"
autoskill record step <录制ID> fill <方式> "<目标>" "<值>"
autoskill record step <录制ID> select <方式> "<目标>" "<值>"
autoskill record step <录制ID> press Enter
autoskill record step <录制ID> reload
autoskill record step <录制ID> dialog accept
autoskill record step <录制ID> dialog dismiss
autoskill record step <录制ID> dismiss_modal
autoskill record step <录制ID> assert_text <方式> "<目标>" "<预期文字>"
autoskill record step <录制ID> assert_visible <方式> "<目标>"
autoskill record step <录制ID> screenshot css "<唯一选择器>"
```

### 批量追加步骤（JSON）

已实操确认的多步可用 `autoskill record steps <录制ID> <文件绝对路径>` 一次追加。文件为 UTF-8 JSON 数组，空字段填空串；`label` 用于仪表盘和报告，只写公开业务动作，不写敏感值。

```json
[
  {"action":"click","by":"testid","target":"save","value":"","label":"保存设置"},
  {"action":"assert_text","by":"css","target":"[role=status]","value":"保存成功","label":"核对保存结果"}
]
```

## 3. 完整示例流程

按实际页面替换网址、选择器与预期文字；项目已存在时跳过 `project add`。`pw click` 可传当前快照引用或已核实的 `css` 选择器，确认跳转成功后再用 `record step` 记录稳定定位。重录换录制 ID，重跑换运行 ID。

```sh
autoskill project list
autoskill project add docs "知识库" https://docs.example.org
autoskill record start rec1 docs diagram "核对在线检索流程"
autoskill record step rec1 goto https://docs.example.org/
autoskill pw open https://docs.example.org/
autoskill pw snapshot --raw
autoskill pw eval 'Array.from(document.links).filter(a => a.textContent.trim() === "知识检索").map(a => a.getAttribute("href"))'
autoskill pw click 'a[href="/guide"]'
autoskill record step rec1 click css 'a[href="/guide"]'
autoskill pw snapshot --raw
autoskill pw eval 'document.querySelectorAll("figure#online").length'
autoskill record step rec1 assert_text css "figure#online figcaption" "在线检索流程"
autoskill record step rec1 screenshot css "figure#online"
autoskill record step rec1 assert_visible css "figure#online svg"
autoskill record stop rec1
autoskill pw close
autoskill replay docs diagram run1
autoskill report docs
```

## 4. 回放、归因与报告交付

1. 每条固化用例必须独立执行 `autoskill replay <项目ID> <用例ID> <新运行ID>`。
2. 仅退出码为 `0` 且 `status` 为 `passed` 才算通过；重跑必须换新运行 ID，不覆盖历史结果。
3. 若含截图，从 `screenshots` 读取相对数据目录的 PNG 路径并核对原图完整性。
4. 失败时查看 `error` / `reason` 并执行 `autoskill kb search <项目ID> failure`，严格区分**产品 Bug**、**环境故障**与**定位问题**；保留原预期与失败证据，**绝不篡改断言凑绿灯**。定位或环境问题修复后用新运行 ID 重跑，产品 Bug 如实保留失败。
5. 无论成败都执行 `autoskill report <项目ID> [输出目录] [meta.json]`；核对 `files` 产物中的测试用例、测试简报与 Bug 清单，并说明运行 ID、失败步骤与未验证项。

## 5. 命令速查

```sh
autoskill version
autoskill help
autoskill doctor [数据目录]
autoskill serve [端口] [最大请求数] [数据目录]
autoskill ui [端口] [最大请求数] [数据目录]
autoskill project list
autoskill project add <项目ID> "<名称>" <基址>
autoskill context <项目ID> [数据目录]
autoskill case list [项目ID]
autoskill case show <项目ID> <用例ID>
autoskill record start <录制ID> <项目ID> <用例ID> "<测试目的>"
autoskill record step <录制ID> <动作> [参数...]
autoskill record steps <录制ID> <JSON文件绝对路径>
autoskill record undo <录制ID>
autoskill record cancel <录制ID>
autoskill record stop <录制ID>
autoskill record finish <录制ID>
autoskill record status <项目ID>
autoskill record help
autoskill replay <项目ID> <用例ID> <新运行ID>
autoskill pw open <完整网址>
autoskill pw snapshot --raw
autoskill pw click <当前引用或css选择器>
autoskill pw eval '<JS表达式>'
autoskill pw close
autoskill captcha <图片路径.png>
autoskill inventory scan <项目ID> <页面ID> <完整网址>
autoskill inventory list <项目ID>
autoskill kb list [项目ID]
autoskill kb search <项目ID> <关键词>
autoskill kb scrub "<待脱敏文本>"
autoskill kb upsert <项目ID> <分类> "<标题>" "<脱敏内容>"
autoskill report <项目ID> [输出目录] [meta.json]
```

高危删除（仅在明确要求删除并核对范围后执行；删除项目会同时删除关联用例与运行记录）：

```sh
autoskill kb delete <条目ID>
autoskill case delete <项目ID> <用例ID>
autoskill project delete <项目ID>
```

## 6. 异常处理与排障

按返回的 `error` / `reason` 排查；只重试可安全重复的步骤，提交结果不明时先检查业务状态。

- **入口不可用**：核对上方注入的本机 CLI 入口或本目录 `autoskill` / `autoskill.cmd` / `autoskill.ps1`。
- **`doctor` 退出码**：`3` 未找到浏览器（检查 `AUTOSKILL_BROWSER_PATH`）；`4` 数据目录不可写（检查 `AUTOSKILL_DATA_DIR` 权限）；`5` 未找到 `@playwright/cli`（检查 `AUTOSKILL_PW_BIN` 或依赖）。
- **端口 / 仪表盘无进度**：核对 `AUTOSKILL_DATA_DIR` 与项目筛选；端口冲突改用 `autoskill serve 0 0` 并按返回地址访问。
- **数据库异常（`db_read_failed` / `db_write_failed` / `workspace_changed`）**：检查目录权限与并发写入，先重新查询状态再决定是否重试，严禁清库。
- **录制错误**：`recording_id_exists` 同任务续录或换新录制 ID；`invalid_step_in_batch` 按从零开始的 `index` 修正 JSON 整批重交；单步录错用 `autoskill record undo <录制ID>`（网页状态不回退）；无法继续时 `autoskill record cancel <录制ID>` 并 `autoskill pw close`；`denied_playwright_command` / `denied_playwright_flag` 核对允许参数不绕过。
- **回放与定位失败**：`duplicate_run_id` 换新运行 ID；`no_finalized_recording` 补全首步 `goto` 与末步断言并结束录制（已结束录制需修改时用原用例 ID 新建录制）；超时或定位失败重新 `autoskill pw snapshot --raw` 核对弹窗、框架与目标数量；断言失败先查 `autoskill kb search <项目ID> failure`。
- **报告导出失败**：检查项目 ID、输出目录及写权限，只重试导出；不可据历史通过记录宣称本次失败用例已通过。

```sh
autoskill doctor
autoskill serve 0 0
autoskill record status <项目ID>
autoskill record undo <录制ID>
autoskill record cancel <录制ID>
autoskill pw close
autoskill pw snapshot --raw
autoskill kb search <项目ID> failure
autoskill report <项目ID> [输出目录] [meta.json]
```

## 质量红线

- 只使用 `autoskill` CLI 完成网页功能测试，失败或不支持时按第 6 节排障，不换工具。
- 绝不篡改断言凑绿灯；保留失败证据、原预期与未验证项。
- 凭据一律用 `${ENV:NAME}` 占位；第三方验证码与需人工授权步骤立即暂停并如实说明。
