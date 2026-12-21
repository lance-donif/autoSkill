---
name: test-cases
description: 无浏览器需求拆解、人话用例与14列工作簿校验。
user-invocable: true
---

# 功能用例设计

先拆`features→scenarios→cases`，再写人话并校验14列工作簿（全站走`inventory.scan→design.review(freeze:true)`），ID唯一，`cases`用`scenario`/`covers`；`--expected-cases`须为正整数。
纯视图/Tab `enum`可用1条多步用例`"covers":["S1","S2",...]`依次核验各选项（免拆1步凑数）；写生命周期（`新增`/`编辑`/`取消或确认删除`）须分立独立用例（禁混塞单条），多步用例对关键中间与持久化步分条写编号`expected`。
步骤数按真实原子操作自然展开（1步1动作/控件组）：简单负例/筛选可自然2步，多字段/跨Tab复杂表单按真实控件自然写5–15+步，禁硬凑“进入页面”，亦禁把多字段填报与提交压成3步。
写型功能点（增/改/删/回复/发布）禁降格为`enum`，正向`成功`用例禁仅靠切Tab或点取消充数；遇后台图片控件先探素材库/图片空间复选，可逆开关（显示/隐藏/推荐）测切换+刷新持久化并恢复原态。

`kind→type`：`input`正常/无效（有`rules`测边界）；`enum`逐`options`填`option`；`toggle`开/关；`action`成功/失败；`flow`/`api`正常/异常；`display`正常；`permission`正常/无权限。

```json
{"features":[{"id":"F1","name":"改名","module":"资料","kind":"action","scenarios":[{"id":"S1","type":"成功","name":"有效"},{"id":"S2","type":"失败","name":"为空"}]}],
"cases":[{"id":"TC-001","scenario":"S1","title":"新名持久化","preconditions":"可编辑","steps":["1. 打开资料编辑表单","2. 在名称框输入新名","3. 点击【保存】提交","4. 重开页面核对"],"expected":["1. 弹出资料编辑表单","3. 提示保存成功","4. 重开后显示新名"]},
{"id":"TC-002","covers":["S2"],"title":"空名拦截","preconditions":"已有名称","steps":["1. 打开资料编辑表单","2. 清空名称点【保存】"],"expected":["1. 表单可编辑","2. 提示输入名称且未保存"]}],
"out_of_scope":[]}
```

禁套话/选择器/TBD/裸指令；范围外列`{target,reason}`。详见[写作规范](references/writing-rules.md)、[工作簿规则](references/workbook-rules.md)、[来源](ADAPTATION.md)。
