# 来源与离线适配

源自 [upstream/test-cases.rar](upstream/test-cases.rar)（哈希见 [source.json](source.json)），注册为 `test-cases` Skill：

1. 由 autoSkill 内核报告渲染器（Node 24 + `xlsx.mjs`）离线生成并用 `scripts/validate-test-cases.mjs` 校验 14 列工作簿。
2. 扩展：`FT-` 支持至少三位序号（`001`..`1000+`）；超四级分组 A 格批注 `autoskill:business-level=<N>` 并用 `#BFBFBF`；`expected_cases=0` 且单一级分组允许空表警告；按钮 `【】` 完整词检查；`FT-` 分组凭注记+`A:L` 识别；按标识保留结果。
