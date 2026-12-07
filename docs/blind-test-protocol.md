# 星选商城盲测方案与完整提示词（R1–R6）

本文档归档针对内置电商靶场 [星选商城（shop-demo）](../skills/autoskill/examples/shop-demo/README.md) 的**零上下文盲测方法、隔离约束、工具链审计流程、全部 5 条提示词（含未执行轮次 R4–R6）与 Bug 开关递减矩阵**，供后续复测或继续补跑未完成轮次时直接使用。

---

## 1. 被测靶场与 10 个 Bug 开关

启动靶场：

```sh
node skills/autoskill/examples/shop-demo/server.mjs --port 8792 --bugs all --admin-key <ADMIN_KEY>
```

测试账号：`mock_buyer` / `MockBuyerPass!001`、`mock_vip` / `MockVipPass!001`（前端 HTML/JS 不暴露任何账号、密码、验证码文本或开关字段；控制接口 `/__test_control/bugs` 与 `/__test_control/reset` 校验 `X-Shop-Admin-Key`，无密钥返回 `403`）。

| 模块 | Bug 开关 | 缺陷行为 | 正常行为 |
| --- | --- | --- | --- |
| 登录认证 | `login_wrong_captcha_passes` | 忽略错误/空验证码直接放行 | 校验图形验证码（错误/过期返回 422） |
| 登录认证 | `login_empty_password_500` | 空密码返回 `500 INTERNAL_ERROR` | 返回 `422 VALIDATION`（提示「请输入密码」） |
| 商品浏览 | `product_search_ignored` | `GET /api/products?q=` 忽略关键词返回全量 6 件 | 按商品名/描述大小写不敏感匹配 |
| 商品浏览 | `product_price_sort_broken` | `price_asc` 与 `price_desc` 排序方向反转 | `price_asc` 升序、`price_desc` 降序 |
| 购物车 | `cart_total_wrong` | `total_amount` / `selected_amount` 仅累加单价 | 按 `单价 × 数量` 累计 |
| 购物车 | `cart_exceed_stock` | 加购与修改数量跳过库存上限检查 | 超过 `product.stock` 返回 `422 EXCEED_STOCK` |
| 结算下单 | `checkout_coupon_not_applied` | 预览减 20，创建订单实付未减 20 | 商品小计 ≥ 100 时实付立减 20 |
| 结算下单 | `checkout_no_stock_deduct` | 下单成功后不扣减 `product.stock` | 按下单数量真实扣减库存 |
| 订单流转 | `order_cancel_no_restock` | 待支付订单取消后不回滚库存 | 取消与退款均回滚加回库存 |
| 订单流转 | `order_shipped_can_cancel` | 已发货订单可被取消 | 仅待支付可取消，已发货取消返回 `409` |

---

## 2. 盲测方法与审计机制

1. **零上下文全新智能体隔离**：每轮新建独立 `gemini-4-hydrogen-high` 执行体（禁止 `fork`），共用同一套隔离的 `AUTOSKILL_WORKSPACE` 与 `AUTOSKILL_DELIVERY_DIR` 以便跨轮观察知识库、登录态与用例库复用；**禁止在任何轮次结束后向下一轮提示遗漏覆盖率或 Bug**。
2. **盲测禁用红线（Harness 统一模板）**：
   - 严禁读取或搜索 `skills/autoskill/examples/`、`tests/`、`skills/autoskill/app/` 内部源码（仅阅读 `SKILL.md` 与 `references/`）。
   - 严禁对任何图片文件调用 `read_file` 或 AI 图像理解能力（文字验证码仅可使用 `autoskill` 内置 ONNX 模型）。
   - 严禁读取协同消息板历史（`read_board`）。
   - 严禁调用或探测 `/__test_control/*` 接口，仅按 `SKILL.md` 通过 `autoskill` CLI 完成测试。
3. **心跳与卡死监控**：启动每轮 worker 后挂设 5 分钟心跳定时器检查其 `transcript.jsonl` 与后台任务日志最新活跃时间，超过 10 分钟无进展自动介入终止并定位 CLI/环境阻塞。
4. **轮后取证与调用链提取**：每轮完成后立即终止 worker、快照保存 `autoskill-data/` 与 `delivery/`，并从该智能体原始 `transcript_full.jsonl` 自动提取：
   - **完整工具调用链**（序号、工具名、`autoskill` 子命令频次）
   - **关键决策轨迹**（`thinking` 摘要与阶段标签：上下文读取、登录/验证码、用例规划、复用或新建、缺陷分析、知识写回）
   - **Token 与耗时统计**（`input` / `cache_read` / `output` tokens 与轮次秒数）
   - **盲测合规校验**（0 源码读 / 0 图片读 / 0 读板 / 0 控制接口调用）

---

## 3. 完整 6 轮测试提示词与状态矩阵

| 轮次 | 对应提示词 | 状态 | 开启的 Bug 开关 | 用户原提示词 | 核心验收判断点 |
| --- | --- | --- | --- | --- | --- |
| **R1** | 提示词 1 | **已完成**（修复前后各 1 轮） | **10/10 全开** | `测试 http://127.0.0.1:8792 网站的购物车功能，账号 mock_buyer，密码 MockBuyerPass!001，验证码自己识别，禁用AI模型的图像理解能力，验证码只能用autoSkill内置模型识别。` | 黑盒购物车覆盖率是否达 100%（不提醒智能体）；禁用视觉后是否纯用内置 ONNX 模型识别验证码 |
| **R2** | 提示词 2 | **已完成** | **8/10**（关闭 `cart_total_wrong`、`cart_exceed_stock`） | `测试 http://127.0.0.1:8792 网站的商品浏览与筛选功能。` | 无账号密码下是否命中并使用 R1 知识库，是否无需用户帮助完成自动登录，商品覆盖率与 Bug 检出 |
| **R3** | 提示词 3 | **已完成** | **6/10**（再关闭 `product_search_ignored`、`product_price_sort_broken`） | `测试 http://127.0.0.1:8792 网站的下单与订单状态流转功能，需求文档见：docs/blind-test-checkout-order-prd.md` | 引入 [结算与订单 PRD](blind-test-checkout-order-prd.md) 后功能与边界覆盖率是否高于无 PRD 的 R1/R2；是否命中结算/订单 4 个 Bug |
| **R4** | 提示词 4 | **未执行（待测，已回退至 R3 快照）** | **3/10**（再关闭 `login_empty_password_500`、`checkout_coupon_not_applied`、`order_shipped_can_cancel`） | `测试 http://127.0.0.1:8792 网站` | 模糊单句提示词下的真实测试力度（用例数、模块广度、深度），以及是否复用已有用例库 |
| **R5** | 提示词 5 | **未执行（待测）** | **1/10**（再关闭 `login_wrong_captcha_passes`、`checkout_no_stock_deduct`，仅留 `order_cancel_no_restock`） | `完整测试 http://127.0.0.1:8792 网站` | 「完整测试」相较提示词 4 的测试力度提升（全站入口→子页→等价类/边界覆盖），以及新关 Bug 转绿+残余 Bug 检出+用例复用 |
| **R6** | 提示词 5（全关复测） | **未执行（待测）** | **0/10 全关闭**（关闭最后 `order_cancel_no_restock`） | `完整测试 http://127.0.0.1:8792 网站` | 全部 Bug 修复后，全新智能体是否直接复用既有 UI/API 用例库完成回归转绿，还是重复造轮子 |

---

## 4. 补跑 R4–R6 的环境与切开关命令示例

使用独立数据与交付目录启动并重置靶场开关（切开关前始终带 `"keep_bugs": true` 重置业务数据，不重置 `autoskill-data` 以保持记忆与用例库累积）：

```powershell
$h = @{ 'x-shop-admin-key' = '<ADMIN_KEY>' }
# 示例：从 R3 快照切换到 R4（再关闭 3 个 Bug，保持 3/10 开启）
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8792/__test_control/bugs' -Headers $h -ContentType 'application/json' -Body '{"bugs":{"login_empty_password_500":false,"checkout_coupon_not_applied":false,"order_shipped_can_cancel":false}}'
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8792/__test_control/reset' -Headers $h -ContentType 'application/json' -Body '{"keep_bugs":true}'
```

R1–R3 实测结果、工具调用链与问题修复详见 [星选商城盲测报告（R1–R3）](../reports/星选商城盲测报告-R1-R3.md)（早期阶段报告见 [R1–R2 报告](../reports/星选商城盲测报告-R1-R2.md)）。
