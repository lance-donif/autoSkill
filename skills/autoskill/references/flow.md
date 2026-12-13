# 流程回放

入口用例声明有序、不重复的资产 ID。后续节点在提交对象顶层用 `depends_on` 数组指向前一步。共享前置同组串行，上游失败阻塞下游。

```json
{"extensions":{"flow":{"ui":["TC-UI-001"],"api":["TC-API-001"],
  "mixed":["TC-API-002","TC-UI-002","TC-API-003"]}}}
```

上游提取：API 用 JSON Pointer `"extract":{"order_id":"/id"}`，UI 仅接受唯一 CSS 选择器 `"extract":{"receipt":"#receipt"}`。下游用 `{{order_id}}`、`{{receipt}}`。`{{RAND}}` 由运行生成。

```sh
autoskill run shop --case TC-UI-001 --mode mixed --async
autoskill run shop --case TC-UI-001 --case TC-UI-005 --mode ui --environment qa --pool --parallel 2 --async
autoskill run-status RUN_ID --brief --wait
```

- `selected` 用原用例。`ui/api` 用对应路径或原用例，全链同类型。`mixed` 执行前依次选 mixed、api、原用例，失败禁换路径重发。
- `--parallel` 取 1–32，大于 1 必须带 `--pool --async`，池与 `--account` 互斥。并发受环境账号数和 `AUTOSKILL_MAX_PARALLEL`（默认 2）限制。多路返回 `run_ids`，逐个查。

## 对话逐轮验收

每轮在原会话执行。DSH 逐行传给 `args`。CLI 逐行用 `browser`，批处理逐项包成 `{"browser":["click","#send"]}`。

```json
[
  ["wait","ai","arm",".assistant",".done",".generating",".failed"],
  ["fill","#prompt","查询订单状态"],
  ["click","#send"],
  ["wait","ai","3600"],
  ["assert","reply_contains","已支付"]
]
```

- 发送前 arm。回复须新增或更换消息 ID，同轮多段共用新 `data-turn-id`。无完成标记填 `"-"`，提供忙碌选择器并等忙转闲。默认等 300 秒，上限 86400 秒，文本稳定 2000 毫秒。超时查原任务，勿重发。
- `reply_contains` 验包含，`reply_equals` 验全文，`reply_json` 传非空 JSON 对象字符串匹配顶层字段。Jev 仅辅助录制导航，`AUTOSKILL_JEV_URL` 和 `AUTOSKILL_JEV_API_KEY` 成对配置，回放不调模型。
