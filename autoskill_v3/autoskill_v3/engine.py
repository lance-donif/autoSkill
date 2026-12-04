"""autoSkill v3 engine: Playwright explorer, cold-start verifier, and isomorphic dashboard server."""
from __future__ import annotations

import importlib.util
import os
import shutil
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from starlette.applications import Starlette
from starlette.responses import HTMLResponse, JSONResponse
from starlette.routing import Route

from .core import RunContext, StateDB, export_specs_to_excel, lint_case_file, load_project_config
from .host import HostBridge, launch_chromium


def explore_page(project_dir: str | Path, target_url: str = "", env_name: str | None = None) -> dict[str, Any]:
    cfg = load_project_config(project_dir)
    env = cfg.get_env(env_name)
    url = target_url or env.ui_base_url
    if url.startswith("/"):
        url = f"{env.ui_base_url}{url}"
    api_calls: list[dict[str, Any]] = []
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        browser = launch_chromium(p, False)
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


def run_verify(project_dir: str | Path, *, env_name: str | None = None, scope: str = "all", target_case: str | None = None, promote: bool = True, headed: bool = False, should_cancel: Any = None, run_id: str | None = None) -> dict[str, Any]:
    root = Path(project_dir).resolve()
    cfg = load_project_config(root)
    env = cfg.get_env(env_name)
    db = StateDB(root / ".autoskill" / "state.db")
    run_id = run_id or f"run-{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}-{uuid.uuid4().hex[:6]}"
    started_at, t0 = datetime.now(timezone.utc).isoformat(), time.perf_counter()

    dirs = ([root / "cases" / "verified"] if scope in ("all", "verified") else []) + ([root / "cases" / "draft"] if scope in ("all", "draft") else [])
    files = [f for d in dirs if d.exists() for f in sorted(d.glob("*.py")) if not target_case or target_case in f.stem or target_case == str(f)]

    results, shared_store = [], {}
    cancelled = False
    ev_dir = root / ".autoskill" / "evidence" / run_id
    ev_dir.mkdir(parents=True, exist_ok=True)

    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        browser = launch_chromium(p, headed)
        bctx = browser.new_context(ignore_https_errors=env.insecure_tls, viewport={"width": 1920, "height": 1080})
        page = bctx.new_page()
        page.set_default_timeout(env.timeout_ms)
        for py_file in files:
            if should_cancel and should_cancel():
                cancelled = True
                break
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
                if should_cancel and should_cancel():
                    cancelled = True
                    break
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
            if promote and is_draft and file_ok and funcs and not cancelled:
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
    return {"ok": fail_c == 0 and blk_c == 0 and not cancelled, "cancelled": cancelled, "run_id": run_id, "project": cfg.project, "env": env.name, "duration_ms": total_ms,
            "total": len(results), "pass": pass_c, "fail": fail_c, "blocked": blk_c,
            "deliverables": {"excel": str(excel_path), "report": str(report_path), "bugs": str(bugs_path)}, "results": results}


DASHBOARD_HTML = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>autoSkill v3 · 同构测试与巡检平台</title>
<style>
:root{color-scheme:light dark;--bg:#f5f7fa;--panel:#fff;--ink:#1f2937;--muted:#6b7280;--line:#e5e7eb;--accent:#2563eb;--pass:#166534;--pass-bg:#dcfce7;--fail:#991b1b;--fail-bg:#fee2e2;--blocked:#92400e;--blocked-bg:#fef3c7}
@media(prefers-color-scheme:dark){:root{--bg:#111827;--panel:#1f2937;--ink:#f3f4f6;--muted:#9ca3af;--line:#374151;--accent:#60a5fa;--pass:#86efac;--pass-bg:#14532d;--fail:#fca5a5;--fail-bg:#7f1d1d;--blocked:#fcd34d;--blocked-bg:#78350f}}
*{box-sizing:border-box}
body{font-family:-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;margin:0;background:var(--bg);color:var(--ink);font-size:14px;line-height:1.55}
header{background:var(--panel);border-bottom:1px solid var(--line);padding:14px 24px;display:flex;flex-wrap:wrap;gap:12px;justify-content:space-between;align-items:baseline}
header strong{font-size:16px}
header .meta{color:var(--muted);font-size:12px}
main{max-width:1180px;margin:20px auto;padding:0 16px 48px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:18px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px}
.card .label{color:var(--muted);font-size:12px}
.card .num{font-size:26px;font-weight:700;margin-top:4px}
section{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px;margin-bottom:16px}
section h2{margin:0 0 10px;font-size:15px}
.tabs{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px}
.tabs button{font:inherit;color:inherit;background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:7px 14px;cursor:pointer}
.tabs button[aria-selected="true"]{background:var(--accent);border-color:var(--accent);color:#fff}
table{width:100%;border-collapse:collapse}
th,td{padding:9px 10px;border-bottom:1px solid var(--line);text-align:left;font-size:13px;vertical-align:top}
th{color:var(--muted);font-weight:600;white-space:nowrap}
tbody tr:last-child td{border-bottom:0}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600}
.badge.pass{background:var(--pass-bg);color:var(--pass)}
.badge.fail{background:var(--fail-bg);color:var(--fail)}
.badge.blocked{background:var(--blocked-bg);color:var(--blocked)}
.badge.idle{background:var(--line);color:var(--muted)}
.muted{color:var(--muted)}
.wrap{overflow-wrap:anywhere}
.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px}
button.act{font:inherit;color:inherit;background:transparent;border:1px solid var(--line);border-radius:7px;padding:4px 9px;cursor:pointer}
input{font:inherit;color:inherit;background:var(--panel);border:1px solid var(--line);border-radius:7px;padding:5px 8px}
#status{color:var(--muted);font-size:12px;margin:0 0 12px}
.empty{color:var(--muted);padding:6px 2px}
</style>
</head>
<body>
<header><strong>autoSkill v3 · 本地/云端同构巡检平台</strong><span class="meta" id="lat">接口响应: -</span></header>
<main>
  <div class="tabs" id="tabs" role="tablist"></div>
  <p id="status" role="status"></p>
  <div id="view" role="tabpanel"></div>
</main>
<script>
const TABS=[['overview','概览'],['cases','用例资产'],['runs','巡检记录'],['bugs','Bug 清单'],['load','压测记录'],['schedules','定时巡检']];
const LABELS={pass:'通过',fail:'失败',blocked:'受阻',open:'未关闭',closed:'已关闭',queued:'排队中',running:'执行中',cancelling:'正在取消',completed:'已完成',cancelled:'已取消',failed:'失败',interrupted:'被中断'};
const TONE={pass:'pass',completed:'pass',fail:'fail',failed:'fail',blocked:'blocked',open:'blocked'};
const el=(tag,props={},children=[])=>{const n=document.createElement(tag);for(const [k,v] of Object.entries(props)){if(k==='class')n.className=v;else if(k==='text')n.textContent=v;else n.setAttribute(k,v);}for(const c of [].concat(children))if(c)n.append(c);return n;};
const badge=(s)=>el('span',{class:'badge '+(TONE[s]||'idle'),text:LABELS[s]||s||'未记录'});
const table=(cols,rows)=>rows.length?el('table',{},[el('thead',{},el('tr',{},cols.map(([t])=>el('th',{text:t})))),el('tbody',{},rows.map((cells)=>el('tr',{},cells.map((c)=>el('td',{class:'wrap'},c))))]):el('p',{class:'empty',text:'没有记录。'});
const card=(label,value)=>el('div',{class:'card'},[el('div',{class:'label',text:label}),el('div',{class:'num',text:String(value??'-')})]);
async function get(path){const t=performance.now();const r=await fetch(path,{cache:'no-store'});const d=await r.json();document.getElementById('lat').textContent='接口响应: '+(performance.now()-t).toFixed(1)+' ms';if(!r.ok||d.ok===false)throw new Error((d.error&&d.error.message)||d.message||('HTTP '+r.status));return d;}
async function send(method,path,body){const r=await fetch(path,{method,headers:{'content-type':'application/json'},body:body?JSON.stringify(body):undefined});const d=await r.json().catch(()=>({}));if(!r.ok||d.ok===false)throw new Error((d.error&&d.error.message)||d.message||('HTTP '+r.status));return d;}
const trigger=(v)=>({dsh:'宿主工具',schedule:'定时巡检',cli:'命令行'}[v]||v||'未知');
let STATE=null;

async function overview(){
  const s=await get('/api/host/state');
  STATE=s;
  const sum=s.summary||{};
  const nodes=[el('div',{class:'cards'},[card('总用例',sum.total),card('通过',sum.pass_count),card('失败',sum.fail_count),card('受阻',sum.blocked_count),card('已验证',sum.verified_count),card('未关闭 Bug',s.bugs?s.bugs.open:0),card('草稿用例',s.cases?s.cases.draft:0)])];
  nodes.push(el('section',{},[el('h2',{text:'项目与环境'}),
    s.project?table([['环境','UI 基址','API 前缀','忽略证书','超时(ms)']],s.project.environments.map((e)=>[e.name,e.ui_base_url,e.api_base_url,e.insecure_tls?'是':'否',String(e.timeout_ms)])):el('p',{class:'empty',text:'数据目录里还没有 autoskill.yaml；运行 autoskill init 或用宿主工具 project.init 建立项目。'})]));
  nodes.push(el('section',{},[el('h2',{text:'进行中的运行'}),table([['运行','状态','环境','范围','触发']],(s.inflight||[]).map((r)=>[r.run_id,badge(r.state),r.env_name||'-',r.scope||'-',trigger(r.trigger&&r.trigger.source)]))]));
  nodes.push(el('section',{},[el('h2',{text:'调度器'}),el('p',{class:'muted',text:'运行中：'+((s.schedules&&s.schedules.scheduler&&s.schedules.scheduler.running)?'是':'否')+' · 每 '+((s.schedules&&s.schedules.scheduler&&s.schedules.scheduler.tick_seconds)||'-')+' 秒检查一次 · 已派发 '+((s.schedules&&s.schedules.scheduler&&s.schedules.scheduler.dispatched)??0)+' 次'+(s.schedules&&s.schedules.scheduler&&s.schedules.scheduler.last_error?(' · 最近错误：'+s.schedules.scheduler.last_error):'')})]));
  nodes.push(el('section',{},[el('h2',{text:'最近交付物'}),table([['文件','字节','生成时间']],(s.deliverables||[]).map((f)=>[f.name,String(f.bytes),f.modified_at]))]));
  return nodes;
}
async function cases(){
  const d=await get('/api/host/case-states?page=1&page_size=50');
  return el('section',{},[el('h2',{text:'用例资产（最近一次运行的状态）'}),table([['编号','环境','模块','状态','耗时','实际结果','最近批次']],(d.items||[]).map((r)=>[r.case_id,r.env_name,r.module,badge(r.status),r.duration_ms+' ms',r.message,r.last_run_id]))]);
}
async function runs(){
  const d=await get('/api/host/runs?limit=20');
  return el('section',{},[el('h2',{text:'巡检记录（每次运行产出 Excel / 简报 / Bug 清单）'}),table([['批次','环境','总数','通过','失败','受阻','耗时','完成时间']],(d.items||[]).map((r)=>[r.run_id,r.env_name,String(r.total_cases),String(r.pass_count),String(r.fail_count),String(r.blocked_count),(r.duration_ms/1000).toFixed(1)+' s',r.finished_at]))]);
}
async function bugs(){
  const d=await get('/api/host/bugs?limit=50');
  return el('section',{},[el('h2',{text:'Bug 清单'}),table([['Bug','用例','环境','标题','预期','实际','状态']],(d.items||[]).map((b)=>[b.bug_id,b.case_id,b.env_name,b.title,b.expected,b.actual,badge(b.status)]))]);
}
async function load(){
  const d=await get('/api/host/load-tests?limit=20');
  return el('section',{},[el('h2',{text:'压测记录'}),table([['ID','引擎','目标','并发','请求','失败','RPS','P95(ms)']],(d.items||[]).map((r)=>[r.load_id,r.engine,r.url,String(r.users),String(r.requests),String(r.failures),String(r.rps),String(r.p95_ms)]))]);
}
async function schedules(){
  const d=await get('/api/host/schedules');
  const env=el('input',{id:'sch_env',value:(STATE&&STATE.project&&STATE.project.default_env)||'default',placeholder:'环境'});
  const min=el('input',{id:'sch_min',type:'number',value:'60',style:'width:80px'});
  const add=el('button',{class:'act',text:'新增定时巡检'});
  add.addEventListener('click',async()=>{try{await send('POST','/api/host/schedules',{env_name:env.value,interval_min:Number(min.value)});render('schedules');}catch(e){status(e.message);}});
  const rows=(d.items||[]).map((s)=>{
    const toggle=el('button',{class:'act',text:s.enabled?'停用':'启用'});
    toggle.addEventListener('click',async()=>{try{await send('PATCH','/api/host/schedules/'+encodeURIComponent(s.schedule_id),{enabled:!s.enabled});render('schedules');}catch(e){status(e.message);}});
    const remove=el('button',{class:'act',text:'删除'});
    remove.addEventListener('click',async()=>{try{await send('DELETE','/api/host/schedules/'+encodeURIComponent(s.schedule_id));render('schedules');}catch(e){status(e.message);}});
    return [s.schedule_id,s.env_name,String(s.interval_min),s.scope,s.enabled?'启用':'停用',s.last_run_at||'未执行',s.next_run_at||'未排期',el('span',{},[toggle,remove])];
  });
  return el('section',{},[el('h2',{text:'定时巡检（看板进程是唯一时钟）'}),
    el('div',{class:'row'},[env,min,el('span',{class:'muted',text:'分钟'}),add]),
    table([['ID','环境','周期(分)','范围','状态','上次执行','下次执行','操作']],rows)]);
}
const VIEWS={overview,cases,runs,bugs,load,schedules};
function status(text){document.getElementById('status').textContent=text||'';}
async function render(tab){
  const view=document.getElementById('view');
  status('');
  try{
    const nodes=await VIEWS[tab]();
    view.replaceChildren(...[].concat(nodes));
  }catch(error){
    view.replaceChildren(el('p',{class:'empty',text:'读取失败：'+error.message}));
  }
  for(const b of document.querySelectorAll('.tabs button'))b.setAttribute('aria-selected',String(b.dataset.tab===tab));
  document.body.dataset.tab=tab;
}
const params=new URLSearchParams(location.search);
if(params.get('embed')==='1'){document.querySelector('header').style.display='none';document.body.style.background='var(--panel)';document.querySelector('main').style.margin='0 auto';}
const tabs=document.getElementById('tabs');
for(const [id,title] of TABS){const b=el('button',{type:'button','data-tab':id,text:title});b.addEventListener('click',()=>render(id));tabs.append(b);}
render(TABS.some(([id])=>id===params.get('tab'))?params.get('tab'):'overview');
</script>
</body>
</html>"""


def create_app(project_dir: str | Path, port: int = 8787) -> Starlette:
    root = Path(project_dir).resolve()
    root.mkdir(parents=True, exist_ok=True)
    db = StateDB(root / ".autoskill" / "state.db")
    bridge = HostBridge(root, port)

    def timed(fn, *args, **kwargs):
        t0 = time.perf_counter()
        res = fn(*args, **kwargs)
        if isinstance(res, dict):
            res["query_ms"] = round((time.perf_counter() - t0) * 1000, 2)
        return JSONResponse(res)

    def shutdown() -> None:
        bridge.shutdown()
        db.close()

    @asynccontextmanager
    async def lifespan(_app: Starlette):
        bridge.scheduler.start()
        try:
            yield
        finally:
            shutdown()

    return Starlette(
        routes=[
            Route("/", lambda _r: HTMLResponse(DASHBOARD_HTML)),
            Route("/api/status", lambda _r: JSONResponse({"name": "autoSkill", "version": "3.0.0", "instance": os.environ.get("AUTOSKILL_INSTANCE_ID", ""), "workspace": str(root), "bridge": True})),
            # One read-only summary for external monitoring; everything else lives under /api/host/*.
            Route("/api/overview", lambda r: timed(db.get_overview, r.query_params.get("project_id"), r.query_params.get("env"))),
            *bridge.routes(),
        ],
        lifespan=lifespan,
    )
