# Python 代码审查与验证

所有代码查看、查找、规则检查及验证调度均可从仓库中的 Python 入口复用。不需要当前机器的固定路径，不安装依赖，不读取默认用户数据目录，也不调用公网业务。Python 3.12 及已有检查依赖须事先可用；浏览器或 SDK 验收仍须显式选择对应测试和已有运行时。

## 查看与查找

```bash
python scripts/code_review.py --format text files --glob "plugin/*.mjs"
python scripts/code_review.py --format text view plugin/host-service.mjs --start 86 --end 118
python scripts/code_review.py --format text search "readRun" --glob "plugin/*.mjs"
python scripts/code_review.py check --rule repository
```

默认输出 JSON；`--format text` 只让文件、代码和搜索结果便于阅读。`--root <仓库目录>` 可检查另一份 checkout；不允许通过 `view` 的绝对路径、`..` 或符号链接越出所选目录。`files` 优先采用 Git 的已管理和未忽略文件清单；无 Git 时遍历目录，跳过运行时、依赖和本地数据目录。文件清单可包含报告名称，搜索默认排除 `reports`、`.env*` 及运行时/本地数据。仅按需要显式查看源码，勿用它读取真实认证文件或原始网络证据。

搜索由 Python 优先调用本机 `rg`；没有 `rg` 时采用 Python 正则。两种实现都按路径和行号输出，并保留行末空格；通用正则语法可跨机器复用，rg 特有语法在回退时会明确报错。`--glob` 可重复，`--limit` 只限制显示数量，`total` 保留匹配总行数。无匹配返回空列表和退出码 0；错误正则、文件或参数返回 JSON 错误和退出码 2。

## 规则接口

`scripts/review_rules/<名称>.py` 提供 `run(root: Path) -> list[dict]`，每个 finding 包含：

```json
{"rule":"repository","severity":"error","path":"package.json","line":1,"message":"发布版本不一致"}
```

`severity` 为 `error`、`warning` 或 `info`，`line` 为正整数。`check --rule <名称>` 可重复指定；省略时运行现有规则。检查使用结构、语义或隔离的本地契约，不以“源码包含某段字面量”替代行为验证。仓库规则检查本地 Python/ES 模块依赖、发布版本、包导出、CI 测试引用和依赖版本锁定。它不代替 Ruff、Biome、领域回归或真实设备验收。

`python scripts/code_review.py check --rule archive_export` 检查项目包和完整包是否在交付前以 `ZipFile(..., "w")` 截断回执 `file` 指向的正式文件。规则追踪显式 `out`、标准库导入别名、简单路径赋值以及 `Path`、`str`、`expanduser()`、`resolve()` 转换。经其他函数或运行时模式间接写入时，由 `test_artifact_share.py` 的失败重试和并发读取用例验证原有交付仍可打开。

没有 error finding 时退出 0；发现 error 时退出 1；规则不存在、返回值错误、导入或执行异常时退出 2，并在 `rule_errors` 记录原因。一个规则失败后仍收集其他规则结果。规则必须保持只读或使用私有临时数据；不要访问真实用户数据，不要修改业务预期、联网安装或把大套验收隐含在一次静态检查中。

## 显式验证范围

```bash
python scripts/validate_review.py --list
python scripts/validate_review.py --suite lint --suite conventions --suite review-tools --biome <已有biome可执行文件> --output-dir <新日志目录>
python scripts/validate_review.py --suite execution --suite knowledge --suite host --output-dir <新日志目录>
python scripts/validate_review.py --python-test test_api_execution_inputs.py --node-test tests/host-backend.test.mjs --output-dir <新日志目录>
```

| 范围 | 实际检查 |
| --- | --- |
| `lint` | 现有 Ruff `check .` 与 Biome `lint`，可分别选择 `ruff` / `biome` |
| `conventions` | 项目约定测试 |
| `workflow` | 工作流、CLI 工作流、host context、原生证据契约 |
| `knowledge` | 失败上下文、知识条目、工作流、迁移、传输契约 |
| `host` | 五组 Node 插件/adapter/backend/commands/state summary 契约 |
| `review-tools` | 审查入口、规则及验证调度器自身回归 |
| `review-rules` | 六个审查域当前可用规则 |

`--python-test` 接受 `tests/` 下的文件名或文件名通配符，`--node-test` 接受仓库内现有文件路径；均可重复。缺失或空 Python 测试选择必须失败。默认不会执行整仓测试；变更稳定后选一次所需范围，再按失败或后续改动补测。`--dry-run` 只列出命令，`--fail-on-skip` 用于必须实际执行的验收，任何跳过都会令整体失败；摘要仍保留子进程原退出码和跳过数量。`--python` / `--ruff` / `--biome` / `--node` 可指定现有解释器或工具路径。

每次运行使用新的 `--output-dir`，其中保留各项 `.log`、工具版本输出和 `summary.json`，目录可在仓库外。已有非空输出目录不会覆盖。临时文件、autoSkill 工作区和用例表被定向到此目录；保留显式浏览器运行时、`AUTOSKILL_DSH_SDK_ROOT` 及 `AUTOSKILL_REVIEW_*` 验收开关，清除其他 autoSkill 会话/业务环境继承。Node 契约的 Python 子进程使用本次选择的解释器。

默认 stdout 仍只输出最终 JSON。显式添加 `--show-logs` 时，每项检查结束后将已保存的完整日志写到 stdout，包括成功、失败及版本探测提前失败的日志，最后再输出相同的 JSON 摘要；原始失败退出码和 `--fail-on-skip` 判定不变。需要程序读取结果时使用默认模式或 `summary.json`。

每个子检查通过列表参数和 `shell=False` 启动。执行结束后继续收集其余检查，逐项保留原始退出码；总退出码取首个失败，信号退出转换为 `128 + 信号号`。缺少工具为 127，超时为 124；`--timeout` 控制单项秒数。POSIX 超时会终止该项进程组，防止遗留测试服务。工具不格式化源码，也不放宽现有 lint 配置。

CI 使用相同入口，并预置 Ruff 0.17.4 / Biome 2.6.7。选定 Python 契约依赖取自项目现有版本锁定；CI 显式启用 `--show-logs`，完整日志与最终摘要保留在 Actions 步骤日志中，不依赖 artifact 存储额度。Linux x64 发布浏览器门禁仍使用刚构建的运行时，要求真实执行且不允许跳过；普通 host 契约不能代替真实 DSH SDK 或宿主文件卡验收。

## Dashboard 布局稳定性试行

PR 和 `main` 上的 `Layout stability (advisory)` 使用与 `Dashboard E2E` 相同的 Playwright 和 Chromium。在临时工作区的本地 Dashboard 和以静态文件提供的 Pages 示例中，各测量总览、用例列表和性能测试报告三条路径。每条路径在 1440 px、390 px 视口各测量 5 次，每次打开新的浏览器上下文，设备像素比为 1，共 60 次。测试固定本地数据和响应延迟，并等待目标内容渲染。已有 `Dashboard E2E` 继续验证操作步骤、详情抽屉、报表、离线下载、配色和两种压测模式。

本地复现使用已装好 Dashboard E2E 锁定依赖的 Python 3.12 环境。以下命令在仓库根目录执行。

```bash
python -m playwright install chromium
export AUTOSKILL_CHROMIUM="$(python - <<'PY'
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    print(p.chromium.executable_path)
PY
)"
export AUTOSKILL_VALIDATION_OUTPUT="$(mktemp -d)"
PYTHONPATH=tests python -m unittest -v test_dashboard_cls
```

`summary.md` 按页面来源、场景和宽度列出最小值、中位数和最大值。`report.json` 记录有效次数、期望次数、超出参考值的次数和错误。任一样本 CLS 大于 0.1 会在 Actions 中提示，缺失样本会单独提示。CI 在检查页面展示摘要，`dashboard-cls-<运行尝试次数>` 制品保留 7 天。`revision.txt` 标识所测提交，每次有效测量有元素归因和位移坐标。每组首轮和首次超出参考值时保存 Chromium trace 与视口截图，异常时也会尝试保存。可在 DevTools 的 **Performance → Layout shifts** 轨道查看具体移动元素。[CLS 的会话窗口与 0.1 指引](https://web.dev/articles/cls) · [在 DevTools 中打开 trace](https://developer.chrome.com/docs/devtools/performance/save-trace)

出现超出参考值的样本，或手动运行 `Static checks` 时勾选 `cls_devtools`，CI 会用官方 Chrome DevTools MCP 重新打开最高分所在的场景，并在 `devtools/` 中保存这次诊断的结果。开发时可在完成上述测量后，使用 Node 24 和同一输出目录复现。

```bash
tool_dir="$(mktemp -d)"
npm install --offline=false --prefix "$tool_dir" --ignore-scripts --no-audit --no-fund chrome-devtools-mcp@1.13.0
PYTHONPATH=tests python tests/dashboard_cls_mcp.py --cli "$tool_dir/node_modules/.bin/chrome-devtools"
```

试行期间用同版本浏览器、相同数据和延迟对照同一组的历史 `main` 与 PR 样本。累积多次 CI 运行后，根据各组的基线波动复核相对回归阈值，再决定哪些场景适合设为必需检查。

紧凑导航的首屏占位由现有 `conventions` 检查执行。单独运行 `python scripts/code_review.py check --rule compact_navigation` 可定位窄屏或嵌入布局中未预留高度的空导航。实际位移由上述 Chromium 测量验证。

## 参考线批量检查（维护者工具）

`scripts/gridlines_audit.py` 逐个打开仪表盘的全部页面、详情页和浮层（回放设置、项目与时间范围菜单、用例详情与编辑、删除确认、新建定时任务、新建压测、手机导航），注入 `scripts/gridlines/probe.js` 画出参考线，并找出起始线、标签线、图标列、尾线和行内垂直居中偏离 2px 及以上的元素。它目前只供维护者在对齐调整前后对照，还不是 CI 必需检查。

```bash
export AUTOSKILL_CHROMIUM="/path/to/chrome"
python scripts/gridlines_audit.py --scheme both
python scripts/gridlines_audit.py --url http://127.0.0.1:8787/ --only cases,replay-settings
```

- 默认在本机启动静态服务器，打开使用 `preview/fixtures.json` 示例数据的 Pages 预览 `preview/dashboard.html`。`--url` 改为检查正在运行的本机仪表盘。
- `--chromium` 指定浏览器，未指定时读取 `AUTOSKILL_CHROMIUM`；找不到浏览器或参数错误时以 2 退出。
- `--scheme light|dark|both` 选择配色，默认 `light`。`--only` 按场景名筛选，`--out` 指定输出目录，默认 `.gridlines/`（已加入 `.gitignore`）。
- 每个场景在 1440×900 和 390×844 下各测一次，输出带参考线的 2 倍截图 `<场景>-<宽度>[-dark].png` 和同名 JSON。`report.json` 与 `summary.md` 按区域（外壳、页面、浮层）→ 容器 → 边汇总偏离，跨页面相同的偏离只列一次，并列出未能打开的“未覆盖”场景。
- 默认以 0 退出；加 `--fail-on-miss` 时存在偏离即以 1 退出。

探针按行中心分组，表格多行单元格和居中的空状态会产生误报。按截图逐条确认后再调整容器内边距。
