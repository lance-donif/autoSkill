import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';
import * as browserDraft from '../skills/autoskill/app/autoskill/browser-draft.mjs';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as candidatePublication from '../skills/autoskill/app/autoskill/candidate-publication.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as runner from '../skills/autoskill/app/autoskill/runner.mjs';
import * as runtimeLog from '../skills/autoskill/app/autoskill/runtime-log.mjs';
import * as secrets from '../skills/autoskill/app/autoskill/secrets.mjs';
import { createApp, demoSite } from '../skills/autoskill/app/autoskill/server/app.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_MJS = join(ROOT, 'skills', 'autoskill', 'app', 'autoskill', 'main.mjs');

async function startServer(t, { role = 'dev' } = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'autoskill-api-'));
  const prevWorkspace = process.env.AUTOSKILL_WORKSPACE;
  const prevIdle = process.env.AUTOSKILL_QUEUE_IDLE_SECONDS;
  process.env.AUTOSKILL_WORKSPACE = workspace;
  process.env.AUTOSKILL_QUEUE_IDLE_SECONDS = '0.1';

  let app;
  const server = createServer((req, res) => {
    paths.withWorkspace(workspace, () => {
      void app.handle(req, res);
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const port = server.address().port;
  app = createApp(port, { startWorker: false, role });
  const teardown = await paths.withWorkspace(workspace, () => app.lifespan());

  t.after(async () => {
    await new Promise((done) => {
      server.close(() => done());
      server.closeIdleConnections?.();
    });
    await paths.withWorkspace(workspace, () => teardown());
    const workerState = join(workspace, '.local', 'queue-worker.json');
    if (existsSync(workerState)) {
      try {
        const pid = JSON.parse(readFileSync(workerState, 'utf8')).pid;
        if (pid) process.kill(pid, 'SIGTERM');
      } catch {
        // Worker already exited.
      }
    }
    if (prevWorkspace === undefined) delete process.env.AUTOSKILL_WORKSPACE;
    else process.env.AUTOSKILL_WORKSPACE = prevWorkspace;
    if (prevIdle === undefined) delete process.env.AUTOSKILL_QUEUE_IDLE_SECONDS;
    else process.env.AUTOSKILL_QUEUE_IDLE_SECONDS = prevIdle;
    await rm(workspace, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  return { app, server, port, workspace, origin: `http://127.0.0.1:${port}` };
}

function dispatchMockRequest(app, { method = 'GET', url = '/api/status', headers = {}, remoteAddress = '127.0.0.1', body = '' } = {}) {
  return new Promise((resolveResponse) => {
    const req = Readable.from(body ? [Buffer.from(body)] : []);
    req.method = method;
    req.url = url;
    req.headers = headers;
    req.socket = { remoteAddress };

    let statusCode = 200;
    const resHeaders = {};
    const chunks = [];
    const res = new Writable({
      write(chunk, _encoding, cb) {
        chunks.push(Buffer.from(chunk));
        cb();
      },
    });
    res.setHeader = (k, v) => {
      resHeaders[k.toLowerCase()] = v;
    };
    res.getHeader = (k) => resHeaders[k.toLowerCase()];
    res.writeHead = (code, hdrs = {}) => {
      statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) {
        resHeaders[k.toLowerCase()] = v;
      }
      return res;
    };
    res.end = (chunk) => {
      if (chunk) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString('utf8');
      resolveResponse({ status: statusCode, headers: resHeaders, text, json: () => (text ? JSON.parse(text) : null) });
    };
    void app.handle(req, res);
  });
}

async function apiJson(origin, path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, data: text ? JSON.parse(text) : null };
}

test('request guard enforces Host 400, dev/center remote IP 403, CSRF 403, B64 400, no-store, 422 and 404', async (t) => {
  const { app, origin, port } = await startServer(t, { role: 'dev' });

  const badHost = await dispatchMockRequest(app, {
    url: '/api/status',
    headers: { host: 'bad host:invalid' },
  });
  assert.equal(badHost.status, 400);

  const foreignHostDev = await dispatchMockRequest(app, {
    url: '/api/status',
    headers: { host: 'evil.example:8787' },
  });
  assert.equal(foreignHostDev.status, 403);

  const csrfOrigin = await apiJson(origin, '/api/projects', {
    method: 'POST',
    headers: { Origin: 'http://evil.invalid' },
    body: { name: 'Blocked', url: 'http://127.0.0.1:8790' },
  });
  assert.equal(csrfOrigin.status, 403);

  const csrfFetchSite = await apiJson(origin, '/api/projects', {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'cross-site' },
    body: { name: 'Blocked', url: 'http://127.0.0.1:8790' },
  });
  assert.equal(csrfFetchSite.status, 403);

  const badB64 = await apiJson(origin, '/api/status', {
    headers: { 'X-Autoskill-Session-B64': 'not!valid!base64!' },
  });
  assert.equal(badB64.status, 400);

  const okStatus = await apiJson(origin, '/api/status');
  assert.equal(okStatus.status, 200);
  assert.equal(okStatus.headers.get('cache-control'), 'no-store');
  assert.equal(okStatus.data.name, 'autoSkill');

  const badQuery = await apiJson(origin, '/api/summary?tz=notanint');
  assert.equal(badQuery.status, 422);
  assert.ok(Array.isArray(badQuery.data.detail));

  const missing = await apiJson(origin, '/api/this-route-does-not-exist');
  assert.equal(missing.status, 404);
  assert.equal(missing.data.detail, '没有这个接口');

  const centerApp = createApp(port, { startWorker: false, role: 'center' });
  const centerBridge = await dispatchMockRequest(centerApp, {
    method: 'POST',
    url: '/api/bridge',
    headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
    remoteAddress: '2001:db8::1',
    body: '{}',
  });
  assert.equal(centerBridge.status, 403);

  const centerBrowserRaw = await dispatchMockRequest(centerApp, {
    method: 'POST',
    url: '/api/browser/raw',
    headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
    remoteAddress: '2001:db8::1',
    body: '{}',
  });
  assert.equal(centerBrowserRaw.status, 403);
});

test('UI assets serve immutable hashed bundles with 304 ETag and non-cached index.html', async (t) => {
  const { origin } = await startServer(t);
  const status = await apiJson(origin, '/api/status');
  const rev = status.data.ui_revision;
  assert.ok(rev);

  const indexRes = await fetch(`${origin}/`);
  assert.equal(indexRes.status, 200);
  assert.equal(indexRes.headers.get('cache-control'), 'no-store');
  const html = await indexRes.text();
  assert.ok(html.includes(`/_ui/${rev}/`));

  const casesJsRes = await fetch(`${origin}/_ui/${rev}/js/pages/cases.js`);
  assert.equal(casesJsRes.status, 200);
  assert.match(casesJsRes.headers.get('cache-control') || '', /immutable/);
  const etag = casesJsRes.headers.get('etag');
  assert.ok(etag);
  const casesJs = await casesJsRes.text();
  assert.match(casesJs, /Playwright \.mjs/);
  assert.match(casesJs, /Selenium \.mjs/);

  const notModified = await fetch(`${origin}/_ui/${rev}/js/pages/cases.js`, {
    headers: { 'If-None-Match': etag },
  });
  assert.equal(notModified.status, 304);
});

test('SSE /api/events emits initial state revision and broadcasts updates', async (t) => {
  const { origin } = await startServer(t);
  const controller = new AbortController();
  t.after(() => controller.abort());

  const res = await fetch(`${origin}/api/events`, { signal: controller.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const readChunkUntil = async (matcher, trigger) => {
    if (trigger) await trigger();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise((resolveTimeout) => {
          const timer = setTimeout(() => resolveTimeout({ value: null, done: false }), 250);
          timer.unref();
        }),
      ]);
      if (value) buffer += decoder.decode(value, { stream: true });
      if (matcher(buffer)) return buffer;
      if (done) break;
    }
    throw new Error(`SSE buffer did not match before timeout. Received:\n${buffer}`);
  };

  await readChunkUntil((text) => text.includes('data:'));
  await readChunkUntil(
    (text) => (text.match(/data:/g) || []).length >= 2,
    async () => {
      const created = await apiJson(origin, '/api/projects', {
        method: 'POST',
        body: { name: 'SSE触发项目', url: 'http://127.0.0.1:8790' },
      });
      assert.equal(created.status, 200);
    },
  );
  controller.abort();
});

test('projects, dashboard, summary, script export (.mjs) and sub-routers enforce contracts', async (t) => {
  const { origin, workspace } = await startServer(t);

  const created = await apiJson(origin, '/api/projects', {
    method: 'POST',
    body: { name: 'API全链路项目', url: 'http://127.0.0.1:8790' },
  });
  assert.equal(created.status, 200);
  const pid = created.data.id;

  const uiCase = builder.ui_case('TC-UI-001', '打开首页', {
    start_url: 'http://127.0.0.1:8790/',
    actions: [{ action: 'goto', url: 'http://127.0.0.1:8790/' }],
    assertions: [{ assertion: 'contains', locators: [{ by: 'css', value: 'body' }], expected: 'Ticket' }],
  });
  const apiCase = builder.api_case('TC-API-001', '健康检查', 'GET', '/api/health', { status: 200 });
  paths.withWorkspace(workspace, () => {
    projects.saveCases(pid, [uiCase, apiCase]);
  });

  for (const engine of ['playwright', 'selenium']) {
    const scriptRes = await fetch(`${origin}/api/projects/${pid}/cases/${uiCase.id}/script?engine=${engine}`);
    assert.equal(scriptRes.status, 200);
    assert.match(scriptRes.headers.get('content-type') || '', /text\/javascript/);
    assert.match(scriptRes.headers.get('content-disposition') || '', new RegExp(`tc-ui-001_${engine}\\.mjs`));
    const body = await scriptRes.text();
    assert.ok(body.includes(engine === 'playwright' ? 'playwright-core' : 'WebDriverClient'));
  }

  assert.equal((await apiJson(origin, '/api/dashboard')).status, 200);
  assert.equal((await apiJson(origin, '/api/summary')).status, 200);
  assert.equal((await apiJson(origin, '/api/cases')).status, 200);
  assert.equal((await apiJson(origin, `/api/projects/${pid}/postman`)).status, 200);
  assert.equal((await apiJson(origin, `/api/case-plans/${pid}`)).status, 200);
  assert.equal((await apiJson(origin, `/api/projects/${pid}/folders`)).status, 200);
  assert.equal((await apiJson(origin, '/api/load-tests/options')).status, 200);
  assert.equal((await apiJson(origin, '/api/load-tests')).status, 200);
  assert.equal((await apiJson(origin, '/api/diagnostics/logs')).status, 200);
  assert.equal((await apiJson(origin, '/api/data/status')).status, 200);
  assert.equal((await apiJson(origin, '/api/sync')).status, 200);
  assert.equal((await apiJson(origin, '/api/sync/conflicts')).status, 200);
  assert.equal((await apiJson(origin, '/api/host/deliveries')).status, 200);

  // Test multipart maxFiles=1, maxFields=0 on /api/project-materials/{id}/knowledge/raw
  const goodForm = new FormData();
  goodForm.append('file', new Blob(['# 资料\n内容'], { type: 'text/markdown' }), 'guide.md');
  const uploadOk = await fetch(`${origin}/api/project-materials/${pid}/knowledge/raw`, {
    method: 'POST',
    body: goodForm,
  });
  assert.equal(uploadOk.status, 200);

  const extraFieldForm = new FormData();
  extraFieldForm.append('extra', 'forbidden');
  extraFieldForm.append('file', new Blob(['# 资料'], { type: 'text/markdown' }), 'other.md');
  const uploadBad = await fetch(`${origin}/api/project-materials/${pid}/knowledge/raw`, {
    method: 'POST',
    body: extraFieldForm,
  });
  assert.equal(uploadBad.status, 400);

  const materials = await apiJson(origin, `/api/project-materials/${pid}`);
  assert.equal(materials.status, 200);
  assert.ok(JSON.stringify(materials.data).includes('guide.md'));

  // Test /api/tasks create/list/delete and /api/diagnostics POST
  const taskCreate = await apiJson(origin, '/api/tasks', {
    method: 'POST',
    body: { title: 'API任务', project_id: pid, case_ids: [uiCase.id], rule: { kind: 'daily', time: '09:00' } },
  });
  assert.equal(taskCreate.status, 200);
  const tid = taskCreate.data.id;
  assert.equal((await apiJson(origin, `/api/tasks/${tid}`, { method: 'DELETE' })).status, 200);

  const diagCreate = await apiJson(origin, '/api/diagnostics', {
    method: 'POST',
    body: { kind: 'doctor', launch: false },
  });
  assert.equal(diagCreate.status, 200);
  const diagStatus = await apiJson(origin, `/api/diagnostics/${diagCreate.data.id}`);
  assert.equal(diagStatus.status, 200);
});

test('error-pack and sync conflict export-both return downloadable ZIP FileResponses', async (t) => {
  const { origin, workspace } = await startServer(t);

  const biz = createServer((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((done) => biz.listen(0, '127.0.0.1', done));
  const bizOrigin = `http://127.0.0.1:${biz.address().port}`;
  t.after(async () => {
    await new Promise((done) => {
      biz.close(() => done());
      biz.closeIdleConnections?.();
    });
  });

  const created = await apiJson(origin, '/api/projects', {
    method: 'POST',
    body: { name: '错误包回归项目', url: bizOrigin },
  });
  assert.equal(created.status, 200);
  const pid = created.data.id;

  const failCase = builder.api_case('TC-ERR-001', '断言失败生成错误包', 'GET', '/fail', { status: 200 });
  const run = await paths.withWorkspace(workspace, async () => {
    projects.saveCases(pid, [failCase]);
    const queued = await runner.create(pid, [failCase.id]);
    return await runner.execute(queued.id);
  });
  assert.equal(run.status, 'Fail');

  const errorPackRes = await fetch(`${origin}/api/runs/${run.id}/error-pack`);
  assert.equal(errorPackRes.status, 200);
  assert.match(errorPackRes.headers.get('content-type') || '', /application\/zip/);
  assert.match(errorPackRes.headers.get('content-disposition') || '', /\.zip/);
  const errorPackBytes = Buffer.from(await errorPackRes.arrayBuffer());
  assert.equal(errorPackBytes.subarray(0, 4).toString('binary'), 'PK\x03\x04');

  const conflictDir = join(workspace, '.local', 'sync-conflicts');
  mkdirSync(conflictDir, { recursive: true });
  writeFileSync(
    join(conflictDir, 'conflict-1.json'),
    JSON.stringify({
      id: 'conflict-1',
      project_id: pid,
      case_conflicts: [],
      env_conflicts: [],
      auth_conflicts: [],
      account_conflicts: [],
    }),
  );

  const bothRes = await fetch(`${origin}/api/sync/conflicts/conflict-1/export-both`);
  assert.equal(bothRes.status, 200);
  assert.match(bothRes.headers.get('content-type') || '', /application\/zip/);
  assert.match(bothRes.headers.get('content-disposition') || '', /conflict-1-both\.zip/);
  const bothBytes = Buffer.from(await bothRes.arrayBuffer());
  assert.equal(bothBytes.subarray(0, 4).toString('binary'), 'PK\x03\x04');
});

test('demoSite imports ticket-desk/server.mjs and serves /api/health', async (t) => {
  const srv = await demoSite(0);
  assert.ok(srv, 'Expected demoSite(0) to start an ephemeral ticket-desk server');
  t.after(async () => {
    await new Promise((done) => {
      srv.close(() => done());
      srv.closeIdleConnections?.();
    });
  });
  const res = await fetch(`http://127.0.0.1:${srv.serverPort}/api/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok', service: 'ticket-desk' });
});

test('diagnostics/logs filters by run_id and sync scan/export/download routes work end-to-end', async (t) => {
  const { origin, workspace } = await startServer(t);

  paths.withWorkspace(workspace, () => {
    runtimeLog.info('runner', 'run.alpha', { run_id: 'RUN-ALPHA', ensureLocal: true });
    runtimeLog.info('runner', 'run.beta', { run_id: 'RUN-BETA', ensureLocal: true });
  });

  const filteredLogs = await apiJson(origin, '/api/diagnostics/logs?run_id=RUN-ALPHA');
  assert.equal(filteredLogs.status, 200);
  const events = filteredLogs.data.entries || filteredLogs.data.items || filteredLogs.data;
  assert.ok(Array.isArray(events));
  assert.ok(events.length >= 1);
  assert.ok(events.every((entry) => entry.run_id === 'RUN-ALPHA'));

  const scanRes = await apiJson(origin, '/api/sync/scan', { method: 'POST', body: {} });
  assert.equal(scanRes.status, 200);
  assert.equal(scanRes.data.scanned, 0);

  const created = await apiJson(origin, '/api/projects', {
    method: 'POST',
    body: { name: '同步导出项目', url: 'http://127.0.0.1:8790' },
  });
  assert.equal(created.status, 200);

  const exportRes = await apiJson(origin, '/api/sync/export', {
    method: 'POST',
    body: { project_id: created.data.id },
  });
  assert.equal(exportRes.status, 200);
  assert.ok(exportRes.data.export_id);
  assert.ok(exportRes.data.download_url);

  const dlRes = await fetch(`${origin}${exportRes.data.download_url}`);
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get('content-type') || '', /application\/zip/);
  const zipBytes = Buffer.from(await dlRes.arrayBuffer());
  assert.equal(zipBytes.subarray(0, 4).toString('binary'), 'PK\x03\x04');
});

test('dashboard shuts down cleanly when AUTOSKILL_HOST_PIPE=1 stdin pipe closes', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'autoskill-pipe-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  // Pick a free ephemeral port cleanly before spawning dashboard.
  const probe = createServer();
  await new Promise((done) => probe.listen(0, '127.0.0.1', done));
  const port = probe.address().port;
  await new Promise((done) => probe.close(done));

  const child = spawn(process.execPath, [MAIN_MJS, 'dashboard', '--port', String(port)], {
    cwd: ROOT,
    env: {
      ...process.env,
      AUTOSKILL_WORKSPACE: workspace,
      AUTOSKILL_HOST_PIPE: '1',
      AUTOSKILL_BRIDGE_SERVER: 'off',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  });

  await new Promise((resolveReady, rejectReady) => {
    let stdout = '';
    const timer = setTimeout(() => rejectReady(new Error(`Dashboard did not print banner: ${stderr}`)), 10_000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.includes(`:${port}`)) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Dashboard exited early (${code}): ${stderr}`));
    });
  });

  const exited = new Promise((done) => child.once('exit', (code, signal) => done({ code, signal })));
  child.stdin.end();
  const outcome = await Promise.race([
    exited,
    new Promise((_resolve, rejectTimeout) => {
      setTimeout(() => rejectTimeout(new Error('Dashboard did not exit after stdin pipe closed')), 8000);
    }),
  ]);
  assert.equal(outcome.code, 0, stderr);
});

test('/api/browser/raw rejects non-open command on unstarted session instead of launching about:blank', async (t) => {
  const { origin } = await startServer(t);
  const res = await fetch(`${origin}/api/browser/raw`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Autoskill-Host': 'dsh',
    },
    body: JSON.stringify({ session: 'never-started-session', args: ['snapshot', '-c'] }),
  });
  assert.equal(res.status, 400);
  const payload = await res.json();
  assert.equal(payload.ok, false);
  assert.match(payload.error, /没有运行中的浏览器/);
  assert.match(payload.error, /about:blank/);
});

test('/api/browser/raw supports draft show/clear and /api/cases/submit guides batch vs single from_browser_draft', async (t) => {
  const { origin, workspace } = await startServer(t);
  const pid = paths.withWorkspace(workspace, () => projects.create('DraftApi', 'http://127.0.0.1:9991', '', 'draft-api', workspace).id);
  const session = 'sess-api-draft';

  paths.withWorkspace(workspace, () => {
    browserDraft.updateSnapshot(session, {
      url: 'http://127.0.0.1:9991/#/chat',
      projectId: pid,
      refs: {
        e1: { role: 'textbox', name: '消息' },
        e2: { role: 'button', name: '发送' },
      },
      root: workspace,
    });
    browserDraft.recordRawStep(session, ['fill', '@e1', '你好'], { projectId: pid, root: workspace });
    browserDraft.recordRawStep(session, ['click', '@e2'], { projectId: pid, root: workspace });
  });

  const showRes = await fetch(`${origin}/api/browser/raw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Autoskill-Host': 'dsh' },
    body: JSON.stringify({ session, args: ['draft', 'show'] }),
  });
  assert.equal(showRes.status, 200);
  const shown = await showRes.json();
  assert.equal(shown.data.step_count, 2);

  // Batch with multiple cases missing actions under from_browser_draft returns clear actionable guidance
  const batchErrRes = await fetch(`${origin}/api/cases/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Autoskill-Host': 'dsh' },
    body: JSON.stringify({
      project_id: pid,
      browser_session: session,
      from_browser_draft: true,
      wait_seconds: 0,
      cases: [
        { title: 'A', no_login: true, assertions: [{ assertion: 'visible', target: 'css=.a' }] },
        { title: 'B', no_login: true, assertions: [{ assertion: 'visible', target: 'css=.b' }] },
      ],
    }),
  });
  assert.equal(batchErrRes.status, 400);
  const batchErr = await batchErrRes.json();
  assert.match(batchErr.error, /只能把当前浏览器会话录到的操作放进 1 条用例/);

  // Single case with from_browser_draft injects cached @ref actions cleanly without wait
  const singleRes = await fetch(`${origin}/api/cases/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Autoskill-Host': 'dsh' },
    body: JSON.stringify({
      project_id: pid,
      browser_session: session,
      from_browser_draft: true,
      wait_seconds: null,
      case: {
        title: '发送对话',
        no_login: true,
        assertions: [{ assertion: 'contains', target: 'css=.chat', expected: '你好' }],
      },
    }),
  });
  assert.equal(singleRes.status, 200);
  const singleOut = await singleRes.json();
  assert.ok(singleOut.candidate_id);

  // Explicit draft clear empties actions while preserving start_url and refs
  const clearRes = await fetch(`${origin}/api/browser/raw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Autoskill-Host': 'dsh' },
    body: JSON.stringify({ session, args: ['draft', 'clear'] }),
  });
  assert.equal(clearRes.status, 200);
  const afterClear = paths.withWorkspace(workspace, () => browserDraft.readDraft(session, { root: workspace }));
  assert.equal(afterClear.actions.length, 0);
  assert.equal(afterClear.start_url, 'http://127.0.0.1:9991/#/chat');
  assert.equal(Boolean(afterClear.refs.e1), true);
});

test('cross-session CLI plan write + DSH /api/cases/submit top-level as_login & plan binding reach 100% COMPLETE', {
  skip: !(browserConfig.chrome() || browserConfig.chrome({ bundled: true })),
}, async (t) => {
  const { origin, workspace } = await startServer(t);
  const site = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url === '/child') {
      res.end(`<html><body>
        <input aria-label="消息" id="q" />
        <button onclick="const v=document.getElementById('q').value; document.getElementById('out').textContent=v ? ('回复:'+v) : '请输入消息'">发送</button>
        <div id="out"></div>
      </body></html>`);
      return;
    }
    res.end(`<html><body>
      <div id="login-box">
        <input aria-label="账号" id="u" />
        <input aria-label="密码" type="password" id="p" />
        <button onclick="document.getElementById('status').textContent='欢迎 mock_user'; location.hash='#/agent'">登录</button>
      </div>
      <div id="status"></div>
      <iframe src="/child" style="width:500px;height:300px"></iframe>
    </body></html>`);
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  t.after(() => site.close());
  const siteUrl = `http://127.0.0.1:${site.address().port}`;

  const pid = paths.withWorkspace(workspace, () => projects.create('示例平台联调', siteUrl, '', 'mock-platform-e2e', workspace).id);
  const dshSession = 'dsh-live-e2e';

  // 1. Login draft + top-level as_login:true on /api/cases/submit (without nesting inside case)
  paths.withWorkspace(workspace, () => {
    browserDraft.recordRawStep(dshSession, ['open', siteUrl], { projectId: pid, root: workspace });
    browserDraft.updateSnapshot(dshSession, {
      url: siteUrl,
      projectId: pid,
      refs: {
        e1: { role: 'textbox', name: '账号' },
        e2: { role: 'textbox', name: '密码' },
        e3: { role: 'button', name: '登录' },
      },
      root: workspace,
    });
    browserDraft.recordRawStep(dshSession, ['fill', '@e1', 'mock_user'], { projectId: pid, root: workspace });
    browserDraft.recordRawStep(dshSession, ['fill', '@e2', 'MockPass!001'], { isSecret: true, projectId: pid, root: workspace });
    browserDraft.recordRawStep(dshSession, ['click', '@e3'], { projectId: pid, root: workspace });
  });

  const loginRes = await fetch(`${origin}/api/cases/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Autoskill-Host': 'dsh' },
    body: JSON.stringify({
      project_id: pid,
      browser_session: dshSession,
      from_browser_draft: true,
      as_login: true,
      wait_seconds: 30,
      case: {
        title: '登录智能体平台',
        assertions: [{ assertion: 'contains', target: 'css=#status', expected: '欢迎 mock_user' }],
      },
    }),
  });
  assert.equal(loginRes.status, 200);
  const loginOut = await loginRes.json();
  assert.equal(loginOut.published_ids.length, 1);
  assert.equal(paths.withWorkspace(workspace, () => projects.auth(pid, workspace).ui_case), loginOut.published_ids[0]);

  // 2. Exploratory click left in dshSession before CLI plan write (under a different --session!)
  paths.withWorkspace(workspace, () => {
    browserDraft.updateSnapshot(dshSession, {
      url: `${siteUrl}/#/agent`,
      projectId: pid,
      refs: {
        e10: { role: 'textbox', name: '消息' },
        e11: { role: 'button', name: '发送' },
      },
      root: workspace,
    });
    browserDraft.recordRawStep(dshSession, ['click', '@e11'], { projectId: pid, root: workspace });
  });

  const planJson = join(workspace, 'plan-e2e.json');
  writeFileSync(planJson, JSON.stringify({
    features: [{
      id: 'F01',
      module: '对话',
      name: '小智伴消息发送',
      kind: 'action',
      controls: ['消息', '发送'],
      scenarios: [
        { id: 'F01-S1', type: 'normal', name: '发送正常问题' },
        { id: 'F01-S2', type: 'invalid', name: '空消息点击发送提示' },
      ],
    }],
    out_of_scope: [{ target: '智听', reason: '用户指定不测试智听' }],
    cases: [
      { id: 'C001', scenario: 'F01-S1', title: '发送正常问题', steps: ['输入你好并发送'], expected: ['显示回复:你好'] },
      { id: 'C002', scenario: 'F01-S2', title: '空消息点击发送提示', steps: ['直接点击发送'], expected: ['显示请输入消息'] },
    ],
  }), 'utf8');

  const runCli = (cliArgs) => new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [MAIN_MJS, ...cliArgs], {
      env: { ...process.env, AUTOSKILL_WORKSPACE: workspace, AUTOSKILL_BRIDGE: 'off' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolvePromise({ code, out, err }));
  });

  const planWrite = await runCli(['--session', 'cli-plan-only', 'plan', 'write', pid, '--file', planJson]);
  assert.equal(planWrite.code, 0, planWrite.out + planWrite.err);
  // Exploratory draft action must have been cleared by plan write
  assert.equal(paths.withWorkspace(workspace, () => browserDraft.readDraft(dshSession, { root: workspace }).actions.length), 0);

  // 3. Submit C001 via DSH /api/cases/submit (no X-Autoskill-Session header!) targeting child iframe elements
  paths.withWorkspace(workspace, () => {
    browserDraft.recordRawStep(dshSession, ['fill', '@e10', '你好'], { projectId: pid, root: workspace });
    browserDraft.recordRawStep(dshSession, ['click', '@e11'], { projectId: pid, root: workspace });
  });
  const c1Res = await fetch(`${origin}/api/cases/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Autoskill-Host': 'dsh' },
    body: JSON.stringify({
      project_id: pid,
      browser_session: dshSession,
      from_browser_draft: true,
      plan: 'C001',
      wait_seconds: 30,
      case: {
        title: '发送正常问题',
        assertions: [{ assertion: 'contains', target: 'body', expected: '回复:你好' }],
      },
    }),
  });
  assert.equal(c1Res.status, 200);
  const c1Out = await c1Res.json();
  assert.equal(c1Out.published_ids.length, 1);
  assert.equal(c1Out.plan_progress?.unexecuted, 1);
  assert.deepEqual(c1Out.plan_progress?.remaining_case_ids, ['C002']);

  // 4. Submit C002 using flat payload format
  paths.withWorkspace(workspace, () => {
    browserDraft.recordRawStep(dshSession, ['click', '@e11'], { projectId: pid, root: workspace });
  });
  const c2Res = await fetch(`${origin}/api/cases/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Autoskill-Host': 'dsh' },
    body: JSON.stringify({
      project_id: pid,
      browser_session: dshSession,
      from_browser_draft: true,
      plan: 'C002',
      wait_seconds: 30,
      title: '空消息点击发送提示',
      assertions: [{ assertion: 'contains', target: 'body', expected: '请输入消息' }],
    }),
  });
  assert.equal(c2Res.status, 200);
  const c2Out = await c2Res.json();
  assert.equal(c2Out.published_ids.length, 1);
  assert.equal(c2Out.plan_progress?.unexecuted, 0);
  assert.equal(c2Out.plan_progress?.can_claim_done, true);

  // 5. Cross-session `plan show <pid> --strict` without --session must return exit 0 COMPLETE
  const planShow = await runCli(['plan', 'show', pid, '--strict']);
  assert.equal(planShow.code, 0, planShow.out + planShow.err);
  const shownJson = JSON.parse(planShow.out);
  assert.equal(shownJson.execution_gate, 'COMPLETE');
  assert.equal(shownJson.can_claim_done, true);
});

test('GET /api/cases?include_candidates=1 surfaces unpublished candidates with detail and direct rerun API', async (t) => {
  const targetSite = createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((done) => targetSite.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => { targetSite.close(done); targetSite.closeIdleConnections?.(); }));
  const targetUrl = `http://127.0.0.1:${targetSite.address().port}`;

  const { origin, workspace } = await startServer(t);
  const pid = paths.withWorkspace(workspace, () => {
    const p = projects.createProject('候选可见项目', targetUrl, '核心', 'cand-vis', workspace);
    return p.id;
  });

  const candCase = builder.api_case('TC-API-001', '健康探活候选', 'GET', '/api/health', { status: 200, json_equals: { '/ok': true } }, {
    module: '监控',
  });
  const staged = paths.withWorkspace(workspace, () => (
    candidatePublication.stage(pid, [candCase], {}, { source: 'case-submit-1' }, { root: workspace })
  ));

  // Default GET /api/cases keeps existing shape without candidates field
  const baseCases = await apiJson(origin, `/api/cases?projects=${pid}`);
  assert.equal(baseCases.status, 200);
  assert.equal(baseCases.data.total, 0);
  assert.equal(baseCases.data.candidates, undefined);

  // include_candidates=1 returns unpublished candidate while published total stays 0
  const withCandidates = await apiJson(origin, `/api/cases?projects=${pid}&include_candidates=1`);
  assert.equal(withCandidates.status, 200);
  assert.equal(withCandidates.data.total, 0);
  assert.equal(withCandidates.data.candidates.length, 1);
  assert.equal(withCandidates.data.candidates[0].case_id, 'TC-API-001');
  assert.equal(withCandidates.data.candidates[0].is_candidate, true);
  assert.equal(withCandidates.data.candidates[0].candidate_id, staged.id);
  assert.equal(withCandidates.data.candidates[0].candidate_status, 'pending');

  // Detail endpoint returns full case view + candidate metadata
  const detail = await apiJson(origin, `/api/candidates/${staged.id}/cases/TC-API-001`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.is_candidate, true);
  assert.equal(detail.data.title, '健康探活候选');
  assert.equal(detail.data.request.path, '/api/health');

  // Direct rerun endpoint queues candidate replay and auto-publishes upon pass
  const rerunRes = await fetch(`${origin}/api/candidates/${staged.id}/rerun`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ case_ids: ['TC-API-001'] }),
  });
  assert.equal(rerunRes.status, 200);
  const rerunOut = await rerunRes.json();
  assert.ok(rerunOut.run_id);

  // Wait briefly for queue worker to execute GET /api/health and publish TC-API-001
  let publishedNow = [];
  for (let i = 0; i < 60; i += 1) {
    const afterCases = await apiJson(origin, `/api/cases?projects=${pid}&include_candidates=1`);
    publishedNow = afterCases.data.items ?? [];
    if (publishedNow.length > 0 && (afterCases.data.candidates ?? []).length === 0) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(publishedNow.length, 1, 'passed candidate rerun must publish into formal cases');
  assert.equal(publishedNow[0].case_id, 'TC-API-001');
  const finalCheck = await apiJson(origin, `/api/cases?projects=${pid}&include_candidates=1`);
  assert.equal(finalCheck.data.candidates.length, 0);
});

test('HTTP POST /api/data/clear validates inputs, clears cases/projects/credentials/caches and preserves settings', async (t) => {
  const { origin, workspace } = await startServer(t, { role: 'center' });
  const pid = 'api-clear-proj';
  projects.createProject('API 清空验证', 'https://clear-api.example.test', 'web', pid, workspace);
  const c = builder.ui_case('TC-API-CLR-1', '待清理 UI 用例', {
    start_url: 'https://clear-api.example.test',
    actions: [{ action: 'goto', url: 'https://clear-api.example.test' }],
    assertions: [{ assertion: 'url_contains', expected: 'clear-api.example.test' }],
  });
  projects.saveCases(pid, [c], { root: workspace });
  secrets.setSecret('MOCK_CLEAR_TOKEN', 'mock-val-1', workspace);

  const badKey = await fetch(`${origin}/api/data/clear`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ unknown: true }),
  });
  assert.equal(badKey.status, 400);

  const conflict = await fetch(`${origin}/api/data/clear`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ include_projects: true, expected_data_id: 'stale-id' }),
  });
  assert.equal(conflict.status, 409);

  const statusRes = await apiJson(origin, '/api/data/status');
  const clearedRes = await fetch(`${origin}/api/data/clear`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      include_projects: true,
      include_credentials: true,
      expected_data_id: statusRes.data.data_id,
    }),
  });
  assert.equal(clearedRes.status, 200);
  const body = await clearedRes.json();
  assert.equal(body.status, 'cleared');
  assert.equal(body.cleared.cases, 1);
  assert.equal(body.cleared.projects, 1);
  assert.equal(body.cleared.credentials_deleted, true);

  const afterCases = await apiJson(origin, '/api/cases');
  assert.equal(afterCases.data.total, 0);
  const afterProjects = await apiJson(origin, '/api/projects');
  assert.equal(afterProjects.data.length, 0);
  assert.deepEqual(secrets.names(workspace), []);
});

