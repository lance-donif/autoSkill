"""autoSkill v3 engine: Playwright explorer, cold-start verifier, and isomorphic dashboard server."""
from __future__ import annotations

import importlib.util
import os
import shutil
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from starlette.applications import Starlette
from starlette.responses import HTMLResponse, JSONResponse
from starlette.routing import Route

from .core import RunContext, StateDB, export_specs_to_excel, lint_case_file, load_project_config


def _chromium_kwargs(headed: bool = False) -> dict[str, Any]:
    kw: dict[str, Any] = {"headless": not headed, "args": ["--no-sandbox"]}
    ch = os.environ.get("AUTOSKILL_CHROMIUM") or "/usr/bin/chromium"
    if Path(ch).exists():
        kw["executable_path"] = ch
    return kw


def explore_page(project_dir: str | Path, target_url: str = "", env_name: str | None = None) -> dict[str, Any]:
    cfg = load_project_config(project_dir)
    env = cfg.get_env(env_name)
    url = target_url or env.ui_base_url
    if url.startswith("/"):
        url = f"{env.ui_base_url}{url}"
    api_calls: list[dict[str, Any]] = []
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        browser = p.chromium.launch(**_chromium_kwargs(False))
        ctx = browser.new_context(ignore_https_errors=env.insecure_tls, viewport={"width": 1920, "height": 1080})
        page = ctx.new_page()
        page.on("response", lambda r: api_calls.append({"method": r.request.method, "url": r.url, "status": r.status}) if r.request.resource_type in ("xhr", "fetch") else None)
        page.goto(url, timeout=env.timeout_ms, wait_until="domcontentloaded")
        page.wait_for_timeout(1200)
        title, final_url = page.title(), page.url
        controls = page.evaluate("""() => Array.from(document.querySelectorAll('a,button,input,select,textarea,[role="button"]')).slice(0,80).map(el => {
            const r = el.getBoundingClientRect();
            return {tag:el.tagName.toLowerCase(), type:el.getAttribute('type')||'', id:el.id||'', name:el.getAttribute('name')||'',
                    text:(el.innerText||el.value||el.getAttribute('placeholder')||'').trim().slice(0,60), href:el.getAttribute('href')||'', visible:r.width>0&&r.height>0};
        })""")
        browser.close()
    return {"url": final_url, "title": title, "controls_count": len(controls), "controls": controls, "api_calls": api_calls[:40]}


def run_verify(project_dir: str | Path, *, env_name: str | None = None, scope: str = "all", target_case: str | None = None, promote: bool = True, headed: bool = False) -> dict[str, Any]:
    root = Path(project_dir).resolve()
    cfg = load_project_config(root)
    env = cfg.get_env(env_name)
    db = StateDB(root / ".autoskill" / "state.db")
    run_id = f"run-{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}-{uuid.uuid4().hex[:6]}"
    started_at, t0 = datetime.now(timezone.utc).isoformat(), time.perf_counter()

    dirs = ([root / "cases" / "verified"] if scope in ("all", "verified") else []) + ([root / "cases" / "draft"] if scope in ("all", "draft") else [])
    files = [f for d in dirs if d.exists() for f in sorted(d.glob("*.py")) if not target_case or target_case in f.stem or target_case == str(f)]

    results, shared_store = [], {}
    ev_dir = root / ".autoskill" / "evidence" / run_id
    ev_dir.mkdir(parents=True, exist_ok=True)

    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        browser = p.chromium.launch(**_chromium_kwargs(headed))
        bctx = browser.new_context(ignore_https_errors=env.insecure_tls, viewport={"width": 1920, "height": 1080})
        page = bctx.new_page()
        page.set_default_timeout(env.timeout_ms)
        for py_file in files:
            is_draft, file_ok = py_file.parent.name == "draft", True
            lint_errs = lint_case_file(py_file)
            if lint_errs:
                results.append({"case_id": py_file.stem, "title": py_file.stem, "module": py_file.stem, "priority": "P1", "status": "blocked", "duration_ms": 0, "message": "; ".join(lint_errs), "evidence_path": ""})
                continue
            try:
                spec = importlib.util.spec_from_file_location(f"autoskill_case_{py_file.stem}", py_file)
                mod = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(mod)  # type: ignore[union-attr]
                funcs = [(n, getattr(mod, n)) for n in dir(mod) if n.startswith("test_") and callable(getattr(mod, n))]
            except Exception as exc:
                results.append({"case_id": py_file.stem, "title": py_file.stem, "module": py_file.stem, "priority": "P1", "status": "blocked", "duration_ms": 0, "message": f"Import error: {exc}", "evidence_path": ""})
                continue
            for fn_name, fn in funcs:
                cid = getattr(fn, "case_id", None) or fn_name.removeprefix("test_").upper()
                ctx = RunContext(cfg, env, bctx, page, shared_store)
                c0, status, msg, ev = time.perf_counter(), "pass", "OK", ""
                try:
                    ret = fn(ctx)
                    if isinstance(ret, str) and ret:
                        msg = ret
                except AssertionError as exc:
                    status, file_ok, msg = "fail", False, str(exc) or "Assertion failed"
                except Exception as exc:
                    status, file_ok, msg = "fail", False, f"{type(exc).__name__}: {exc}"
                if status != "pass":
                    shot = ev_dir / f"{cid}.png"
                    try:
                        page.screenshot(path=str(shot), full_page=False)
                        ev = str(shot)
                    except Exception:
                        pass
                results.append({
                    "case_id": cid, "title": getattr(fn, "title", None) or fn_name,
                    "module": getattr(fn, "module", None) or py_file.stem, "priority": getattr(fn, "priority", None) or "P1",
                    "expected": getattr(fn, "expected", ""), "status": status, "duration_ms": int((time.perf_counter() - c0) * 1000),
                    "message": msg, "evidence_path": ev,
                })
            if promote and is_draft and file_ok and funcs:
                shutil.move(str(py_file), str(root / "cases" / "verified" / py_file.name))
        browser.close()

    total_ms, finished_at = int((time.perf_counter() - t0) * 1000), datetime.now(timezone.utc).isoformat()
    db.record_run(run_id=run_id, project_id=cfg.project, env_name=env.name, started_at=started_at, finished_at=finished_at, duration_ms=total_ms, results=results)
    deliver_dir, stamp = root / "deliverables", datetime.now().strftime("%Y%m%d-%H%M")
    deliver_dir.mkdir(parents=True, exist_ok=True)
    pass_c, fail_c, blk_c = (sum(1 for r in results if r["status"] == k) for k in ("pass", "fail", "blocked"))
    rep_lines = [f"# 测试报告 - {cfg.project} ({env.name})", "", f"- **批次 ID**: `{run_id}` | **耗时**: {total_ms/1000:.2f}s",
                 f"- **ISTQB 统计**: 总用例 {len(results)} | 本次执行 {len(results)} | 通过 {pass_c} | 失败 {fail_c} | 受阻 {blk_c} | 未执行 0", "",
                 "| 用例编号 | 模块 | 优先级 | 标题 | 状态 | 耗时(ms) | 实际结果 |", "| --- | --- | --- | --- | --- | --- | --- |"]
    for r in results:
        rep_lines.append(f"| {r['case_id']} | {r['module']} | {r['priority']} | {r['title']} | {r['status'].upper()} | {r['duration_ms']} | {r['message'].replace(chr(10),' ').replace('|','/')[:120]} |")
    report_path = deliver_dir / f"测试报告-{stamp}.md"
    report_path.write_text("\n".join(rep_lines), encoding="utf-8")
    bugs_path = deliver_dir / f"Bug清单-{stamp}.md"
    bugs = [r for r in results if r["status"] in ("fail", "blocked")]
    bugs_path.write_text("\n".join([f"# Bug 清单 - {cfg.project} ({env.name})", ""] + (
        ["本次运行无失败或受阻用例。"] if not bugs else [f"## {b['case_id']} - {b['title']}\n- **状态**: {b['status'].upper()}\n- **预期**: {b.get('expected') or '(见 Spec)'}\n- **实际**: {b['message']}\n- **截图**: `{b['evidence_path'] or '无'}`\n" for b in bugs]
    )), encoding="utf-8")
    excel_path = export_specs_to_excel(root, cfg.project, {r["case_id"]: {"status": r["status"].capitalize(), "message": r["message"]} for r in results})
    db.close()
    return {"ok": fail_c == 0 and blk_c == 0, "run_id": run_id, "project": cfg.project, "env": env.name, "duration_ms": total_ms,
            "total": len(results), "pass": pass_c, "fail": fail_c, "blocked": blk_c,
            "deliverables": {"excel": str(excel_path), "report": str(report_path), "bugs": str(bugs_path)}, "results": results}


DASHBOARD_HTML = """<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><title>autoSkill v3 · 同构测试与巡检平台</title>
<style>body{font-family:-apple-system,sans-serif;margin:0;background:#f5f7fa;color:#1f2937}header{background:#111827;color:#fff;padding:14px 24px;display:flex;justify-content:space-between}main{max-width:1180px;margin:20px auto;padding:0 16px}.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:18px}.card{background:#fff;border-radius:10px;padding:16px;box-shadow:0 1px 3px rgba(0,0,0,.08)}.num{font-size:28px;font-weight:700;margin-top:6px}.tabs{display:flex;gap:8px;margin-bottom:12px}.tabs button{border:1px solid #d1d5db;background:#fff;padding:8px 14px;border-radius:8px;cursor:pointer}.tabs button.active{background:#2563eb;color:#fff;border-color:#2563eb}table{width:100%;border-collapse:collapse;background:#fff;border-radius:10px;overflow:hidden}th,td{padding:10px 12px;border-bottom:1px solid #e5e7eb;text-align:left;font-size:13px}.badge{padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600}.pass{background:#dcfce7;color:#166534}.fail{background:#fee2e2;color:#991b1b}</style></head>
<body><header><div><strong>autoSkill v3</strong> · 本地/云端同构巡检平台</div><div id="lat" style="font-size:12px">查询: -</div></header><main><div class="cards" id="cards"></div><div class="tabs"><button class="active" onclick="tab('cases',this)">用例资产</button><button onclick="tab('runs',this)">巡检记录</button><button onclick="tab('bugs',this)">Bug清单</button><button onclick="tab('load',this)">压测记录</button><button onclick="tab('schedules',this)">定时巡检</button></div><div id="tbl"></div></main>
<script>async function fj(u){const t=performance.now(),r=await fetch(u),d=await r.json();document.getElementById('lat').textContent=`接口响应: ${(performance.now()-t).toFixed(1)} ms`;return d;}
async function init(){const s=(await fj('/api/overview')).summary||{};document.getElementById('cards').innerHTML=`<div class="card"><div>总用例</div><div class="num">${s.total||0}</div></div><div class="card"><div>通过</div><div class="num" style="color:#16a34a">${s.pass_count||0}</div></div><div class="card"><div>失败</div><div class="num" style="color:#dc2626">${s.fail_count||0}</div></div><div class="card"><div>受阻</div><div class="num" style="color:#d97706">${s.blocked_count||0}</div></div>`;tab('cases',document.querySelector('.tabs button'));}
async function tab(t,b){document.querySelectorAll('.tabs button').forEach(x=>x.classList.remove('active'));if(b)b.classList.add('active');const w=document.getElementById('tbl');
if(t==='cases'){const d=await fj('/api/cases?page=1&page_size=50');w.innerHTML=`<table><tr><th>编号</th><th>环境</th><th>模块</th><th>状态</th><th>耗时</th><th>结果</th></tr>`+d.items.map(r=>`<tr><td>${r.case_id}</td><td>${r.env_name}</td><td>${r.module}</td><td><span class="badge ${r.status}">${r.status}</span></td><td>${r.duration_ms}ms</td><td>${r.message}</td></tr>`).join('')+`</table>`;}
else if(t==='runs'){const d=await fj('/api/runs?page=1&page_size=20');w.innerHTML=`<table><tr><th>批次</th><th>环境</th><th>总数</th><th>通过</th><th>失败</th><th>耗时</th></tr>`+d.items.map(r=>`<tr><td>${r.run_id}</td><td>${r.env_name}</td><td>${r.total_cases}</td><td>${r.pass_count}</td><td>${r.fail_count}</td><td>${r.duration_ms}ms</td></tr>`).join('')+`</table>`;}
else if(t==='bugs'){const d=await fj('/api/bugs');w.innerHTML=`<table><tr><th>Bug</th><th>用例</th><th>环境</th><th>状态</th><th>实际</th></tr>`+d.items.map(r=>`<tr><td>${r.bug_id}</td><td>${r.case_id}</td><td>${r.env_name}</td><td>${r.status}</td><td>${r.actual}</td></tr>`).join('')+`</table>`;}
else if(t==='load'){const d=await fj('/api/load-tests');w.innerHTML=`<table><tr><th>ID</th><th>引擎</th><th>目标</th><th>并发</th><th>请求数</th><th>RPS</th><th>P95(ms)</th></tr>`+d.items.map(r=>`<tr><td>${r.load_id}</td><td>${r.engine}</td><td>${r.url}</td><td>${r.users}</td><td>${r.requests}</td><td>${r.rps}</td><td>${r.p95_ms}</td></tr>`).join('')+`</table>`;}
else{const d=await fj('/api/schedules');w.innerHTML=`<div style="margin-bottom:10px"><input id="sch_env" value="default" placeholder="环境"/> <input id="sch_min" type="number" value="60" style="width:70px"/> 分钟 <button onclick="addSch()">新增定时巡检</button></div><table><tr><th>ID</th><th>环境</th><th>周期(分)</th><th>范围</th><th>状态</th><th>操作</th></tr>`+d.items.map(r=>`<tr><td>${r.schedule_id}</td><td>${r.env_name}</td><td>${r.interval_min}</td><td>${r.scope}</td><td>${r.enabled?'启用':'停用'}</td><td><button onclick="delSch('${r.schedule_id}')">删除</button></td></tr>`).join('')+`</table>`;}}
async function addSch(){await fetch('/api/schedules',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({env_name:document.getElementById('sch_env').value,interval_min:+document.getElementById('sch_min').value})});tab('schedules');}
async function delSch(id){await fetch('/api/schedules/'+id,{method:'DELETE'});tab('schedules');}
init();</script></body></html>"""




def _create_schedule(project_dir: str | Path, db: StateDB):
    async def endpoint(request):
        body = await request.json()
        cfg = load_project_config(project_dir)
        res = db.add_schedule(
            cfg.project,
            str(body.get("env_name") or cfg.default_env),
            int(body.get("interval_min") or 60),
            str(body.get("scope") or "verified"),
        )
        return JSONResponse({"ok": True, **res})
    return endpoint


def _delete_schedule(db: StateDB):
    async def endpoint(request):
        db.delete_schedule(request.path_params["schedule_id"])
        return JSONResponse({"ok": True})
    return endpoint


def create_app(project_dir: str | Path) -> Starlette:
    root = Path(project_dir).resolve()
    root.mkdir(parents=True, exist_ok=True)
    db = StateDB(root / ".autoskill" / "state.db")

    def timed(fn, *args, **kwargs):
        t0 = time.perf_counter()
        res = fn(*args, **kwargs)
        if isinstance(res, dict):
            res["query_ms"] = round((time.perf_counter() - t0) * 1000, 2)
        return JSONResponse(res)

    return Starlette(routes=[
        Route("/", lambda _r: HTMLResponse(DASHBOARD_HTML)),
        Route("/api/status", lambda _r: JSONResponse({"name": "autoSkill", "version": "3.0.0", "instance": os.environ.get("AUTOSKILL_INSTANCE_ID", ""), "workspace": str(root)})),
        Route("/api/overview", lambda r: timed(db.get_overview, r.query_params.get("project_id"), r.query_params.get("env"))),
        Route("/api/cases", lambda r: timed(db.list_cases_paginated, r.query_params.get("project_id"), r.query_params.get("env"), r.query_params.get("status"), int(r.query_params.get("page", 1)), int(r.query_params.get("page_size", 20)))),
        Route("/api/runs", lambda r: timed(db.list_runs_paginated, r.query_params.get("project_id"), int(r.query_params.get("page", 1)), int(r.query_params.get("page_size", 20)))),
        Route("/api/bugs", lambda r: timed(lambda pid: {"items": db.list_bugs(pid)}, r.query_params.get("project_id"))),
        Route("/api/load-tests", lambda r: timed(lambda pid: {"items": db.list_load_runs(pid)}, r.query_params.get("project_id"))),
        Route("/api/schedules", lambda r: timed(lambda pid: {"items": db.list_schedules(pid)}, r.query_params.get("project_id")), methods=["GET"]),
        Route("/api/schedules", _create_schedule(project_dir, db), methods=["POST"]),
        Route("/api/schedules/{schedule_id}", _delete_schedule(db), methods=["DELETE"]),
    ])
