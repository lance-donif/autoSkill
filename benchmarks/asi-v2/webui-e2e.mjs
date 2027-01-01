#!/usr/bin/env node
/**
 * Live Web UI + Backend E2E Audit on REAL LikeShop Goods data + KB + Dependencies + Export/Import.
 * Exercises:
 *   1. Real LikeShop Goods DB: dashboard, cases, runs, PNG screenshots
 *   2. Postman-style Folder Tree: create nested folders, move cases, reload assignments, batch run folder
 *   3. Dependency Chaining (depends_on): API seed case -> UI verification case (run ONLY UI case, verify API seed auto-runs first)
 *   4. Knowledge Base: upsert, list, search
 *   5. Full Data Export -> Clear -> Import round-trip (projects, cases, folders, assignments, depends_on, KB)
 *   6. Real Chrome UI render smoke (#cases, #runs, #knowledge, folder toolbar button, 0 JS page errors)
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const BIN = process.env.AUTOSKILL_BLOOD_BIN || '/tmp/autoskill-bench-pkg/autoskill';
const SRC_DATA = path.resolve('benchmarks/asi-v2/runs/goods-helium-low/data');
const OUT_FILE = path.resolve('benchmarks/asi-v2/runs/webui-e2e-report.json');

function startSeedApp() {
  const items = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/api/items') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body || '{}');
          const item = { id: items.length + 1, name: String(parsed.name || 'unnamed') };
          items.push(item);
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, item }));
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'bad_json' }));
        }
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/items') {
      const li = items.map((it) => `<li data-id="${it.id}">${it.name}</li>`).join('');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body><h1>Items</h1><ul id="item-list">${li}</ul></body></html>`);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}`, items });
    });
  });
}

function startAutoskillServe(dataDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, ['serve', '0', '0', dataDir], {
      env: {
        ...process.env,
        AUTOSKILL_DATA_DIR: dataDir,
        AUTOSKILL_PKG_DIR: '/tmp/autoskill-bench-pkg',
        AUTOSKILL_BROWSER_CLI_BIN: '/home/antigravity/.local/share/autoskill-tools/bin/agent-browser',
        AUTOSKILL_BROWSER_PATH: '/usr/bin/google-chrome',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buf = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`serve startup timeout; stdout=${buf}`));
    }, 15_000);
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      for (const line of buf.split('\n')) {
        if (!line.trim().startsWith('{')) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.event === 'listening' && ev.port) {
            clearTimeout(timer);
            resolve({ child, port: ev.port, baseUrl: `http://127.0.0.1:${ev.port}` });
          }
        } catch {}
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`serve exited early code=${code} out=${buf}`));
    });
  });
}

async function api(baseUrl, method, p, body) {
  const opts = {
    method,
    headers: {
      Origin: baseUrl,
      'Sec-Fetch-Site': 'same-origin',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
  const r = await fetch(`${baseUrl}${p}`, opts);
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, text, json, headers: r.headers };
}

async function cli(args, envExtra = {}) {
  const { stdout, stderr } = await execFileAsync(BIN, args, {
    env: {
      ...process.env,
      AUTOSKILL_PKG_DIR: '/tmp/autoskill-bench-pkg',
      AUTOSKILL_BROWSER_CLI_BIN: '/home/antigravity/.local/share/autoskill-tools/bin/agent-browser',
      AUTOSKILL_BROWSER_PATH: '/usr/bin/google-chrome',
      ...envExtra,
    },
    timeout: 60_000,
    encoding: 'utf8',
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'autoskill-webui-e2e-'));
const dataDir = path.join(tmpRoot, 'data');
if (fs.existsSync(SRC_DATA)) {
  fs.cpSync(SRC_DATA, dataDir, { recursive: true });
} else {
  fs.mkdirSync(dataDir, { recursive: true });
}

const checks = [];
const recordCheck = (name, ok, detail) => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} :: ${JSON.stringify(detail)}`);
};

const seedApp = await startSeedApp();
const srv = await startAutoskillServe(dataDir);

try {
  // 1. Dashboard + Real Cases + Runs + Screenshots
  const dash = await api(srv.baseUrl, 'GET', '/api/dashboard');
  assert.equal(dash.status, 200);
  const projsRes = await api(srv.baseUrl, 'GET', '/api/projects');
  assert.equal(projsRes.status, 200);
  const realProjId = projsRes.json?.items?.[0]?.id || 'likeshop';
  const casesRes = await api(srv.baseUrl, 'GET', `/api/cases?project_id=${encodeURIComponent(realProjId)}`);
  assert.equal(casesRes.status, 200);
  const realCases = casesRes.json?.items || [];
  recordCheck('1_real_likeshop_data_loaded', realCases.length >= 6 && dash.json?.cases >= 6, {
    projectId: realProjId,
    projects: dash.json?.projects,
    cases: dash.json?.cases,
    likeshop_cases: realCases.length,
    runs: dash.json?.runs,
  });

  // Verify screenshot endpoint returns valid PNG (/api/runs/:id/screenshots/:stepNum)
  const runsRes = await api(srv.baseUrl, 'GET', `/api/runs?project_id=${encodeURIComponent(realProjId)}`);
  assert.equal(runsRes.status, 200);
  let pngOk = false;
  let pngPath = '';
  const shotsRoot = path.join(dataDir, 'screenshots');
  if (fs.existsSync(shotsRoot)) {
    for (const rid of fs.readdirSync(shotsRoot)) {
      const files = fs.readdirSync(path.join(shotsRoot, rid)).filter((f) => /^step-\d+\.png$/.test(f));
      if (files.length > 0) {
        const stepNum = files[0].match(/^step-(\d+)\.png$/)[1];
        const url = `${srv.baseUrl}/api/runs/${encodeURIComponent(rid)}/screenshots/${stepNum}`;
        const r = await fetch(url);
        const buf = Buffer.from(await r.arrayBuffer());
        pngOk = r.status === 200 && buf.length > 33 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
        pngPath = `${rid}/step-${stepNum}.png (${buf.length}B, status=${r.status})`;
        if (pngOk) break;
      }
    }
  }
  recordCheck('2_screenshot_png_serving', pngOk, { pngPath });

  // 2. Postman-style Folder Tree: create nested folders, move cases, verify assignments persist!
  const f1 = await api(srv.baseUrl, 'POST', `/api/projects/${encodeURIComponent(realProjId)}/folders`, { name: '商品管理' });
  assert.equal(f1.status, 200);
  const f2 = await api(srv.baseUrl, 'POST', `/api/projects/${encodeURIComponent(realProjId)}/folders`, { name: '品牌与分类', parent_id: f1.json.id });
  assert.equal(f2.status, 200);
  const c0 = realCases[0].case_id;
  const c1 = realCases[1].case_id;
  const mv1 = await api(srv.baseUrl, 'POST', `/api/projects/${encodeURIComponent(realProjId)}/folders/move-cases`, { folder_id: f1.json.id, case_ids: [c0] });
  const mv2 = await api(srv.baseUrl, 'POST', `/api/projects/${encodeURIComponent(realProjId)}/folders/move-cases`, { folder_id: f2.json.id, case_ids: [c1] });
  assert.equal(mv1.status, 200);
  assert.equal(mv2.status, 200);
  const flReload = await api(srv.baseUrl, 'GET', `/api/projects/${encodeURIComponent(realProjId)}/folders`);
  assert.equal(flReload.status, 200);
  const assignOk = flReload.json?.assignments?.[c0] === f1.json.id && flReload.json?.assignments?.[c1] === f2.json.id;
  recordCheck('3_postman_folder_tree_assignments_persist', assignOk, {
    folders: (flReload.json?.folders || []).length,
    assignments: flReload.json?.assignments,
  });

  // 3. API Seed -> Dependent UI Case Chaining (depends_on) + Folder Batch Run
  await cli(['project', 'add', 'dep_demo', '依赖造数演示', seedApp.baseUrl], { AUTOSKILL_DATA_DIR: dataDir });
  await cli([
    'case', 'add-api', 'dep_demo', 'api_seed_item', '接口造数-新增商品',
    'POST', `${seedApp.baseUrl}/api/items`, '201', 'SeededByAPI_8848',
    '{"name":"SeededByAPI_8848"}'
  ], { AUTOSKILL_DATA_DIR: dataDir });
  await cli(['record', 'start', 'rec_dep_ui', 'dep_demo', 'ui_verify_seeded', '页面校验接口造数结果'], { AUTOSKILL_DATA_DIR: dataDir });
  const stepsPath = path.join(tmpRoot, 'dep_steps.json');
  fs.writeFileSync(stepsPath, JSON.stringify([
    { action: 'goto', value: `${seedApp.baseUrl}/items` },
    { action: 'assert_text', by: 'css', target: '#item-list', value: 'SeededByAPI_8848' },
  ]));
  await cli(['record', 'steps', 'rec_dep_ui', stepsPath], { AUTOSKILL_DATA_DIR: dataDir });
  await cli(['record', 'stop', 'rec_dep_ui'], { AUTOSKILL_DATA_DIR: dataDir });
  const depsSet = await cli(['case', 'deps', 'dep_demo', 'ui_verify_seeded', 'api_seed_item'], { AUTOSKILL_DATA_DIR: dataDir });
  const depCases = await api(srv.baseUrl, 'GET', '/api/cases?project_id=dep_demo');
  const uiCaseObj = (depCases.json?.items || []).find((x) => x.case_id === 'ui_verify_seeded');
  assert.deepEqual(uiCaseObj?.depends_on, ['api_seed_item']);

  // Verify items list is empty BEFORE running UI case
  assert.equal(seedApp.items.length, 0);
  // Run ONLY ui_verify_seeded via Web UI POST /api/runs!
  const depRun = await api(srv.baseUrl, 'POST', '/api/runs', {
    execute: true,
    project_id: 'dep_demo',
    case_id: 'ui_verify_seeded',
    id: 'run_dep_webui_1',
  });
  const depOk = depRun.status === 200
    && depRun.json?.status === 'passed'
    && Array.isArray(depRun.json?.prerequisites_executed)
    && depRun.json.prerequisites_executed.includes('api_seed_item')
    && seedApp.items.length === 1;
  recordCheck('4_api_seed_to_ui_dependency_chain', depOk, {
    depsSet: depsSet.stdout,
    run: depRun.json,
    seededItemsCount: seedApp.items.length,
  });

  // Batch folder run via Web UI POST /api/runs { items: [...] }
  const fDep = await api(srv.baseUrl, 'POST', '/api/projects/dep_demo/folders', { name: '造数联动目录' });
  await api(srv.baseUrl, 'POST', '/api/projects/dep_demo/folders/move-cases', { folder_id: fDep.json.id, case_ids: ['ui_verify_seeded'] });
  const batchRun = await api(srv.baseUrl, 'POST', '/api/runs', {
    items: [{ project_id: 'dep_demo', case_id: 'ui_verify_seeded' }],
  });
  recordCheck('5_webui_folder_batch_run', batchRun.status === 200 && batchRun.json?.ok === true && batchRun.json?.status === 'passed', {
    status: batchRun.status,
    body: batchRun.json,
  });

  // 4. Knowledge Base Upsert + List + Search
  const kbAdd = await cli(['kb', 'upsert', realProjId, 'domain', '运费模板规则', '商品默认选用包邮模板且限购数量不得大于库存'], { AUTOSKILL_DATA_DIR: dataDir });
  const kbList = await api(srv.baseUrl, 'GET', `/api/knowledge?project_id=${encodeURIComponent(realProjId)}`);
  const kbSearch = await cli(['kb', 'search', realProjId, '包邮模板'], { AUTOSKILL_DATA_DIR: dataDir });
  const kbOk = kbList.status === 200 && (kbList.json?.items || []).some((k) => k.title.includes('运费模板')) && kbSearch.stdout.includes('运费模板');
  recordCheck('6_knowledge_base_view_and_search', kbOk, {
    kbAdd: kbAdd.stdout,
    kbCount: (kbList.json?.items || []).length,
  });

  // 5. Full Data Export -> Clear -> Import round-trip
  const workspaceId = casesRes.json?.workspace_identity || '';
  const exp = await api(srv.baseUrl, 'GET', '/api/data/export');
  assert.equal(exp.status, 200);
  const exportedState = exp.json;
  const beforeCases = (exportedState?.cases || []).length;
  const beforeFolders = (exportedState?.folders || []).length;
  const beforeKb = (exportedState?.knowledge || []).length;

  const clr = await api(srv.baseUrl, 'POST', '/api/data/clear', { include_projects: true, expected_data_id: workspaceId });
  assert.equal(clr.status, 200);
  const afterClear = await api(srv.baseUrl, 'GET', '/api/dashboard');
  assert.equal(afterClear.json?.cases, 0);

  const imp = await api(srv.baseUrl, 'POST', '/api/data/import', {
    ...exportedState,
    confirm_replace: true,
    expected_data_id: workspaceId,
  });
  assert.equal(imp.status, 200);
  const afterImpFl = await api(srv.baseUrl, 'GET', `/api/projects/${encodeURIComponent(realProjId)}/folders`);
  const afterImpDep = await api(srv.baseUrl, 'GET', '/api/cases?project_id=dep_demo');
  const afterImpKb = await api(srv.baseUrl, 'GET', `/api/knowledge?project_id=${encodeURIComponent(realProjId)}`);
  const restoredUi = (afterImpDep.json?.items || []).find((x) => x.case_id === 'ui_verify_seeded');
  const rtOk = afterImpFl.json?.assignments?.[c0] === f1.json.id
    && afterImpFl.json?.assignments?.[c1] === f2.json.id
    && (afterImpFl.json?.folders || []).length >= 2
    && JSON.stringify(restoredUi?.depends_on) === JSON.stringify(['api_seed_item'])
    && (afterImpKb.json?.items || []).length >= 1;
  recordCheck('7_full_export_clear_import_roundtrip', rtOk, {
    before: { cases: beforeCases, folders: beforeFolders, kb: beforeKb },
    restoredAssignments: afterImpFl.json?.assignments,
    restoredDependsOn: restoredUi?.depends_on,
    restoredKb: (afterImpKb.json?.items || []).length,
  });

  // 6. Real Chrome Frontend UI Smoke (#cases, #runs, #knowledge, folder run button, 0 JS errors)
  const sess = `webui_e2e_${Date.now()}`;
  const pwEnv = { AUTOSKILL_DATA_DIR: dataDir, AUTOSKILL_PW_SESSION: sess };
  try {
    await cli(['pw', 'open', `${srv.baseUrl}/#cases`], pwEnv);
    await cli(['pw', 'wait', '1200'], pwEnv);
    const snapCases = await cli(['pw', 'snapshot', '-i', '-c'], pwEnv);
    const hasRunFolderBtn = snapCases.stdout.includes('运行全部') || snapCases.stdout.includes('商品管理');
    await cli(['pw', 'open', `${srv.baseUrl}/#runs`], pwEnv);
    await cli(['pw', 'wait', '800'], pwEnv);
    const snapRuns = await cli(['pw', 'snapshot', '-i', '-c'], pwEnv);
    await cli(['pw', 'open', `${srv.baseUrl}/#knowledge`], pwEnv);
    await cli(['pw', 'wait', '800'], pwEnv);
    const snapKb = await cli(['pw', 'snapshot', '-i', '-c'], pwEnv);
    const errs = await cli(['pw', 'errors'], pwEnv);
    const errText = errs.stdout.trim();
    const zeroErrors = errText === '' || errText === '[]' || errText.includes('No page errors') || errText.includes('"errors":[]');
    recordCheck('8_live_chrome_webui_render_zero_errors', hasRunFolderBtn && zeroErrors, {
      hasRunFolderBtn,
      casesSnapLen: snapCases.stdout.length,
      runsSnapLen: snapRuns.stdout.length,
      kbSnapLen: snapKb.stdout.length,
      errors: errText.slice(0, 200),
    });
  } finally {
    await cli(['pw', 'close'], pwEnv).catch(() => {});
  }

  const passed = checks.filter((c) => c.ok).length;
  const report = { passed, total: checks.length, all_passed: passed === checks.length, checks };
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2));
  console.log(`\nSUMMARY: ${passed}/${checks.length} PASSED`);
  if (passed !== checks.length) process.exitCode = 1;
} finally {
  srv.child.kill('SIGTERM');
  seedApp.server.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
