# 流程回放

入口声明有序不重复资产 ID，后续用 `depends_on` 指前一步；上游失败阻塞下游。多环境（`entry`: `direct|redirect|nav`）见[多环境手册](environments-and-accounts.md)。

```json
{"extensions":{"flow":{"ui":["TC-UI-001"],"api":["TC-API-001"],
  "mixed":["TC-API-002","TC-UI-002","TC-API-003"]}}}
```

提取：API `"extract":{"order_id":"/id"}`，UI 唯一 CSS `"extract":{"receipt":"#receipt"}`；下游用 `{{order_id}}`、`{{VAR}}`、`{{RAND}}`、`{{random_head:N}}`。

```sh
autoskill run shop --case TC-UI-001 --mode mixed --async
autoskill run shop --case TC-UI-001 --case TC-UI-005 --mode ui --environment qa --pool --parallel 2 --async
autoskill run-status RUN_ID --brief --wait
```

- `selected` 原用例；`ui/api` 同类型链；`mixed` 选 mixed→api→原用例。
- 传 `--environment <env> --account <acc> --inputs <JSON>`；`--parallel` 1–32，>1 须 `--pool --async`（禁混 `--account`），受 `AUTOSKILL_MAX_PARALLEL` 限制。

## 对话逐轮验收

```json
[
  ["wait","ai","arm",".assistant",".done",".generating",".failed"],
  ["fill","#prompt","查询订单状态"],
  ["click","#send"],
  ["wait","ai","3600"],
  ["assert","reply_contains","已支付"]
]
```

- 发前 arm，回复须新 `data-turn-id`；无完成标记填 `"-"` 等忙转闲。默认 300 秒，上限 86400 秒，稳定 2000 毫秒，禁 `sleep`/`wait <ms>`。
- `reply_contains|reply_equals|reply_json`。Jev 仅辅助录制（`AUTOSKILL_JEV_URL`、`AUTOSKILL_JEV_API_KEY`），回放无模型。
