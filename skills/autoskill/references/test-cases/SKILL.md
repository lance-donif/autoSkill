---
name: test-cases
description: 将功能需求拆成可冻结的三级设计，校验 14 列工作簿和覆盖证据。
user-invocable: false
---

# 功能用例设计

CLI `plan write` 传对象。各 `features[]` 含非空 `scenarios[]`，功能和场景 ID 各自全局唯一。`cases[]` 用 `scenario` 引用场景，或用 `covers` 数组关联同一流程（建议最多 8 项，明细入 M 列）。独立目标分开。`--expected-cases` 须为与用例数相等的正整数。

按 `kind` 选场景 `type`，每个场景都要有用例。

- `input` 正常、无效，有 `rules` 再测边界。`enum` 对 `options` 逐项建“选项”，填 `option`。
- `toggle` 开启、关闭。`action` 成功、失败。`flow` 和 `api` 正常、异常。`display` 正常。`permission` 正常、无权限。

```json
{
  "features":[{"id":"F1","name":"保存名称","module":"资料","kind":"action","scenarios":[
    {"id":"S1","type":"成功","name":"名称有效"},
    {"id":"S2","type":"失败","name":"名称为空"}]}],
  "cases":[
    {"id":"TC-001","scenario":"S1","title":"验证新名称持久化","preconditions":"可编辑资料",
     "steps":["1. 填新名称并点击【保存】","2. 重开资料"],"expected":["2. 显示新名称"]},
    {"id":"TC-002","covers":["S2"],"title":"验证空名称拦截","preconditions":"已有名称",
     "steps":["1. 清空名称并点击【保存】"],"expected":["1. 提示请输入名称"]}],
  "out_of_scope":[]
}
```

用业务语言写步骤和可观察预期。禁未分组、TBD、裸自动化指令、仅等待或只写“正常”。缺口留在覆盖报告，范围外列 `{target,reason}`。交付前核对[工作簿规则](references/workbook-rules.md)，[来源](ADAPTATION.md)仅溯源时读。
