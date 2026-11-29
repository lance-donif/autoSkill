"""autoskill command line: the only interface an agent needs. Every command prints one JSON object."""
from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path

from . import command_input, db, demo, paths, projects, secrets, sessions, task_context
from .cli_arguments import CommandParser as CommandParser
from .cli_arguments import parser
from .locking import session_lock
from .replay import ir

STATUS_TEXT = {"Pass": "通过", "Fail": "失败", "Blocked": "阻塞", "Cancelled": "已取消"}


# These modules were available as CLI attributes before dispatch became lazy.
_LEGACY_MODULES = ("context_service", "runner", "task_state")


def __getattr__(name: str):
    if name in _LEGACY_MODULES:
        from importlib import import_module

        return import_module("." + name, __package__)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def __dir__():
    return sorted(set(globals()).union(_LEGACY_MODULES))


def emit(value: dict, code: int = 0) -> int:
    print(json.dumps(value, ensure_ascii=False, indent=1))  # noqa: T201  # CLI stdout must contain exactly one JSON object.
    return code


def knowledge(project_id: str, limit: int = 2400) -> list[dict]:
    """Knowledge files that hold real content (the placeholders created with a project are skipped)."""
    found = []
    folder = projects.path(project_id) / "knowledge"
    for file in sorted(folder.glob("*")) if folder.is_dir() else []:
        if file.suffix not in (".md", ".txt", ".json", ".csv"):
            continue
        text = file.read_text(encoding="utf-8", errors="replace").strip()
        if "待补充；未提供不代表不存在" in text and len(text) < 120:
            continue
        found.append({"file": f"knowledge/{file.name}", "content": text[:limit], "truncated": len(text) > limit})
    return found


def context(project_id: str) -> dict:
    """Everything an agent should know before touching the project, in one answer."""
    info, auth = projects.get(project_id), projects.auth(project_id)
    cases = projects.cases(project_id)
    saved = sessions.summary(project_id)
    login_case = next((c for c in cases if c["id"] == auth.get("ui_case")), None)
    steps = []
    if info["missing_secrets"]:
        steps.append("先补齐凭据：" + "；".join(f"autoskill secret set {n}" for n in info["missing_secrets"]))
    if not login_case:
        steps.append("这个项目还没有登录用例。如果被测系统需要登录：autoskill record start "
                     f"{project_id} --as-login，完成登录操作并用 autoskill check 断言登录成功后 record stop；不需要登录则直接录制")
    else:
        steps.append(f"autoskill record start {project_id} 会先执行已有登录用例 {login_case['id']}；如仍需人工认证，保留当前浏览器继续")
    steps.append(f"回放已有用例：autoskill run {project_id}；查看结果：autoskill dashboard")
    return {
        "project": {k: info[k] for k in ("id", "name", "category", "base_url", "start_url", "allowed_origins")},
        "login": {
            "ui_case": auth.get("ui_case"), "api_case": auth.get("api_case"),
            "title": login_case["title"] if login_case else None,
            "saved_session": saved["saved"], "saved_at": saved["saved_at"],
            "note": "优先复用已有登录；需要人工认证时在当前窗口完成，再用同一 --session 的 browser snapshot 继续" if login_case else "尚未定义登录方式",
        },
        "missing_secrets": info["missing_secrets"],
        "cases": [{"id": c["id"], "kind": c["kind"], "title": c["title"], "module": c["module"],
                   "depends_on": projects.depends_on(c), "replayable": ir.is_replayable(c)} for c in cases],
        "knowledge": knowledge(project_id),
        "next_steps": steps,
    }


def run_summary(run: dict, *, brief: bool = False) -> dict:
    from . import task_state

    rows = None if brief else db.rows("SELECT * FROM results WHERE run_id = ? ORDER BY id", (run["id"],))
    totals = task_state.run_values(run, results=rows)
    recorded = totals.get("recorded_counts") or {}
    if rows is not None:
        target_rows = [item for item in rows if not item.get("prerequisite")]
        blocked = sum(1 for item in target_rows if item.get("status") == "Blocked")
        blocked_unstarted = sum(
            1 for item in target_rows
            if item.get("status") == "Blocked"
            and not (json.loads(item["detail"]) if isinstance(item.get("detail"), str) else (item.get("detail") or {})).get("target_started")
        )
    else:
        blocked = int(recorded.get("blocked") or 0) if run.get("status") != "Cancelled" else 0
        blocked_unstarted = min(blocked, int(totals.get("not_run") or 0))
    passed = int(totals.get("passed") or 0)
    failed = int(totals.get("failed") or 0)
    not_run = max(0, int(totals.get("not_run") or 0) - blocked_unstarted)
    total = int(run.get("total") or 0)
    executed = passed + failed + blocked_unstarted
    if total > 0:
        executed = min(total, executed)
    summary = {
        "run_id": run["id"], "status": run["status"], "status_text": STATUS_TEXT.get(run["status"], run["status"]),
        "state": totals["state"],
        "engine": run["engine"], "total": total, "executed": executed,
        "passed": passed, "failed": failed, "blocked": blocked,
        "not_run": not_run, "reason": run["reason"],
        "environment_id": run.get("environment_id") or "", "environment_name": run.get("environment_name") or "",
        "account_id": run.get("account_id") or "", "account_label": run.get("account_label") or "",
    }
    if rows is not None:
        summary["results"] = []
        for row in rows:
            state = task_state.result(row)
            summary["results"].append({
                "case_id": row["case_id"], "title": row["case_title"], "kind": row["kind"],
                "status": task_state.CASE_STATUS[state["outcome"]],
                "prerequisite": bool(row["prerequisite"]), "ms": row["duration_ms"],
                "detail": row["actual"] or row["reason"], "state": state,
            })
    if "test_report" in run:
        report = run["test_report"]
        if brief:
            fields = ("report_id", "status", "excel", "markdown", "bugs", "reason", "error", "retryable")
            report = {key: report[key] for key in fields if key in report}
        summary["test_report"] = report
    if "publication" in run:
        summary["publication"] = run["publication"]
    return summary


def read_secret_value(args) -> str:
    if args.value is not None:
        return args.value
    value = sys.stdin.readline().rstrip("\r\n")
    if not value:
        raise ValueError("没有读到凭据内容：把值作为第二个参数传入，或通过标准输入提供")
    return value


def export_postman(project_id: str, out: str | None) -> dict:
    from pathlib import Path

    from . import runner
    from .replay import postman

    cases = {c["id"]: c for c in projects.cases(project_id)}
    api_ids = [cid for cid, c in cases.items() if c["kind"] == "api"]
    if not api_ids:
        raise ValueError("项目里还没有接口用例；先录制一条")
    ordered = [cases[cid] for cid, _ in runner.build_plan(api_ids, cases) if cases[cid]["kind"] == "api"]
    info = projects.get(project_id)
    collection, environment = postman.export(info["name"], ordered, info["base_url"])
    folder = Path(out) if out else projects.path(project_id) / "postman"
    folder.mkdir(parents=True, exist_ok=True)
    files = {"collection": folder / "collection.json", "environment": folder / "environment.json"}
    files["collection"].write_text(json.dumps(collection, ensure_ascii=False, indent=2), encoding="utf-8")
    files["environment"].write_text(json.dumps(environment, ensure_ascii=False, indent=2), encoding="utf-8")
    blanks = [v["key"] for v in environment["values"] if v["type"] == "secret"]
    return {"requests": len(ordered), "collection": str(files["collection"]), "environment": str(files["environment"]),
            "fill_in_before_running": blanks, "note": "凭据值没有导出；在 Postman 环境里填写上面列出的变量后按顺序运行"}


def verify() -> dict:
    """Check every bundled runtime file against the manifest written when the package was built."""
    import hashlib

    manifest_file = paths.VENDOR / "runtime-manifest.json"
    if not manifest_file.is_file():
        raise ValueError("没有找到随包运行时清单；verify 只适用于完整离线包")
    manifest = json.loads(manifest_file.read_text(encoding="utf-8"))["files"]
    missing, changed = [], []
    for name, expected in manifest.items():
        file = (paths.VENDOR / name).resolve()
        if not file.is_relative_to(paths.VENDOR.resolve()) or not file.is_file():
            missing.append(name)
            continue
        digest = hashlib.sha256()
        with file.open("rb") as stream:
            for block in iter(lambda: stream.read(1 << 20), b""):
                digest.update(block)
        if digest.hexdigest() != expected:
            changed.append(name)
    return {"ok": not missing and not changed, "files": len(manifest), "missing": missing[:20], "changed": changed[:20]}


def launch_check() -> dict:
    """Start both engines with their configured browsers and check a local page."""
    import functools
    import threading
    from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

    from . import runner

    class Quiet(SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    site = paths.SKILL / "examples" / "ticket-desk" / "web"
    server = ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(site)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_port}"
    config = {"base_url": base, "allowed_origins": [base], "timeout_seconds": 20}
    report = {}
    try:
        for engine in runner.ENGINES:
            try:
                driver = runner.make_driver(engine, config)
                try:
                    driver.reset()
                    driver.goto(base + "/")
                    report[engine] = "ok" if "工单" in driver.title() else "页面标题不符：" + driver.title()
                finally:
                    driver.close()
            except Exception as error:  # noqa: BLE001  # Doctor must report every browser startup failure without aborting its checks.
                report[engine] = "启动失败：" + (str(error) or type(error).__name__)[:1800]
    finally:
        server.shutdown()
        server.server_close()
    return report


def doctor(launch: bool = False) -> dict:
    import importlib.util

    from . import platforms

    modules = ("playwright", "selenium", "httpx", "jsonschema", "openpyxl", "starlette", "uvicorn")
    report = {
        "platform": platforms.system_info(),
        "bundled_runtime": paths.VENDOR.is_dir(),
        "chrome": paths.chrome(), "chromedriver": paths.chromedriver(), "agent_browser": paths.agent_browser(),
        "python": sys.version.split()[0],
        "modules": {name: importlib.util.find_spec(name) is not None for name in modules},
        "workspace": str(paths.workspace()), "network": "不联网、不下载、不检查更新",
    }
    if os.environ.get("AUTOSKILL_BRIDGE") == "off":
        report["executed_by"] = "autoSkill 后台服务（发起命令的进程在受限沙箱里，已自动转交）"
    problems = platforms.runtime_problems(report["platform"])
    problems += [name for name, ok in report["modules"].items() if not ok]
    if sys.platform == "linux" and importlib.util.find_spec("cryptography") is None:
        problems.append("cryptography（Linux 本机凭据加密）")
    problems += [name for name in ("chrome", "chromedriver", "agent_browser") if not report[name]]
    if launch and not problems:
        report["browser_versions"] = platforms.browser_pair(paths.chrome(bundled=True), report["chromedriver"])
        report["agent_browser_version"] = platforms.binary_status(report["agent_browser"])
        if not report["browser_versions"]["ok"] or not report["agent_browser_version"]["ok"]:
            problems.append("浏览器 / 驱动版本或运行时系统库，请查看 browser_versions 和 agent_browser_version")
    if launch and not problems:
        report["browser_launch"] = launch_check()
        problems += [f"{engine} 浏览器" for engine, result in report["browser_launch"].items() if result != "ok"]
    report["ok"] = not problems
    if problems:
        report["missing"] = problems
        report["hint"] = "请使用匹配系统和 CPU 的完整包；Linux / UOS 先运行 sh setup-linux.sh；缺失的部分不会联网下载"
    return report


def _dispatch_project(args) -> tuple[dict, int]:
    """Handle the project command without changing its result contract."""
    action = getattr(args, "action", None)
    if action == "create":
        return {"created": projects.create(args.name, args.url, args.category, args.id)}, 0
    if action == "list":
        return {"projects": projects.list_all()}, 0
    if action == "show":
        return projects.get(args.project), 0
    environments = None
    if args.environments:
        environments = command_input.read_json(args.environments, base=command_input.base_directory(args))
    return projects.update(args.project, name=args.name, category=args.category, base_url=args.url, environments=environments,
                           active_environment_id=args.active_environment, allowed_origins=args.allow_origin,
                           approvals=args.approve, timeout_seconds=args.timeout, page_load_seconds=args.page_load,
                           ignore_https_errors=None if args.insecure_tls is None else args.insecure_tls == "on"), 0


def _dispatch_context(args) -> tuple[dict, int]:
    """Keep the legacy Python API while making command responses explicitly paginated."""
    from . import context_service

    return context_service.context(args.project, limit=args.limit, cursor=args.cursor, all_items=args.all_items,
                                   knowledge_limit=args.knowledge_limit, knowledge_cursor=args.knowledge_cursor), 0


def _dispatch_cases(args) -> tuple[dict, int]:
    from . import context_service

    if args.case_id:
        return context_service.case(args.project, args.case_id), 0
    return context_service.cases(args.project, limit=args.limit, cursor=args.cursor, all_items=args.all_items,
                                 kind=args.kind, module=args.module, requirement=args.requirement, query=args.query or ""), 0


def _dispatch_delete(args) -> tuple[dict, int]:
    from . import deletion

    result = (deletion.delete_cases([{"project_id": args.project, "case_id": case_id} for case_id in args.case_ids])
              if args.action == "case" else deletion.delete_runs(args.run_ids))
    return result, 2 if result["errors"] else 0


def _dispatch_knowledge(args) -> tuple[dict, int]:
    from . import context_service
    from . import knowledge as knowledge_files

    if args.action == "read":
        return context_service.read_knowledge(args.project, args.file, offset=args.offset, length=args.length,
                                              content_revision=args.revision, all_items=args.all_items), 0
    if args.action == "list":
        return context_service.knowledge(args.project, limit=args.limit, cursor=args.cursor, all_items=args.all_items, query=args.query), 0
    if args.action == "write":
        content = sys.stdin.read() if args.file == "-" else Path(
            command_input.resolve_path(args.file, command_input.base_directory(args))).read_text(encoding="utf-8-sig")
        path = args.path.removeprefix("knowledge/")
        revision = args.revision
        if revision is None and knowledge_files.file_path(args.project, path).is_file():
            revision = context_service.read_knowledge(args.project, "knowledge/" + path, length=1)["content_revision"]
        return knowledge_files.write(args.project, path, content, revision), 0
    return knowledge_files.search(args.project, args.keyword, limit=args.limit), 0


def _dispatch_failure_context(args) -> tuple[dict, int]:
    from . import failure_context

    return failure_context.read(args.project, run_id=args.run, execution_attempt_id=args.execution_attempt, case_id=args.case_id), 0


def _input_json(args):
    return command_input.read_json(args.file, command=args.command, action=getattr(args, "action", None), base=command_input.base_directory(args))


def _dispatch_asset(args) -> tuple[dict, int]:
    from . import native_assets, paging

    if args.action == "show":
        return native_assets.get(args.project, args.asset, head=args.head), 0
    if args.action == "list":
        pool = native_assets.list_assets(args.project)
        rows, page = paging.select(pool, content_revision=paging.revision(pool), query={"project": args.project},
                                   limit=args.limit, cursor=args.cursor, all_items=args.all_items)
        return {"assets": rows, "page": page}, 0
    spec = _input_json(args) if args.file else {}
    if not isinstance(spec, dict):
        raise ValueError("资产输入需要是 JSON 对象")
    source = command_input.resolve_path(args.source, command_input.base_directory(args)) if args.source else spec.pop("source", None)
    engine = args.engine or spec.pop("engine", None)
    if not source or not engine:
        raise ValueError("导入资产需要 source 和 engine；用 --source/--engine 或 JSON 提供")
    name = args.name or spec.pop("name", "")
    options = {key: spec[key] for key in ("argv", "cwd", "source_info", "expected_head", "asset_id") if key in spec}
    if args.source:
        options.setdefault("source_info", {"original_source": str((command_input.base_directory(args) / args.source).resolve())})
    return native_assets.import_asset(args.project, source, engine, name=name, **options), 0


def _dispatch_engine(args) -> tuple[dict, int]:
    from . import engines

    return {"engines": engines.list_engines() if args.action == "list" else engines.probe(args.engine)}, 0


def _dispatch_native(args) -> tuple[dict, int]:
    from . import native_reader, native_run
    from .server import jobs

    if args.action == "dispatch":
        return {"queue_dispatcher": jobs.ensure_worker()}, 0
    if args.action == "status":
        return native_reader.status(args.run, limit=args.limit, cursor=args.cursor, all_items=args.all_items, case_id=args.case_id), 0
    if args.action == "cancel":
        native_run.cancel(args.run)
        return native_reader.status(args.run), 0
    run = native_run.enqueue(args.project, args.asset, head=args.head, parameters=_input_json(args) if args.file else None,
                             host=args.host or os.environ.get("AUTOSKILL_HOST") or "generic",
                             host_session_id=args.host_session_id if args.host_session_id is not None else os.environ.get("AUTOSKILL_HOST_SESSION_ID", ""))
    if not args.wait:
        return {**run, "queue_dispatcher": jobs.ensure_worker(), "note": "已入队；用 native status 查看实际结果，并用 judge next 处理宿主判定"}, 0
    native_run.execute(run["id"])
    final = native_reader.status(run["id"])
    return final, {"Pass": 0, "Fail": 1}.get(final["status"], 2)


def _dispatch_conversation(args) -> tuple[dict, int]:
    from . import conversation_capture

    if args.action == "import":
        source = command_input.resolve_path(args.source, command_input.base_directory(args))
        return conversation_capture.import_source(args.project, source, source_format=args.format, name=args.name, expected_head=args.expected_head), 0
    if args.action == "show":
        return conversation_capture.get(args.project, args.capture, head=args.head), 0
    return conversation_capture.build_asset(args.project, args.capture, mapping=_input_json(args) if args.file else None,
                                             asset_id=args.asset_id, name=args.name, expected_head=args.expected_head), 0


def _dispatch_judge(args) -> tuple[dict, int]:
    from . import dialogue_judge

    if args.action == "status":
        return dialogue_judge.get(args.judge), 0
    if args.action == "read":
        return dialogue_judge.read_input(args.judge, offset=args.offset, length=args.length), 0
    if args.action == "next":
        return dialogue_judge.next_judgement(idempotency_key=args.idempotency_key, owner=args.owner,
                                               lease_seconds=args.lease_seconds, run_id=args.run_id), 0
    if args.action in ("heartbeat", "release"):
        options = {"lease_seconds": args.lease_seconds} if args.action == "heartbeat" else {}
        return getattr(dialogue_judge, args.action)(args.judge, attempt_id=args.attempt_id, lease_token=args.lease_token,
                                                     idempotency_key=args.idempotency_key, **options), 0
    return dialogue_judge.submit(args.judge, attempt_id=args.attempt_id, lease_token=args.lease_token,
                                  idempotency_key=args.idempotency_key, judgement=_input_json(args)), 0


def _dispatch_schedule(args) -> tuple[dict, int]:
    from .server import jobs, scheduler

    if args.action == "list":
        return scheduler.page(args.projects, offset=args.offset, limit=args.limit, all_items=args.all_items), 0
    if args.action == "create":
        spec = _input_json(args)
        spec.setdefault("host", os.environ.get("AUTOSKILL_HOST") or "generic")
        spec.setdefault("host_session_id", os.environ.get("AUTOSKILL_HOST_SESSION_ID", ""))
        return {**scheduler.create(spec), "queue_dispatcher": jobs.ensure_worker()}, 0
    if args.action == "update":
        return {**scheduler.update(args.task, _input_json(args)), "queue_dispatcher": jobs.ensure_worker()}, 0
    if args.action in ("pause", "resume"):
        result = scheduler.set_enabled(args.task, args.action == "resume", expected_revision=args.expected_revision)
        return {**result, **({"queue_dispatcher": jobs.ensure_worker()} if args.action == "resume" else {})}, 0
    if args.action == "delete":
        scheduler.delete(args.task)
        return {"deleted": args.task}, 0
    if args.action == "run":
        return {**scheduler.run_now(args.task, idempotency_key=args.idempotency_key), "queue_dispatcher": jobs.ensure_worker()}, 0
    return scheduler.get(args.task), 0


def _dispatch_data(args) -> tuple[dict, int]:
    from . import data_store

    base = command_input.base_directory(args)
    if args.action == "status":
        return data_store.status(), 0
    if args.action == "import":
        source = command_input.resolve_path(args.source, base)
        original = (base / Path(args.source).expanduser()).resolve()
        target = (base / Path(args.target).expanduser()).resolve() if args.target else None
        options = {"original_source": original} if Path(source) != original else {}
        return data_store.import_data(source, target, **options), 0
    destination = (base / Path(args.destination).expanduser()).resolve() if args.destination else None
    return data_store.export_data(destination), 0


def _dispatch_secret(args) -> tuple[dict, int]:
    """Handle the secret command without changing its result contract."""
    action = getattr(args, "action", None)
    if action == "set":
        secrets.set_secret(args.name, read_secret_value(args))
        return {"saved": args.name, "note": "已明文保存在本机；普通分享包仅在选择携带凭据时包含，完整包会包含凭据与保存的登录态"}, 0
    if action == "delete":
        secrets.delete_secret(args.name)
        return {"deleted": args.name}, 0
    return {"secrets": secrets.names()}, 0


def _dispatch_report(args) -> tuple[dict, int]:
    """Handle the report command without changing its result contract."""
    from . import reporting

    return reporting.build(args.project, args.out), 0


def _dispatch_task_report(args) -> tuple[dict, int]:
    from . import task_reports

    result = task_reports.retry(args.report_id) if args.retry else task_reports.get(args.report_id)
    if args.deliver_to or paths.delivery_dir() is not None:
        from . import deliverables

        result["delivery"] = deliverables.report_receipt(
            result, args.deliver_to, requirement=args.requirement, overwrite=args.overwrite_delivery,
        )
    return result, 2 if result["status"] == "failed" else 0


def _dispatch_pack(args) -> tuple[dict, int]:
    """Handle the pack command without changing its result contract."""
    from . import share

    if args.full:
        return share.pack_full(args.out), 0
    phrase = None
    if args.include_secrets:
        phrase = args.passphrase or os.environ.get("AUTOSKILL_PASSPHRASE")
        if not phrase:
            raise ValueError("--include-secrets 需要口令：加 --passphrase，或设置环境变量 AUTOSKILL_PASSPHRASE")
    return share.pack(args.projects or None, args.out, phrase), 0


def _dispatch_settings(args) -> tuple[dict, int]:
    """Handle the settings command without changing its result contract."""
    if args.browser:
        paths.save_settings(browser=args.browser)
    return {"browser": paths.browser_info()}, 0


def _dispatch_plan(args) -> tuple[dict, int]:
    """Handle the plan command without changing its result contract."""
    action = getattr(args, "action", None)
    from . import plan

    if action == "write":
        payload = _input_json(args)
        expected = getattr(args, "expected_cases", None)
        if expected is not None:
            plan.validate_case_count(payload, expected)
            _initialize_workspace()
        with tempfile.TemporaryDirectory(prefix="autoskill-plan-") as folder:
            source = Path(folder) / "cases.json"
            source.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            source_doc = command_input.resolve_path(args.source_doc, command_input.base_directory(args)) if args.source_doc else None
            written = plan.write(args.project, str(source), source_doc=source_doc, requirement=args.requirement)
            if args.deliver_to or paths.delivery_dir() is not None:
                from . import deliverables

                written["delivery"] = deliverables.plan_receipt(
                    projects.get(args.project), written, args.deliver_to,
                    requirement=args.requirement, overwrite=args.overwrite_delivery,
                )
            return written, 0
    if action == "mark":
        return plan.mark(args.case, args.status, args.note), 0
    if action == "link":
        from . import case_plans

        shown = plan.show()
        view = case_plans.get(shown["project"], task_context.session_id() or "")
        if view.get("task_id") != shown.get("task_id") or Path(view["folder"]).resolve() != Path(shown["skill"]).resolve():
            raise ValueError("当前会话设计表已变化，请重新读取 plan show 后关联")
        linked = case_plans.link(shown["project"], args.case, args.replay_case, session=view["session"], expected_revision=view["revision"])
        return {"case": args.case, "replay": shown["project"] + "/" + args.replay_case, "task_id": shown.get("task_id"),
                "delivery_excel": shown.get("delivery_excel"), "revision": linked["revision"],
                "next": f"autoskill run {shown['project']} --case {args.replay_case} 回放后，真实结果会写回本次用例表；继续使用同一 --session"}, 0
    return (plan.sync() if action == "sync" else plan.show()), 0


def _dispatch_import(args) -> tuple[dict, int]:
    """An existing project may be skipped normally; an unsuccessful import needs attention."""
    from . import share

    source = command_input.resolve_path(args.file, command_input.base_directory(args))
    result = share.import_pack(source, args.passphrase or os.environ.get("AUTOSKILL_PASSPHRASE"), args.overwrite)
    return result, 2 if result["errors"] else 0


def _dispatch_demo(args) -> tuple[dict, int]:
    """Handle the demo command without changing its result contract."""
    return {"installed": demo.install(args.url),
            "start_demo_site": "python examples/ticket-desk/server.py --port 8790（在 Skill 目录下）"}, 0


def _dispatch_doctor(args) -> tuple[dict, int]:
    """Handle the doctor command without changing its result contract."""
    report = doctor(args.launch)
    return report, 0 if report["ok"] else 1


def _dispatch_verify(_args) -> tuple[dict, int]:
    """Handle the verify command without changing its result contract."""
    report = verify()
    return report, 0 if report["ok"] else 1


def _dispatch_export(args) -> tuple[dict, int]:
    """Handle the export command without changing its result contract."""
    action = getattr(args, "action", None)
    if action == "postman":
        return export_postman(args.project, args.out), 0
    from .replay import codegen

    return codegen.export(args.project, args.out), 0


def _dispatch_dashboard(args) -> tuple[dict, int]:
    """Handle the dashboard command without changing its result contract."""
    from .server import app as server

    server.serve(args.port, role=args.role, host=args.host)
    return {"stopped": True}, 0


def _dispatch_execution(args) -> tuple[dict, int]:
    """Handle the execution command without changing its result contract."""
    from . import runner

    command = args.command
    if command == "run" and args.candidate:
        return _dispatch_candidate_run(args)
    if command == "login":
        auth = projects.auth(args.project)
        chosen = [auth[k] for k in ("ui_case", "api_case") if auth.get(k)]
        if not chosen:
            raise ValueError(f"项目还没有登录用例；用 autoskill record start {args.project} --as-login 录制一次登录")
        run = runner.create(args.project, chosen, "playwright", trigger="login", force_login=args.force)
        final = runner.execute(run["id"], force_login=args.force)
    else:
        chosen = args.cases
        if args.kind:
            pool = [c for c in projects.cases(args.project) if c["kind"] == args.kind and ir.is_replayable(c)]
            chosen = [c["id"] for c in pool if not args.cases or c["id"] in args.cases]
            if not chosen:
                raise ValueError("没有符合条件的可回放用例")
        run_kwargs = {"api_only": args.api_only, "inputs": _input_json(args) if args.file else None,
                      "environment_id": args.environment}
        if args.account:
            run_kwargs["account_id"] = args.account
        run = runner.create(args.project, chosen, args.engine, **run_kwargs)
        final = runner.execute(run["id"])
    summary = run_summary(final)
    if command == "run":  # the verdicts go back into the case sheet these cases came from
        from . import plan

        written = plan.sync(quiet=True, run_id=run["id"])
        if written:
            summary["plan"] = written
    return summary, {"Pass": 0, "Fail": 1}.get(final["status"], 2)


def _dispatch_candidate_run(args) -> tuple[dict, int]:
    from . import candidate_publication, runner

    task = candidate_publication.read(args.candidate)
    if task["project_id"] != args.project:
        raise ValueError("候选任务属于其他项目")
    if args.cases and set(args.cases) - {case["id"] for case in task["cases"]}:
        raise ValueError("选择包含不在当前候选任务中的用例")
    selected = [case["id"] for case in task["cases"] if (not args.kind or case["kind"] == args.kind)
                and (not args.cases or case["id"] in args.cases)]
    if not selected:
        raise ValueError("没有符合条件的候选用例")
    queued = candidate_publication.queue(args.candidate, case_ids=selected, engine=args.engine,
                                        api_only=args.api_only, inputs=_input_json(args) if args.file else None, start=False)
    completed = [runner.execute(run_id) for run_id in queued["run_ids"]]
    result = {**queued, "runs": [run_summary(run) for run in completed]}
    if completed:
        receipt = candidate_publication.receipt(completed[-1]["id"]) or {}
        result.update(receipt, publication=receipt)
    failed = any(run["status"] == "Fail" for run in completed)
    return result, 1 if failed else 2 if result.get("unpublished") else 0


def _dispatch_run_status(args) -> tuple[dict, int]:
    from . import runner, task_reports

    run = db.one("SELECT * FROM runs WHERE id = ?", (args.run_id,))
    if not run:
        raise ValueError("运行不存在")
    result = runner.public_run(run)
    try:
        result["test_report"] = task_reports.get("run_" + run["id"])
    except ValueError as error:
        result["test_report"] = {"status": "unavailable", "reason": str(error)}
    return run_summary(result, brief=args.brief), 0


def _dispatch_sync(args) -> tuple[dict, int]:
    from . import share, sync_import

    if args.action == "scan":
        return sync_import.scan(), 0
    if args.action == "status":
        return sync_import.status(), 0
    if args.action == "export":
        if hasattr(share, "pack_sync"):
            return share.pack_sync(args.projects or None, case_ids=args.cases or None, out=args.out), 0
        if hasattr(share, "export_sync_pack"):
            return share.export_sync_pack(project_ids=args.projects or None, case_ids=args.cases or None, destination=args.out), 0
        return share.pack(args.projects or None, args.out, None), 0
    source = command_input.resolve_path(args.file, command_input.base_directory(args))
    if hasattr(sync_import, "import_file"):
        result = sync_import.import_file(source, overwrite=args.overwrite)
        return result, 2 if result.get("status") == "failed" else 0
    result = share.import_pack(source, None, args.overwrite)
    return result, 2 if result.get("errors") else 0


def _dispatch_recording(args) -> tuple[dict, int]:
    """Dispatch recording operations and the existing assertion fallback."""
    command, action = args.command, getattr(args, "action", None)
    from .recorder import session

    if command == "record":
        if action == "start":
            return session.start(args.project, login=not args.no_login, as_login=args.as_login, url=args.url, reuse=args.reuse), 0
        if action == "stop":
            return session.stop(args.title, args.module, args.category, args.plan), 0
        return getattr(session, action)(), 0
    if command == "browser":
        return session.browser(args.args), 0
    options = {key: value for key, value in (("timeout_seconds", args.timeout), ("stable_for_seconds", args.stable_for), ("mode", args.mode)) if value is not None}
    if args.from_json:
        options["transition_from"] = json.loads(args.from_json)
    result = session.check(args.kind, args.target, args.expected, args.attribute, **options)
    return result, 1 if result.get("passed") is False else 0


def dispatch(args) -> tuple[dict, int]:
    """Route one parsed CLI command to its named handler."""
    handlers = {
        "project": _dispatch_project,
        "context": _dispatch_context,
        "cases": _dispatch_cases,
        "delete": _dispatch_delete,
        "knowledge": _dispatch_knowledge,
        "failure-context": _dispatch_failure_context,
        "asset": _dispatch_asset,
        "engine": _dispatch_engine,
        "native": _dispatch_native,
        "conversation": _dispatch_conversation,
        "judge": _dispatch_judge,
        "schedule": _dispatch_schedule,
        "data": _dispatch_data,
        "secret": _dispatch_secret,
        "report": _dispatch_report,
        "task-report": _dispatch_task_report,
        "pack": _dispatch_pack,
        "settings": _dispatch_settings,
        "plan": _dispatch_plan,
        "import": _dispatch_import,
        "demo": _dispatch_demo,
        "doctor": _dispatch_doctor,
        "verify": _dispatch_verify,
        "export": _dispatch_export,
        "dashboard": _dispatch_dashboard,
        "login": _dispatch_execution,
        "run": _dispatch_execution,
        "run-status": _dispatch_run_status,
        "sync": _dispatch_sync,
    }
    handler = handlers.get(args.command, _dispatch_recording)
    if args.command in ("record", "browser", "check"):
        with session_lock():
            return handler(args)
    return handler(args)


def delegate(args, argv: list[str], reason: str) -> int:
    """Run this command through the local service and relay exactly what it printed."""
    from . import bridge

    port, why = bridge.service()
    if port is None:
        return emit({"error": bridge.restricted_message(reason, why)}, 2)
    argv, stdin_text, attachments = command_input.for_bridge(args, argv)
    reply = bridge.forward(port, argv, stdin_text, caller_cwd=str(command_input.base_directory(args)), attachments=attachments)
    sys.stdout.write(reply.get("stdout", ""))
    sys.stderr.write(reply.get("stderr", ""))
    return int(reply.get("exit", 2))


def undo_msys(args) -> None:
    """Restore arguments Git Bash rewrote from "/x" to "<Git root>/x". Only for values that are never file paths."""
    root = (os.environ.get("AUTOSKILL_MSYS_ROOT") or "").rstrip("/")
    if not root:
        return

    def fix(value):
        if isinstance(value, str) and root.lower() in value.lower():
            import re

            return re.sub(re.escape(root) + "(?=/)", "", value, flags=re.IGNORECASE)
        return value

    if args.command == "check":
        args.target, args.expected = fix(args.target), fix(args.expected)
    elif args.command == "browser":
        args.args = [fix(a) for a in args.args]
    elif args.command == "record" and getattr(args, "url", None):
        args.url = fix(args.url)
    args.session = fix(args.session)


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    argv = list(sys.argv[1:] if argv is None else argv)
    try:
        # Only the run subparser reads engine choices. Direct parser() callers get the full parser.
        args = parser(include_run_engines="run" in argv).parse_args(argv)
        undo_msys(args)
        command_input.runtime_context(args.runtime_context or os.environ.get("AUTOSKILL_RUNTIME_CONTEXT"))
        if args.host_session is not None:
            os.environ["AUTOSKILL_HOST_SESSION_ID"] = args.host_session
    except ValueError as error:
        return emit({"error": str(error), "code": "validation_error"}, 2)
    identity = args.session if args.session is not None else task_context.session_id()
    with task_context.use_session(identity):
        return _main(args, argv)


def _initialize_workspace() -> None:
    from . import data_store

    data_store.ensure_initialized()
    db.init()


def _main(args, argv: list[str]) -> int:
    """Execute one command after the caller's session identity has been selected."""
    if getattr(args, "headless", False) or getattr(args, "headed", False):
        os.environ["AUTOSKILL_HEADED"] = "0" if getattr(args, "headless", False) else "1"
    real_stdout = sys.stdout
    try:
        mode = os.environ.get("AUTOSKILL_BRIDGE", "auto")
        bound_data_status = (args.command == "data" and args.action == "status"
                             and (args.runtime_context or os.environ.get("AUTOSKILL_RUNTIME_CONTEXT")))
        if bound_data_status and mode != "off":
            return delegate(args, argv, "当前命令已绑定 autoSkill 后台数据目录")
        local_data = args.command == "data" and mode != "on"
        if args.command != "dashboard" and mode != "off" and not local_data:
            reason = "已设置 AUTOSKILL_BRIDGE=on" if mode == "on" else paths.restricted()
            if reason:
                return delegate(args, argv, reason)
        # A counted plan validates its input before creating any workspace or sheet.
        counted_plan = args.command == "plan" and args.action == "write" and args.expected_cases is not None
        if args.command not in ("data", "dashboard") and not counted_plan:
            _initialize_workspace()
        if args.command != "dashboard":  # the dashboard is long-running and talks to a person
            sys.stdout = sys.stderr  # anything a library prints goes to stderr; stdout carries the JSON only
        try:
            result, code = dispatch(args)
        finally:
            sys.stdout = real_stdout
    except Exception as error:  # noqa: BLE001  # Unexpected command failures must still produce one JSON response.
        from .recorder.agent import AgentError
        from .recorder.session import RecordError

        if isinstance(error, (ValueError, PermissionError, RecordError, AgentError)):
            return emit({"error": str(error), "code": getattr(error, "code", "validation_error"), "details": getattr(error, "details", {})}, 2)
        import traceback

        traceback.print_exc(file=sys.stderr)
        if isinstance(error, OSError) or type(error).__module__ == "sqlite3":
            reason = "" if args.command == "data" else paths.restricted()
            message = (f"读写 autoSkill 数据失败（{reason}）" if reason else "读写 autoSkill 数据失败") + f"：{type(error).__name__}: {error}"
        else:
            message = f"autoSkill 内部错误：{type(error).__name__}: {error}（详细信息在标准错误输出里）"
        return emit({"error": message[:600]}, 2)
    return emit(result, code)


__all__ = tuple(name for name in __dir__() if not name.startswith("_"))


if __name__ == "__main__":
    sys.exit(main())
