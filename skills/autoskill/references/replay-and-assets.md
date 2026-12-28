# 回放与资产（UI + API）

## UI 用例回放

- 命令：`replay <project> <case> <run_id>`。
- 仅执行最新 `finalized` 录制中校验过的步骤列表，绝不执行库里的 `generated_script` 字符串。
- 每次使用新的 `run_id`，重复 ID 直接拒绝（退出码 `2`），不启动浏览器。
- 回放独立管理浏览器会话。已完成的截图步骤可在总览或执行详情中下载。

## API 接口用例回放

- 新增：`case add-api <project> <case_id> <title> <method> <url> <expect_status> <expect_contains> [body_json]`。
- 预期响应内容应对应业务结果。仅检查状态码会被拒绝（退出码 `2`）。
- 支持方法：`GET` / `POST` / `PUT` / `PATCH` / `DELETE`；请求头和请求体中的 `${ENV:NAME}` 仅在发请求瞬间展开，不落盘。UI 回放的 `fill` / `select` 步骤同样支持运行时展开 `${ENV:NAME}`，失败时返回步骤序号、目标定位与脱敏错误摘要。
- 断言失败自动返回退出码 `1`，并将脱敏后的失败摘要写入知识库 `failure` 分类，便于 `kb search` 复盘。

## 知识库资产

- `kb list [project]` / `kb upsert <project> <category> <title> <content>` / `kb search <project> <query>` / `kb delete <id>` / `kb scrub <text>`。
- 所有入库内容均强制经过 `scrub_text` 脱敏防注入。
