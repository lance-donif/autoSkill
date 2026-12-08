// Real E2E regression tests for Wave 4 user-triggerable bugs (BUG-35 through BUG-52).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as casePlans from '../skills/autoskill/app/autoskill/case-plans.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import * as loadTesting from '../skills/autoskill/app/autoskill/load-testing.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as plan from '../skills/autoskill/app/autoskill/plan.mjs';
import * as planExecution from '../skills/autoskill/app/autoskill/plan-execution.mjs';
import { withSession } from '../skills/autoskill/app/autoskill/task-context.mjs';
import * as platformAccounts from '../skills/autoskill/app/autoskill/platform-accounts.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as runner from '../skills/autoskill/app/autoskill/runner.mjs';
import * as sessions from '../skills/autoskill/app/autoskill/sessions.mjs';
import * as share from '../skills/autoskill/app/autoskill/share.mjs';
import * as syncImport from '../skills/autoskill/app/autoskill/sync-import.mjs';
import * as taskBugs from '../skills/autoskill/app/autoskill/task-bugs.mjs';
import * as taskReportData from '../skills/autoskill/app/autoskill/task-report-data.mjs';
import * as taskReports from '../skills/autoskill/app/autoskill/task-reports.mjs';
import { openZip } from '../skills/autoskill/app/autoskill/zip.mjs';

const REPO_ROOT = resolve('.');
const MAIN_MJS = join(REPO_ROOT, 'skills/autoskill/app/autoskill/main.mjs');
const CHROMIUM_BIN = process.env.AUTOSKILL_CHROMIUM || '';

async function startHttpServer(handler) {
  const server = http.createServer(handler);
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const { port } = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((res) => server.close(res)),
  };
}

async function getFreePort() {
  const srv = http.createServer();
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const { port } = srv.address();
  await new Promise((res) => srv.close(res));
  return port;
}

async function startDashboard(workspaceDir, extraEnv = {}) {
  const port = await getFreePort();
  const child = spawn(process.execPath, [MAIN_MJS, 'dashboard', '--port', String(port)], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      AUTOSKILL_WORKSPACE: workspaceDir,
      AUTOSKILL_NO_OPEN: '1',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/status`);
      if (res.ok) {
        return {
          child,
          baseUrl,
          stop: () => { try { child.kill('SIGTERM'); } catch { /* ignore */ } },
        };
      }
    } catch {
      // Wait for dashboard boot.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  child.kill('SIGKILL');
  throw new Error(`Dashboard failed to start on ${baseUrl}: ${stderr}`);
}

async function withWorkspace(fn) {
  const ws = mkdtempSync(join(tmpdir(), 'as-wave4-'));
  const prev = process.env.AUTOSKILL_WORKSPACE;
  process.env.AUTOSKILL_WORKSPACE = ws;
  paths.resetWorkspace?.();
  try {
    return await fn(ws);
  } finally {
    if (prev === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_WORKSPACE');
    else process.env.AUTOSKILL_WORKSPACE = prev;
    paths.resetWorkspace?.();
    rmSync(ws, { recursive: true, force: true });
  }
}

async function runProject(projectId, { caseIds = null, environmentId = null, headed = false } = {}) {
  const created = await runner.create(projectId, caseIds, 'playwright', { environmentId, headed });
  await runner.execute(created.id);
  const row = database.one('SELECT * FROM runs WHERE id = ?', [created.id]);
  return { run_id: created.id, status: row.status, row };
}

function makeUiLoginCase() {
  return builder.ui_case('TC-UI-LOGIN', '登录系统', {
    start_url: '/login',
    landed_url: '/home',
    actions: [
      { action: 'fill', selector: '#u', value: 'alice' },
      { action: 'fill', selector: '#p', value: 'mock-pw-1' },
      { action: 'click', selector: '#submit' },
      { action: 'wait_visible', selector: '#welcome' },
    ],
    assertions: [{ assertion: 'url_contains', expected: '/home' }, { assertion: 'visible', selector: '#welcome' }],
  });
}

test('BUG-35: uiLogin probes landed_url instead of /login so saved UI sessions are reused without re-submitting', async () => {
  let loginSubmits = 0;
  const site = await startHttpServer((req, res) => {
    const cookie = req.headers.cookie || '';
    const authed = cookie.includes('sid=ok-user');
    if (req.url === '/login') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <form method="POST" action="/do-login">
          <input id="u" name="u" /><input id="p" name="p" type="password" />
          <button id="submit" type="submit">Login</button>
        </form>
      </body></html>`);
      return;
    }
    if (req.url === '/do-login' && req.method === 'POST') {
      loginSubmits += 1;
      res.writeHead(302, { 'set-cookie': 'sid=ok-user; Path=/', location: '/home' });
      res.end();
      return;
    }
    if (req.url === '/home') {
      if (!authed) {
        res.writeHead(302, { location: '/login' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><div id="welcome">Welcome Home</div></body></html>');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    await withWorkspace(async () => {
      projects.createProject('Wave4 Login Reuse', site.baseUrl, 'web', 'w4-reuse');
      projects.setConfig('w4-reuse', {
        base_url: site.baseUrl,
        variables: { username: 'alice', password: 'mock-pw-1' },
      });
      const loginCase = makeUiLoginCase();
      projects.saveCases('w4-reuse', [loginCase]);
      projects.setAuth('w4-reuse', { ui_case: 'TC-UI-LOGIN', ui_required: true });

      const r1 = await runProject('w4-reuse', { caseIds: ['TC-UI-LOGIN'], headed: false });
      assert.equal(r1.status, 'Pass');
      assert.equal(loginSubmits, 1);

      const r2 = await runProject('w4-reuse', { caseIds: ['TC-UI-LOGIN'], headed: false });
      assert.equal(r2.status, 'Pass');
      assert.equal(loginSubmits, 1, 'second run must reuse saved UI session via landed_url probe');
      const r2Rows = database.rows('SELECT detail FROM results WHERE run_id = ?', [r2.run_id]);
      const r2Detail = JSON.parse(r2Rows[0].detail);
      assert.equal(r2Detail.reused, true);
    });
  } finally {
    await site.close();
  }
});

test('BUG-36: multi-environment projects without platform accounts isolate saved sessions per environment_id', async () => {
  const seenDev = [];
  const seenStaging = [];
  const devSrv = await startHttpServer((req, res) => {
    if (req.url === '/auth') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ token: 'MOCK-DEV-TOKEN' }));
      return;
    }
    seenDev.push(req.headers.authorization || '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ env: 'dev', auth: req.headers.authorization || '' }));
  });
  const stagingSrv = await startHttpServer((req, res) => {
    if (req.url === '/auth') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ token: 'MOCK-STAGING-TOKEN' }));
      return;
    }
    seenStaging.push(req.headers.authorization || '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ env: 'staging', auth: req.headers.authorization || '' }));
  });

  try {
    await withWorkspace(async () => {
      projects.createProject('MultiEnv Iso', devSrv.baseUrl, 'web', 'w4-multienv');
      projects.updateProject('w4-multienv', {
        environments: [
          { id: 'env-dev', name: 'Dev', base_url: devSrv.baseUrl, login_required: false },
          { id: 'env-staging', name: 'Staging', base_url: stagingSrv.baseUrl, login_required: false },
        ],
        active_environment_id: 'env-dev',
      });
      const loginApi = builder.api_case('TC-API-AUTH', 'API登录', 'POST', '/auth', { status: 200 }, {
        extract: { token: '/token' },
      });
      const checkApi = builder.api_case('TC-API-WHO', '检查环境Token', 'GET', '/who', { status: 200 }, {
        headers: { Authorization: 'Bearer {{token}}' },
      });
      checkApi.extensions.depends_on = ['TC-API-AUTH'];
      projects.saveCases('w4-multienv', [loginApi, checkApi]);
      projects.setAuth('w4-multienv', { api_case: 'TC-API-AUTH', api_required: true });

      const rDev = await runProject('w4-multienv', { caseIds: ['TC-API-WHO'], environmentId: 'env-dev' });
      assert.equal(rDev.status, 'Pass', JSON.stringify(database.rows('SELECT case_id, status, detail FROM results WHERE run_id = ?', [rDev.run_id])));
      assert.equal(seenDev.at(-1), 'Bearer MOCK-DEV-TOKEN');

      // Staging must NOT see dev's saved session and must authenticate fresh for STAGING-TOKEN.
      assert.equal(sessions.summary('w4-multienv', { environment_id: 'env-staging' }).saved, false);
      const rStaging = await runProject('w4-multienv', { caseIds: ['TC-API-WHO'], environmentId: 'env-staging' });
      assert.equal(rStaging.status, 'Pass');
      assert.equal(seenStaging.at(-1), 'Bearer MOCK-STAGING-TOKEN');

      // Dev's saved session must remain intact with DEV-TOKEN.
      const devSession = sessions.load('w4-multienv', { environmentId: 'env-dev' });
      assert.equal(devSession.variables?.token, 'MOCK-DEV-TOKEN');
    });
  } finally {
    await devSrv.close();
    await stagingSrv.close();
  }
});

test('BUG-37: Session.runOne prioritizes auth_override account runtime variables over default account variables', async () => {
  const seenRoles = [];
  const srv = await startHttpServer((req, res) => {
    if (req.url === '/check') {
      const role = req.headers['x-role'] || '';
      seenRoles.push(role);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, role }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  try {
    await withWorkspace(async () => {
      platformAccounts.upsertPlatform('plat-v', { name: 'Shop Plat' });
      platformAccounts.upsertAccount('acc-def', {
        platform_id: 'plat-v',
        label: 'Default User',
        username: 'def-user',
        password: 'mock-pw',
        variables: { role_tag: 'DEFAULT' },
      });
      platformAccounts.upsertAccount('acc-vip', {
        platform_id: 'plat-v',
        label: 'VIP User',
        username: 'vip-user',
        password: 'mock-pw',
        variables: { role_tag: 'VIP' },
      });
      projects.createProject('Override Vars', srv.baseUrl, 'web', 'w4-override');
      projects.updateProject('w4-override', {
        environments: [{
          id: 'env-1',
          name: 'Env 1',
          base_url: srv.baseUrl,
          platform_id: 'plat-v',
          account_ids: ['acc-def', 'acc-vip'],
          default_account_id: 'acc-def',
          login_required: false,
        }],
        active_environment_id: 'env-1',
        active_account_id: 'acc-def',
      });
      const c1 = builder.api_case('TC-OV-1', 'VIP用例1', 'GET', '/check', { status: 200, json_equals: { '/role': 'VIP' } }, {
        headers: { 'X-Role': '{{role_tag}}' },
      });
      c1.extensions.auth_override = { mode: 'account', account_id: 'acc-vip' };
      const c2 = builder.api_case('TC-OV-2', 'VIP用例2', 'GET', '/check', { status: 200, json_equals: { '/role': 'VIP' } }, {
        headers: { 'X-Role': '{{role_tag}}' },
      });
      c2.extensions.auth_override = { mode: 'account', account_id: 'acc-vip' };
      projects.saveCases('w4-override', [c1, c2]);

      const res = await runProject('w4-override', { caseIds: ['TC-OV-1', 'TC-OV-2'] });
      const rows = database.rows('SELECT case_id, status, detail FROM results WHERE run_id = ?', [res.run_id]);
      assert.equal(res.status, 'Pass', JSON.stringify(rows));
      assert.deepEqual(seenRoles, ['VIP', 'VIP']);
    });
  } finally {
    await srv.close();
  }
});

test('BUG-38, BUG-39, BUG-40: GET project password exposure, scoped DELETE session, and non-nested auth-transfer session save', async () => {
  await withWorkspace(async (ws) => {
    const platA = platformAccounts.upsertPlatform('plat-a', { name: 'Plat A' });
    const platB = platformAccounts.upsertPlatform('plat-b', { name: 'Plat B' });
    const accA = platformAccounts.upsertAccount('acc-a', {
      platform_id: 'plat-a',
      label: 'Acc A',
      username: 'userA',
      password: 'mock-password-A',
    });
    const accB = platformAccounts.upsertAccount('acc-b', {
      platform_id: 'plat-b',
      label: 'Acc B',
      username: 'userB',
      password: 'mock-password-B',
    });

    projects.createProject('Session API Proj', 'http://127.0.0.1:19999', 'web', 'w4-sess');
    projects.updateProject('w4-sess', {
      environments: [
        { id: 'env-a', name: 'Env A', base_url: 'http://127.0.0.1:19999', is_default: true, login_required: true, platform_id: 'plat-a', account_ids: ['acc-a'], default_account_id: 'acc-a' },
        { id: 'env-b', name: 'Env B', base_url: 'http://127.0.0.1:19998', login_required: true, platform_id: 'plat-b', account_ids: ['acc-b'], default_account_id: 'acc-b' },
      ],
      active_environment_id: 'env-a',
      active_account_id: 'acc-a',
    });
    // Save sessions for both env-a/acc-a and env-b/acc-b.
    sessions.save('w4-sess', { cookies: [{ name: 'sid', value: 'A' }], origins: [] }, null, {
      platformId: 'plat-a',
      environmentId: 'env-a',
      accountId: 'acc-a',
    });
    sessions.save('w4-sess', { cookies: [{ name: 'sid', value: 'B' }], origins: [] }, null, {
      platformId: 'plat-b',
      environmentId: 'env-b',
      accountId: 'acc-b',
    });

    const dash = await startDashboard(ws);
    try {
      // BUG-40: GET /api/projects/:id must return plaintext password (includePassword: true).
      const projRes = await fetch(`${dash.baseUrl}/api/projects/w4-sess`);
      assert.equal(projRes.status, 200);
      const projJson = await projRes.json();
      assert.equal(projJson.account?.password, 'mock-password-A', JSON.stringify(projJson.account));

      // BUG-39: DELETE /api/projects/:id/session?environment_id=env-b&account_id=acc-b must clear env-b/acc-b using plat-b.
      const delRes = await fetch(`${dash.baseUrl}/api/projects/w4-sess/session?environment_id=env-b&account_id=acc-b`, {
        method: 'DELETE',
      });
      assert.equal(delRes.status, 200);
      const delJson = await delRes.json();
      assert.equal(delJson.cleared, true);
      assert.equal(sessions.summary('w4-sess', { platform_id: 'plat-b', environment_id: 'env-b', account_id: 'acc-b' }).saved, false);
      assert.equal(sessions.summary('w4-sess', { platform_id: 'plat-a', environment_id: 'env-a', account_id: 'acc-a' }).saved, true);

      // BUG-38: Verify server/app.mjs auth-transfer does not double-wrap { ui: clonedState }.
      const appSrc = readFileSync(join(REPO_ROOT, 'skills/autoskill/app/autoskill/server/app.mjs'), 'utf8');
      assert.equal(appSrc.includes('sessions.save(projectId, { ui: clonedState })'), false);
      assert.ok(appSrc.includes('sessions.save(projectId, clonedState, null, scopeOpts)'));
    } finally {
      dash.stop();
    }
  });
});

test('BUG-41: stress load mode spawns each step once and never exceeds max_concurrency', async () => {
  let inflight = 0;
  let peakInflight = 0;
  const srv = await startHttpServer(async (_req, res) => {
    inflight += 1;
    if (inflight > peakInflight) peakInflight = inflight;
    await new Promise((r) => setTimeout(r, 40));
    inflight -= 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  try {
    await withWorkspace(async () => {
      projects.createProject('Stress Cap', srv.baseUrl, 'web', 'w4-stress');
      projects.saveCases('w4-stress', [
        builder.api_case('TC-LOAD-1', '压测接口', 'GET', '/ping', { status: 200 }),
      ]);
      const created = await loadTesting.enqueue('w4-stress', ['TC-LOAD-1'], {
        mode: 'stress',
        initial_concurrency: 1,
        step_concurrency: 2,
        max_concurrency: 3,
        step_duration_seconds: 0.4,
      });
      await runner.execute(created.id);
      const view = await loadTesting.get(created.id);
      const threads = view?.load_report?.threads || [];
      const peakReported = Math.max(0, ...threads.map((row) => row.count ?? row.active ?? 0));
      assert.ok(peakReported >= 1 && peakReported <= 3, `reported peak VUs ${peakReported} must be in [1, 3]`);
      assert.ok(peakInflight >= 1 && peakInflight <= 3, `server observed peak concurrency ${peakInflight} must be in [1, 3]`);
      await new Promise((r) => setTimeout(r, 50));
    });
  } finally {
    await srv.close();
  }
});

test('BUG-42: PATCH /api/tasks/:id switching environment_id updates or clears stale account_id', async () => {
  await withWorkspace(async (ws) => {
    const plat = platformAccounts.upsertPlatform('plat-sched', { name: 'Sched Plat' });
    const accDev = platformAccounts.upsertAccount('acc-dev', { platform_id: 'plat-sched', label: 'Dev', username: 'dev', password: 'mock-pass' });
    const accStage = platformAccounts.upsertAccount('acc-stage', { platform_id: 'plat-sched', label: 'Stage', username: 'stg', password: 'mock-pass' });

    projects.createProject('Sched Proj', 'http://127.0.0.1:19991', 'web', 'w4-sched');
    projects.updateProject('w4-sched', {
      environments: [
        { id: 'env-dev', name: 'Dev', base_url: 'http://127.0.0.1:19991', platform_id: 'plat-sched', account_ids: ['acc-dev'], default_account_id: 'acc-dev', login_required: true },
        { id: 'env-stage', name: 'Stage', base_url: 'http://127.0.0.1:19992', platform_id: 'plat-sched', account_ids: ['acc-stage'], default_account_id: 'acc-stage', login_required: true },
        { id: 'env-pub', name: 'Public', base_url: 'http://127.0.0.1:19993', login_required: false },
      ],
      active_environment_id: 'env-dev',
      active_account_id: 'acc-dev',
    });
    projects.saveCases('w4-sched', [
      builder.api_case('TC-SCH-1', '定时接口', 'GET', '/ok', { status: 200 }),
    ]);

    const dash = await startDashboard(ws);
    try {
      const created = await fetch(`${dash.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Nightly',
          project_id: 'w4-sched',
          case_ids: ['TC-SCH-1'],
          environment_id: 'env-dev',
          account_id: 'acc-dev',
          rule: { kind: 'daily', time: '02:00', timezone: 'Asia/Shanghai' },
        }),
      }).then((r) => r.json());
      assert.equal(created.account_id, 'acc-dev');

      const switched = await fetch(`${dash.baseUrl}/api/tasks/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ environment_id: 'env-stage', expected_revision: created.revision }),
      }).then((r) => r.json());
      assert.equal(switched.environment_id, 'env-stage');
      assert.equal(switched.account_id, 'acc-stage');

      const cleared = await fetch(`${dash.baseUrl}/api/tasks/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ environment_id: 'env-pub', expected_revision: switched.revision }),
      }).then((r) => r.json());
      assert.equal(cleared.environment_id, 'env-pub');
      assert.equal(cleared.account_id, '');
    } finally {
      dash.stop();
    }
  });
});

test('BUG-43, BUG-44, BUG-45, BUG-46, BUG-48: sync export filtering, no platform leak, share import accounts, autoscan default dir, multipart sourceName', async () => {
  await withWorkspace(async (ws) => {
    const platUsed = platformAccounts.upsertPlatform('plat-used', { name: 'Used Plat' });
    const platOther = platformAccounts.upsertPlatform('plat-other', { name: 'Unrelated Plat' });
    const accUsed = platformAccounts.upsertAccount('acc-used', { platform_id: 'plat-used', label: 'Used', username: 'u1', password: 'mock-pass' });
    platformAccounts.upsertAccount('acc-other', { platform_id: 'plat-other', label: 'Other', username: 'u2', password: 'mock-pass' });

    const syncSrv = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    try {
      projects.createProject('Sync Proj', syncSrv.baseUrl, 'web', 'w4-sync');
      projects.updateProject('w4-sync', {
        environments: [{ id: 'env-1', name: 'Env 1', base_url: syncSrv.baseUrl, platform_id: 'plat-used', account_ids: ['acc-used'], default_account_id: 'acc-used' }],
        active_environment_id: 'env-1',
        active_account_id: 'acc-used',
      });
      const c1 = builder.api_case('TC-S-1', 'Case 1', 'GET', '/1', { status: 200, json_equals: { '/ok': true } });
      const c2 = builder.api_case('TC-S-2', 'Case 2', 'GET', '/2', { status: 200, json_equals: { '/ok': true } });
      projects.saveCases('w4-sync', [c1, c2]);
      const passRun = await runProject('w4-sync', { caseIds: ['TC-S-1', 'TC-S-2'] });
      assert.equal(passRun.status, 'Pass');
    } finally {
      await syncSrv.close();
    }

    // BUG-43 + BUG-46: packSync with caseIds=['TC-S-1'] and includeEnvironments=false must export only TC-S-1, strip environments, and leak 0 unrelated platforms/accounts.
    const syncZipPath = join(ws, 'filtered-sync.zip');
    share.packSync(syncZipPath, ['w4-sync'], { caseIds: ['TC-S-1'], includeEnvironments: false, includePlatformAccounts: true });
    const z1 = openZip(syncZipPath);
    try {
      const exportedCases = JSON.parse(z1.read('projects/w4-sync/cases.json').toString('utf8'));
      const exportedCfg = JSON.parse(z1.read('projects/w4-sync/config.json').toString('utf8'));
      const exportedPlats = JSON.parse(z1.read('platform-accounts.json').toString('utf8'));
      assert.deepEqual(exportedCases.map((c) => c.id), ['TC-S-1']);
      assert.equal(exportedCfg.environments, undefined);
      assert.deepEqual(Object.keys(exportedPlats.platforms), []);
      assert.deepEqual(Object.keys(exportedPlats.accounts), []);
    } finally {
      z1.close();
    }

    // BUG-45: packFull + importPack in fresh workspace must restore platform-accounts.json.
    const fullZipPath = join(ws, 'full-share.zip');
    share.packFull(fullZipPath, ['w4-sync']);
    const ws2 = mkdtempSync(join(tmpdir(), 'as-wave4-imp-'));
    try {
      share.importPack(fullZipPath, { root: ws2 });
      const restoredPlats = platformAccounts.listPlatforms(ws2);
      const restoredAccs = platformAccounts.listAccounts({ includePassword: false, root: ws2 });
      assert.ok(restoredPlats.some((p) => p.id === 'plat-used'));
      assert.ok(restoredAccs.some((a) => a.id === 'acc-used'));
    } finally {
      rmSync(ws2, { recursive: true, force: true });
    }

    // BUG-44: autoscan() with no directories arg must scan AUTOSKILL_SYNC_DIR.
    const ws3 = mkdtempSync(join(tmpdir(), 'as-wave4-scan-'));
    const syncFolder = join(ws3, 'dropzone');
    mkdirSync(syncFolder, { recursive: true });
    const dropZip = join(syncFolder, 'team-drop.zip');
    writeFileSync(dropZip, readFileSync(syncZipPath));
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(dropZip, oldTime, oldTime);
    const prevSyncDir = process.env.AUTOSKILL_SYNC_DIR;
    process.env.AUTOSKILL_SYNC_DIR = syncFolder;
    try {
      const scanRes = syncImport.autoscan({ root: ws3 });
      assert.equal(scanRes.scanned, 1);
      assert.equal(scanRes.imported.length, 1);
    } finally {
      if (prevSyncDir === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_SYNC_DIR');
      else process.env.AUTOSKILL_SYNC_DIR = prevSyncDir;
      rmSync(ws3, { recursive: true, force: true });
    }

    // BUG-48: multipart /api/sync/import records original uploaded filename in conflict.source.
    const dash = await startDashboard(ws);
    try {
      // Mutate local TC-S-1 so importing syncZipPath creates a conflict.
      const localCases = projects.cases('w4-sync');
      localCases[0].title = 'Local Modified Title';
      projects.saveCases('w4-sync', localCases);

      const form = new FormData();
      form.append('file', new Blob([readFileSync(syncZipPath)], { type: 'application/zip' }), 'sprint-12-checkout-sync.zip');
      const impRes = await fetch(`${dash.baseUrl}/api/sync/import`, { method: 'POST', body: form });
      assert.equal(impRes.status, 200);
      const conflictsRes = await fetch(`${dash.baseUrl}/api/sync/conflicts`).then((r) => r.json());
      assert.ok(conflictsRes.items.length >= 1);
      assert.equal(conflictsRes.items[0].source, 'sprint-12-checkout-sync.zip');
    } finally {
      dash.stop();
    }
  });
});

test('BUG-47: load run report preserves Fail verdict and product bug when earlier iterations fail and last iteration passes', async () => {
  let reqNum = 0;
  const srv = await startHttpServer((_req, res) => {
    reqNum += 1;
    // Fail first 2 iterations, pass the 3rd iteration.
    const status = reqNum <= 2 ? 500 : 200;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: status === 200, seq: reqNum }));
  });

  try {
    await withWorkspace(async () => {
      projects.createProject('Load Report Fail', srv.baseUrl, 'web', 'w4-loadfail');
      projects.saveCases('w4-loadfail', [
        builder.api_case('TC-LF-1', '压测失败校验', 'GET', '/flaky', { status: 200, json_equals: { '/ok': true } }),
      ]);
      const created = await loadTesting.enqueue('w4-loadfail', ['TC-LF-1'], {
        mode: 'performance',
        concurrency: 1,
        iterations: 3,
      });
      await runner.execute(created.id);
      assert.equal(reqNum, 3, 'all 3 load iterations must execute against real HTTP server');

      const dbRun = database.one('SELECT * FROM runs WHERE id = ?', [created.id]);
      const snapshot = taskReportData.runSnapshot(dbRun);
      const summary = taskReportData.taskSummary(snapshot);
      const bugs = taskBugs.issues(snapshot);
      const receipt = await taskReports.forRun(created.id);
      assert.ok(receipt && (receipt.excel || receipt.report_id || receipt.id));
      assert.equal(summary.failed, 1, JSON.stringify({ runStatus: dbRun.status, summary, bugs, reqNum }));
      assert.equal(summary.passed, 0);
      assert.equal(bugs.length, 1);
      assert.equal(bugs[0].resolved, false);
      assert.equal(bugs[0].is_product_bug, true);
    });
  } finally {
    await srv.close();
  }
});

test('BUG-49, BUG-50, BUG-51, BUG-52: Dashboard UI real Chromium E2E (dialog prompt_text, default case-plan session, history drawer, subfolder auto-expand)', async () => {
  await withWorkspace(async (ws) => {
    projects.createProject('Shop UI', 'http://127.0.0.1:19970', 'web', 'shop');
    const uiCase = builder.ui_case('TC-UI-1', '弹窗编辑用例', {
      start_url: '/page',
      actions: [{ action: 'click', selector: '#btn' }],
      assertions: [{ assertion: 'visible', selector: '#ok' }],
    });
    projects.saveCases('shop', [uiCase]);

    // Seed default session and newer named session 'sprint-2' with 2 history versions.
    const defRow = {
      id: 'CP-DEF-1',
      module: '默认模块',
      title: '默认用例表条目标题',
      type: '功能测试',
      priority: 'P1',
      preconditions: '无',
      steps: '1. 打开首页',
      expected: '显示首页',
    };
    const defRev = casePlans.get('shop', '').revision;
    casePlans.save('shop', defRow, { session: '', expectedRevision: defRev });
    const defFolder = casePlans._folder('shop', '');
    plan.useFolder(defFolder, () => withSession(null, () => {
      planExecution.initialize('shop', { name: 'Shop UI' }, [defRow], join(defFolder, 'delivery-default.xlsx'));
    }));

    const s2Row = {
      id: 'CP-S2-1',
      module: '迭代二',
      title: 'Sprint2 初始标题',
      type: '功能测试',
      priority: 'P1',
      preconditions: '无',
      steps: '1. 执行 Sprint2',
      expected: '通过',
    };
    const s2Rev0 = casePlans.get('shop', 'sprint-2').revision;
    const s2v1 = casePlans.save('shop', s2Row, { session: 'sprint-2', expectedRevision: s2Rev0 });
    const s2v2 = casePlans.save('shop', { title: 'Sprint2 第二版标题' }, { caseId: 'CP-S2-1', session: 'sprint-2', expectedRevision: s2v1.revision });
    casePlans.save('shop', { title: 'Sprint2 第三版标题' }, { caseId: 'CP-S2-1', session: 'sprint-2', expectedRevision: s2v2.revision });
    const s2Folder = casePlans._folder('shop', 'sprint-2');
    plan.useFolder(s2Folder, () => withSession('sprint-2', () => {
      planExecution.initialize('shop', { name: 'Shop UI' }, [{ ...s2Row, title: 'Sprint2 第三版标题' }], join(s2Folder, 'delivery-s2.xlsx'));
    }));

    const dash = await startDashboard(ws);
    const browser = await chromium.launch({ executablePath: CHROMIUM_BIN || undefined, headless: true });
    try {
      const page = await browser.newPage();

      // BUG-49: UI Case Editor switching action to dialog + filling prompt_text persists on save.
      await page.goto(`${dash.baseUrl}/#/cases?projects=shop`, { waitUntil: 'networkidle' });
      await page.locator('button[aria-label="更多操作 TC-UI-1"]').click();
      await page.locator('[role="menuitem"]', { hasText: '编辑' }).click();
      await page.waitForSelector('.case-editor');
      await page.locator('select[aria-label="步骤 1 操作类型"]').selectOption('dialog');
      await page.locator('input[aria-label="步骤 1 弹窗输入文本"]').fill('确认删除');
      await page.getByRole('button', { name: '保存修改' }).click();
      await page.waitForSelector('.case-editor', { state: 'detached', timeout: 8000 });
      const savedCase = projects.getCase('shop', 'TC-UI-1');
      assert.equal(savedCase.extensions.automation.actions[0].action, 'dialog');
      assert.equal(savedCase.extensions.automation.actions[0].prompt_text, '确认删除');

      // BUG-50 & BUG-51: Case Plans switch back to default session & history drawer keeps version list intact.
      await page.goto(`${dash.baseUrl}/#/case-plans?project=shop`, { waitUntil: 'networkidle' });
      await page.locator('summary:has-text("用例表选项")').click();
      // First test BUG-51 on sprint-2 (which has 2 history versions).
      await page.locator('button:has-text("历史版本")').click();
      await page.locator('button:has-text("查看版本 1")').waitFor({ state: 'visible', timeout: 8000 });
      await page.locator('button:has-text("查看版本 1")').click();
      await page.locator('text=历史版本 1').waitFor({ state: 'visible', timeout: 8000 });
      assert.equal(await page.locator('button:has-text("查看版本 2")').count(), 1, 'version 2 button must remain visible');
      assert.equal(await page.locator('a:has-text("下载历史 Excel")').count(), 2, 'all history Excel links must remain visible');
      await page.locator('button:has-text("关闭")').click();

      // Now test BUG-50: switch dropdown from sprint-2 back to 默认用例表 (value="").
      const sessionSelect = page.locator('#cp-session');
      await sessionSelect.selectOption('');
      await page.locator('text=默认用例表条目标题').waitFor({ state: 'visible', timeout: 8000 });
      assert.equal(await sessionSelect.inputValue(), '');

      // BUG-52: Creating a subfolder under a leaf folder auto-expands the parent so child is immediately visible.
      await page.goto(`${dash.baseUrl}/#/cases?projects=shop`, { waitUntil: 'networkidle' });
      await page.locator('button:has-text("新建文件夹")').first().click();
      await page.locator('#folder-name').fill('核心回归');
      await page.locator('button:has-text("创建文件夹")').click();
      await page.locator('button.folder-item:has-text("核心回归")').waitFor({ state: 'visible', timeout: 8000 });
      await page.locator('button.folder-item:has-text("核心回归")').click();
      await page.locator('button:has-text("新建文件夹")').first().click();
      await page.locator('#folder-name').fill('支付子集');
      await page.locator('button:has-text("创建文件夹")').click();
      const childBtn = page.locator('button.folder-item:has-text("支付子集")');
      await childBtn.waitFor({ state: 'visible', timeout: 8000 });
      assert.equal(await childBtn.isVisible(), true);
    } finally {
      await browser.close();
      dash.stop();
    }
  });
});
