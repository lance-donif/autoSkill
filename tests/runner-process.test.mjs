import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as candidatePublication from '../skills/autoskill/app/autoskill/candidate-publication.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import { Process } from '../skills/autoskill/app/autoskill/engines/process.mjs';
import * as reports from '../skills/autoskill/app/autoskill/engines/reports.mjs';
import * as executionInputs from '../skills/autoskill/app/autoskill/execution-inputs.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as runner from '../skills/autoskill/app/autoskill/runner.mjs';
import * as secrets from '../skills/autoskill/app/autoskill/secrets.mjs';

test('Process supervisor executes subprocess, writes events/receipt, and enforces cancellation & timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-proc-'));
  try {
    const okDir = join(dir, 'ok');
    const procOk = new Process({
      argv: [process.execPath, '-e', "process.stdout.write('hello');"],
      cwd: dir,
      evidence: okDir,
      timeout: 10,
    });
    const okRes = await procOk.wait();
    assert.equal(okRes.state, 'completed');
    assert.equal(okRes.exit_code, 0);
    assert.equal(readFileSync(join(okDir, 'stdout.log'), 'utf-8'), 'hello');
    assert.ok(procOk.events().some((e) => e.type === 'started'));
    assert.ok(procOk.events().some((e) => e.type === 'finished'));
    assert.ok(existsSync(join(okDir, 'supervisor.json')));

    const timeoutDir = join(dir, 'timeout');
    const procTo = new Process({
      argv: [process.execPath, '-e', 'setInterval(() => {}, 1000);'],
      cwd: dir,
      evidence: timeoutDir,
      timeout: 0.4,
    });
    const toRes = await procTo.wait();
    assert.equal(toRes.state, 'timeout');
    assert.ok(toRes.reason.includes('时限'));

    const cancelDir = join(dir, 'cancel');
    const procCancel = new Process({
      argv: [process.execPath, '-e', 'setInterval(() => {}, 1000);'],
      cwd: dir,
      evidence: cancelDir,
      timeout: 20,
    });
    setTimeout(() => procCancel.cancel(), 150);
    const cancelRes = await procCancel.wait();
    assert.equal(cancelRes.state, 'cancelled');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('engines/reports normalizes junit, partial unittest jsonl, and newman reports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-engrep-'));
  try {
    const junitFile = join(dir, 'junit.xml');
    writeFileSync(
      junitFile,
      '<testsuite name="s1" errors="0"><testcase classname="App" name="ok" time="0.12"/><testcase classname="App" name="bad" time="0.05"><failure message="boom">trace</failure></testcase></testsuite>',
      'utf-8',
    );
    const jCases = reports.junit(junitFile);
    assert.equal(jCases.length, 2);
    assert.equal(jCases[0].status, 'Pass');
    assert.equal(jCases[1].status, 'Fail');
    const jSum = reports.summarize(jCases, { state: 'completed', exit_code: 1 }, dir);
    assert.equal(jSum.status, 'Fail');
    assert.equal(jSum.business_status, 'Fail');

    const utJson = join(dir, 'ut.json');
    const utJsonl = join(dir, 'ut.jsonl');
    writeFileSync(
      utJsonl,
      `${JSON.stringify({ event: 'start', id: 'T1', title: 'first' })}\n`
      + `${JSON.stringify({ event: 'result', row: { id: 'T1', title: 'first', status: 'Pass', duration_ms: 10 } })}\n`
      + `${JSON.stringify({ event: 'start', id: 'T2', title: 'interrupted' })}\n`,
      'utf-8',
    );
    const uCases = reports.unittestReport(utJson, 'worker killed');
    assert.equal(uCases.length, 2);
    assert.equal(uCases[1].status, 'Blocked');
    assert.equal(uCases[1].reason, 'worker killed');

    const nmFile = join(dir, 'newman.json');
    writeFileSync(
      nmFile,
      JSON.stringify({
        run: {
          executions: [
            {
              item: { id: 'i1', name: 'Get' },
              response: { responseTime: 25 },
              assertions: [{ assertion: 'status 200' }],
            },
          ],
        },
      }),
      'utf-8',
    );
    const nCases = reports.newman(nmFile);
    assert.equal(nCases[0].status, 'Pass');
    const nSum = reports.summarize(nCases, { state: 'completed', exit_code: 0 }, dir);
    assert.equal(nSum.status, 'Pass');
    assert.equal(nSum.verification, 'verified');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runner.buildPlan validates dependencies and postconditions and executes end-to-end API run with frozen RAND & redaction', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-runner-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', xRand: req.headers['x-rand'] || '' });
    if (req.url === '/login') {
      const body = JSON.stringify({ token: 'mock-tok-live-1' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }
    if (req.url === '/create') {
      const body = JSON.stringify({ id: 55, ok: true });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }
    if (req.url === '/verify/55') {
      const body = JSON.stringify({ verified: true });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await paths.withWorkspace(root, async () => {
      projects.create('执行引擎', baseUrl, '', 'eng');
      secrets.setSecret('PASS_KEY', 'mock-secret-val');
      const login = builder.api_case('LOGIN', '登录', 'POST', '/login', { status: 200 }, {
        json: { secret: '${ENV:PASS_KEY}' },
        extract: { token: '/token' },
      });
      const create = builder.api_case('CREATE', '创建', 'POST', '/create', { status: 201, json_equals: { '/ok': true } }, {
        headers: { authorization: 'Bearer {{token}}', 'x-rand': '{{RAND}}' },
        extract: { item_id: '/id' },
        depends_on: ['LOGIN'],
      });
      create.extensions.postconditions = ['VERIFY'];
      const verify = builder.api_case('VERIFY', '校验', 'GET', '/verify/{{item_id}}', {
        status: 200,
        json_equals: { '/verified': true },
      }, { depends_on: ['CREATE'] });
      projects.saveCases('eng', [login, create, verify]);
      projects.setAuth('eng', { api_case: 'LOGIN' });

      const plan = runner.buildPlan(['CREATE'], Object.fromEntries([login, create, verify].map((c) => [c.id, c])));
      assert.deepEqual(plan, [['LOGIN', true], ['CREATE', false], ['VERIFY', false]]);

      // Cycle detection.
      const cycA = builder.api_case('A', 'A', 'GET', '/a', { status: 200 }, { depends_on: ['B'] });
      const cycB = builder.api_case('B', 'B', 'GET', '/b', { status: 200 }, { depends_on: ['A'] });
      assert.throws(() => runner.buildPlan(['A'], { A: cycA, B: cycB }), /形成了循环/);

      const created = await runner.create('eng', ['CREATE']);
      const final = await runner.execute(created.id, false, {
        taskReportsMod: { forRun: () => ({ status: 'ready' }) },
        taskStateMod: { run: () => ({ outcome: 'pass' }) },
      });
      assert.equal(final.status, 'Pass');
      assert.equal(final.passed, 1);
      assert.equal(seen.length, 3);
      assert.equal(seen[1].auth, 'Bearer mock-tok-live-1');

      const results = database.rows('SELECT * FROM results WHERE run_id = ? ORDER BY id', [created.id]);
      assert.equal(results.length, 3);
      const createRes = results.find((r) => r.case_id === 'CREATE');
      const detail = JSON.parse(createRes.detail);
      assert.equal(detail.business_status, 'Pass');
      assert.ok(executionInputs.resultEvidence(final, createRes));
      assert.ok(!JSON.stringify(results).includes('mock-secret-val'));
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test('runner.syncPlan awaits candidatePublication.completeRun on success and records completion backoff on failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-syncplan-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await paths.withWorkspace(root, async () => {
      projects.create('同步发布测试', baseUrl, '', 'pub');
      const cand = builder.api_case('TC-PUB-1', '发布用例', 'GET', '/ok', { status: 200, json_equals: { '/ok': true } });
      cand.extensions.oracle = { source: 'explicit', verification: 'verified' };
      const source = { kind: 'recording', session_id: 's1', steps_hash: 'h1' };
      const staged = candidatePublication.stage('pub', [cand], {}, source);
      const queued = await candidatePublication.queue(staged.id, { start: false, runner });
      assert.equal(queued.run_ids.length, 1);
      const runId = queued.run_ids[0];

      // Execute directly via executeClaimed or runner.execute, then inspect awaited publication result.
      const finalRun = await runner.execute(runId, false, {
        taskReportsMod: { forRun: () => ({ status: 'ready' }) },
      });
      assert.equal(finalRun.status, 'Pass');
      const savedReceipt = candidatePublication.receipt(runId);
      assert.equal(savedReceipt.complete, true);
      assert.deepEqual(savedReceipt.published_ids, ['TC-PUB-1']);

      // Verify syncPlan awaits completeRun and populates run.publication directly.
      const row = database.one('SELECT * FROM runs WHERE id = ?', [runId]);
      await runner.syncPlan(row);
      assert.ok(row.publication && typeof row.publication.then !== 'function');
      assert.equal(row.publication.complete, true);

      // Verify error backoff when completeRun rejects (e.g., corrupted candidate JSON).
      const cand2 = builder.api_case('TC-PUB-2', '失败退避', 'GET', '/ok', { status: 200 });
      const staged2 = candidatePublication.stage('pub', [cand2], {}, { kind: 'recording', session_id: 's2', steps_hash: 'h2' });
      const queued2 = await candidatePublication.queue(staged2.id, { start: false, runner });
      const runId2 = queued2.run_ids[0];
      database.finishRun(runId2, process.pid, { done: 1, passed: 1, failed: 0, blocked: 0 }, 'Pass', '');
      const badFile = join(paths.localPath(root), 'case-candidates', staged2.id, 'candidate.json');
      writeFileSync(badFile, '{broken-json', 'utf-8');
      const badRun = database.one('SELECT * FROM runs WHERE id = ?', [runId2]);
      await runner.syncPlan(badRun);
      assert.ok(badRun.publication_error);
      assert.equal(candidatePublication.pendingCompletions().length, 0);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

const execFileAsync = promisify(execFile);

test('direct main invocation of runner.mjs completes without top-level await deadlock', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-runner-cli-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const runnerFile = join(paths.APP, 'autoskill', 'runner.mjs');

  try {
    const runId = await paths.withWorkspace(root, async () => {
      projects.create('CLI直启测试', baseUrl, '', 'cli');
      const ping = builder.api_case('PING', '健康检查', 'GET', '/ping', { status: 200, json_equals: { '/ok': true } });
      projects.saveCases('cli', [ping]);
      const created = await runner.create('cli', ['PING']);
      return created.id;
    });

    const childEnv = { ...process.env, AUTOSKILL_WORKSPACE: root };
    const { stderr } = await execFileAsync(process.execPath, [runnerFile, runId], {
      cwd: paths.APP,
      env: childEnv,
    });
    assert.ok(!stderr.includes('unsettled top-level await'));

    paths.withWorkspace(root, () => {
      const row = database.one('SELECT status, passed, failed, blocked FROM runs WHERE id = ?', [runId]);
      assert.equal(row.status, 'Pass');
      assert.equal(row.passed, 1);
      assert.equal(row.failed, 0);
      assert.equal(row.blocked, 0);
    });

    // Re-executing an already finished run returns the finished row via database.FINISHED.includes().
    await paths.withWorkspace(root, async () => {
      const repeated = await runner.execute(runId);
      assert.equal(repeated.id, runId);
      assert.equal(repeated.status, 'Pass');
    });

    await assert.rejects(
      execFileAsync(process.execPath, [runnerFile, 'run-missing-id'], {
        cwd: paths.APP,
        env: childEnv,
      }),
      (err) => err.code === 1 && !String(err.stderr || '').includes('unsettled top-level await'),
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test('runner.execute stops before next case and returns Deleted without run.crash when run row is deleted mid-execution', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-runner-deleted-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  const hits = [];
  let activeRunId = '';
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/first' && activeRunId) {
      paths.withWorkspace(root, () => {
        database.execute('DELETE FROM runs WHERE id = ?', [activeRunId]);
      });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await paths.withWorkspace(root, async () => {
      projects.create('删除中止测试', baseUrl, '', 'del-mid');
      const c1 = builder.api_case('API-1', '第一条', 'GET', '/first', { status: 200 });
      const c2 = builder.api_case('API-2', '第二条', 'GET', '/second', { status: 200 });
      projects.saveCases('del-mid', [c1, c2]);
      const created = await runner.create('del-mid', ['API-1', 'API-2']);
      activeRunId = created.id;

      const finalRun = await runner.execute(created.id, false, {
        taskReportsMod: { forRun: () => { throw new Error('should not build report for deleted run'); } },
      });
      assert.equal(finalRun.status, 'Deleted');
      assert.equal(finalRun.deleted, true);
      assert.deepEqual(hits, ['/first']);
      const logFile = join(paths.localPath(root), 'logs', 'runtime.jsonl');
      const logText = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
      assert.ok(!logText.includes('run.crash'));
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});
