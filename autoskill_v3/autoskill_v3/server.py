"""Isomorphic local/cloud dashboard server backed by pre-aggregated SQLite/SQL reads."""
from __future__ import annotations

import time
from pathlib import Path

from starlette.applications import Starlette
from starlette.responses import HTMLResponse, JSONResponse
from starlette.routing import Route

from .db import StateDB


DASHBOARD_HTML = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>autoSkill v3 · 同构测试与巡检平台</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; background: #f5f7fa; color: #1f2937; }
  header { background: #111827; color: #fff; padding: 14px 24px; display: flex; justify-content: space-between; align-items: center; }
  main { max-width: 1180px; margin: 20px auto; padding: 0 16px; }
  .cards { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 18px; }
  .card { background: #fff; border-radius: 10px; padding: 16px; box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  .card .num { font-size: 28px; font-weight: 700; margin-top: 6px; }
  .tabs { display: flex; gap: 8px; margin-bottom: 12px; }
  .tabs button { border: 1px solid #d1d5db; background: #fff; padding: 8px 14px; border-radius: 8px; cursor: pointer; }
  .tabs button.active { background: #2563eb; color: #fff; border-color: #2563eb; }
  table { width: 100%; border-collapse: collapse; background: #fff; border-radius: 10px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  th, td { padding: 10px 12px; border-bottom: 1px solid #e5e7eb; text-align: left; font-size: 13px; }
  th { background: #f9fafb; font-weight: 600; }
  .badge { padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  .pass { background: #dcfce7; color: #166534; }
  .fail { background: #fee2e2; color: #991b1b; }
  .blocked { background: #fef3c7; color: #92400e; }
</style>
</head>
<body>
<header>
  <div><strong>autoSkill v3</strong> · 本地 / 云端同构巡检平台</div>
  <div id="latency" style="font-size:12px;opacity:.8">查询耗时: -</div>
</header>
<main>
  <div class="cards" id="cards"></div>
  <div class="tabs">
    <button class="active" onclick="loadTab('cases', this)">用例资产 (分页)</button>
    <button onclick="loadTab('runs', this)">巡检记录</button>
    <button onclick="loadTab('bugs', this)">Bug 清单</button>
  </div>
  <div id="table-wrap"></div>
</main>
<script>
async function fetchJSON(url) {
  const t0 = performance.now();
  const res = await fetch(url);
  const data = await res.json();
  document.getElementById('latency').textContent = `接口响应: ${(performance.now() - t0).toFixed(1)} ms`;
  return data;
}
async function init() {
  const ov = await fetchJSON('/api/overview');
  const s = ov.summary || {};
  document.getElementById('cards').innerHTML = `
    <div class="card"><div>总用例资产</div><div class="num">${s.total || 0}</div></div>
    <div class="card"><div>已验证通过</div><div class="num" style="color:#16a34a">${s.pass_count || 0}</div></div>
    <div class="card"><div>当前失败</div><div class="num" style="color:#dc2626">${s.fail_count || 0}</div></div>
    <div class="card"><div>受阻项</div><div class="num" style="color:#d97706">${s.blocked_count || 0}</div></div>`;
  loadTab('cases', document.querySelector('.tabs button'));
}
async function loadTab(tab, btn) {
  document.querySelectorAll('.tabs button').forEach(b => b.classList.remove('active'));
  if (btn) btn.classList.add('active');
  const wrap = document.getElementById('table-wrap');
  if (tab === 'cases') {
    const d = await fetchJSON('/api/cases?page=1&page_size=50');
    wrap.innerHTML = `<table><tr><th>编号</th><th>环境</th><th>模块</th><th>状态</th><th>耗时(ms)</th><th>结果</th></tr>` +
      d.items.map(r => `<tr><td>${r.case_id}</td><td>${r.env_name}</td><td>${r.module}</td><td><span class="badge ${r.status}">${r.status}</span></td><td>${r.duration_ms}</td><td>${r.message}</td></tr>`).join('') + `</table>`;
  } else if (tab === 'runs') {
    const d = await fetchJSON('/api/runs?page=1&page_size=20');
    wrap.innerHTML = `<table><tr><th>批次ID</th><th>环境</th><th>总数</th><th>通过</th><th>失败</th><th>耗时(ms)</th></tr>` +
      d.items.map(r => `<tr><td>${r.run_id}</td><td>${r.env_name}</td><td>${r.total_cases}</td><td>${r.pass_count}</td><td>${r.fail_count}</td><td>${r.duration_ms}</td></tr>`).join('') + `</table>`;
  } else {
    const d = await fetchJSON('/api/bugs');
    wrap.innerHTML = `<table><tr><th>Bug ID</th><th>用例</th><th>环境</th><th>状态</th><th>实际结果</th></tr>` +
      d.items.map(r => `<tr><td>${r.bug_id}</td><td>${r.case_id}</td><td>${r.env_name}</td><td>${r.status}</td><td>${r.actual}</td></tr>`).join('') + `</table>`;
  }
}
init();
</script>
</body>
</html>"""


def create_app(project_dir: str | Path) -> Starlette:
    root = Path(project_dir).resolve()
    db = StateDB(root / ".autoskill" / "state.db")

    async def index(_request):
        return HTMLResponse(DASHBOARD_HTML)

    async def api_overview(request):
        t0 = time.perf_counter()
        data = db.get_overview(
            project_id=request.query_params.get("project_id"),
            env_name=request.query_params.get("env"),
        )
        data["query_ms"] = round((time.perf_counter() - t0) * 1000, 2)
        return JSONResponse(data)

    async def api_cases(request):
        t0 = time.perf_counter()
        data = db.list_cases_paginated(
            project_id=request.query_params.get("project_id"),
            env_name=request.query_params.get("env"),
            status=request.query_params.get("status"),
            page=int(request.query_params.get("page", 1)),
            page_size=int(request.query_params.get("page_size", 20)),
        )
        data["query_ms"] = round((time.perf_counter() - t0) * 1000, 2)
        return JSONResponse(data)

    async def api_runs(request):
        t0 = time.perf_counter()
        data = db.list_runs_paginated(
            project_id=request.query_params.get("project_id"),
            page=int(request.query_params.get("page", 1)),
            page_size=int(request.query_params.get("page_size", 20)),
        )
        data["query_ms"] = round((time.perf_counter() - t0) * 1000, 2)
        return JSONResponse(data)

    async def api_bugs(request):
        t0 = time.perf_counter()
        items = db.list_bugs(project_id=request.query_params.get("project_id"))
        return JSONResponse({"items": items, "query_ms": round((time.perf_counter() - t0) * 1000, 2)})

    return Starlette(
        routes=[
            Route("/", index),
            Route("/api/overview", api_overview),
            Route("/api/cases", api_cases),
            Route("/api/runs", api_runs),
            Route("/api/bugs", api_bugs),
        ]
    )
