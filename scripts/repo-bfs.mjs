#!/usr/bin/env node
// Whole-repository real-entrypoint BFS reachability graph explorer.
// Starts from real entrypoints (CLI, HTTP server, Frontend static/ESM graph,
// OpenAPI endpoints, Plugin/DSH entrypoints, Skill markdown/script links),
// executes live probes against the compiled autoskill-blood binary across 4 roles
// (owner_loopback, bearer_admin, unauth_client, cross_site), classifies every
// node into 7 mutually exclusive buckets summing to total_nodes, and emits
// repo-bfs.dot + repo-bfs.json.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

const REPO_ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..');
const BLOOD_BIN = process.env.AUTOSKILL_BLOOD_BIN || '';
const TERMINAL_JOB_STATUSES = new Set(['passed', 'failed', 'blocked', 'cancelled', 'interrupted']);
const BUCKET_NAMES = [
  'passed_2xx',
  'expected_reject',
  'unexpected_error',
  'broken',
  'blocked',
  'skipped',
  'unexplored',
];

function parseArgs(argv) {
  const opts = {
    out: '/tmp/repo-bfs-out',
    maxDepth: 6,
    maxNodes: 600,
    maxMs: 90000,
  };
  for (const arg of argv) {
    if (arg.startsWith('--out=')) opts.out = arg.slice(6);
    else if (arg.startsWith('--max-depth=')) opts.maxDepth = Number(arg.slice(12));
    else if (arg.startsWith('--max-nodes=')) opts.maxNodes = Number(arg.slice(12));
    else if (arg.startsWith('--max-ms=')) opts.maxMs = Number(arg.slice(9));
  }
  return opts;
}

function dotId(s) {
  return 'n_' + s.replace(/[^a-zA-Z0-9_]/g, '_');
}

function dotEsc(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

async function startFixtureTarget() {
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'ok' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    stop: () => new Promise((res) => server.close(() => res())),
  };
}

async function startLiveServer(dataDir, hostToken = '') {
  if (!BLOOD_BIN || !existsSync(BLOOD_BIN)) {
    throw new Error(`AUTOSKILL_BLOOD_BIN missing or not found: ${BLOOD_BIN || '(unset)'}`);
  }
  const child = spawn(BLOOD_BIN, ['serve', '0', '0', dataDir], {
    env: { ...process.env, AUTOSKILL_DATA_DIR: dataDir, AUTOSKILL_HOST_TOKEN: hostToken },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: child.stdout });
  const [line] = await once(rl, 'line', { signal: AbortSignal.timeout(10000) });
  rl.close();
  const parsed = JSON.parse(line);
  const base = 'http://127.0.0.1:' + parsed.port;
  return {
    base,
    stop: async () => {
      if (child.exitCode === null && child.pid) {
        child.kill('SIGTERM');
        await new Promise((res) => child.once('close', res));
      }
    },
  };
}

function extractHtmlAssets(html) {
  const out = [];
  for (const m of html.matchAll(/(?:src|href)=["']([^"']+)["']/g)) {
    const u = m[1];
    if (u.startsWith('http://') || u.startsWith('https://') || u.startsWith('data:') || u.startsWith('#')) continue;
    out.push(u.startsWith('/') ? u : '/' + u);
  }
  return [...new Set(out)];
}

function extractJsImports(jsText, currentUrlPath) {
  const out = [];
  const baseDir = posix.dirname(currentUrlPath);
  for (const m of jsText.matchAll(/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
    const spec = m[1];
    if (spec.startsWith('./') || spec.startsWith('../')) {
      out.push(posix.normalize(posix.join(baseDir, spec)));
    } else if (spec.startsWith('/')) {
      out.push(spec);
    }
  }
  for (const m of jsText.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const spec = m[1];
    if (spec.startsWith('./') || spec.startsWith('../')) {
      out.push(posix.normalize(posix.join(baseDir, spec)));
    }
  }
  return [...new Set(out)];
}

function extractSkillLinks(mdText, relFile) {
  const out = [];
  const baseDir = posix.dirname(relFile);
  for (const m of mdText.matchAll(/\]\(([^)#\s]+)\)/g)) {
    const target = m[1];
    if (target.startsWith('http://') || target.startsWith('https://') || target.startsWith('mailto:')) continue;
    out.push(posix.normalize(posix.join(baseDir, target)));
  }
  return [...new Set(out)];
}

function extractCliVerbs() {
  const src = readFileSync(join(REPO_ROOT, 'cli/main.blood'), 'utf8');
  const verbs = new Set();
  for (const m of src.matchAll(/verb == "([^"]+)"/g)) {
    verbs.add(m[1]);
  }
  return [...verbs];
}

function cliProbeSpec(verb, dataDir) {
  switch (verb) {
    case 'version':
    case '--version':
      return { args: ['--version'], mode: 'expect_ok' };
    case 'help':
    case '--help':
      return { args: ['--help'], mode: 'expect_ok' };
    case 'doctor':
      return { args: ['doctor', dataDir], mode: 'expect_ok' };
    case 'project':
      return { args: ['project', 'list'], mode: 'expect_ok' };
    case 'case':
      return { args: ['case', 'list'], mode: 'expect_ok' };
    case 'kb':
      return { args: ['kb', 'list'], mode: 'expect_ok' };
    case 'record':
      return { args: ['record', 'help'], mode: 'expect_ok' };
    case 'inventory':
      return { args: ['inventory', 'list', 'bfs_proj'], mode: 'expect_ok' };
    case 'context':
      return { args: ['context', 'bfs_proj', dataDir], mode: 'expect_ok' };
    case 'report':
      return { args: ['report', 'bfs_proj'], mode: 'expect_ok' };
    case 'design':
      return { args: ['design', '--help'], mode: 'expect_ok' };
    case 'db':
      return { args: ['db', '--help'], mode: 'expect_ok' };
    case 'worker':
      return { args: ['worker', '--help'], mode: 'expect_ok' };
    case 'task':
      return { args: ['task', '--help'], mode: 'expect_ok' };
    case 'pw':
    case 'run-pw':
      return { args: ['pw', '--version'], mode: 'expect_denied_pw' };
    case 'load':
      return { args: ['load'], mode: 'expect_usage_exit2' };
    case 'captcha':
      return { args: ['captcha'], mode: 'expect_usage_exit2' };
    case 'replay':
      return { args: ['replay'], mode: 'expect_usage_exit2' };
    case 'serve':
    case 'ui':
      return null; // verified via live server root
    default:
      return { args: [verb, '--help'], mode: 'expect_ok' };
  }
}

function resolveOpenApiPath(tmpl, ids) {
  let concrete = tmpl
    .replace(/\{pid\}|\{project_id\}/g, ids.pid)
    .replace(/\{kid\}/g, ids.kid)
    .replace(/\{tid\}|\{task_id\}/g, ids.tid)
    .replace(/\{job_id\}/g, ids.jobId)
    .replace(/\{fid\}/g, ids.fid)
    .replace(/\{name\}/g, ids.secretName)
    .replace(/\{case_id\}/g, ids.caseId)
    .replace(/\{n\}/g, '1');

  if (concrete.startsWith('/api/runs/')) {
    concrete = concrete.replace(/\{id\}/g, ids.runId);
  } else if (concrete.startsWith('/api/diagnostics/')) {
    concrete = concrete.replace(/\{id\}/g, 'nonexistent_diag_id');
  } else {
    concrete = concrete.replace(/\{id\}/g, ids.taskId);
  }

  if (concrete.startsWith('/api/candidates/')) {
    concrete = concrete.replace(/\{cid\}/g, 'bfs_cand');
  } else if (concrete.endsWith('/script')) {
    concrete = concrete.replace(/\{cid\}/g, ids.uiCaseId);
  } else {
    concrete = concrete.replace(/\{cid\}/g, ids.caseId);
  }
  return concrete;
}

async function pollJobTerminal(base, statusUrl, headers = {}, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const r = await fetch(base + statusUrl, { headers, signal: AbortSignal.timeout(5000) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    last = { status: r.status, json, text };
    if (r.status === 200 && json && TERMINAL_JOB_STATUSES.has(json.status)) return last;
    await new Promise((res) => setTimeout(res, 100));
  }
  return last;
}

function buildWriteProbe(method, tmpl, ids, fixtureUrl) {
  // Returns { path, body, headers?, expect: '2xx' | 'reject' | 'skip', reason? }
  const m = method.toUpperCase();
  const key = `${m} ${tmpl}`;
  switch (key) {
    // Non-destructive isolated writes on owner_loopback
    case 'POST /api/diagnostics':
      return { path: '/api/diagnostics', body: {} };
    case 'POST /api/projects':
      return { path: '/api/projects', body: { id: ids.tmpPid, name: 'BFS Temp Project', base_url: fixtureUrl } };
    case 'PATCH /api/projects/{pid}':
      return { path: `/api/projects/${ids.tmpPid}`, body: { name: 'BFS Temp Project Patched' } };
    case 'PUT /api/projects/{pid}/active-context':
      return { path: `/api/projects/${ids.pid}/active-context`, body: { environment_id: 'default', account_id: '' } };
    case 'PUT /api/projects/{pid}/environments':
      return { path: `/api/projects/${ids.pid}/environments`, body: { environments: [{ id: 'default', name: 'Default', base_url: fixtureUrl }] } };
    case 'PUT /api/projects/{pid}/inventory':
      return {
        path: `/api/projects/${ids.pid}/inventory`,
        body: { page: { page_id: 'bfs_home', url: fixtureUrl, title: 'BFS Home' }, controls: [] },
      };
    case 'POST /api/projects/{pid}/folders':
      return { path: `/api/projects/${ids.pid}/folders`, body: { id: ids.tmpFid, name: 'BFS Temp Folder' } };
    case 'PATCH /api/projects/{pid}/folders/{fid}':
      return { path: `/api/projects/${ids.pid}/folders/${ids.tmpFid}`, body: { name: 'BFS Temp Folder Updated' } };
    case 'POST /api/projects/{pid}/folders/move-cases':
      return { path: `/api/projects/${ids.pid}/folders/move-cases`, body: { folder_id: ids.fid, case_ids: [ids.caseId] } };
    case 'POST /api/project-materials/{pid}/knowledge':
      return { path: `/api/project-materials/${ids.pid}/knowledge`, body: { id: ids.tmpKid, title: 'BFS Tmp KB', category: 'rule', content: 'tmp rule content' } };
    case 'PUT /api/project-materials/{pid}/knowledge/{kid}':
      return { path: `/api/project-materials/${ids.pid}/knowledge/${ids.tmpKid}`, body: { title: 'BFS Tmp KB v2', content: 'tmp rule content v2' } };
    case 'POST /api/projects/{pid}/design/generate':
      return { path: `/api/projects/${ids.pid}/design/generate`, body: { requirement: 'BFS 边界验证', mode: 'rules' } };
    case 'POST /api/projects/{pid}/report/xlsx':
      return { path: `/api/projects/${ids.pid}/report/xlsx`, body: {} };
    case 'POST /api/secrets':
      return { path: '/api/secrets', body: { name: ids.tmpSecret, value: 'bfs_ephemeral_dummy_val' } };
    case 'PUT /api/secrets/{name}':
      return { path: `/api/secrets/${ids.tmpSecret}`, body: { value: 'bfs_ephemeral_dummy_val_2' } };
    case 'PUT /api/settings':
      return { path: '/api/settings', body: { ai_mode: 'off' } };
    case 'POST /api/tasks':
      return { path: '/api/tasks', body: { id: ids.tmpTid, project_id: ids.pid, title: 'BFS Tmp Task', case_ids: [ids.caseId] } };
    case 'PATCH /api/tasks/{tid}':
      return { path: `/api/tasks/${ids.tmpTid}`, body: { title: 'BFS Tmp Task Updated' } };
    case 'POST /api/tasks/{tid}/pause':
      return { path: `/api/tasks/${ids.tmpTid}/pause`, body: {} };
    case 'POST /api/tasks/{tid}/resume':
      return { path: `/api/tasks/${ids.tmpTid}/resume`, body: {} };
    case 'POST /api/tasks/{tid}/run':
      return { path: `/api/tasks/${ids.tid}/run`, body: {}, pollTerminal: true };
    case 'POST /api/tasks/{tid}/cancel':
      return { path: `/api/tasks/${ids.tmpTid}/cancel`, body: {}, expectReject: true };
    case 'POST /api/tasks/{tid}/reconcile':
      return { path: `/api/tasks/${ids.tmpTid}/reconcile`, body: { observed: 'observed_not_applied' }, expectReject: true };
    case 'POST /api/tasks/{tid}/recover':
      return { path: `/api/tasks/${ids.tmpTid}/recover`, body: {} };
    case 'POST /api/tasks/jobs/{job_id}/cancel':
      return { path: `/api/tasks/jobs/${ids.jobId}/cancel`, body: {}, expectReject: true };
    case 'POST /api/tasks/jobs/{job_id}/reconcile':
      return { path: `/api/tasks/jobs/${ids.jobId}/reconcile`, body: { observed: 'observed_not_applied' }, expectReject: true };
    case 'POST /api/tasks/worker/pause':
      return { path: '/api/tasks/worker/pause', body: { reason: 'bfs_probe' } };
    case 'POST /api/tasks/worker/resume':
      return { path: '/api/tasks/worker/resume', body: {} };
    case 'POST /api/runs':
      return { path: '/api/runs', body: { id: 'bfs_run_exec', project_id: ids.pid, case_id: ids.caseId, execute: true } };
    case 'POST /api/runs/{id}/rerun':
      return { path: `/api/runs/${ids.runId}/rerun`, body: {} };
    case 'POST /api/runs/start':
      return { path: '/api/runs/start', body: { id: 'bfs_run_started', project_id: ids.pid, case_id: ids.caseId, status: 'running', reason: '', kind: 'api' } };
    case 'POST /api/runs/finish':
      return { path: '/api/runs/finish', body: { id: 'nonexistent_run_finish' }, expectReject: true };
    case 'POST /api/runs/cancel':
      return { path: '/api/runs/cancel', body: { id: 'nonexistent_run_cancel' }, expectReject: true };
    case 'POST /api/load-tests':
      return { path: '/api/load-tests', body: {}, expectReject: true };
    case 'POST /api/browser/run-pw':
      return { path: '/api/browser/run-pw', body: { cmd: '--version', args: [] }, expectPwDenied: true };
    case 'POST /api/data/import':
      return { path: '/api/data/import', body: {}, expectReject: true };
    case 'POST /api/data/clear':
      return { path: '/api/data/clear', body: {}, expectReject: true };
    case 'POST /api/cases/delete':
      return { path: '/api/cases/delete', body: { project_id: ids.pid, ids: ['nonexistent_case_del'] } };
    case 'POST /api/runs/delete':
      return { path: '/api/runs/delete', body: { run_ids: ['nonexistent_run_del'] } };
    // Ephemeral DELETEs executed last
    case 'DELETE /api/tasks/{tid}':
      return { path: `/api/tasks/${ids.tmpTid}`, body: {}, deferredDelete: true };
    case 'DELETE /api/secrets/{name}':
      return { path: `/api/secrets/${ids.tmpSecret}`, body: {}, deferredDelete: true };
    case 'DELETE /api/project-materials/{pid}/knowledge/{kid}':
      return { path: `/api/project-materials/${ids.pid}/knowledge/${ids.tmpKid}`, body: {}, deferredDelete: true };
    case 'DELETE /api/projects/{pid}/folders/{fid}':
      return { path: `/api/projects/${ids.pid}/folders/${ids.tmpFid}`, body: {}, deferredDelete: true };
    case 'DELETE /api/projects/{pid}/cases/{cid}':
      return { path: `/api/projects/${ids.pid}/cases/${ids.tmpCid}`, body: {}, deferredDelete: true };
    case 'DELETE /api/runs/{id}':
      return { path: `/api/runs/${ids.tmpRunId}`, body: {}, deferredDelete: true };
    case 'DELETE /api/projects/{pid}/session':
      return { path: `/api/projects/${ids.tmpPid}/session`, body: {}, deferredDelete: true };
    case 'PUT /api/projects/{pid}/cases/{cid}':
      return {
        path: `/api/projects/${ids.pid}/cases/${ids.tmpCid}`,
        body: { id: ids.tmpCid, project_id: ids.pid, title: 'BFS Temp Case', kind: 'api', api: { method: 'GET', path: '/health', expect_status: 200, expect_contains: ['ok'] } },
      };
    default:
      return null;
  }
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  const t0 = performance.now();
  const dataDir = mkdtempSync(join(tmpdir(), 'autoskill-repo-bfs-'));
  const authDataDir = mkdtempSync(join(tmpdir(), 'autoskill-repo-bfs-auth-'));
  let srv = null;
  let authSrv = null;
  let fixture = null;

  const nodes = new Map();
  const edges = [];
  const queue = [];
  const enqueued = new Set();
  const deferredDeletes = [];
  const rolesSet = new Set(['owner_loopback']);
  const statusCodes = {};

  function recordStatus(code) {
    if (code === null || code === undefined) return;
    const k = String(code);
    statusCodes[k] = (statusCodes[k] || 0) + 1;
  }

  function setNode(id, obj) {
    const prev = nodes.get(id);
    const shortestPath = obj.shortest_path ?? prev?.shortest_path ?? [];
    const role = obj.role || 'owner_loopback';
    rolesSet.add(role);
    const sc = obj.status_code ?? null;
    if (sc !== null) recordStatus(sc);
    nodes.set(id, {
      id,
      key: id,
      kind: obj.kind,
      depth: obj.depth,
      bucket: obj.bucket,
      role,
      status_code: sc,
      shortest_path: shortestPath,
      detail: obj.detail || '',
    });
  }

  function enqueue(id, kind, depth, meta, from = null, edgeLabel = '', parentPath = []) {
    const shortestPath = from ? [...parentPath, edgeLabel || id] : [];
    if (from) edges.push({ from, to: id, label: edgeLabel, role: meta.role || 'owner_loopback', status_code: null });
    if (enqueued.has(id)) return;
    enqueued.add(id);
    if (depth > opts.maxDepth) {
      setNode(id, { kind, depth, bucket: 'unexplored', role: meta.role || 'owner_loopback', shortest_path: shortestPath, detail: 'max_depth_exceeded' });
      return;
    }
    queue.push({ id, kind, depth, meta, shortestPath });
  }

  try {
    fixture = await startFixtureTarget();
    srv = await startLiveServer(dataDir, '');

    const ids = {
      pid: 'bfs_proj',
      caseId: 'bfs_case',
      uiCaseId: 'bfs_ui_case',
      kid: 'bfs_kb',
      fid: 'bfs_folder',
      secretName: 'bfs_secret',
      tid: 'bfs_task',
      taskId: 'bfs_task',
      runId: 'bfs_run',
      jobId: 'bfs_job',
      tmpPid: 'bfs_tmp_proj',
      tmpCid: 'bfs_tmp_case',
      tmpKid: 'bfs_tmp_kb',
      tmpFid: 'bfs_tmp_folder',
      tmpSecret: 'bfs_tmp_secret',
      tmpTid: 'bfs_tmp_task',
      tmpRunId: 'bfs_tmp_run',
    };

    const seedReq = async (method, path, body) => {
      const r = await fetch(srv.base + path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10000),
      });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      if (!r.ok) throw new Error(`Seed ${method} ${path} failed: ${r.status} ${text}`);
      return json;
    };

    // Seed real entities for GET & write probes against local loopback fixture
    await seedReq('POST', '/api/projects', { id: ids.pid, name: 'BFS Repo Project', base_url: fixture.baseUrl });
    await seedReq('PUT', `/api/projects/${ids.pid}/environments`, {
      environments: [{ id: 'default', name: 'Default', base_url: fixture.baseUrl, is_default: true }],
      active_environment_id: 'default',
    });
    await seedReq('POST', '/api/cases', {
      id: ids.caseId,
      project_id: ids.pid,
      title: 'BFS API Case',
      kind: 'api',
      api: { method: 'GET', path: '/health', expect_status: 200, expect_contains: ['ok'] },
    });
    await seedReq('POST', '/api/recordings/start', { id: 'bfs_rec', project_id: ids.pid, case_id: ids.uiCaseId, title: 'BFS UI Case' });
    await seedReq('POST', '/api/recordings/step', { recording_id: 'bfs_rec', action: 'goto', by: '', target: '', value: fixture.baseUrl });
    await seedReq('POST', '/api/recordings/finish', { recording_id: 'bfs_rec' });
    await seedReq('POST', '/api/cases', {
      id: ids.tmpCid,
      project_id: ids.pid,
      title: 'BFS Temp Case',
      kind: 'api',
      api: { method: 'GET', path: '/health', expect_status: 200, expect_contains: ['ok'] },
    });
    await seedReq('POST', `/api/project-materials/${ids.pid}/knowledge`, {
      id: ids.kid,
      title: 'BFS Rule',
      category: 'rule',
      content: 'BFS reachability rule content',
    });
    const folderRes = await seedReq('POST', `/api/projects/${ids.pid}/folders`, { id: ids.fid, name: 'BFS Folder' });
    if (folderRes?.id) ids.fid = folderRes.id;
    await seedReq('POST', '/api/secrets', { name: ids.secretName, value: 'bfs_seed_dummy_secret_value' });
    await seedReq('POST', '/api/tasks', { id: ids.tid, project_id: ids.pid, title: 'BFS Task', case_ids: [ids.caseId] });

    // Seed real runs (one kept for GET, one ephemeral for DELETE)
    const runRes = await seedReq('POST', '/api/runs', { id: ids.runId, project_id: ids.pid, case_id: ids.caseId, kind: 'api', execute: true });
    ids.runId = runRes?.id || runRes?.run_id || ids.runId;
    const tmpRunRes = await seedReq('POST', '/api/runs', { id: ids.tmpRunId, project_id: ids.pid, case_id: ids.caseId, kind: 'api' });
    ids.tmpRunId = tmpRunRes?.id || tmpRunRes?.run_id || ids.tmpRunId;

    // Seed real async job and wait until terminal state
    const jobRes = await seedReq('POST', `/api/tasks/${ids.tid}/run`, {});
    if (jobRes?.job_id) ids.jobId = jobRes.job_id;
    if (jobRes?.status_url) {
      await pollJobTerminal(srv.base, jobRes.status_url, {}, 20000);
    }

    // Root real entrypoints (depth 0)
    enqueue('root:repo', 'root', 0, {});
    enqueue('entry:cli', 'entry', 1, {}, 'root:repo', 'cli', []);
    enqueue('entry:frontend', 'entry', 1, { url: '/' }, 'root:repo', 'http_ui', []);
    enqueue('entry:openapi', 'entry', 1, {}, 'root:repo', 'http_api', []);
    enqueue('entry:auth_roles', 'entry', 1, {}, 'root:repo', 'auth_roles', []);
    enqueue('entry:plugin', 'entry', 1, {}, 'root:repo', 'dsh_plugin', []);
    enqueue('entry:skill', 'entry', 1, { rel: 'skills/autoskill/SKILL.md' }, 'root:repo', 'skill_doc', []);

    let processed = 0;
    while (queue.length > 0) {
      const item = queue.shift();
      if (processed >= opts.maxNodes || performance.now() - t0 > opts.maxMs) {
        setNode(item.id, { kind: item.kind, depth: item.depth, bucket: 'skipped', shortest_path: item.shortestPath, detail: 'budget_exhausted' });
        continue;
      }
      processed += 1;

      if (item.kind === 'root') {
        setNode(item.id, { kind: 'root', depth: 0, bucket: 'passed_2xx', status_code: 200, shortest_path: [], detail: 'autoSkill repository' });
        continue;
      }

      if (item.id === 'entry:cli') {
        const verbs = extractCliVerbs();
        setNode(item.id, { kind: 'entry', depth: item.depth, bucket: 'passed_2xx', status_code: 200, shortest_path: item.shortestPath, detail: `${verbs.length} verbs` });
        for (const verb of verbs) {
          enqueue(`cli:${verb}`, 'cli_verb', item.depth + 1, { verb }, item.id, verb, item.shortestPath);
        }
        continue;
      }

      if (item.kind === 'cli_verb') {
        const spec = cliProbeSpec(item.meta.verb, dataDir);
        if (spec === null) {
          setNode(item.id, { kind: 'cli_verb', depth: item.depth, bucket: 'passed_2xx', status_code: 200, shortest_path: item.shortestPath, detail: `live serve at ${srv.base}` });
          continue;
        }
        let exitCode = 0;
        let combined = '';
        try {
          combined = execFileSync(BLOOD_BIN, spec.args, {
            env: { ...process.env, AUTOSKILL_DATA_DIR: dataDir },
            encoding: 'utf8',
            timeout: 8000,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (err) {
          exitCode = typeof err.status === 'number' ? err.status : -1;
          combined = `${err.stdout || ''}${err.stderr || ''}${err.message || ''}`;
        }

        if (spec.mode === 'expect_ok') {
          if (exitCode === 0) {
            setNode(item.id, { kind: 'cli_verb', depth: item.depth, bucket: 'passed_2xx', status_code: 0, shortest_path: item.shortestPath, detail: `exit=0 len=${combined.trim().length}` });
          } else {
            setNode(item.id, { kind: 'cli_verb', depth: item.depth, bucket: 'broken', status_code: exitCode, shortest_path: item.shortestPath, detail: `exit=${exitCode} ${combined.slice(0, 120)}` });
          }
        } else if (spec.mode === 'expect_denied_pw') {
          if (exitCode === 126 && combined.includes('denied_playwright_command')) {
            setNode(item.id, { kind: 'cli_verb', depth: item.depth, bucket: 'expected_reject', status_code: 126, shortest_path: item.shortestPath, detail: 'exit=126 denied_playwright_command' });
          } else {
            setNode(item.id, { kind: 'cli_verb', depth: item.depth, bucket: 'broken', status_code: exitCode, shortest_path: item.shortestPath, detail: `expected 126+denied_playwright_command, got exit=${exitCode} ${combined.slice(0, 100)}` });
          }
        } else if (spec.mode === 'expect_usage_exit2') {
          if (exitCode === 2) {
            setNode(item.id, { kind: 'cli_verb', depth: item.depth, bucket: 'expected_reject', status_code: 2, shortest_path: item.shortestPath, detail: 'usage exit=2' });
          } else {
            setNode(item.id, { kind: 'cli_verb', depth: item.depth, bucket: 'broken', status_code: exitCode, shortest_path: item.shortestPath, detail: `expected exit=2, got ${exitCode} ${combined.slice(0, 100)}` });
          }
        }
        continue;
      }

      if (item.id === 'entry:frontend' || item.kind === 'http_asset') {
        const urlPath = item.meta.url;
        const r = await fetch(srv.base + urlPath, { signal: AbortSignal.timeout(5000) });
        const text = await r.text();
        if (r.status === 200) {
          setNode(item.id, { kind: item.kind, depth: item.depth, bucket: 'passed_2xx', status_code: 200, shortest_path: item.shortestPath, detail: `${text.length} bytes` });
          if (urlPath === '/' || urlPath.endsWith('.html')) {
            for (const asset of extractHtmlAssets(text)) {
              enqueue(`asset:${asset}`, 'http_asset', item.depth + 1, { url: asset }, item.id, 'html_ref', item.shortestPath);
            }
          } else if (urlPath.endsWith('.js') || urlPath.endsWith('.mjs')) {
            for (const imp of extractJsImports(text, urlPath)) {
              enqueue(`asset:${imp}`, 'http_asset', item.depth + 1, { url: imp }, item.id, 'esm_import', item.shortestPath);
            }
          }
        } else {
          setNode(item.id, { kind: item.kind, depth: item.depth, bucket: 'broken', status_code: r.status, shortest_path: item.shortestPath, detail: `HTTP ${r.status}` });
        }
        continue;
      }

      if (item.id === 'entry:openapi') {
        const spec = JSON.parse(readFileSync(join(REPO_ROOT, 'docs/openapi.json'), 'utf8'));
        const paths = Object.entries(spec.paths || {});
        setNode(item.id, { kind: 'entry', depth: item.depth, bucket: 'passed_2xx', status_code: 200, shortest_path: item.shortestPath, detail: `${paths.length} OpenAPI paths` });
        for (const [tmpl, ops] of paths) {
          for (const method of Object.keys(ops)) {
            const up = method.toUpperCase();
            if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(up)) continue;
            const concrete = resolveOpenApiPath(tmpl, ids);
            enqueue(`api:${up} ${tmpl}`, 'http_api', item.depth + 1, { method: up, path: concrete, template: tmpl }, item.id, `${up} ${tmpl}`, item.shortestPath);
          }
        }
        continue;
      }

      if (item.kind === 'http_api') {
        const { method, path, template } = item.meta;
        if (method === 'GET') {
          const r = await fetch(srv.base + path, { signal: AbortSignal.timeout(8000) });
          await r.text();
          const isHonest404 =
            template === '/api/diagnostics/{id}' ||
            template === '/api/candidates/{cid}/cases/{case_id}' ||
            template === '/api/runs/{id}/screenshots/{n}';
          if (r.status >= 200 && r.status < 300) {
            setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'passed_2xx', status_code: r.status, shortest_path: item.shortestPath, detail: `HTTP ${r.status} ${path}` });
          } else if (isHonest404 && r.status === 404) {
            setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'expected_reject', status_code: 404, shortest_path: item.shortestPath, detail: `honest 404 ${path}` });
          } else if (r.status === 501) {
            setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'blocked', status_code: 501, shortest_path: item.shortestPath, detail: 'explicit_501' });
          } else if (r.status >= 500) {
            setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'broken', status_code: r.status, shortest_path: item.shortestPath, detail: `HTTP ${r.status} ${path}` });
          } else {
            setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'unexpected_error', status_code: r.status, shortest_path: item.shortestPath, detail: `unexpected HTTP ${r.status} ${path}` });
          }
        } else {
          const wp = buildWriteProbe(method, template, ids, fixture.baseUrl);
          if (!wp) {
            setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'unexpected_error', shortest_path: item.shortestPath, detail: `missing_probe_recipe:${method} ${template}` });
            continue;
          }
          if (wp.deferredDelete) {
            deferredDeletes.push({ item, wp });
            continue;
          }
          const r = await fetch(srv.base + wp.path, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: method === 'DELETE' ? undefined : JSON.stringify(wp.body),
            signal: AbortSignal.timeout(15000),
          });
          const bodyText = await r.text();
          let bodyJson = null;
          try { bodyJson = JSON.parse(bodyText); } catch {}
          if (wp.pollTerminal && r.status === 202 && bodyJson?.status_url) {
            const term = await pollJobTerminal(srv.base, bodyJson.status_url, {}, 20000);
            if (term && term.status === 200 && TERMINAL_JOB_STATUSES.has(term.json?.status)) {
              setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'passed_2xx', status_code: 202, shortest_path: item.shortestPath, detail: `202 -> ${term.json.status}` });
            } else {
              setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'unexpected_error', status_code: r.status, shortest_path: item.shortestPath, detail: `poll_incomplete ${JSON.stringify(term)}` });
            }
          } else if (wp.expectPwDenied) {
            if (r.status === 200 && bodyJson?.ok === false && bodyJson?.exit_code === 126 && `${bodyJson?.stderr || ''}${bodyJson?.stdout || ''}`.includes('denied_playwright_command')) {
              setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'expected_reject', status_code: 126, shortest_path: item.shortestPath, detail: 'HTTP 200 exit_code=126 denied_playwright_command' });
            } else {
              setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'unexpected_error', status_code: r.status, shortest_path: item.shortestPath, detail: `expected denied_playwright_command, got ${r.status} ${bodyText.slice(0, 120)}` });
            }
          } else if (r.status >= 200 && r.status < 300) {
            if (wp.expectReject) {
              setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'unexpected_error', status_code: r.status, shortest_path: item.shortestPath, detail: `expected reject, got ${r.status}` });
            } else {
              setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'passed_2xx', status_code: r.status, shortest_path: item.shortestPath, detail: `HTTP ${r.status} ${wp.path}` });
            }
          } else if (r.status >= 400 && r.status < 500 && wp.expectReject) {
            setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'expected_reject', status_code: r.status, shortest_path: item.shortestPath, detail: `expected HTTP ${r.status} ${wp.path}` });
          } else if (r.status === 501) {
            setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'blocked', status_code: 501, shortest_path: item.shortestPath, detail: 'explicit_501' });
          } else if (r.status >= 500) {
            setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'broken', status_code: r.status, shortest_path: item.shortestPath, detail: `HTTP ${r.status} ${bodyText.slice(0, 100)}` });
          } else {
            setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'unexpected_error', status_code: r.status, shortest_path: item.shortestPath, detail: `HTTP ${r.status} ${bodyText.slice(0, 100)}` });
          }
        }
        continue;
      }

      if (item.id === 'entry:auth_roles') {
        setNode(item.id, { kind: 'entry', depth: item.depth, bucket: 'passed_2xx', status_code: 200, shortest_path: item.shortestPath, detail: '4-role auth probes' });
        const token = 'bfs-admin-tok-0123456789abcdef';
        authSrv = await startLiveServer(authDataDir, token);
        const authCases = [
          { id: 'auth:unauth_export', role: 'unauth_client', method: 'GET', path: '/api/data/export', headers: {}, expect: 401 },
          { id: 'auth:unauth_secrets', role: 'unauth_client', method: 'GET', path: '/api/secrets', headers: {}, expect: 401 },
          { id: 'auth:unauth_post_project', role: 'unauth_client', method: 'POST', path: '/api/projects', headers: { 'Content-Type': 'application/json' }, body: { id: 'p_unauth', name: 'x', base_url: fixture.baseUrl }, expect: 401 },
          { id: 'auth:cross_site_get_status', role: 'cross_site', method: 'GET', path: '/api/status', headers: { 'Sec-Fetch-Site': 'cross-site' }, expect: 403 },
          { id: 'auth:cross_site_post_task', role: 'cross_site', method: 'POST', path: '/api/tasks', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: { id: 't_evil', project_id: 'p_auth', title: 'x' }, expect: 403 },
          { id: 'auth:bearer_export', role: 'bearer_admin', method: 'GET', path: '/api/data/export', headers: { Authorization: `Bearer ${token}` }, expectRange: [200, 299] },
          { id: 'auth:bearer_create_project', role: 'bearer_admin', method: 'POST', path: '/api/projects', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: { id: 'p_auth', name: 'Auth Project', base_url: fixture.baseUrl }, expectRange: [200, 299] },
          { id: 'auth:bearer_create_case', role: 'bearer_admin', method: 'POST', path: '/api/cases', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: { id: 'c_auth', project_id: 'p_auth', title: 'Auth Case', kind: 'api', api: { method: 'GET', path: '/health', expect_status: 200, expect_contains: ['ok'] } }, expectRange: [200, 299] },
          { id: 'auth:bearer_create_task', role: 'bearer_admin', method: 'POST', path: '/api/tasks', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: { id: 't_auth', project_id: 'p_auth', title: 'Auth Task', case_ids: ['c_auth'] }, expectRange: [200, 299] },
          { id: 'auth:bearer_run_task', role: 'bearer_admin', method: 'POST', path: '/api/tasks/t_auth/run', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: {}, expect: 202, pollTerminal: true, authHeaders: { Authorization: `Bearer ${token}` } },
        ];
        for (const ac of authCases) {
          const sp = [...item.shortestPath, ac.id];
          edges.push({ from: item.id, to: ac.id, label: `${ac.role}:${ac.method} ${ac.path}`, role: ac.role, status_code: null });
          const r = await fetch(authSrv.base + ac.path, {
            method: ac.method,
            headers: ac.headers,
            body: ac.body !== undefined ? JSON.stringify(ac.body) : undefined,
            signal: AbortSignal.timeout(10000),
          });
          const text = await r.text();
          let json = null;
          try { json = JSON.parse(text); } catch {}
          let ok = false;
          let bucket = 'unexpected_error';
          if (ac.expect !== undefined && r.status === ac.expect) {
            ok = true;
            bucket = r.status >= 400 ? 'expected_reject' : 'passed_2xx';
          } else if (ac.expectRange && r.status >= ac.expectRange[0] && r.status <= ac.expectRange[1]) {
            ok = true;
            bucket = 'passed_2xx';
          }
          if (ok && ac.pollTerminal && json?.status_url) {
            const term = await pollJobTerminal(authSrv.base, json.status_url, ac.authHeaders || {}, 20000);
            if (!term || term.status !== 200 || !TERMINAL_JOB_STATUSES.has(term.json?.status)) {
              ok = false;
              bucket = 'unexpected_error';
            }
          }
          setNode(ac.id, {
            kind: 'auth_probe',
            depth: item.depth + 1,
            bucket: r.status >= 500 ? 'broken' : bucket,
            role: ac.role,
            status_code: r.status,
            shortest_path: sp,
            detail: `HTTP ${r.status} (${ac.role})`,
          });
        }
        continue;
      }

      if (item.id === 'entry:plugin') {
        setNode(item.id, { kind: 'entry', depth: item.depth, bucket: 'passed_2xx', status_code: 200, shortest_path: item.shortestPath, detail: 'DSH plugin entrypoints' });
        enqueue('file:plugin/index.js', 'repo_js', item.depth + 1, { rel: 'plugin/index.js' }, item.id, 'main', item.shortestPath);
        enqueue('file:plugin/client.js', 'repo_js', item.depth + 1, { rel: 'plugin/client.js' }, item.id, 'client', item.shortestPath);
        continue;
      }

      if (item.kind === 'repo_js') {
        const abs = join(REPO_ROOT, item.meta.rel);
        if (!existsSync(abs)) {
          setNode(item.id, { kind: 'repo_js', depth: item.depth, bucket: 'broken', shortest_path: item.shortestPath, detail: 'missing_file' });
          continue;
        }
        try {
          execFileSync(process.execPath, ['--check', abs], { timeout: 5000 });
          const text = readFileSync(abs, 'utf8');
          setNode(item.id, { kind: 'repo_js', depth: item.depth, bucket: 'passed_2xx', status_code: 0, shortest_path: item.shortestPath, detail: 'node --check ok' });
          for (const imp of extractJsImports(text, '/' + item.meta.rel)) {
            const rel = imp.replace(/^\/+/, '');
            if (rel.startsWith('frontend/') || rel.startsWith('plugin/') || rel.startsWith('scripts/') || rel.startsWith('skills/')) {
              enqueue(`file:${rel}`, 'repo_js', item.depth + 1, { rel }, item.id, 'import', item.shortestPath);
            }
          }
        } catch (err) {
          setNode(item.id, { kind: 'repo_js', depth: item.depth, bucket: 'broken', status_code: 1, shortest_path: item.shortestPath, detail: String(err.message).slice(0, 120) });
        }
        continue;
      }

      if (item.id === 'entry:skill' || item.kind === 'skill_file') {
        const rel = item.meta.rel;
        const abs = join(REPO_ROOT, rel);
        if (!existsSync(abs)) {
          setNode(item.id, { kind: item.kind, depth: item.depth, bucket: 'broken', shortest_path: item.shortestPath, detail: 'missing_file' });
          continue;
        }
        const text = readFileSync(abs, 'utf8');
        setNode(item.id, { kind: item.kind, depth: item.depth, bucket: 'passed_2xx', status_code: 200, shortest_path: item.shortestPath, detail: `${text.length} bytes` });
        if (rel.endsWith('.md')) {
          for (const link of extractSkillLinks(text, rel)) {
            enqueue(`skill:${link}`, 'skill_file', item.depth + 1, { rel: link }, item.id, 'md_link', item.shortestPath);
          }
        }
        continue;
      }
    }

    // Run ephemeral DELETE probes last so earlier GET/write probes always see seeded entities
    for (const { item, wp } of deferredDeletes) {
      const r = await fetch(srv.base + wp.path, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: wp.body && Object.keys(wp.body).length > 0 ? JSON.stringify(wp.body) : undefined,
        signal: AbortSignal.timeout(10000),
      });
      const text = await r.text();
      if (r.status >= 200 && r.status < 300) {
        setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'passed_2xx', status_code: r.status, shortest_path: item.shortestPath, detail: `HTTP ${r.status} ${wp.path}` });
      } else if (r.status >= 500) {
        setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'broken', status_code: r.status, shortest_path: item.shortestPath, detail: `HTTP ${r.status} ${text.slice(0, 100)}` });
      } else {
        setNode(item.id, { kind: 'http_api', depth: item.depth, bucket: 'unexpected_error', status_code: r.status, shortest_path: item.shortestPath, detail: `HTTP ${r.status} ${wp.path} ${text.slice(0, 100)}` });
      }
    }

    // Backfill edge status_code / bucket from destination node
    for (const e of edges) {
      const target = nodes.get(e.to);
      if (target) {
        e.status_code = target.status_code;
        e.bucket = target.bucket;
        if (!e.role) e.role = target.role;
      }
    }

    const buckets = Object.fromEntries(BUCKET_NAMES.map((b) => [b, 0]));
    const brokenList = [];
    const unexpectedList = [];
    for (const n of nodes.values()) {
      buckets[n.bucket] = (buckets[n.bucket] || 0) + 1;
      if (n.bucket === 'broken') brokenList.push(n);
      if (n.bucket === 'unexpected_error') unexpectedList.push(n);
    }

    const counts = {
      explored: buckets.passed_2xx + buckets.expected_reject,
      blocked: buckets.blocked,
      broken: buckets.broken + buckets.unexpected_error,
      unexplored: buckets.skipped + buckets.unexplored,
    };

    const elapsedMs = Number((performance.now() - t0).toFixed(3));
    mkdirSync(opts.out, { recursive: true });

    const colorMap = {
      passed_2xx: '#d4edda',
      expected_reject: '#d1ecf1',
      unexpected_error: '#f5c6cb',
      broken: '#f8d7da',
      blocked: '#fff3cd',
      skipped: '#e9ecef',
      unexplored: '#e2e3e5',
    };
    const dotLines = ['digraph RepoBFS {', '  rankdir=LR;', '  node [shape=box, style=filled, fontname="sans-serif"];'];
    for (const n of nodes.values()) {
      const label = `${n.id}\\n[${n.bucket}|${n.role}] ${n.detail || ''}`;
      dotLines.push(`  ${dotId(n.id)} [label="${dotEsc(label)}", fillcolor="${colorMap[n.bucket] || '#ffffff'}"];`);
    }
    for (const e of edges) {
      dotLines.push(`  ${dotId(e.from)} -> ${dotId(e.to)} [label="${dotEsc(e.label)}"];`);
    }
    dotLines.push('}');
    writeFileSync(join(opts.out, 'repo-bfs.dot'), dotLines.join('\n') + '\n');

    const report = {
      timestamp: new Date().toISOString(),
      bin: BLOOD_BIN,
      budgets: { maxDepth: opts.maxDepth, maxNodes: opts.maxNodes, maxMs: opts.maxMs },
      buckets,
      counts,
      total_nodes: nodes.size,
      total_edges: edges.length,
      roles: [...rolesSet].sort(),
      status_codes: statusCodes,
      elapsed_ms: elapsedMs,
      broken: brokenList,
      unexpected_error: unexpectedList,
      nodes: [...nodes.values()],
      edges,
    };
    writeFileSync(join(opts.out, 'repo-bfs.json'), JSON.stringify(report, null, 2) + '\n');

    console.log(
      `REPO_BFS(live): total=${nodes.size}, passed_2xx=${buckets.passed_2xx}, expected_reject=${buckets.expected_reject}, unexpected_error=${buckets.unexpected_error}, broken=${buckets.broken}, blocked=${buckets.blocked}, skipped=${buckets.skipped}, unexplored=${buckets.unexplored}, edges=${edges.length}, elapsed=${elapsedMs}ms`,
    );
    if (brokenList.length > 0 || unexpectedList.length > 0) {
      for (const b of brokenList) console.error(`BROKEN: ${b.id} (${b.detail})`);
      for (const u of unexpectedList) console.error(`UNEXPECTED: ${u.id} (${u.detail})`);
      process.exitCode = 1;
    }
  } finally {
    if (authSrv) await authSrv.stop();
    if (srv) await srv.stop();
    if (fixture) await fixture.stop();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(authDataDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('REPO_BFS_ERROR:', err);
  process.exit(1);
});
