import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { StateStore } from './db.js';

const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"/><title>autoSkill (Node.js 22 + TS) 同构巡检平台</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;background:#f5f7fa;color:#111827}
header{background:#111827;color:#fff;padding:14px 24px;display:flex;justify-content:space-between;align-items:center}
main{max-width:1180px;margin:20px auto;padding:0 16px}
.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:18px}
.card{background:#fff;border-radius:10px;padding:16px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
.num{font-size:28px;font-weight:700;margin-top:6px}
.tabs{display:flex;gap:8px;margin-bottom:12px}
.tabs button{border:1px solid #d1d5db;background:#fff;padding:8px 14px;border-radius:8px;cursor:pointer}
.tabs button.active{background:#2563eb;color:#fff;border-color:#2563eb}
table{width:100%;border-collapse:collapse;background:#fff;border-radius:10px;overflow:hidden}
th,td{padding:10px 12px;border-bottom:1px solid #e5e7eb;text-align:left;font-size:13px}
</style></head>
<body><header><strong>autoSkill (Node.js 22 + TS)</strong><span id="lat">查询: -</span></header>
<main><div class="cards" id="cards"></div>
<div class="tabs"><button class="active" onclick="load('cases',this)">用例资产</button><button onclick="load('runs',this)">巡检记录</button><button onclick="load('bugs',this)">Bug清单</button><button onclick="load('load',this)">压测记录</button><button onclick="load('schedules',this)">定时巡检</button></div>
<div id="tbl"></div></main>
<script>
async function fj(u){const t=performance.now(),r=await fetch(u),d=await r.json();document.getElementById('lat').textContent='接口响应: '+(performance.now()-t).toFixed(1)+' ms';return d;}
async function init(){const s=(await fj('/api/overview')).summary||{};document.getElementById('cards').innerHTML=
  '<div class="card"><div>总用例</div><div class="num">'+(s.total||0)+'</div></div>'+
  '<div class="card"><div>通过</div><div class="num" style="color:#16a34a">'+(s.passCount||0)+'</div></div>'+
  '<div class="card"><div>失败</div><div class="num" style="color:#dc2626">'+(s.failCount||0)+'</div></div>'+
  '<div class="card"><div>受阻</div><div class="num" style="color:#d97706">'+(s.blockedCount||0)+'</div></div>';load('cases',document.querySelector('.tabs button'));}
async function load(t,b){document.querySelectorAll('.tabs button').forEach(x=>x.classList.remove('active'));if(b)b.classList.add('active');
const w=document.getElementById('tbl');
if(t==='cases'){const d=await fj('/api/cases?page=1&page_size=50');w.innerHTML='<table><tr><th>编号</th><th>环境</th><th>模块</th><th>状态</th><th>耗时</th><th>结果</th></tr>'+d.items.map(r=>'<tr><td>'+r.caseId+'</td><td>'+r.envName+'</td><td>'+r.module+'</td><td>'+r.status+'</td><td>'+r.durationMs+'ms</td><td>'+r.message+'</td></tr>').join('')+'</table>';}
else if(t==='runs'){const d=await fj('/api/runs?page=1&page_size=20');w.innerHTML='<table><tr><th>批次</th><th>环境</th><th>总数</th><th>通过</th><th>失败</th></tr>'+d.items.map(r=>'<tr><td>'+r.runId+'</td><td>'+r.envName+'</td><td>'+r.totalCases+'</td><td>'+r.passCount+'</td><td>'+r.failCount+'</td></tr>').join('')+'</table>';}
else if(t==='bugs'){const d=await fj('/api/bugs');w.innerHTML='<table><tr><th>Bug</th><th>用例</th><th>状态</th><th>实际</th></tr>'+d.items.map(r=>'<tr><td>'+r.bugId+'</td><td>'+r.caseId+'</td><td>'+r.status+'</td><td>'+r.actual+'</td></tr>').join('')+'</table>';}
else if(t==='load'){const d=await fj('/api/load-tests');w.innerHTML='<table><tr><th>ID</th><th>目标</th><th>并发</th><th>请求数</th><th>RPS</th><th>P95(ms)</th></tr>'+d.items.map(r=>'<tr><td>'+r.loadId+'</td><td>'+r.url+'</td><td>'+r.users+'</td><td>'+r.requests+'</td><td>'+r.rps+'</td><td>'+r.p95Ms+'</td></tr>').join('')+'</table>';}
else{const d=await fj('/api/schedules');w.innerHTML='<table><tr><th>ID</th><th>环境</th><th>周期(分)</th><th>范围</th></tr>'+d.items.map(r=>'<tr><td>'+r.scheduleId+'</td><td>'+r.envName+'</td><td>'+r.intervalMin+'</td><td>'+r.scope+'</td></tr>').join('')+'</table>';}}
init();
</script></body></html>`;

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

export function createDashboardServer(projectDir: string) {
  const root = path.resolve(projectDir);
  const store = new StateStore(path.join(root, '.autoskill', 'state.db'));

  const sendJson = (res: http.ServerResponse, payload: Record<string, any>, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  };

  const server = http.createServer(async (req, res) => {
    const t0 = performance.now();
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const p = u.pathname;
    const method = req.method || 'GET';

    if (p === '/' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(DASHBOARD_HTML);
    }
    if (p === '/api/status' && method === 'GET') {
      return sendJson(res, {
        name: 'autoSkill',
        version: '4.0.0',
        runtime: `node-${process.version}`,
        instance: process.env.AUTOSKILL_INSTANCE_ID || '',
        workspace: root,
      });
    }
    if (p === '/api/overview' && method === 'GET') {
      const data = store.getOverview(u.searchParams.get('project_id') || undefined, u.searchParams.get('env') || undefined);
      return sendJson(res, { ...data, queryMs: Number((performance.now() - t0).toFixed(2)) });
    }
    if (p === '/api/cases' && method === 'GET') {
      const data = store.listCasesPaginated({
        projectId: u.searchParams.get('project_id') || undefined,
        envName: u.searchParams.get('env') || undefined,
        status: u.searchParams.get('status') || undefined,
        page: Number(u.searchParams.get('page') || 1),
        pageSize: Number(u.searchParams.get('page_size') || 20),
      });
      return sendJson(res, { ...data, queryMs: Number((performance.now() - t0).toFixed(2)) });
    }
    if (p === '/api/runs' && method === 'GET') {
      const data = store.listRunsPaginated(u.searchParams.get('project_id') || undefined, Number(u.searchParams.get('page') || 1), Number(u.searchParams.get('page_size') || 20));
      return sendJson(res, { ...data, queryMs: Number((performance.now() - t0).toFixed(2)) });
    }
    if (p === '/api/bugs' && method === 'GET') {
      return sendJson(res, { items: store.listBugs(u.searchParams.get('project_id') || undefined), queryMs: Number((performance.now() - t0).toFixed(2)) });
    }
    if (p === '/api/load-tests' && method === 'GET') {
      return sendJson(res, { items: store.listLoadRuns(u.searchParams.get('project_id') || undefined), queryMs: Number((performance.now() - t0).toFixed(2)) });
    }
    if (p === '/api/schedules' && method === 'GET') {
      return sendJson(res, { items: store.listSchedules(u.searchParams.get('project_id') || undefined), queryMs: Number((performance.now() - t0).toFixed(2)) });
    }
    if (p === '/api/schedules' && method === 'POST') {
      const body = await readBody(req);
      const item = store.addSchedule(String(body.projectId || 'default'), String(body.envName || 'default'), Number(body.intervalMin || 60), String(body.scope || 'verified'));
      return sendJson(res, { ok: true, ...item });
    }
    if (p.startsWith('/api/schedules/') && method === 'DELETE') {
      store.deleteSchedule(p.slice('/api/schedules/'.length));
      return sendJson(res, { ok: true });
    }
    sendJson(res, { error: 'Not Found' }, 404);
  });

  const close = () =>
    new Promise<void>((resolve) => {
      store.close();
      server.close(() => resolve());
    });

  return { server, close };
}
