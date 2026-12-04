# autoSkill v3

轻量级 AI 自动化测试技能与本地/云端同构巡检平台。**标准 Playwright 代码（UI + API 一体）即用例**：写完用例就能冷启执行，通过的自动沉淀为资产，并交给看板与定时巡检。

- 一个数据目录 = 一个项目（`autoskill.yaml` 描述多环境）
- 用例是普通 Python 函数 `test_<id>(ctx)`，不写私有 DSL
- 每次运行产出 14 列 Excel、测试简报、Bug 清单三份交付物
- 看板进程同时是定时巡检的时钟；宿主（DeepSeek Harness）通过一套 `/api/host/*` 契约驱动它

## 快速开始

### 1. 内网离线包（推荐）

`.github/workflows/build-v3-offline.yml` 自动构建独立离线包（内置 Python 3.12、全部依赖与离线 Chromium）：

- 从 GitHub Actions 下载 **`autoskill-v3-windows-x64.zip`** / **`autoskill-v3-linux-x64.zip`** / **`autoskill-v3-linux-arm64.zip`**。
- 解压后可直接在 **DSH** 里加载插件目录启用，或在终端启动看板：
  - Windows：`autoskill_v3\autoskill.cmd serve --port 8788`
  - Linux：`./autoskill_v3/autoskill serve --port 8788`

### 2. 核心 CLI 流程

```bash
# 初始化项目（生成 autoskill.yaml 多环境配置与标准目录）
./autoskill_v3/autoskill --project-dir ./my-proj init \
  --name MyApp --url http://127.0.0.1:5173 --api-url http://127.0.0.1:8080/api

# 生成用例 Spec 与 14 列 Excel（type: crud 模块开启 --strict 深度门禁）
./autoskill_v3/autoskill --project-dir ./my-proj spec --file spec.json --strict

# 轻量探页（自动提取可见控件与 XHR/Fetch 接口）
./autoskill_v3/autoskill --project-dir ./my-proj explore --url /

# AST 静态检查与冷启回放（通过的 draft/ 用例自动晋级至 verified/）
./autoskill_v3/autoskill --project-dir ./my-proj lint
./autoskill_v3/autoskill --project-dir ./my-proj verify

# 导出 Postman Collection v2.1 / 独立 Selenium 脚本
./autoskill_v3/autoskill --project-dir ./my-proj export --format postman -o postman.json
./autoskill_v3/autoskill --project-dir ./my-proj export --format selenium -o regression.py

# 接口压测（优先 Locust，自动回退并发 HTTP 池）与离线验证码识别
./autoskill_v3/autoskill --project-dir ./my-proj load --url /api/health --users 10 --duration 10
./autoskill_v3/autoskill captcha ./captcha.png

# 定时巡检、同构看板与单 ZIP 同步（自动排除 .env.local 凭据）
./autoskill_v3/autoskill --project-dir ./my-proj schedule add --env default --interval 60
./autoskill_v3/autoskill --project-dir ./my-proj serve --port 8788
./autoskill_v3/autoskill --project-dir ./my-proj sync export -o bundle.zip
./autoskill_v3/autoskill --project-dir ./my-proj sync import bundle.zip
```

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `autoskill_v3/SKILL.md` | AI 技能契约（CLI 用法、用例模板、门禁规则） |
| `autoskill_v3/autoskill` / `autoskill.cmd` | Linux 与 Windows CLI 入口 |
| `autoskill_v3/autoskill_v3/core.py` | 多环境配置、`RunContext`（UI+API 同会话）、SQLite WAL 预聚合读库、Spec/CRUD 门禁、AST 检查、定时巡检表与 ZIP 同步 |
| `autoskill_v3/autoskill_v3/engine.py` | Playwright 探页器、冷启执行器与看板（Starlette 应用与 lifespan） |
| `autoskill_v3/autoskill_v3/host.py` | 宿主面 `/api/host/*`：状态快照、用例清单、运行触发/取消、报告回执与下载、调度器、浏览器会话服务 |
| `autoskill_v3/autoskill_v3/addons.py` | ONNX 离线验证码、Postman/Selenium 导出器、Locust/HTTP 压测 |
| `autoskill_v3/autoskill_v3/cli.py` | CLI 命令路由 |
| `autoskill_v3/models/captcha/` | 内置 PP-OCRv6 CTC 离线验证码 ONNX 模型与许可 |
| `autoskill_v3/test_autoskill_v3.py` | 核心、调度器、运行登记与宿主面测试 |
| `plugin/` | DSH 宿主层：`index`（拉起看板并注册）、`runtime`、`service`、`tools`、`routes`、`commands`、`guidance` 与侧边栏 `client.js` |
| `tests/plugin.test.mjs` | 宿主层契约测试（替身 fetch + v2 残留守卫） |
| `preview/` | GitHub Pages 静态预览（样例数据，24 KB，可直接双击打开） |
| `scripts/build_offline_bundle.py` | Windows x64 / Linux x64 / Linux ARM64 独立离线包构建脚本 |
| `.github/workflows/` | CI 检查与离线包构建/发布 |

## 数据目录

```
%USERPROFILE%\autoSkill-data\
  autoskill.yaml         项目与多环境配置
  specs\                 Spec（JSON 存成 .yaml，JSON 是 YAML 子集，无需 PyYAML）
  cases\draft\           待验证用例
  cases\verified\        已通过用例资产
  deliverables\          每次运行的 Excel / 简报 / Bug 清单
  .autoskill\            预聚合状态库与失败证据
  .local\host-state\     运行触发记录与报告回执
  .local\browser\        浏览器会话默认截图目录
  .local\logs\           插件运行日志（JSONL）
```

## 宿主面（DeepSeek Harness）

插件为配置的数据目录启动看板进程，并注册：

| 入口 | 作用 |
| --- | --- |
| `autoskill_read` | 只读：`state` / `cases` / `case_states` / `specs` / `run` / `report` / `bugs` / `schedules` / `load_tests` |
| `autoskill_task` | 改状态：`project.init` / `spec.write` / `run.start` / `run.cancel` / `schedule.add` / `schedule.toggle` / `schedule.remove` / `sync.export` |
| `autoskill_browser` | 直通本机 Playwright 会话：`open`、`snapshot -i/-c`、`click`、`fill`、`press`、`wait`、`eval`、`get`、`screenshot`、`tab`、`close`、`captcha auto`、`auth-transfer` |
| `/autoskill-v3` | 无参加载技能 |
| 侧边栏面板 | 真实状态摘要（运行/取消/巡检启停/报告下载）+ 看板 iframe |

v3 的模型里没有任务绑定、工作流或投递队列，宿主面也不保存这类状态；所有答案都来自状态库、文件系统与浏览器会话。`/api/host/*` 是唯一契约（另有只读的 `/api/status` 与 `/api/overview`）。

## 本地开发与验证

```bash
PYTHONPATH=autoskill_v3 python3 -m unittest discover -s autoskill_v3 -p "test_*.py" -v
npm run check          # 宿主层模块语法检查
npm test               # 宿主层契约测试
python3 scripts/build_offline_bundle.py --target linux-x64 --no-runtime -o dist/dryrun.zip
```

联调宿主面：先起看板（`PYTHONPATH=autoskill_v3 python3 -m autoskill_v3.cli --project-dir <数据目录> serve --port 8788`），
再用 `curl` 或 `node` 直接打 `/api/host/*`；插件里的 `HostService` 就是这些路由的薄客户端。

源码部署时用 `AUTOSKILL_DEV_PYTHON` 指向一个已装好依赖的解释器；插件不会在启动时联网下载任何东西。
