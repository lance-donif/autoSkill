# ASI 评测与复验

五靶场 ASI 和 ASI v2 使用不同的任务与分值，分别保存结果。旧记录保留原始数值，缺少审计证据的记录不能用于证明当前版本稳定。

## 离线检查

Node.js 24.15 及以上版本可运行以下回归检查。检查使用临时文件和模拟的 autoSkill 数据库，不启动浏览器、靶场或模型。

```sh
node --test --test-concurrency=4 tests/asi-audit.test.mjs tests/regression-guards.test.mjs tests/skills-formal.test.mjs tests/skill.test.mjs
```

## Blood 成绩校验

使用带有 `asi-check` 的新版二进制。评测器默认调用指定的 autoSkill，可以单独设置 `AUTOSKILL_BLOOD_BIN` 指向评测方控制的新版校验器。校验器缺失、超时、版本不匹配或成绩不合规时，正式结果不会写入。评分阶段的拒绝原因和分项保存在同目录的 `*.rejected.json` 中。请保留失败证据，用新目录重新评测。

```sh
blood test --timeout 30 cli/verify_asi_tests.blood
"$bin" asi-check target < score.json
"$bin" asi-check v2 < summary.json
AUTOSKILL_BLOOD_BIN="$bin" node benchmarks/research-climb/run-session.mjs check-history
```

单独运行 `asi-check round` 时，从标准输入传入一整轮 JSON。它会重算分数和置信区间。正式汇总还会核对原始回放、截图、双框架导出和快照。前九轮旧记录按原文冻结，只作历史参考。CI 会拒绝旧记录改写、非法新增记录及跨轮复用回放。校验依赖可信的评测进程、二进制和原始证据，不能证明一组同时伪造的输入来自真实浏览器。

## 五靶场 ASI

仅在允许真实评测、已准备好隔离环境时使用。把评测器、目标服务和模型工作目录分开，只给模型开放浏览器、指定的工具包、自己的数据目录和报告目录。不要把模型放在能改写评测器、快照或计分结果的环境中。提示词无法提供进程隔离。

1. 给每一轮分配新的 run_id。五个目标依次使用 grocy、juice-shop、mantisbt、zentao、ruoyi-vue。每个目标先执行 prepare，使用输出的地址、数据目录和报告目录。通过环境注入账号密码，用例只保留 `${ENV:ASI_PASSWORD}` 等占位符。自行注册的账号需在独立复验时提供相同的环境变量。
2. 模型交付后再执行 grade。交付三件套以及同一深度用例的原生 Playwright JS 和 Selenium Python 导出文件，放在报告目录或其项目子目录。校验器使用 Node 和 Python 3 做语法检查，不执行提交的脚本。
3. grade 在审计回放前取得结束快照，排除审计产生的业务写入。耗时从初始快照结束计到两次复验结束，包含等待交付的时间。审计时使用同一个可执行文件和两个新会话。每次回放会再次写入业务数据，用例应支持重复执行。
4. 每个目标至少有两条不同签名的深度用例，两次回放都通过且有截图。Tier 3 还需至少一条完整生命周期用例。五个目标都评分后，使用与 grade 相同的二进制执行 commit。它只汇总评测结果，不提交 Git 变更。模型标识需包含实际模型、推理强度和上下文配置。缺失结果、构建不同或只跑一个目标不能作为完整轮次。
5. 复查各目标的 audit.json、score.json 和报告。单一计数器无法证明原地更新或归因某次服务错误。缺少可关联的后端证据时不加对应分。95% 区间使用按靶场重采样的 1000 次 Bootstrap，不代表多轮稳定性。

```sh
node benchmarks/research-climb/run-session.mjs prepare "$run_id" "$target_id"
# 在该目标上完成授权测试并交付后执行
node benchmarks/research-climb/run-session.mjs grade "$run_id" "$target_id" --autoskill-bin "$bin"
# 全部目标完成后执行一次
node benchmarks/research-climb/run-session.mjs commit "$run_id" --autoskill-bin "$bin" --model "$model_config" --driver "$driver"
```

## ASI v2 和爬坡图

- 每次模型评测都使用新输出目录。局部运行只保留本轮的单项结果，不能借用其他轮次生成总分。
- 使用 grade-dir 时必须通过 --model 标明真实模型，可通过 --effort 标明推理强度。耗时从 serve-fixtures 就绪时开始计算，不能手填 --wall-s。
- ASI v2 的 12 项任务按各自要求评分。商品、知识库和 Grocy 分项单独比较。外部模型的推理强度是请求值，原生客户端的实际模型配置需要独立核实。
- 使用 [asi-climb](../skills/asi-climb/SKILL.md) 记录优化实验。只有最后三条同版本、同配置、独立通过的 verify 记录能进入稳定判定。记录失败也必须写入历史。不要把不同任务的完成率合成一条爬坡结论。
