# 从打开页面到交付截图

以下命令以文档页为例。替换真实网址、项目、唯一录制 ID、用例 ID 和运行 ID。宿主已有仪表盘时直接复用，独立使用时在另一终端以同一数据目录启动 `autoskill serve 8787 0`。

```sh
autoskill project list
# 仅在项目尚不存在时添加
autoskill project add docs "文档站" https://docs.example.org
autoskill record start rec1 docs diagram "查看请求流程图"
autoskill record step rec1 goto https://docs.example.org/guide
autoskill pw open https://docs.example.org/guide
autoskill pw snapshot
```

从实际页面确定标题、图和断言。以下是追加文件 `steps.json` 的示例，已录入的首步不重复写。

```json
[
  {"action":"assert_text","by":"css","target":"main h1","value":"请求流程","label":"核对文章标题"},
  {"action":"screenshot","by":"css","target":"main figure","value":"","label":"保存含图注的流程图"},
  {"action":"assert_visible","by":"css","target":"main figure svg","value":"","label":"确认流程图可见"}
]
```

```sh
autoskill record steps rec1 steps.json
autoskill record stop rec1
autoskill pw close
autoskill replay docs diagram run1
autoskill report docs ./report
```

检查仪表盘中的 4 步及第 3 步原图，确认图文完整、字号可读。报告是项目级汇总，交付时标明本次用例和运行 ID。回放失败也要导出结果。
