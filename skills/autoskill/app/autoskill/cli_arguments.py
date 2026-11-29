"""Arguments for project, execution, reporting and runtime commands."""
from __future__ import annotations

import argparse

from . import demo
from .replay import ir


class CommandParser(argparse.ArgumentParser):
    """Argument errors use the same machine-readable envelope as service errors."""

    def error(self, message):
        raise ValueError("命令参数有误：" + message)


def _page_options(command, *, default: int = 50) -> None:
    command.add_argument("--limit", type=int, default=default, help="每页数量，默认小批读取；没有总数量上限")
    command.add_argument("--cursor", help="上一页返回的 next_cursor")
    command.add_argument("--all", action="store_true", dest="all_items", help="明确读取全部条目")


def _reader_commands(sub) -> None:
    reader = sub.add_parser("context", help="项目摘要、分页用例与知识索引")
    reader.add_argument("project")
    _page_options(reader)
    reader.add_argument("--knowledge-limit", type=int, default=5)
    reader.add_argument("--knowledge-cursor")
    listing = sub.add_parser("cases", help="分页列出用例，或读取完整定义")
    listing.add_argument("project")
    listing.add_argument("--case", dest="case_id", help="读取一个用例的完整定义")
    for name in ("kind", "module", "requirement", "query"):
        listing.add_argument("--" + name)
    _page_options(listing)
    knowledge_sub = sub.add_parser("knowledge", help="知识索引与按需正文读取").add_subparsers(dest="action", required=True)
    listing = knowledge_sub.add_parser("list")
    listing.add_argument("project")
    listing.add_argument("--query", default="")
    _page_options(listing)
    reader = knowledge_sub.add_parser("read")
    reader.add_argument("project")
    reader.add_argument("file")
    reader.add_argument("--offset", type=int, default=0)
    reader.add_argument("--length", type=int, default=12000)
    reader.add_argument("--revision", help="上一段返回的 content_revision；变化时明确报错")
    reader.add_argument("--all", action="store_true", dest="all_items")
    search = knowledge_sub.add_parser("search", help="搜索项目 Markdown 知识")
    search.add_argument("project")
    search.add_argument("keyword")
    search.add_argument("--limit", type=int, default=50)
    writer = knowledge_sub.add_parser("write", help="保存项目 Markdown 知识")
    writer.add_argument("project")
    writer.add_argument("path")
    writer.add_argument("--file", required=True, help="Markdown 文件；- 表示标准输入")
    writer.add_argument("--revision", help="当前文件的内容版本")
    failure = sub.add_parser("failure-context", help="只读冻结的执行失败与证据，不重新运行或生成诊断")
    failure.add_argument("project")
    failure.add_argument("--run", required=True)
    failure.add_argument("--execution-attempt", required=True)
    failure.add_argument("--case", required=True, dest="case_id")


def _asset_commands(sub) -> None:
    assets = sub.add_parser("asset", help="导入与查看原生测试资产").add_subparsers(dest="action", required=True)
    importer = assets.add_parser("import")
    importer.add_argument("project")
    importer.add_argument("--source", help="原生目录或文件，相对调用目录")
    importer.add_argument("--engine")
    importer.add_argument("--name", default="")
    importer.add_argument("--file", help="可选 JSON：source、engine、name、argv 数组、cwd 等")
    listing = assets.add_parser("list")
    listing.add_argument("project")
    _page_options(listing)
    show = assets.add_parser("show")
    show.add_argument("project")
    show.add_argument("asset")
    show.add_argument("--head")
    engines = sub.add_parser("engine", help="执行适配器与实际安装能力").add_subparsers(dest="action", required=True)
    engines.add_parser("list")
    engines.add_parser("probe").add_argument("engine", nargs="?")
    native = sub.add_parser("native", help="运行原生测试资产并读取实际结果").add_subparsers(dest="action", required=True)
    run = native.add_parser("run")
    run.add_argument("project")
    run.add_argument("asset")
    run.add_argument("--head")
    run.add_argument("--file", help="运行参数 JSON；- 表示标准输入")
    run.add_argument("--wait", action="store_true", help="同步等待；需要宿主 AI 判定的对话不要使用，以免阻塞判定")
    run.add_argument("--host", help="宿主路由，默认继承本次运行绑定或 generic")
    run.add_argument("--host-session-id", help="可选的现有宿主会话；与浏览器 --session 不同")
    status = native.add_parser("status")
    status.add_argument("run")
    status.add_argument("--case", dest="case_id", help="读取单个用例完整结果；重复编号可用 result:<结果 id>")
    _page_options(status)
    native.add_parser("cancel").add_argument("run")
    native.add_parser("dispatch", help="启动或恢复本机队列驱动；不重复创建运行")


def _judge_commands(sub) -> None:
    judge = sub.add_parser("judge", help="宿主 AI 领取并提交对话质量判定").add_subparsers(dest="action", required=True)
    claim = judge.add_parser("next")
    claim.add_argument("--idempotency-key", required=True)
    claim.add_argument("--owner")
    claim.add_argument("--lease-seconds", type=int, default=300)
    claim.add_argument("--run", dest="run_id")
    judge.add_parser("status").add_argument("judge")
    reader = judge.add_parser("read")
    reader.add_argument("judge")
    reader.add_argument("--offset", type=int, default=0)
    reader.add_argument("--length", type=int, default=12000)
    for name in ("submit", "heartbeat", "release"):
        operation = judge.add_parser(name)
        operation.add_argument("judge")
        operation.add_argument("--attempt-id", required=True)
        operation.add_argument("--lease-token", required=True)
        operation.add_argument("--idempotency-key", required=True)
        if name == "submit":
            operation.add_argument("--file", required=True, help="宿主判定 JSON；- 表示标准输入")
        elif name == "heartbeat":
            operation.add_argument("--lease-seconds", type=int, default=300)


def _conversation_commands(sub) -> None:
    capture = sub.add_parser("conversation", help="捕获页面会话接口并生成多轮问数资产").add_subparsers(dest="action", required=True)
    importer = capture.add_parser("import")
    importer.add_argument("project")
    importer.add_argument("--source", required=True, help="cURL 文本或 HAR 文件；只解析，不通过 shell 执行")
    importer.add_argument("--format", choices=("curl", "har"))
    importer.add_argument("--name", default="")
    importer.add_argument("--expected-head")
    for name in ("show", "build"):
        command = capture.add_parser(name)
        command.add_argument("project")
        command.add_argument("capture")
        if name == "show":
            command.add_argument("--head")
        else:
            command.add_argument("--file", help="显式字段映射及每轮独立预期的 JSON；- 表示标准输入")
            command.add_argument("--asset-id")
            command.add_argument("--name", default="")
            command.add_argument("--expected-head")


def _schedule_commands(sub) -> None:
    schedule = sub.add_parser("schedule", help="定时回放与原生执行").add_subparsers(dest="action", required=True)
    listing = schedule.add_parser("list")
    listing.add_argument("--project", action="append", dest="projects")
    listing.add_argument("--offset", type=int, default=0)
    listing.add_argument("--limit", type=int, default=50)
    listing.add_argument("--all", action="store_true", dest="all_items")
    schedule.add_parser("show").add_argument("task")
    for name in ("create", "update"):
        operation = schedule.add_parser(name)
        if name == "update":
            operation.add_argument("task")
        operation.add_argument("--file", required=True, help="调度 JSON；- 表示标准输入")
    for name in ("run", "pause", "resume", "delete"):
        operation = schedule.add_parser(name)
        operation.add_argument("task")
        if name == "run":
            operation.add_argument("--idempotency-key")
        elif name != "delete":
            operation.add_argument("--expected-revision", type=int)


def _sync_commands(sub) -> None:
    """The sync folder keeps external case files out of the board until they are scanned."""
    sync = sub.add_parser("sync", help="同步目录：扫描、导出或导入开发同步来的用例包（JSON/ZIP）").add_subparsers(dest="action", required=True)
    sync.add_parser("scan", help="立即扫描一次；内容未变化的文件不会重复导入")
    sync.add_parser("status", help="查看同步目录、错误目录和最近一次扫描结果")
    exporter = sync.add_parser("export", help="把通过状态的用例及环境配置导出为单个同步 ZIP")
    exporter.add_argument("projects", nargs="*", help="项目标识；省略则导出全部项目")
    exporter.add_argument("--case", action="append", dest="cases", help="指定用例编号，可重复")
    exporter.add_argument("--out", help="输出路径或目录")
    importer = sync.add_parser("import", help="手动导入单个同步 ZIP 或 JSON 用例包")
    importer.add_argument("file", help="同步 ZIP 或 JSON 用例包路径")
    importer.add_argument("--overwrite", action="store_true", help="本机已有同名项时覆盖")


def _data_commands(sub) -> None:
    data = sub.add_parser("data", help="独立数据目录：状态、完整导入和导出").add_subparsers(dest="action", required=True)
    data.add_parser("status", help="只读查看当前数据目录")
    importing = data.add_parser("import", help="把完整旧数据或数据 ZIP 复制到空目录")
    importing.add_argument("source", help="旧数据目录、旧程序目录或完整数据 ZIP")
    importing.add_argument("--target", help="空的新数据目录；省略时使用当前数据目录")
    exporting = data.add_parser("export", help="导出全部数据，包含凭据、登录态和运行历史")
    exporting.add_argument("--out", "--destination", dest="destination", help="完整数据 ZIP 的保存路径；省略时在数据目录旁生成")


def _delete_commands(sub) -> None:
    removal = sub.add_parser("delete", help="删除指定用例或执行记录").add_subparsers(dest="action", required=True)
    cases = removal.add_parser("case", help="删除当前用例，保留历史执行记录")
    cases.add_argument("project")
    cases.add_argument("case_ids", nargs="+")
    runs = removal.add_parser("run", help="删除执行记录及对应证据；正在执行的先取消再删除")
    runs.add_argument("run_ids", nargs="+")


def parser(*, include_run_engines: bool = True) -> argparse.ArgumentParser:
    top = CommandParser(prog="autoskill", description="录一次，到处回放：录制浏览器操作与接口，生成无需 AI 的回放用例。")
    top.add_argument("--session", help="AI 测试会话标识；同一任务每条命令使用同一个值，也可设 AUTOSKILL_SESSION")
    top.add_argument("--runtime-context", help="插件提供的工作区与服务绑定；沿用注册 Skill 中的前缀")
    top.add_argument("--host-session", help="宿主提供的会话身份，供后续判定投递；不是浏览器任务身份")
    top.add_argument("--input-base", help=argparse.SUPPRESS)
    sub = top.add_subparsers(dest="command", required=True)

    project = sub.add_parser("project", help="项目：create / list / show / update").add_subparsers(dest="action", required=True)
    create = project.add_parser("create", help="新建项目；需求阶段可先不填地址，开发完成后用 project update --url 补充")
    create.add_argument("--name", required=True)
    create.add_argument("--url", default="", help="要测的地址；需求阶段还没有地址时省略，地址一旦存在即对应一个项目")
    create.add_argument("--category", default="")
    create.add_argument("--id")
    project.add_parser("list")
    project.add_parser("show").add_argument("project")
    update = project.add_parser("update")
    update.add_argument("project")
    update.add_argument("--name")
    update.add_argument("--category")
    update.add_argument("--url", help="补充或更换被测地址；同一站点沿用已有项目")
    update.add_argument("--environments", help="环境变量文件（JSON 数组），整体替换项目的环境列表")
    update.add_argument("--active-environment", help="切换到指定环境标识；省略环境时使用默认环境")
    update.add_argument("--allow-origin", action="append", help=argparse.SUPPRESS)  # no longer limits anything; old commands still parse
    update.add_argument("--approve", action="append", help=argparse.SUPPRESS)
    update.add_argument("--timeout", type=int, help="单步等待元素的秒数，默认 20")
    update.add_argument("--page-load", type=int, help="等待页面打开的秒数，默认 90；页面本身很慢时调大（10–600）")
    update.add_argument("--insecure-tls", choices=("on", "off"), help="内网自签名证书：on 表示不校验证书")

    _reader_commands(sub)
    _asset_commands(sub)
    _conversation_commands(sub)
    _judge_commands(sub)
    _schedule_commands(sub)
    _data_commands(sub)
    _delete_commands(sub)
    _sync_commands(sub)

    secret = sub.add_parser("secret", help="本机凭据：set / list / delete").add_subparsers(dest="action", required=True)
    setter = secret.add_parser("set")
    setter.add_argument("name")
    setter.add_argument("value", nargs="?", help="省略时从标准输入读取")
    secret.add_parser("list")
    secret.add_parser("delete").add_argument("name")

    login = sub.add_parser("login", help="执行项目的登录用例并保存登录态")
    login.add_argument("project")
    login.add_argument("--force", action="store_true", help="忽略已保存的登录态，重新登录")
    login.add_argument("--headed", action="store_true", help="显示浏览器窗口（默认就是显示）")

    record = sub.add_parser("record", help="录制：start / stop / status / undo / cancel").add_subparsers(dest="action", required=True)
    start = record.add_parser("start")
    start.add_argument("project")
    start.add_argument("--as-login", action="store_true", help="本次录制的是登录流程本身")
    start.add_argument("--no-login", action="store_true", help="以未登录状态开始")
    start.add_argument("--url", help="起始地址，默认项目地址")
    start.add_argument("--reuse", help="在同一个录制标签页执行指定的已保存页面用例作为前置")
    start.add_argument("--headed", action="store_true", help="显示浏览器窗口（默认就是显示）")
    stop = record.add_parser("stop")
    stop.add_argument("--title", required=True)
    stop.add_argument("--module", "--subproject", default="", help="子项目（模块）：同一站点下的功能区域")
    stop.add_argument("--plan", help="这次录制执行的是用例表里的哪一条，例如 TC-003；结果会写回用例表")
    stop.add_argument("--category", default="")
    for name in ("status", "undo", "cancel"):
        record.add_parser(name)

    browser = sub.add_parser("browser", help="在录制中操作页面：open snapshot click fill select press …")
    browser.add_argument("args", nargs=argparse.REMAINDER)

    check = sub.add_parser("check", help="保存预期并检查页面实际结果")
    check.add_argument("kind", choices=sorted(ir.ASSERTIONS))
    check.add_argument("target", nargs="?", help="@e5、testid=名称、text=文字、label=标签、role=button:名称 或 CSS 选择器")
    check.add_argument("expected", nargs="?")
    check.add_argument("--attribute")
    check.add_argument("--timeout", type=float)
    check.add_argument("--stable-for", type=float)
    check.add_argument("--mode", choices=("eventually", "always"))
    check.add_argument("--from-json", help="转换前的完整断言 JSON；缺省定位时沿用当前目标")

    run = sub.add_parser("run", help="回放用例；前置用例（如登录）自动先执行")
    run.add_argument("project")
    run.add_argument("--case", action="append", dest="cases", help="用例编号，可重复；省略则回放全部")
    engine = run.add_argument("--engine", default="playwright")
    if include_run_engines:
        from .runner import ENGINES

        engine.choices = ENGINES
    run.add_argument("--kind", choices=("ui", "api"), help="只回放某一类")
    run.add_argument("--candidate", help="验证 record stop 或工作流返回的候选任务标识，通过后发布可复用用例")
    run.add_argument("--api-only", action="store_true", help="独立 HTTP 冷启动；不借用浏览器或已保存登录")
    run.add_argument("--inputs", dest="file", help="运行参数 JSON 文件（- 读标准输入）；RAND 由每次运行生成，不能覆盖")
    run.add_argument("--environment", help="本次运行使用的环境标识；省略时使用项目当前环境")
    run.add_argument("--account", help="本次运行使用的共享账号标识；省略时使用项目当前账号或环境默认账号")
    run.add_argument("--headed", action="store_true", help="显示浏览器窗口（默认就是显示）")
    run_status = sub.add_parser("run-status", help="只读执行状态、发布结果和已有报告；不执行用例或重新导出")
    run_status.add_argument("run_id")
    run_status.add_argument("--brief", action="store_true", help="只读运行汇总、发布回执和报告入口，省略逐条结果")

    export = sub.add_parser("export", help="导出：postman / scripts").add_subparsers(dest="action", required=True)
    for name in ("postman", "scripts"):
        item = export.add_parser(name)
        item.add_argument("project")
        item.add_argument("--out", help="输出目录，默认项目目录下")

    rep = sub.add_parser("report", help="导出 Excel 用例表与执行报告（每条用例取最近一次回放结果）")
    rep.add_argument("project")
    rep.add_argument("--out", help="输出目录")
    receipt = sub.add_parser("task-report", help="读取本次任务的 Excel 与 Markdown 交付结果；不使用其他任务的最近结果")
    receipt.add_argument("report_id")
    receipt.add_argument("--retry", action="store_true", help="用对应任务快照重试生成，不重新执行测试")
    receipt.add_argument("--deliver-to", help="把最新用例 Excel、按分钟命名的测试报告和 Bug 清单复制到该目录下的 autoSkill交付/；省略时用用户项目目录或 AUTOSKILL_DELIVERY_DIR")
    receipt.add_argument("--requirement", help="本次报告所属需求名称；省略时沿用任务已记录的需求名称")
    receipt.add_argument("--overwrite-delivery", action="store_true", help="用户确认差异与合并示例后，覆盖交付目录中已手工修改过的 功能测试用例.xlsx")
    packer = sub.add_parser("pack", help="把项目（用例、知识库、登录方式）打成一个分享包")
    packer.add_argument("projects", nargs="*", help="项目标识；省略则打包全部项目")
    packer.add_argument("--out", help="输出文件或目录")
    packer.add_argument("--full", action="store_true", help="打出含运行时的完整包：对方解压即用（约 270 MB）")
    packer.add_argument("--include-secrets", action="store_true", help="把凭据用口令加密后一并带走（团队共用测试账号时）")
    packer.add_argument("--passphrase", help="配合 --include-secrets；省略时从环境变量 AUTOSKILL_PASSPHRASE 读取")
    importer = sub.add_parser("import", help="导入别人给的分享包")
    importer.add_argument("file")
    importer.add_argument("--passphrase", help="分享包带有加密凭据时提供")
    importer.add_argument("--overwrite", action="store_true", help="本机已有同名项目时用分享包里的版本替换")

    sub.add_parser("demo", help="安装示例项目（示例工单系统）").add_argument("--url", default=demo.DEFAULT_URL)
    dash = sub.add_parser("dashboard", help="启动仪表盘")
    dash.add_argument("--role", choices=("dev", "center"), help="开发端或内网执行中心")
    dash.add_argument("--host", help="监听地址")
    dash.add_argument("--port", type=int, help="监听端口")
    dash.add_argument("--headed", action="store_true", help="显示浏览器窗口（默认就是显示）")
    doc = sub.add_parser("doctor", help="检查运行时是否齐全；不联网")
    doc.add_argument("--launch", action="store_true", help="同时真实启动一次浏览器（Playwright 与 Selenium）")
    sub.add_parser("verify", help="按清单校验随包运行时文件的完整性（SHA-256）")
    prefs = sub.add_parser("settings", help="本机设置：用哪个浏览器；不带参数时显示当前设置")
    prefs.add_argument("--browser", choices=("system", "bundled"),
                       help="system：优先用本机 Chrome，随包浏览器备用（默认）；bundled：只用随包浏览器")
    plan = sub.add_parser("plan", help="用例表（用例 Skill）：write / show / link / mark / sync").add_subparsers(dest="action", required=True)
    writer = plan.add_parser("write", help="把根据需求文档设计的用例写成 Excel 用例表")
    writer.add_argument("project")
    writer.add_argument("--file", required=True, help="用例 JSON 文件（数组）")
    writer.add_argument("--expected-cases", type=int, help="按独立验收目标预先确定的用例数；单一连续流程填 1")
    writer.add_argument("--deliver-to", help="把最新版正式 14 列 Excel 复制到该目录下的 autoSkill交付/；省略时用用户项目目录或 AUTOSKILL_DELIVERY_DIR")
    writer.add_argument("--source-doc", help="本次设计依据的需求文档；同一文档版本和相同内容再次写表时复用原任务，不重复交付")
    writer.add_argument("--requirement", help="需求名称；单需求直接放 autoSkill交付/，出现第二项独立需求时自动归入各自子文件夹")
    writer.add_argument("--overwrite-delivery", action="store_true", help="用户确认差异与合并示例后，覆盖交付目录中已手工修改过的 功能测试用例.xlsx")
    plan.add_parser("show", help="读出用例表：要执行哪些用例、各自的结果")
    linker = plan.add_parser("link", help="把当前用例表的一行关联到同项目已有用例；随后回放才写入真实结果")
    linker.add_argument("case", help="本次设计表中的用例编号")
    linker.add_argument("replay_case", help="同项目可复用用例编号")
    marker = plan.add_parser("mark", help="给一条用例记录执行结果")
    marker.add_argument("case")
    marker.add_argument("status", choices=("通过", "失败", "未执行"))
    marker.add_argument("--note", default="")
    plan.add_parser("sync", help="把回放结果写回用例表")
    for command in (login, start, run, dash):
        command.add_argument("--headless", action="store_true", help="不显示浏览器窗口，在后台运行（默认显示最大化的窗口）")
    return top
