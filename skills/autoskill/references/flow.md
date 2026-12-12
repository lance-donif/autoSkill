# 流程回放

## 选路径

每条用例是资产，流程按 ID 引用已通过验证的资产。录制页面时的接口候选随录制证据保留，不自动重发或入库，观察记录中的编号仅在该次采集内有效。检查请求、登录、业务断言和副作用后，在入口用例的 `case submit` 数据里声明路径。例如下单可用三条路径，接口缺少人工确认能力时显式指定 UI 确认。

```json
{
  "extensions": {
    "flow": {
      "ui": ["TC-UI-001"],
      "api": ["TC-API-001"],
      "mixed": ["TC-API-002", "TC-UI-002", "TC-API-003"]
    }
  }
}
```

每个后续节点的 `extensions.depends_on` 必须包含前一个 ID。用 `case submit` 提交时，依赖字段写在顶层，例如 `"depends_on":["TC-API-002"]`。也可只填写终点，执行器会补齐前置和后置校验。上游失败阻塞下游。接口提交时用 `"extract":{"order_id":"/id"}` 读取 JSON 指针，页面提交时用 `"extract":{"receipt":"#receipt"}` 提取唯一元素的非空文本。下游通过 `{{order_id}}`、`{{receipt}}` 引用。环境变量、账号变量和本次输入按顺序覆盖，同名显式输入优先。混合执行传递当前账号的 Cookie，其他令牌需显式配置。

```sh
autoskill run shop --case TC-UI-001 --mode mixed --async
autoskill run shop --case TC-UI-001 --case TC-UI-005 --mode ui --environment qa --pool --parallel 2 --async
autoskill run-status RUN_ID --brief
```

- `selected` 按原用例执行。纯 `ui` 和纯 `api` 在启动前检查依赖，缺少对应路径且原用例不符合时拒绝执行。混合模式依次选已声明的 mixed、api 或原用例。不会因请求失败自动改走 UI。
- 只运行某个业务流程时显式选择入口。没有指定编号时会选取模式下全部可回放用例。两种实现都要测时可一次选中 UI 和 API 用例，以 selected 运行。写操作请预先隔离数据。
- 仪表盘的回放设置或 `POST /api/runs` 的 `mode`、`pool`、`parallel` 控制分组。先给环境绑定独立账号。共享业务依赖的用例在同组，固定账号覆盖时串行。并发数受账号数量和 `AUTOSKILL_MAX_PARALLEL`（默认 2）限制。单个账号不会并行复用。多组返回多个运行 ID，逐组查看报告。

## AI 对话与长任务

每一轮用同一浏览器会话，按下列顺序调用浏览器命令。选择器来自实际页面。回复节点需追加或具有唯一的 id 或 data-message-id。完成和错误标记位于本轮回复内或回复本身，忙碌标记在当前文档内。

```json
[
  ["wait","ai","arm",".assistant",".done",".generating",".failed"],
  ["fill","#prompt","列出本月销售额"],
  ["click","#send"],
  ["wait","ai","3600"],
  ["assert","reply_contains","销售额"]
]
```

在 CLI 中可逐条执行，例如 `autoskill browser wait ai arm ".assistant" ".done"`。以上数组展示调用顺序。使用 CLI 的 browser batch 时，需将每一项包装为 `{"browser":["click","#send"]}` 这样的对象。

下一轮重新 arm。旧的全页空闲等待已移除，只有 wait_ai_idle 而没有 ai_begin 的用例需要重新录制。运行详情会显示从开始等待到首段回复的时间和总等待时间。没有完成标记时用 `"-"` 占位并提供忙碌标记，必须先观测到忙碌再恢复空闲。默认等待 300 秒，最长 86400 秒。完成后还需文本稳定（默认 2000 毫秒）。超时先核对原任务，不自动重发。等待过程中需保持运行进程存活。

可用 `reply_equals` 比对全文或 `reply_json` 检查 JSON 顶层指定字段，预期传 JSON 字符串。预期取自需求。回放不调用模型，不评价开放式回答的语义质量。私有 Jev 仅用于录制时辅助导航，在设置中配置经授权的服务地址、模型和密钥，禁用时手动选择目标。也可在启用后用环境变量 AUTOSKILL_JEV_URL 与 AUTOSKILL_JEV_API_KEY 成对覆盖服务地址和密钥。
