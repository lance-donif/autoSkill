# autoSkill v3

轻量级 AI 自动化测试技能与本地/云端同构巡检平台：标准 Playwright（UI + API 一体）即用例，内置多环境配置、CRUD 深度门禁、AST 静态检查、ONNX 离线验证码、Locust/HTTP 压测、Postman/Selenium 导出、预聚合看板、定时巡检与单 ZIP 双向同步。

## 快速开始

### 1. 内网离线包（推荐）
本分支通过 `.github/workflows/build-v3-offline.yml` 自动构建独立离线包（内置 Python 3.12、全部依赖与离线 Chromium）：
- 从 GitHub Actions 下载 **`autoskill-v3-windows-x64.zip`** 或 **`autoskill-v3-linux-x64.zip`**。
- 解压后可直接在 **DSH** 中加载插件目录启用，或在终端启动本地同构看板：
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
| `autoskill_v3/SKILL.md` | 精简版 AI 技能契约 |
| `autoskill_v3/autoskill` / `autoskill.cmd` | Linux 与 Windows CLI 入口 |
| `autoskill_v3/autoskill_v3/core.py` | 多环境配置、`RunContext`（UI+API 同会话）、SQLite WAL 预聚合读库、Spec/CRUD 门禁、AST 检查与 ZIP 同步 |
| `autoskill_v3/autoskill_v3/engine.py` | Playwright 探页器、冷启执行器与本地/云端同构看板（含压测记录与定时巡检） |
| `autoskill_v3/autoskill_v3/addons.py` | ONNX 离线验证码、Postman/Selenium 导出器、Locust/HTTP 压测 |
| `autoskill_v3/autoskill_v3/cli.py` | CLI 命令路由 |
| `autoskill_v3/models/captcha/` | 内置 PP-OCRv6 CTC 离线验证码 ONNX 模型 |
| `autoskill_v3/test_autoskill_v3.py` | 核心自动化单元测试 |
| `plugin/` | DSH 插件桥接与侧边栏面板 |
| `preview/` | GitHub Pages 静态交互预览站点 |
| `scripts/build_offline_bundle.py` | Windows x64 / Linux x64 独立离线包构建脚本 |
| `.github/workflows/build-v3-offline.yml` | 自动测试与离线包构建 CI 工作流 |

## 本地开发与验证

```bash
PYTHONPATH=autoskill_v3 python3 -m unittest discover -s autoskill_v3 -p "test_*.py" -v
node --check plugin/index.mjs
python3 scripts/build_offline_bundle.py --target linux-x64 -o dist/autoskill-v3-linux-x64.zip
```
