# 安装与使用

autoSkill v3 的插件只做三件事：为本机数据目录启动看板进程、向 DSH 注册三个工具、给侧边栏提供面板。没有任务绑定、工作流或投递队列——那些属于已经下线的 v2。

## 目录结构

```
<插件目录>\
  package.json  cordis.patch.yml   DSH 插件清单（在 DSH 里选这一层目录）
  plugin\                          宿主层：index / runtime / service / tools / routes / commands / guidance / client.js
  autoskill_v3\                    Skill 本体：SKILL.md、CLI 入口、Python 运行时（离线包内置）
```

## 安装

1. 解压到一个固定位置，例如 `D:\autoSkill`。
2. DSH → Plugins → 安装本地插件，选择 **解压目录本身**（含 `package.json` 的那一层），启用 `dsh-plugin-autoskill`。
3. 启用后：技能自动注册；侧边栏出现「autoSkill 看板」和「autoSkill 定时巡检」；输入无参数的 `/autoskill-v3` 加载技能，然后直接描述任务。

安装后不要移动或删除解压目录；要换位置，先在 DSH 里移除插件，移动后重新安装。

**源码目录不含内置运行时。** 源码部署时用环境变量 `AUTOSKILL_DEV_PYTHON` 指向一个已装好 `pyproject.toml` 依赖的解释器；插件不会在启动时联网下载任何东西。

## 数据放在哪

默认 `%USERPROFILE%\autoSkill-data`，插件配置里的 `workspace` 或环境变量 `AUTOSKILL_WORKSPACE` 可改。智能体、命令行和看板必须用同一个数据目录。

```
%USERPROFILE%\autoSkill-data\
  autoskill.yaml         项目与多环境配置
  specs\                 Spec（YAML）
  cases\draft\           待验证用例（标准 Playwright Python）
  cases\verified\        已通过用例资产
  deliverables\          每次运行的 Excel / 简报 / Bug 清单
  bugs\  .autoskill\     缺陷与证据、预聚合状态库
  .local\host-state\     运行触发记录与报告回执
  .local\browser\        浏览器会话默认截图目录
  .local\logs\           插件运行日志（JSONL）
```

## 宿主工具

| 工具 | 作用 |
| --- | --- |
| `autoskill_read` | 只读：`state` / `cases` / `specs` / `run` / `report` / `bugs` / `schedules` / `load_tests` |
| `autoskill_task` | 改状态：`project.init` / `spec.write` / `run.start` / `run.cancel` / `schedule.add` / `schedule.toggle` / `schedule.remove` / `sync.export` |
| `autoskill_browser` | 直通本机 Playwright 会话：`open`、`snapshot -i/-c`、`click`、`fill`、`press`、`wait`、`eval`、`get`、`screenshot`、`tab`、`close`、`captcha auto`、`auth-transfer` |

看板进程同时是定时巡检的时钟：到期的 schedule 由它自己冷启执行，不需要 DSH 侧再排一次任务。

## 常见问题

| 现象 | 原因与做法 |
| --- | --- |
| DSH 报「所选目录里没有可用的 Python 运行时」 | 选的是源码目录且没设 `AUTOSKILL_DEV_PYTHON`；或选到了 `autoskill_v3\` 里面一层 |
| DSH 报「仪表盘没有在端口 8787 上启动」 | 端口被占用（例如手动跑着 `serve`）。关掉它，或在插件配置里改 `port` |
| 工具返回 `project_not_initialized` | 数据目录里没有 `autoskill.yaml`；先 `autoskill_task(operation="project.init")` 或 CLI `autoskill init` |
| 浏览器报 `browser_unavailable` | 本机没有可用 Chromium；执行 `playwright install chromium`，或用 `AUTOSKILL_CHROMIUM` 指向浏览器可执行文件 |
| 定时巡检没有跑 | 看 `state.schedules.scheduler`：`running` 为 false 说明看板进程没在运行；`last_error` 会给出原因 |
| 改了代码后行为没变 | 看板进程不会热加载；在 DSH 里停用再启用插件 |

## 更新与外联

autoSkill 没有在线更新、版本检查或数据上报。更新方式是手动替换为新的完整包。浏览器与接口按测试流程访问站点，没有内置站点白名单。
