# 验收场景（Blood CLI）

站点只使用本机内存中的合成工单，账号见 [README](README.md)。`oracles/v1.json`、`oracles/v2.json` 是事先写定的需求预期，只作为断言对照；全部操作通过 autoSkill Blood CLI 完成（`skills/autoskill/autoskill`，Windows 使用 `skills/autoskill/autoskill.cmd` 或 `skills/autoskill/autoskill.ps1`）。

## 1. 启动靶场并创建项目

```sh
node server.mjs --port 8790 --title-max 80

skills/autoskill/autoskill doctor
skills/autoskill/autoskill project add ticket-desk "工单系统" http://127.0.0.1:8790
```

## 2. API 用例（必须包含响应体强断言）

```sh
skills/autoskill/autoskill case add-api ticket-desk api_health "健康检查" GET http://127.0.0.1:8790/api/health 200 ok
TICKET_ADMIN_PASS='MockAdminPass!001' skills/autoskill/autoskill case add-api ticket-desk api_login "管理员登录" POST http://127.0.0.1:8790/api/login 200 token '{"username":"mock_admin","password":"${ENV:TICKET_ADMIN_PASS}"}'
skills/autoskill/autoskill replay ticket-desk api_health run_api_health_1
skills/autoskill/autoskill replay ticket-desk api_login run_api_login_1
```

## 3. UI 用例（录制并回放）

```sh
skills/autoskill/autoskill record start r_admin ticket-desk c_create "管理员新建高优先级工单"
skills/autoskill/autoskill record step r_admin goto http://127.0.0.1:8790/
skills/autoskill/autoskill record step r_admin fill css '[data-testid=login-username]' mock_admin
skills/autoskill/autoskill record step r_admin fill css '[data-testid=login-password]' '${ENV:TICKET_ADMIN_PASS}'
skills/autoskill/autoskill record step r_admin click css '[data-testid=login-submit]'
skills/autoskill/autoskill record step r_admin assert_visible css '[data-testid=new-ticket]'
skills/autoskill/autoskill record step r_admin click css '[data-testid=new-ticket]'
skills/autoskill/autoskill record step r_admin fill css '[data-testid=ticket-title]' 验收工单
skills/autoskill/autoskill record step r_admin select css '[data-testid=ticket-priority]' high
skills/autoskill/autoskill record step r_admin click css '[data-testid=ticket-save]'
skills/autoskill/autoskill record step r_admin assert_text css body 验收工单
skills/autoskill/autoskill record stop r_admin
TICKET_ADMIN_PASS='MockAdminPass!001' skills/autoskill/autoskill replay ticket-desk c_create run_ui_1
```

- 回放失败会自动把脱敏摘要写入知识库 `failure` 分类，可执行 `skills/autoskill/autoskill kb search ticket-desk failure` 复盘。
- 复杂链路可把步骤写入 JSON 数组后用 `record steps <id> <steps.json>` 批量追加（字段：`action`、`by`、`target`、`value`）。

## 4. 故障与需求变化

- 开启合成故障：调用本地示例接口 `POST /api/test/bug {"on":true}` 后，用原断言回放 `c_create` / 对应接口用例，应出现真实失败（例如 `expected=high, actual=medium`）；关闭故障后同一用例应恢复通过。
- 实现边界变化：`POST /api/test/config {"title_max":40}` 只改变实现而不改需求；按 80 字需求编写的接受用例应失败，只有需求正式变更后才维护用例为 40 字接受、41 字拒绝。
- 交付与归档：`skills/autoskill/autoskill report ticket-desk ./交付报告` 导出 `测试用例.xlsx`、`测试简报.md` 与 `Bug清单.md`；需要图形界面时运行 `skills/autoskill/autoskill serve 8787 0` 并访问 <http://127.0.0.1:8787/>。
