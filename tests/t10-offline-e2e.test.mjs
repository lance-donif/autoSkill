import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const BIN = process.env.AUTOSKILL_BLOOD_BIN ? resolve(process.env.AUTOSKILL_BLOOD_BIN) : '';
const EXPORT_SCRIPT = resolve(process.cwd(), 'skills/autoskill/scripts/export-report.mjs');
const TERMINAL_STATES = new Set(['passed', 'failed', 'blocked', 'cancelled', 'interrupted']);

async function startFixtureServer() {
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/ok') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, msg: 't10_ok' }));
      return;
    }
    if (url.pathname === '/fail') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'boom' }));
      return;
    }
    if (url.pathname === '/slow') {
      const ms = Number(url.searchParams.get('ms') || '1200');
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, slow: true }));
        }
      }, ms);
      req.on('close', () => clearTimeout(timer));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((res) => server.close(() => res())),
  };
}

async function startServerWithEvents(dataDir, extraEnv = {}) {
  const events = [];
  const child = spawn(BIN, ['serve', '0', '0', dataDir], {
    env: {
      ...process.env,
      AUTOSKILL_DATA_DIR: dataDir,
      AUTOSKILL_HOST_TOKEN: '',
      AUTOSKILL_TASK_WORKER_MODE: 'async',
      AUTOSKILL_TASK_WORKER_EMBED: '1',
      AUTOSKILL_TASK_LEASE_MS: '600',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let listeningEvent = null;
  const rl = createInterface({ input: child.stdout });
  const listeningPromise = new Promise((resolveListen, rejectListen) => {
    const timer = setTimeout(() => rejectListen(new Error('server listen timeout')), 10000);
    rl.on('line', (line) => {
      try {
        const parsed = JSON.parse(line);
        events.push(parsed);
        if (parsed.event === 'listening' && !listeningEvent) {
          listeningEvent = parsed;
          clearTimeout(timer);
          resolveListen(parsed);
        }
      } catch {
        // Ignore non-JSON lines if any.
      }
    });
    child.once('exit', (code) => {
      if (!listeningEvent) {
        clearTimeout(timer);
        rejectListen(new Error(`server exited before listening: code=${code}`));
      }
    });
  });
  await listeningPromise;
  const base = `http://127.0.0.1:${listeningEvent.port}`;
  return {
    base,
    events,
    listeningEvent,
    stop: async () => {
      rl.close();
      if (child.exitCode === null && child.pid) {
        child.kill('SIGTERM');
        await new Promise((res) => child.once('close', res));
      }
    },
  };
}

async function apiJson(base, path, method = 'GET', body = undefined, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

async function pollJob(base, statusUrl, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await apiJson(base, statusUrl);
    if (last.status === 200 && last.json && TERMINAL_STATES.has(last.json.status)) return last;
    await new Promise((res) => setTimeout(res, 100));
  }
  return last;
}

test('T10 offline E2E #1: async 202 terminal states (failed/blocked/timeout), terminal immutability, and SIGKILL worker_child supervision restart + lease recovery', { timeout: 90000 }, async (t) => {
  if (!BIN || !existsSync(BIN)) {
    t.skip('AUTOSKILL_BLOOD_BIN is not set or does not exist');
    return;
  }
  const fixture = await startFixtureServer();
  const dir = await mkdtemp(join(tmpdir(), 'autoskill-t10-e2e1-'));
  const srv = await startServerWithEvents(dir);
  t.after(async () => {
    await srv.stop();
    await fixture.close();
    await rm(dir, { recursive: true, force: true });
  });

  assert.ok(srv.listeningEvent.worker_pid > 0, `expected embedded worker_pid > 0, got ${JSON.stringify(srv.listeningEvent)}`);

  // Setup project and 3 cases: failed, blocked (unresolved env var), timeout (slow endpoint)
  assert.equal((await apiJson(srv.base, '/api/projects', 'POST', { id: 'p_e2e1', name: 'E2E1', base_url: fixture.baseUrl })).status, 200);
  assert.equal((await apiJson(srv.base, '/api/cases', 'POST', {
    id: 'c_fail', project_id: 'p_e2e1', title: 'Fail Case', kind: 'api',
    api: { method: 'GET', path: '/fail', expect_status: 200, expect_contains: ['ok'] },
  })).status, 200);
  assert.equal((await apiJson(srv.base, '/api/cases', 'POST', {
    id: 'c_empty', project_id: 'p_e2e1', title: 'Empty Task Case', kind: 'api',
    api: { method: 'GET', path: '/ok', expect_status: 200, expect_contains: ['ok'] },
  })).status, 200);
  assert.equal((await apiJson(srv.base, '/api/cases', 'POST', {
    id: 'c_block', project_id: 'p_e2e1', title: 'Blocked Missing Env', kind: 'api',
    api: { method: 'GET', path: '/ok?tok=${ENV:T10_DEFINITELY_UNSET_SECRET}', expect_status: 200, expect_contains: ['ok'] },
  })).status, 200);
  assert.equal((await apiJson(srv.base, '/api/cases', 'POST', {
    id: 'c_slow', project_id: 'p_e2e1', title: 'Slow Case', kind: 'api',
    api: { method: 'GET', path: '/slow?ms=1500', expect_status: 200, expect_contains: ['ok'] },
  })).status, 200);

  assert.equal((await apiJson(srv.base, '/api/tasks', 'POST', { id: 't_fail', project_id: 'p_e2e1', title: 'Fail', case_ids: ['c_fail'] })).status, 200);
  assert.equal((await apiJson(srv.base, '/api/tasks', 'POST', { id: 't_block', project_id: 'p_e2e1', title: 'Block', case_ids: ['c_block'] })).status, 200);
  assert.equal((await apiJson(srv.base, '/api/tasks', 'POST', { id: 't_timeout', project_id: 'p_e2e1', title: 'Timeout', case_ids: ['c_slow'] })).status, 200);

  // 1) failed terminal state + immutability
  const qFail = await apiJson(srv.base, '/api/tasks/t_fail/run', 'POST', {});
  assert.equal(qFail.status, 202, qFail.text);
  const doneFail = await pollJob(srv.base, qFail.json.status_url);
  assert.equal(doneFail.json?.status, 'failed', doneFail.text);
  const cancelAfterFail = await apiJson(srv.base, `/api/tasks/jobs/${qFail.json.job_id}/cancel`, 'POST', {});
  assert.equal(cancelAfterFail.json?.status, 'failed', cancelAfterFail.text);
  const checkFailAgain = await apiJson(srv.base, qFail.json.status_url);
  assert.equal(checkFailAgain.json?.status, 'failed', checkFailAgain.text);

  // 2) blocked terminal state + immutability (unresolved secret env var)
  const qBlock = await apiJson(srv.base, '/api/tasks/t_block/run', 'POST', {});
  assert.equal(qBlock.status, 202, qBlock.text);
  const doneBlock = await pollJob(srv.base, qBlock.json.status_url);
  assert.ok(['blocked', 'failed'].includes(doneBlock.json?.status), doneBlock.text);
  const blockTermStatus = doneBlock.json.status;
  // Also explicitly verify 'blocked' via task with missing case
  assert.equal((await apiJson(srv.base, '/api/tasks', 'POST', {
    id: 't_no_cases', project_id: 'p_e2e1', title: 'NoCases', case_ids: ['nonexistent_case_xyz'],
  })).status, 200);
  const qNoCases = await apiJson(srv.base, '/api/tasks/t_no_cases/run', 'POST', {});
  assert.equal(qNoCases.status, 202, qNoCases.text);
  const doneNoCases = await pollJob(srv.base, qNoCases.json.status_url);
  assert.equal(doneNoCases.json?.status, 'blocked', doneNoCases.text);
  const cancelAfterBlock = await apiJson(srv.base, `/api/tasks/jobs/${qNoCases.json.job_id}/cancel`, 'POST', {});
  assert.equal(cancelAfterBlock.json?.status, 'blocked', cancelAfterBlock.text);
  assert.equal((await apiJson(srv.base, qBlock.json.status_url)).json?.status, blockTermStatus);

  // 3) timeout / expired deadline terminal state + immutability
  const qSlow = await apiJson(srv.base, '/api/tasks/t_timeout/run', 'POST', { timeout_ms: 80 });
  assert.equal(qSlow.status, 202, qSlow.text);
  const doneSlow = await pollJob(srv.base, qSlow.json.status_url, 15000);
  assert.ok(TERMINAL_STATES.has(doneSlow.json?.status), doneSlow.text);
  const slowTerm = doneSlow.json.status;
  assert.equal((await apiJson(srv.base, `/api/tasks/jobs/${qSlow.json.job_id}/cancel`, 'POST', {})).json?.status, slowTerm);

  // 4) Controlled SIGKILL of embedded worker_child with an expired active lease -> restart + lease recovery without pipe deadlock
  const oldWorkerPid = srv.listeningEvent.worker_pid;
  const db = new DatabaseSync(join(dir, 'autoskill.db'));
  try {
    const expiredMs = Date.now() - 5000;
    db.prepare(
      "INSERT INTO autoskill_task_jobs (job_id, task_id, project_id, run_id, source, status, revision, claim_token, worker_id, lease_until_ms, deadline_ms, timeout_ms, attempt, max_attempts, created_at_ms, started_at_ms) VALUES (?, ?, ?, ?, 'manual', 'running', 2, 'dead_tok', 'dead_w', ?, ?, 30000, 1, 2, ?, ?)",
    ).run('job_expired_kill', 't_fail', 'p_e2e1', 'run_expired_kill', expiredMs, Date.now() + 30000, expiredMs - 1000, expiredMs - 1000);
  } finally {
    db.close();
  }
  process.kill(oldWorkerPid, 'SIGKILL');

  // Wait up to 8s for supervisor to emit worker_exited and worker_restarted
  const waitRestart = Date.now() + 8000;
  let exitedEv = null;
  let restartedEv = null;
  while (Date.now() < waitRestart) {
    exitedEv = srv.events.find((e) => e.event === 'worker_exited');
    restartedEv = srv.events.find((e) => e.event === 'worker_restarted');
    if (exitedEv && restartedEv) break;
    await new Promise((res) => setTimeout(res, 100));
  }
  assert.ok(exitedEv, `expected worker_exited event, saw: ${JSON.stringify(srv.events)}`);
  assert.ok(restartedEv, `expected worker_restarted event, saw: ${JSON.stringify(srv.events)}`);
  assert.notEqual(restartedEv.worker_pid, oldWorkerPid, 'restarted worker should have a new PID');

  // Verify expired lease job was reclaimed to terminal 'interrupted'
  const recJob = await apiJson(srv.base, '/api/tasks/jobs/job_expired_kill');
  assert.equal(recJob.status, 200, recJob.text);
  assert.equal(recJob.json?.status, 'interrupted', recJob.text);

  // Verify server remains healthy and restarted worker still executes new async jobs
  assert.equal((await apiJson(srv.base, '/api/status')).status, 200);
  const qAfter = await apiJson(srv.base, '/api/tasks/t_fail/run', 'POST', {});
  assert.equal(qAfter.status, 202, qAfter.text);
  const doneAfter = await pollJob(srv.base, qAfter.json.status_url, 15000);
  assert.equal(doneAfter.json?.status, 'failed', doneAfter.text);
});

test('T10 offline E2E #2: 7-stage offline workflow (KB import -> search -> rule design -> async 202 run -> trace tree/evidence -> export .xlsx/.md with 0 canary leak)', { timeout: 90000 }, async (t) => {
  if (!BIN || !existsSync(BIN)) {
    t.skip('AUTOSKILL_BLOOD_BIN is not set or does not exist');
    return;
  }
  const canary = 'T10_CANARY_SECRET_987654321';
  const fixture = await startFixtureServer();
  const dir = await mkdtemp(join(tmpdir(), 'autoskill-t10-e2e2-'));
  const exportDir = await mkdtemp(join(tmpdir(), 'autoskill-t10-export-'));
  const srv = await startServerWithEvents(dir, { T10_WORKFLOW_SECRET: canary });
  t.after(async () => {
    await srv.stop();
    await fixture.close();
    await rm(dir, { recursive: true, force: true });
    await rm(exportDir, { recursive: true, force: true });
  });

  // Stage 1: Import Markdown KB material
  assert.equal((await apiJson(srv.base, '/api/projects', 'POST', { id: 'p_flow', name: '七段流程', base_url: fixture.baseUrl })).status, 200);
  const kbCreate = await apiJson(srv.base, '/api/project-materials/p_flow/knowledge', 'POST', {
    id: 'kb_order_rule',
    name: 'order_rule.md',
    title: '订单退款边界规则',
    category: 'business',
    content: '# 订单退款边界规则\n\n退款金额范围为 1 到 500 元，超过上限必须拒绝。\n',
  });
  assert.equal(kbCreate.status, 200, kbCreate.text);

  // Stage 2: Search knowledge
  const kbSearch = await apiJson(srv.base, '/api/projects/p_flow/knowledge-search?q=%E9%80%80%E6%AC%BE');
  assert.equal(kbSearch.status, 200, kbSearch.text);
  assert.ok((kbSearch.json?.items || []).some((it) => it.id === 'kb_order_rule'), kbSearch.text);

  // Stage 3: Rule-based design (no AI model)
  const design = await apiJson(srv.base, '/api/projects/p_flow/design/generate', 'POST', {
    requirement: '订单退款金额 1..500 边界值测试',
    mode: 'rules',
  });
  assert.equal(design.status, 200, design.text);
  assert.ok(design.json && design.json.ok !== false, design.text);

  // Stage 4: Create case (using runtime env secret placeholder) and task
  const caseCreate = await apiJson(srv.base, '/api/cases', 'POST', {
    id: 'c_flow_ok',
    project_id: 'p_flow',
    title: '退款健康校验',
    kind: 'api',
    api: {
      method: 'GET',
      path: '/ok',
      headers: [{ name: 'X-API-Key', value: '${ENV:T10_WORKFLOW_SECRET}' }],
      expect_status: 200,
      expect_contains: ['t10_ok'],
    },
  });
  assert.equal(caseCreate.status, 200, caseCreate.text);
  assert.equal((await apiJson(srv.base, '/api/tasks', 'POST', {
    id: 't_flow',
    project_id: 'p_flow',
    title: '七段回归任务',
    case_ids: ['c_flow_ok'],
  })).status, 200);

  // Stage 5: Async 202 execution & poll terminal state
  const enqueue = await apiJson(srv.base, '/api/tasks/t_flow/run', 'POST', {});
  assert.equal(enqueue.status, 202, enqueue.text);
  const done = await pollJob(srv.base, enqueue.json.status_url, 20000);
  assert.equal(done.json?.status, 'passed', done.text);
  const runId = done.json.run_id;
  assert.ok(runId, done.text);

  // Stage 6: Trace step tree & run detail & report view
  const tree = await apiJson(srv.base, '/api/projects/p_flow/execution-tree');
  assert.equal(tree.status, 200, tree.text);
  assert.equal(tree.text.includes(canary), false, 'execution-tree leaked canary');
  const runDetail = await apiJson(srv.base, `/api/runs/${runId}`);
  assert.equal(runDetail.status, 200, runDetail.text);
  assert.equal(runDetail.text.includes(canary), false, 'run detail leaked canary');
  const reportView = await apiJson(srv.base, '/api/projects/p_flow/report/view');
  assert.equal(reportView.status, 200, reportView.text);
  assert.equal(reportView.text.includes(canary), false, 'report/view leaked canary');
  assert.equal(reportView.json?.summary?.passed, 1, reportView.text);
  assert.equal(reportView.json?.summary?.total_cases, 1, reportView.text);

  // Stage 7: Export .xlsx & .md via export-report.mjs and check consistency + zero canary leak
  const { stdout: exportOut } = await execFileAsync(process.execPath, [EXPORT_SCRIPT, dir, 'p_flow', exportDir], {
    env: { ...process.env, AUTOSKILL_BLOOD_BIN: BIN, AUTOSKILL_DATA_DIR: dir },
    timeout: 20000,
  });
  const exported = JSON.parse(exportOut.trim());
  assert.ok(existsSync(exported.files.xlsx), 'missing exported .xlsx');
  assert.ok(existsSync(exported.files.summary), 'missing exported summary .md');
  assert.ok(existsSync(exported.files.bugs), 'missing exported bugs .md');

  const xlsxBuf = await readFile(exported.files.xlsx);
  assert.equal(xlsxBuf.subarray(0, 2).toString('utf8'), 'PK', 'invalid xlsx zip header');
  assert.equal(xlsxBuf.includes(Buffer.from(canary)), false, 'xlsx leaked canary');

  const summaryMd = await readFile(exported.files.summary, 'utf8');
  const bugsMd = await readFile(exported.files.bugs, 'utf8');
  assert.equal(summaryMd.includes(canary), false, 'summary md leaked canary');
  assert.equal(bugsMd.includes(canary), false, 'bugs md leaked canary');
  assert.equal(exportOut.includes(canary), false, 'export stdout leaked canary');
  assert.match(summaryMd, /passed|通过/i);
});
