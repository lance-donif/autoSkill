---
name: test-cases
description: 无浏览器独立需求拆解、人话功能测试用例编写与 14 列工作簿校验。
user-invocable: true
---

# 功能用例设计

无浏览器独立写用例：先拆三级结构（功能→场景→用例），再写人话步骤与预期，最后导出校验 14 列工作簿。

`plan write` 传对象（仅无浏览器拆解；全站走 `inventory.scan→design.review(freeze:true)`）：`features[]` 含非空 `scenarios[]`，功能/场景 ID 全局唯一；`cases[]` 用 `scenario` 或 `covers` 关联同流程（建议≤8项，明细入 M 列），独立目标分开。`--expected-cases` 须为等于用例数的正整数。

按 `kind` 选 `type` 且每场景有用例：`input` 正常/无效（有 `rules` 测边界）；`enum` 对 `options` 逐项建“选项”填 `option`；`toggle` 开/关；`action` 成功/失败；`flow`/`api` 正常/异常；`display` 正常；`permission` 正常/无权限。

```json
{"features":[{"id":"F1","name":"改名","module":"资料","kind":"action","scenarios":[{"id":"S1","type":"成功","name":"有效"},{"id":"S2","type":"失败","name":"为空"}]}],
"cases":[{"id":"TC-001","scenario":"S1","title":"新名持久化","preconditions":"可编辑","steps":["1. 填新名点【保存】","2. 重开"],"expected":["2. 显示新名"]},
{"id":"TC-002","covers":["S2"],"title":"空名拦截","preconditions":"已有名称","steps":["1. 清空点【保存】"],"expected":["1. 提示输入名称"]}],
"out_of_scope":[]}
```

人话红线：禁套话模板、禁 CSS/XPath 选择器泄漏、每条须有具体可观察后态；禁未分组/TBD/裸指令/仅等待/只写“正常”。缺口留覆盖报告，范围外列 `{target,reason}`。详见[写作规范](references/writing-rules.md)、[工作簿规则](references/workbook-rules.md)，[来源](ADAPTATION.md)仅溯源读。
