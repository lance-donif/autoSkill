---
name: test-cases
description: 生成、迁移与校验 14 列功能测试用例及覆盖率附表，支持四级分层、三级场景拆解与结果保护。
user-invocable: false
---

# 测试用例规范

工作簿由 autoSkill 内核报告渲染器离线生成与校验，含 14 列主表及 `覆盖率矩阵`、`未覆盖缺口`、`执行证据` 附表（见 [workbook-rules.md](references/workbook-rules.md)、[ADAPTATION.md](ADAPTATION.md)）。

## 层级与字段

- **编号**：四级分组（域→模块→子模块→功能项）+明细。`A` 为 `FT-<拼音>-<至少三位序号>`（`001` 起唯一，兼容 `TC-*` 追踪）；`B` 用 `-` 拼分组路径（去章节号，不加目标）；`C` 等于末级原名。
- **D–G 与保护**：`D` 以“验证……”写目标；`E` 列必要前置；`F` 用 `1. ` 换行，按钮 `【原文】`（禁被动等待）；`G` 对应步骤号写可观察判据（可跳号，禁只写“正常”）。缺口标 `【待确认：…】` 入 `M`；迁移按标识保留结果、颜色与截图。

## 三级拆分与多对多覆盖（`plan write`：`features → scenarios → cases`，支持 `covers`）

- `input`→`正常,无效,边界(有rules)` | `enum`→每项 `options` 各 1 条 `选项` | `toggle`→`开启,关闭` | `action`→`成功,失败` | `flow`→`正常,异常` | `display`→`正常` | `api`→`正常,异常` | `permission`→`正常,无权限`（无入口或范围外项入 `out_of_scope`，阻塞传 `--expected-cases 0`）。
- 端到端闭环用例可用 `covers:["F1-S1","F2-S1"]`（最多 8 项）一次覆盖多场景，保持 `C` 列等于末级原名，多场景明细在 `M` 列备注留痕。

```json
{"features":[{"id":"F1","module":"域-模块","name":"项","kind":"action","scenarios":[{"id":"F1-S1","name":"正常","type":"正常"},{"id":"F1-S2","name":"异常","type":"异常"}]}],"cases":[{"id":"FT-MOD-001","module":"域-模块","title":"验证…","preconditions":"已登录","covers":["F1-S1"],"steps":["1. …"],"expected":["1. …"]}],"out_of_scope":[]}
```

## 校验

`node <本目录>/scripts/validate-test-cases.mjs <表.xlsx> --expected-items <项> --expected-cases <例>`
