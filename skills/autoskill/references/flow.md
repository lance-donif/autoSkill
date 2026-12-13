# 流程回放

## 混合路径与数据串联

- **声明路径**：已验真用例是独立资产（捕获的接口候选仅作证据保留）。在入口用例 `case submit` 声明 `ui`/`api`/`mixed` 路径：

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

- **依赖与串联**：后续节点在 `extensions.depends_on`（`case submit` 顶层写 `"depends_on":["TC-API-002"]`）声明前置；只选终点时自动补齐前后置，上游失败阻塞下游。
- **提取与优先级**：接口用 `"extract":{"order_id":"/id"}`（JSON 指针）、页面用 `"extract":{"receipt":"#receipt"}`（唯一元素文本）提取，下游用 `{{order_id}}`、`{{receipt}}` 引用；变量按 `环境 < 账号 < 显式输入` 覆盖，混合模式自动传当前账号 Cookie。

```sh
autoskill run shop --case TC-UI-001 --mode mixed --async
autoskill run shop --case TC-UI-001 --case TC-UI-005 --mode ui --environment qa --pool --parallel 2 --async
autoskill run-status RUN_ID --brief
```

- **模式与并发分组**：
  - `selected` 按原用例执行；纯 `ui`/`api` 缺对应路径即拒绝；`mixed` 依次选 `mixed → api → 原用例`（失败不降级走 UI）。
  - 并发受环境独立账号池、`--pool --parallel` 与 `AUTOSKILL_MAX_PARALLEL`（默认 `2`）约束；同账号不并行复用，共享依赖同组串行。

## AI 对话与长任务

每轮在同一会话按序执行（回复节点须追加或带唯一 `id`/`data-message-id`）：

```json
[
  ["wait","ai","arm",".assistant",".done",".generating",".failed"],
  ["fill","#prompt","列出本月销售额"],
  ["click","#send"],
  ["wait","ai","3600"],
  ["assert","reply_contains","销售额"]
]
```

- **轮次**：CLI 可逐条调 `autoskill browser wait ai arm ".assistant" ".done"`（`browser batch` 包装为 `{"browser":["click","#send"]}`），下轮重新 `arm`。
- **空闲与超时**：无完成标记传 `"-"` 占位并提供忙碌标记（须先观测忙碌再恢复空闲）；默认等 `300` 秒（最长 `86400` 秒）且文本稳定 `2000` 毫秒，超时不自动重发。
- **回复断言与 Jev**：支持 `reply_contains`、`reply_equals`、`reply_json`（预期取自需求，回放零模型调用）。私有 Jev 仅录制辅助导航，可在设置或用 `AUTOSKILL_JEV_URL` 与 `AUTOSKILL_JEV_API_KEY` 成对配置。
