---
name: autoskill-v3
description: 装上即用的同构自动化测试技能：先出结构化 Spec 与 14 列 Excel，再通过 Playwright 原生代码（UI+API 一体）边测边修并冷启验收，通过用例沉淀至 verified/ 资产库并同步到本地/云端巡检平台。
---

# autoSkill v3

## 核心原则
1. **标准 Playwright 代码即用例**：不写私有 JSON DSL。每条用例是一个 `test_<id>(ctx)` Python 函数，直接接收 `ctx`。
2. **UI 与 API 一体串联**：
   - `ctx.page`（浏览器）与 `ctx.api`（`APIRequestContext`）共享同一 `BrowserContext` 登录态与 Cookie。
   - 禁止在用例里写死域名或端口：统一用 `ctx.ui_url("/path")`、`ctx.api_url("/endpoint")`、`ctx.var("key")`、`ctx.secret("key")`。
   - 上下游传值用 `ctx.share("order_id", val)` 与 `ctx.get("order_id")`。
3. **预期保护**：运行失败时允许调整定位器或前置等待，**严禁修改业务断言预期迎合 Bug**；真实失败直接留存 `bugs/` 与数据库记录。

## 5 条标准命令

1. **初始化项目**（支持多环境配置 `autoskill.yaml`）：
   ```bash
   autoskill init --name <项目名> --url <UI基址> [--api-url <API前缀>] [--insecure-tls]
   ```
2. **生成用例 Spec 与 14 列 Excel**（开发前即可执行；`type: crud` 模块自动门禁检查增删改查+校验+重复+权限）：
   ```bash
   autoskill spec --file <spec.json> [--strict]
   ```
3. **轻量探页与接口发现**（返回可见控件与 XHR/Fetch 列表）：
   ```bash
   autoskill explore [--url <页面路径>] [--env <环境名>]
   ```
4. **冷启执行与资产晋级**（执行 `cases/draft/*.py` 与 `cases/verified/*.py`，通过的草稿自动晋级为 `verified/` 资产，更新预聚合数据库与 `deliverables/`）：
   ```bash
   autoskill verify [--env <环境名>] [--scope all|draft|verified] [--case <关键词>]
   ```
5. **本地/云端同构看板与双向同步**：
   ```bash
   autoskill serve --port 8788
   autoskill sync export -o bundle.zip
   autoskill sync import bundle.zip
   ```

## 用例编写模板（`cases/draft/tc_001.py`）
```python
def test_tc_001(ctx):
    ctx.page.goto(ctx.ui_url("/web-form.html"))
    ctx.page.locator("#my-text-id").fill(f"user_{ctx.rand}")
    # 如需调用接口：res = ctx.api.get(ctx.api_url("/health"))
    assert "Web form" in ctx.page.title()

test_tc_001.case_id = "TC-001"
test_tc_001.module = "综合表单"
test_tc_001.priority = "P0"
test_tc_001.title = "表单页面加载与输入"
test_tc_001.expected = "页面标题包含 Web form"
```
