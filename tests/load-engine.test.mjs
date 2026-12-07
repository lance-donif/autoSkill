import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as executionInputs from '../skills/autoskill/app/autoskill/execution-inputs.mjs';
import * as loadReport from '../skills/autoskill/app/autoskill/load-report.mjs';
import * as loadTesting from '../skills/autoskill/app/autoskill/load-testing.mjs';
import { Campaign } from '../skills/autoskill/app/autoskill/load-worker.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as runner from '../skills/autoskill/app/autoskill/runner.mjs';
import * as sessions from '../skills/autoskill/app/autoskill/sessions.mjs';

function createLoadFixtureServer() {
  const state = {
    active: 0,
    maximum: 0,
    seen: [],
  };
  const server = http.createServer((req, res) => {
    state.active += 1;
    state.maximum = Math.max(state.maximum, state.active);
    state.seen.push({
      path: req.url,
      cookie: req.headers.cookie || '',
      token: req.headers['x-token'] || '',
    });
    setTimeout(() => {
      state.active -= 1;
      const token = randomUUID().replaceAll('-', '');
      const isLogin = req.url === '/login';
      const isVerify = req.url === '/verify';
      const okay = req.headers.cookie === `identity=${req.headers['x-token'] || ''}`;
      const body = JSON.stringify({ token, value: 42 });
      const status = isLogin || isVerify || okay ? 200 : 401;
      const headers = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      };
      if (isLogin) headers['Set-Cookie'] = `identity=${token}; Path=/`;
      res.writeHead(status, headers);
      res.end(body);
    }, 60);
  });
  return { server, state };
}

test('loadTesting.configuration validates performance and stress modes strictly', () => {
  assert.throws(() => loadTesting.configuration([]), /压测参数必须是对象/);
  assert.throws(() => loadTesting.configuration({ concurrency: true, iterations: 1 }), /正整数/);
  assert.throws(() => loadTesting.configuration({ concurrency: 1, duration_seconds: 0 }), /正秒数/);
  assert.throws(() => loadTesting.configuration({ mode: 'stress', initial_concurrency: 5, max_concurrency: 2, step_concurrency: 1, step_duration_seconds: 1 }), /不能小于/);
  const perf = loadTesting.configuration({ concurrency: 3, iterations: 6 });
  assert.equal(perf.mode, 'performance');
  assert.equal(perf.driver, 'node24');
  assert.equal(perf.driver_version, process.versions.node);
  const stress = loadTesting.configuration({
    mode: 'stress',
    initial_concurrency: 1,
    max_concurrency: 4,
    step_concurrency: 2,
    step_duration_seconds: 0.5,
  });
  assert.equal(stress.mode, 'stress');
  assert.equal(stress.driver, 'node24');
});

test('real concurrency isolates per-iteration login, preserves frozen case, and reports load metrics', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-load-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  const { server, state } = createLoadFixtureServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await paths.withWorkspace(root, async () => {
      projects.create('负载测试', baseUrl, '', 'load');
      const login = builder.api_case('LOGIN', '登录', 'GET', '/login', { status: 200, json_equals: { '/value': 42 } }, {
        extract: { token: '/token' },
      });
      const target = builder.api_case('TARGET', '查看', 'GET', '/target', { status: 200, json_equals: { '/value': 42 } }, {
        headers: { 'X-Token': '{{token}}' },
        depends_on: ['LOGIN'],
      });
      projects.saveCases('load', [login, target]);
      projects.setAuth('load', { api_case: 'LOGIN' });

      sessions.save('load', null, { token: 'mock-existing-login' });
      const before = sessions.load('load');

      const run = await loadTesting.enqueue('load', ['TARGET'], { concurrency: 3, iterations: 6 });
      assert.equal(run.engine, 'locust');
      const changed = projects.getCase('load', 'TARGET');
      changed.assertions.json_equals['/value'] = -1;
      projects.saveCases('load', [changed]);

      const final = await runner.execute(run.id, false, {
        taskReportsMod: { forRun: () => ({ status: 'ready' }) },
        taskStateMod: { run: () => ({ outcome: 'pass' }) },
      });
      assert.equal(final.status, 'Pass');

      const detail = await loadTesting.get(run.id);
      assert.equal(detail.done, 6);
      assert.equal(detail.total, 6);
      assert.equal(detail.metrics.request_count, 6);
      assert.ok(state.maximum >= 2);
      const loginReqs = state.seen.filter((s) => s.path === '/login');
      const targetReqs = state.seen.filter((s) => s.path === '/target');
      assert.ok(loginReqs.every((s) => !s.cookie));
      assert.equal(new Set(targetReqs.map((s) => s.token)).size, 6);
      assert.ok(targetReqs.every((s) => s.cookie === `identity=${s.token}`));
      assert.deepEqual(sessions.load('load'), before);
      for (const row of detail.results) {
        assert.equal(executionInputs.resultEvidence(final, row), true);
      }
      assert.equal(detail.load_report.thread_events, true);
      assert.equal(detail.load_report.samples.length, 6);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test('target_requests, stress stages, and postcondition budget boundaries behave identically to locust contract', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-load-modes-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  const { server, state } = createLoadFixtureServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await paths.withWorkspace(root, async () => {
      projects.create('压测模式', baseUrl, '', 'load');
      const login = builder.api_case('LOGIN', '登录', 'GET', '/login', { status: 200, json_equals: { '/value': 42 } }, {
        extract: { token: '/token' },
      });
      const target = builder.api_case('TARGET', '查看', 'GET', '/target', { status: 200, json_equals: { '/value': 42 } }, {
        headers: { 'X-Token': '{{token}}' },
        depends_on: ['LOGIN'],
      });
      projects.saveCases('load', [login, target]);
      projects.setAuth('load', { api_case: 'LOGIN' });

      // 1. target_requests limit.
      const run1 = await loadTesting.enqueue('load', ['TARGET'], {
        mode: 'performance',
        concurrency: 4,
        target_requests: 3,
        duration_seconds: 8,
      });
      await runner.execute(run1.id, false, { taskReportsMod: { forRun: () => ({ status: 'ready' }) } });
      const first = await loadTesting.get(run1.id);
      assert.equal(first.status, 'Pass');
      assert.equal(first.engine, 'locust');
      assert.equal(first.metrics.request_count, 3);
      assert.equal(first.load_report.samples.length, 3);
      assert.equal(state.seen.filter((s) => s.path === '/target').length, 3);

      // 2. stress multi-stage stepping.
      state.seen.length = 0;
      const run2 = await loadTesting.enqueue('load', ['LOGIN'], {
        mode: 'stress',
        initial_concurrency: 1,
        step_concurrency: 2,
        max_concurrency: 3,
        step_duration_seconds: 0.3,
      });
      await runner.execute(run2.id, false, { taskReportsMod: { forRun: () => ({ status: 'ready' }) } });
      const stress = await loadTesting.get(run2.id);
      const stages = stress.load_report.stages;
      assert.deepEqual(stages.map((s) => s.concurrency), [1, 3]);
      assert.ok(stages.every((s) => s.end_ms - s.start_ms >= 280));
      assert.equal(stress.load_report.threads.at(-1).count, 0);
      assert.equal(stress.load_report.samples.length, state.seen.filter((s) => s.path === '/login').length);

      // 3. postcondition evidence-only never sent after target_requests budget.
      state.seen.length = 0;
      const tCase = projects.getCase('load', 'TARGET');
      tCase.extensions.postconditions = ['VERIFY'];
      const vCase = builder.api_case('VERIFY', '后置', 'GET', '/verify', { status: 200, json_equals: { '/value': 42 } }, {
        headers: { 'X-Token': '{{token}}' },
        depends_on: ['TARGET'],
      });
      projects.saveCases('load', [tCase, vCase]);
      const run3 = await loadTesting.enqueue('load', ['TARGET'], {
        mode: 'performance',
        concurrency: 1,
        target_requests: 2,
        duration_seconds: 10,
      });
      await runner.execute(run3.id, false, { taskReportsMod: { forRun: () => ({ status: 'ready' }) } });
      assert.deepEqual(
        state.seen.map((s) => s.path),
        ['/login', '/target', '/verify', '/login', '/target'],
      );
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test('rendezvous admission does not block on timeline persistence and loadReport supports legacy locust driver', async () => {
  const campaign = new Campaign({ id: 'rendezvous' }, { mode: 'performance', concurrency: 1, duration_seconds: 0.25 }, 0);
  campaign.cancelled = () => false;
  const admitted = await campaign.admit(1);
  assert.deepEqual(admitted, [1, 1]);
  assert.equal(campaign.samples, 1);
  await campaign.timelinePromise;

  const root = mkdtempSync(join(tmpdir(), 'autoskill-loadrep-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  try {
    await paths.withWorkspace(root, async () => {
      const legacy = await loadReport.project(
        { id: 'r-legacy' },
        [],
        { selected: [], cases: {}, load: { driver: 'locust', mode: 'performance' } },
      );
      assert.equal(legacy.thread_events, true);
      assert.equal(legacy.granularity_ms, 1000);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
