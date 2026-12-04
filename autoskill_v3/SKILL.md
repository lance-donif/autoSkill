---
name: autoskill-v3
description: 装上即用的同构自动化测试技能：先出结构化 Spec 与 14 列 Excel，再用标准 Playwright 代码（UI+API 一体）边测边修并冷启验收，通过的用例沉淀到 verified/ 资产库，并交给本地/云端同构看板与定时巡检。
---

# autoSkill v3

## 核心原则
1. **标准 Playwright 代码即用例**：不写私有 JSON DSL。每条用例是一个 `test_<id>(ctx)` Python 函数，直接接收 `ctx`。
2. **UI 与 API 一体串联**：
   - `ctx.page`（浏览器）与 `ctx.api`（`APIRequestContext`）共享同一 `BrowserContext` 登录态与 Cookie。
   - 禁止在用例里写死域名或端口：统一用 `ctx.ui_url("/path")`、`ctx.api_url("/endpoint")`、`ctx.var("key")`、`ctx.secret("key")`。
   - 上下游传值用 `ctx.share("order_id", val)` 与 `ctx.get("order_id")`。
3. **预期保护**：运行失败时允许调整定位器或前置等待，**严禁修改业务断言预期迎合 Bug**；真实失败直接留存 `bugs/` 与数据库记录。
4. **一个数据目录 = 一个项目**：`autoskill.yaml` 描述项目与多环境；用例在 `cases/draft` 与 `cases/verified`；运行结果在 `.autoskill/state.db`；交付物在 `deliverables/`。

## CLI 命令

```bash
# 初始化项目（生成 autoskill.yaml 多环境配置与标准目录）
autoskill --project-dir ./my-proj init --name MyApp --url http://127.0.0.1:5173 --api-url http://127.0.0.1:8080/api

# 生成用例 Spec 与 14 列 Excel（开发前即可执行；type: crud 模块加 --strict 走深度门禁）
autoskill --project-dir ./my-proj spec --file spec.json --strict

# 轻量探页（自动提取可见控件与 XHR/Fetch 接口）
autoskill --project-dir ./my-proj explore --url /

# AST 静态检查与冷启回放（通过的 draft/ 用例自动晋级至 verified/）
autoskill --project-dir ./my-proj lint
autoskill --project-dir ./my-proj verify --env default --scope all --case 关键词

# 导出 Postman Collection v2.1 / 独立 Selenium 脚本
autoskill --project-dir ./my-proj export --format postman -o postman.json
autoskill --project-dir ./my-proj export --format selenium -o regression.py

# 接口压测（优先 Locust，自动回退并发 HTTP 池）与离线验证码识别
autoskill --project-dir ./my-proj load --url /api/health --users 10 --duration 10
autoskill captcha ./captcha.png

# 定时巡检（配置；到期由看板进程自己执行）与同构看板
autoskill --project-dir ./my-proj schedule add --env default --interval 60 --scope verified
autoskill --project-dir ./my-proj schedule list
autoskill --project-dir ./my-proj schedule remove <schedule_id>
autoskill --project-dir ./my-proj serve --port 8788

# 单 ZIP 双向同步（自动排除 .env.local 凭据）
autoskill --project-dir ./my-proj sync export -o bundle.zip
autoskill --project-dir ./my-proj sync import bundle.zip --overwrite
```

## 用例编写模板（`cases/draft/tc_001.py`）

```python
from autoskill_v3.core import case


@case("TC-001", "综合表单", "P0", "表单页面加载与输入", "页面标题包含 Web form")
def test_tc_001(ctx):
    ctx.page.goto(ctx.ui_url("/web-form.html"))
    ctx.page.locator("#my-text-id").fill(f"user_{ctx.rand}")
    # 如需调用接口：res = ctx.api.get(ctx.api_url("/health"))
    assert "Web form" in ctx.page.title()
```

不用装饰器时，必须在模块级补齐五个元数据（AST 门禁会检查）：

```python
def test_tc_001(ctx):
    ...

test_tc_001.case_id = "TC-001"
test_tc_001.module = "综合表单"
test_tc_001.priority = "P0"
test_tc_001.title = "表单页面加载与输入"
test_tc_001.expected = "页面标题包含 Web form"
```

门禁规则：禁止硬编码 `http://` / `https://`、禁止裸 `except:`、禁止 `assert True`、每个 `test_*` 必须以 `ctx` 为首参并带齐元数据。

## 每次运行的产物

`verify` 结束后写入 `deliverables/`：14 列 `功能测试用例.xlsx`、`测试报告-<时间戳>.md`、`Bug清单-<时间戳>.md`；失败或受阻用例同时在 `.autoskill/evidence/<run_id>/` 留下截图，并在状态库里登记 Bug。

## 在 DeepSeek Harness 里

插件会启动看板进程并注入宿主约定（三个工具：`autoskill_read` / `autoskill_task` / `autoskill_browser`）。工具与看板共用同一个数据目录和同一套 `/api/host/*` 契约；具体用法见插件注入的宿主约定。
