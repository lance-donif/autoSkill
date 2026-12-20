---
name: test-cases
description: 无浏览器需求拆解、人话用例与14列工作簿校验。
user-invocable: true
---

# 功能用例设计

先拆`features→scenarios→cases`，再写人话并校验14列工作簿。`plan write`仅无浏览器拆解（全站走`inventory.scan→design.review(freeze:true)`），ID唯一，`cases`用`scenario`/`covers`；`--expected-cases`须为正整数。

`kind→type`：`input`正常/无效（有`rules`测边界）；`enum`逐`options`填`option`；`toggle`开/关；`action`成功/失败；`flow`/`api`正常/异常；`display`正常；`permission`正常/无权限。

```json
{"features":[{"id":"F1","name":"改名","module":"资料","kind":"action","scenarios":[{"id":"S1","type":"成功","name":"有效"},{"id":"S2","type":"失败","name":"为空"}]}],
"cases":[{"id":"TC-001","scenario":"S1","title":"新名持久化","preconditions":"可编辑","steps":["1. 填新名点【保存】","2. 重开"],"expected":["2. 显示新名"]},
{"id":"TC-002","covers":["S2"],"title":"空名拦截","preconditions":"已有名称","steps":["1. 清空点【保存】"],"expected":["1. 提示输入名称"]}],
"out_of_scope":[]}
```

禁套话/选择器/TBD/裸指令；范围外列`{target,reason}`。详见[写作规范](references/writing-rules.md)、[工作簿规则](references/workbook-rules.md)、[来源](ADAPTATION.md)。
