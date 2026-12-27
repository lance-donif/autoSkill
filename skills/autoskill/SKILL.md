---
name: autoskill
description: "Use when testing web/API apps or running regression: 网页/接口测试、录制与回放、内置星选商城验证（纯 Blood 单 CLI + Blood 本地服务）。"
metadata:
  author: lance-donif
  tags:
    - testing
    - qa
    - blood
    - regression
---

# autoSkill（Blood 单 CLI + Blood 本地服务）

对外只调用 **Blood**（单 CLI + 本地回环服务）。不再使用 `dsh` 插件或旧 TypeScript 后端。

## 核心组件

- **Blood 工作区**：`blood-rewrite/`（25 crates，编译产物 `/tmp/autoskill-blood`）
- **SQLite Schema 归档**：`blood-rewrite/schema/database-schema.sql`（当前服务运行时使用原子落盘 `state.json`）
- **Dashboard 前端**：`skills/autoskill/app/ui/`（由 Blood 服务直接托管）
- **内置商城靶场**：`skills/autoskill/examples/shop-demo/`（`mock_buyer` / `MockBuyerPass!001`，`--bugs none | default | all`）

## 常用 CLI 命令（`/tmp/autoskill-blood`）

- `version`：查看版本与后端模式
- `serve [port] [max_reqs] [data_dir]`：启动本地回环服务（默认监听 `127.0.0.1:8787`，数据目录 `/tmp/autoskill-blood-data`，可选环境变量 `AUTOSKILL_HOST_TOKEN` 开启 POST Bearer 鉴权、`AUTOSKILL_UI_DIR` 指定前端目录）
- `run-pw <subcommand> [args...]`：经 Blood 安全壳校验后执行浏览器动作（30 秒超时，拦截危险指令/参数与 shell 元字符，被拒返回退出码 `3`）
- `emit-mjs <url> <out_path>` / `emit-e2e-py <url> <out_path>`：经 `autoskill_replay_ir` 校验后生成独立回放脚本
- `doctor` / `validate` / `scrub` / `lock-key` / `xlsx-cell` / `evidence` / `grade` / `gate` / `preserve-reason` / `ipc-encode` / `dom-classify` / `gateway-check` / `secret-check` / `sec-audit`

## 编写 → 录制 → 执行 → 回放流程

1. **启动服务与靶场**
   - 启动内置商城：`node skills/autoskill/examples/shop-demo/server.mjs --port 8792 --bugs none`
   - 启动 Blood 服务：`/tmp/autoskill-blood serve 8787 0 /tmp/autoskill-blood-data`
2. **建项目**
   - `POST /api/projects`：`{"id":"shop-demo","name":"星选商城","base_url":"http://127.0.0.1:8792"}`
3. **录制用例（Blood 录制壳，自动校验 IR）**
   - 开始录制：`POST /api/recordings/start`（传入 `id`、`project_id`、`case_id`、`title`）
   - 逐步记录：`POST /api/recordings/step`（`{"recording_id":"...","action":"goto|reload|click|fill|select|assert_visible|assert_text","by":"testid|role|label|placeholder|text|css|xpath","target":"...","value":"..."}`；非法定位器或敏感路径返回 `422`）
   - 结束并编译：`POST /api/recordings/finish`（`{"recording_id":"..."}`），自动编译回放脚本并登记 `case_id` 到 `/api/cases`
4. **驱动与记录执行**
   - 浏览器动作：`POST /api/browser/run-pw`（`{"cmd":"...","args":[...],"insecure_tls":false}`）或 CLI `run-pw`
   - 执行生命周期：`POST /api/runs/start` → 回放编译出的脚本 → `POST /api/runs/finish` 写入 `passed` / `failed` / `cancelled` 与原因
5. **正反基线回放验证**
   - 先在 `--bugs none` 下回放确认 `PASS`
   - 再开启缺陷开关（如 `--bugs all` 或带 `X-Shop-Admin-Key` 调 `/__test_control/bugs`）回放同一份脚本，确认稳定抓出 `FAIL`
   - 通过 `GET /api/summary` 查看通过率（`pass_rate_bps`），`GET /api/events` 获取 SSE 快照，`GET /api/cases?project_id=...` 与 `GET /api/runs?project_id=...` 按项目过滤

## 安全与边界

- **回环保护**：仅监听 `127.0.0.1`，校验 Host/Origin，非可信返回 `403`；配置 `AUTOSKILL_HOST_TOKEN` 后所有 POST 校验 Bearer token（`401`）。
- **脱敏**：知识库写入与浏览器命令输出均经 `autoskill_knowledge.scrub_text` 脱敏，凭据严禁写入仓库或回复。
- **API 断言门禁**：`POST /api/cases` 中 `kind: "api"` 的用例仅断言 HTTP 状态码会被拒绝（`422 api_oracle_status_only`）。
- **路径穿越防护**：静态前端托管与上传路径校验拒绝 `..`、`\`、`%2e`、`%2f`、`\0` 并由 `autoskill_core.is_inside` 二次校验。

## 已验证的内置商城基线

- `case_shop_wrong_captcha`：错误验证码登录拦截（`--bugs none` PASS / `--bugs all` FAIL）
- `case_cart_total`：购物车数量 × 单价总价校验（`cart_total_wrong`：`¥598` vs `¥299`）
- `case_coupon_save20`：下单提交后 `SAVE20` 实付抵扣校验（`checkout_coupon_not_applied`：必须断言订单详情页 `detail-order-payable`，`¥578` vs `¥598`）
