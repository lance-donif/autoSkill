"""Minimal 5-command CLI for autoSkill v3."""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


from .addons import export_postman, export_selenium, run_load_test, solve_captcha
from .core import StateDB, _load_yaml_or_json, export_bundle, import_bundle, init_project_files, lint_project_cases, load_project_config, write_spec_and_excel
from .engine import create_app, explore_page, run_verify


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="autoskill", description="autoSkill v3 CLI")
    parser.add_argument("--project-dir", default=".", help="Project root directory (contains autoskill.yaml)")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_init = sub.add_parser("init", help="Initialize autoskill.yaml and workspace folders")
    p_init.add_argument("--name", required=True)
    p_init.add_argument("--url", required=True)
    p_init.add_argument("--api-url", default="")
    p_init.add_argument("--insecure-tls", action="store_true")

    p_spec = sub.add_parser("spec", help="Write YAML spec + 14-column Excel with depth linter")
    p_spec.add_argument("--file", required=True)
    p_spec.add_argument("--strict", action="store_true")

    p_exp = sub.add_parser("explore", help="Explore page controls and XHR/Fetch APIs")
    p_exp.add_argument("--url", default="")
    p_exp.add_argument("--env", default=None)

    p_ver = sub.add_parser("verify", help="Run cold-start Playwright tests, promote passing cases")
    p_ver.add_argument("--env", default=None)
    p_ver.add_argument("--scope", choices=["all", "draft", "verified"], default="all")
    p_ver.add_argument("--case", default=None)
    p_ver.add_argument("--no-promote", action="store_true")
    p_ver.add_argument("--headed", action="store_true")

    p_sync = sub.add_parser("sync", help="Export/import portable ZIP bundle (no secrets)")
    sync_sub = p_sync.add_subparsers(dest="sync_cmd", required=True)
    p_ez = sync_sub.add_parser("export")
    p_ez.add_argument("-o", "--output", required=True)
    p_iz = sync_sub.add_parser("import")
    p_iz.add_argument("bundle")
    p_iz.add_argument("--overwrite", action="store_true")

    sub.add_parser("lint", help="Run AST linter on cases/draft and cases/verified")
    p_exp_out = sub.add_parser("export", help="Export Postman collection or standalone Selenium script")
    p_exp_out.add_argument("--format", choices=["postman", "selenium"], required=True)
    p_exp_out.add_argument("-o", "--output", required=True)
    p_exp_out.add_argument("--env", default=None)

    p_load = sub.add_parser("load", help="Run Locust/HTTP load test")
    p_load.add_argument("--url", default="/")
    p_load.add_argument("--users", type=int, default=10)
    p_load.add_argument("--duration", type=int, default=5)
    p_load.add_argument("--env", default=None)

    p_cap = sub.add_parser("captcha", help="Recognize alphanumeric captcha offline via ONNX")
    p_cap.add_argument("image")

    p_sch = sub.add_parser("schedule", help="Manage scheduled regression runs")
    sch_sub = p_sch.add_subparsers(dest="sch_cmd", required=True)
    p_sa = sch_sub.add_parser("add")
    p_sa.add_argument("--env", default=None)
    p_sa.add_argument("--interval", type=int, default=60)
    p_sa.add_argument("--scope", default="verified")
    sch_sub.add_parser("list")
    p_sd = sch_sub.add_parser("remove")
    p_sd.add_argument("schedule_id")

    p_srv = sub.add_parser("serve", help="Start isomorphic local/cloud dashboard")
    p_srv.add_argument("--host", default="127.0.0.1")
    p_srv.add_argument("--port", type=int, default=8788)

    args = parser.parse_args(argv)
    pdir = Path(args.project_dir).resolve()

    if args.cmd == "init":
        cfg = init_project_files(pdir, args.name, args.url, args.api_url, args.insecure_tls)
        print(json.dumps({"ok": True, "config": str(cfg)}, ensure_ascii=False))
        return 0
    if args.cmd == "spec":
        cfg = load_project_config(pdir)
        res = write_spec_and_excel(pdir, cfg.project, _load_yaml_or_json(Path(args.file).read_text(encoding="utf-8")), strict=args.strict)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res.get("ok") else 1
    if args.cmd == "explore":
        print(json.dumps(explore_page(pdir, target_url=args.url, env_name=args.env), ensure_ascii=False, indent=2))
        return 0
    if args.cmd == "verify":
        res = run_verify(pdir, env_name=args.env, scope=args.scope, target_case=args.case, promote=not args.no_promote, headed=args.headed)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res.get("ok") else 1
    if args.cmd == "sync":
        res = export_bundle(pdir, args.output) if args.sync_cmd == "export" else import_bundle(pdir, args.bundle, overwrite=args.overwrite)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res.get("ok") else 1
    if args.cmd == "lint":
        res = lint_project_cases(pdir)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res.get("ok") else 1
    if args.cmd == "export":
        res = export_postman(pdir, args.output, args.env) if args.format == "postman" else export_selenium(pdir, args.output, args.env)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0
    if args.cmd == "load":
        print(json.dumps(run_load_test(pdir, target_path=args.url, users=args.users, duration_s=args.duration, env_name=args.env), ensure_ascii=False, indent=2))
        return 0
    if args.cmd == "captcha":
        print(json.dumps(solve_captcha(args.image), ensure_ascii=False, indent=2))
        return 0
    if args.cmd == "schedule":
        cfg = load_project_config(pdir)
        db = StateDB(pdir / ".autoskill" / "state.db")
        if args.sch_cmd == "add":
            res = db.add_schedule(cfg.project, args.env or cfg.default_env, args.interval, args.scope)
        elif args.sch_cmd == "list":
            res = {"items": db.list_schedules(cfg.project)}
        else:
            db.delete_schedule(args.schedule_id)
            res = {"ok": True}
        db.close()
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0
    if args.cmd == "serve":
        import uvicorn
        uvicorn.run(create_app(pdir, port=args.port), host=args.host, port=args.port)
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main())
