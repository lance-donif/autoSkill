# 星选商城示例站点（Shop Demo）

autoSkill 随附的模拟电商靶场，仅使用 Node.js 24 标准库与仓库既有 `pngjs` 依赖，全部数据保存在内存并监听 `127.0.0.1`。

启动：`node skills/autoskill/examples/shop-demo/server.mjs --port 8792 --bugs default`（默认开启 3 项 CRUD 缺陷；可传 `--bugs all` 开启全部 13 项，或 `--bugs none` 全部关闭）

| 账号 | 密码 | 角色 |
| --- | --- | --- |
| `mock_buyer` | `MockBuyerPass!001` | 普通买家 |
| `mock_vip` | `MockVipPass!001` | VIP 买家 |

## 覆盖模块与预留 Bug 开关（13 项：10 项基础 + 3 项默认开启的 CRUD 缺陷）

- **登录与图形验证码**：`login_wrong_captcha_passes`（错误/空验证码放行）、`login_empty_password_500`（空密码返回 500）
- **商品浏览与筛选**：`product_search_ignored`（关键词搜索被忽略）、`product_price_sort_broken`（价格升降序反转）
- **购物车**：`cart_total_wrong`（总额按单价累加未乘数量）、`cart_exceed_stock`（加购与改数量忽略库存上限）
- **结算下单**：`checkout_coupon_not_applied`（优惠券 `SAVE20` 实付未减 20）、`checkout_no_stock_deduct`（下单不扣减库存）
- **订单状态流转**：`order_cancel_no_restock`（待支付取消不回滚库存）、`order_shipped_can_cancel`（已发货订单仍可取消）
- **默认开启的 CRUD 缺陷（`--bugs default`）**：
  - `product_draft_margin_bypass`（编辑商品为草稿态时绕过毛利/售价校验）
  - `coupon_quota_below_used`（编辑优惠券时允许总配额低于已领取/已使用数）
  - `address_delete_default_no_fallback`（删除默认地址后剩余地址不自动回退为默认）

测试控制接口（需携带启动时的 `X-Shop-Admin-Key` 请求头，前端页面不暴露）：`GET /__test_control/bugs`、`POST /__test_control/bugs`、`POST /__test_control/reset`。
