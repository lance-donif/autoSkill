import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const BIN = process.env.AUTOSKILL_BLOOD_BIN || '/tmp/autoskill-bin/autoskill-blood';

function runCli(args, env = {}) {
  const res = spawnSync(BIN, args, {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 15000,
  });
  let json = null;
  try {
    json = JSON.parse((res.stdout || '').trim().split('\n').at(-1) || '');
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function runCliAsync(args, env = {}) {
  return new Promise((resolve, reject) => {
    const ch = spawn(BIN, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { ch.kill('SIGKILL'); reject(new Error(`cli timeout: ${args.join(' ')}`)); }, 15000);
    ch.stdout.on('data', (d) => { stdout += d; });
    ch.stderr.on('data', (d) => { stderr += d; });
    ch.on('close', (status) => {
      clearTimeout(timer);
      let json = null;
      try { json = JSON.parse(stdout.trim().split('\n').at(-1) || ''); } catch {}
      resolve({ status, stdout, stderr, json });
    });
  });
}

async function startServe(t, dir, extraEnv = {}) {
  const child = spawn(BIN, ['serve', '0', '0', dir], {
    env: { ...process.env, AUTOSKILL_DATA_DIR: dir, AUTOSKILL_HOST_TOKEN: '', ...extraEnv },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const rl = createInterface({ input: child.stdout });
  const [line] = await once(rl, 'line', { signal: AbortSignal.timeout(8000) });
  const banner = JSON.parse(line);
  const base = `http://127.0.0.1:${banner.port}`;

  async function req(path, { method = 'GET', body, headers = {} } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10000),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  }

  async function stop(sig = 'SIGTERM') {
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      child.kill(sig);
      await once(child, 'close');
    }
  }

  t.after(() => stop('SIGTERM'));
  return { child, banner, base, req, stop };
}

test('T07 async contracts: 202 enqueue, idempotency mismatch/isolation, cancel, terminal immutability, delete 409', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 't07-contracts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const srv = await startServe(t, dir, { AUTOSKILL_TASK_WORKER_EMBED: '0' });

  await srv.req('/api/projects', { method: 'POST', body: { id: 'p1', name: 'p1', base_url: 'http://127.0.0.1:9' } });
  await srv.req('/api/projects', { method: 'POST', body: { id: 'p2', name: 'p2', base_url: 'http://127.0.0.1:9' } });
  await srv.req('/api/cases', { method: 'POST', body: { id: 'c1', title: 'c1', project_id: 'p1', kind: 'api', api: { path: '/ok', expect_contains: ['ok'] } } });
  await srv.req('/api/cases', { method: 'POST', body: { id: 'c2', title: 'c2', project_id: 'p2', kind: 'api', api: { path: '/ok', expect_contains: ['ok'] } } });
  await srv.req('/api/tasks', { method: 'POST', body: { id: 't1', project_id: 'p1', title: 't1', case_ids: ['c1'] } });
  await srv.req('/api/tasks', { method: 'POST', body: { id: 't2', project_id: 'p2', title: 't2', case_ids: ['c2'] } });
  await srv.req('/api/projects', { method: 'POST', body: { id: 'p_empty', name: 'empty', base_url: 'http://127.0.0.1:9' } });
  await srv.req('/api/tasks', { method: 'POST', body: { id: 't_empty', project_id: 'p_empty', title: 'empty', case_ids: [] } });

  // Empty cases -> 422 no_cases
  const emptyRes = await srv.req('/api/tasks/t_empty/run', { method: 'POST', body: {} });
  assert.equal(emptyRes.status, 422);
  assert.equal(emptyRes.json?.error, 'no_cases');

  // Header/body Idempotency-Key mismatch -> 400
  const mm = await srv.req('/api/tasks/t1/run', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'k-hdr' },
    body: { idempotency_key: 'k-body' },
  });
  assert.equal(mm.status, 400);
  assert.equal(mm.json?.error, 'idempotency_key_mismatch');

  // Cross-project enqueue -> 409
  const xp = await srv.req('/api/tasks/t1/run', { method: 'POST', body: { project_id: 'p2' } });
  assert.equal(xp.status, 409);
  assert.equal(xp.json?.error, 'project_isolation_conflict');

  // Same key in p1 and p2 both create distinct jobs (project isolation).
  const e1 = await srv.req('/api/tasks/t1/run', { method: 'POST', headers: { 'Idempotency-Key': 'same-key' }, body: {} });
  const e2 = await srv.req('/api/tasks/t2/run', { method: 'POST', headers: { 'Idempotency-Key': 'same-key' }, body: {} });
  assert.equal(e1.status, 202);
  assert.equal(e2.status, 202);
  assert.notEqual(e1.json.job_id, e2.json.job_id);
  assert.equal(e1.text.includes('claim_token'), false);

  // Repeat in p1 returns idempotent=true and exact same job_id/id.
  const e1b = await srv.req('/api/tasks/t1/run', { method: 'POST', headers: { 'Idempotency-Key': 'same-key' }, body: {} });
  assert.equal(e1b.status, 202);
  assert.equal(e1b.json.idempotent, true);
  assert.equal(e1b.json.job_id, e1.json.job_id);
  assert.equal(e1b.json.id, e1.json.id);

  // Pre-allocated run placeholder resolves immediately at /api/runs/:id as queued.
  const runDetail = await srv.req(`/api/runs/${e1.json.id}`);
  assert.equal(runDetail.status, 200);
  assert.equal(runDetail.json?.status, 'Queued');

  // DELETE task with active queued job -> 409 refusal (S4).
  const delBlocked = await srv.req('/api/tasks/t1', { method: 'DELETE', body: { expected_revision: 1 } });
  assert.equal(delBlocked.status, 409);
  assert.equal(delBlocked.json?.error, 'task_has_active_or_unreconciled_jobs');

  // Cancel queued job -> 200; repeat cancel -> idempotent 200.
  const c1 = await srv.req(`/api/tasks/jobs/${e1.json.job_id}/cancel`, { method: 'POST', body: {} });
  assert.equal(c1.status, 200);
  assert.equal(c1.json?.status, 'cancelled');
  const c2 = await srv.req(`/api/tasks/jobs/${e1.json.job_id}/cancel`, { method: 'POST', body: {} });
  assert.equal(c2.status, 200);
  assert.equal(c2.json?.idempotent, true);

  // After cancel, DELETE succeeds!
  const delOk = await srv.req('/api/tasks/t1', { method: 'DELETE', body: { expected_revision: 1 } });
  assert.equal(delOk.status, 200, delOk.text);

  // CLI task status & cancel on t2.
  const stCli = runCli(['task', 'status', e2.json.job_id, '--data-dir', dir]);
  assert.equal(stCli.status, 0, stCli.stdout);
  assert.equal(stCli.json?.status, 'queued');
  assert.equal(stCli.stdout.includes('claim_token'), false);
  const cCli = runCli(['task', 'cancel', e2.json.job_id, '--data-dir', dir]);
  assert.equal(cCli.status, 0, cCli.stdout);
  assert.equal(cCli.json?.status, 'cancelled');
});

test('T07 3-case SIGKILL crash recovery (applied, not_applied, read-only) + full rollback drill', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 't07-sigkill-rollback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const hits = { writeApplied: 0, writeNotApplied: 0, readOnly: 0, legacy: 0 };
  let onHit;
  const openRes = [];
  const target = createServer((q, r) => {
    openRes.push(r);
    if (q.url === '/write-applied') { hits.writeApplied++; onHit?.('wa'); return; }
    if (q.url === '/write-not-applied') { hits.writeNotApplied++; onHit?.('wna'); return; }
    if (q.url === '/read-only') {
      hits.readOnly++;
      if (hits.readOnly === 1) { onHit?.('ro'); return; }
      r.end('ok');
      return;
    }
    if (q.url === '/legacy') { hits.legacy++; r.end('ok'); return; }
    r.end('ok');
  });
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  t.after(() => {
    for (const r of openRes) { try { r.destroy(); } catch {} }
    target.close();
  });

  const port = target.address().port;
  const srv = await startServe(t, dir, { AUTOSKILL_TASK_WORKER_EMBED: '0' });
  await srv.req('/api/projects', { method: 'POST', body: { id: 'p1', name: 'p1', base_url: `http://127.0.0.1:${port}` } });
  await srv.req('/api/cases', { method: 'POST', body: { id: 'c_wa', title: 'wa', project_id: 'p1', kind: 'api', api: { method: 'POST', path: '/write-applied', expect_contains: ['ok'] } } });
  await srv.req('/api/cases', { method: 'POST', body: { id: 'c_wna', title: 'wna', project_id: 'p1', kind: 'api', api: { method: 'POST', path: '/write-not-applied', expect_contains: ['ok'] } } });
  await srv.req('/api/cases', { method: 'POST', body: { id: 'c_ro', title: 'ro', project_id: 'p1', kind: 'api', api: { method: 'GET', path: '/read-only', expect_contains: ['ok'] } } });
  await srv.req('/api/cases', { method: 'POST', body: { id: 'c_leg', title: 'leg', project_id: 'p1', kind: 'api', api: { method: 'GET', path: '/legacy', expect_contains: ['ok'] } } });
  await srv.req('/api/tasks', { method: 'POST', body: { id: 't_wa', project_id: 'p1', title: 'wa', case_ids: ['c_wa'] } });
  await srv.req('/api/tasks', { method: 'POST', body: { id: 't_wna', project_id: 'p1', title: 'wna', case_ids: ['c_wna'] } });
  await srv.req('/api/tasks', { method: 'POST', body: { id: 't_ro', project_id: 'p1', title: 'ro', case_ids: ['c_ro'] } });
  await srv.req('/api/tasks', { method: 'POST', body: { id: 't_leg', project_id: 'p1', title: 'leg', case_ids: ['c_leg'] } });

  async function crashWorkerMidJob(taskId, expectedTag, maxAttempts = 1) {
    const enq = await srv.req(`/api/tasks/${taskId}/run`, { method: 'POST', body: { max_attempts: maxAttempts } });
    assert.equal(enq.status, 202, enq.text);
    const hitP = new Promise((res, rej) => {
      onHit = (tag) => { if (tag === expectedTag) res(); };
      setTimeout(() => rej(new Error(`timeout waiting for ${expectedTag}`)), 5000);
    });
    const w = spawn(BIN, ['worker', 'run', '--data-dir', dir, '--lease-ms', '400', '--poll-ms', '20'], {
      env: { ...process.env, AUTOSKILL_DATA_DIR: dir },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      await hitP;
      w.kill('SIGKILL');
      await once(w, 'close');
      // Wait for lease to expire before recovery sweep.
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      if (w.exitCode === null && w.signalCode === null) { w.kill('SIGKILL'); await once(w, 'close').catch(() => {}); }
    }
    return enq.json.job_id;
  }

  // Case 1: write_in_flight=1, SIGKILL -> drain exit 3 -> reconcile --applied -> stays interrupted, no retry, zero duplicate hit!
  const jWa = await crashWorkerMidJob('t_wa', 'wa', 2);
  const pauseRes = runCli(['worker', 'pause', '--data-dir', dir, '--reason', 'rollback_drill']);
  assert.equal(pauseRes.status, 0, pauseRes.stdout);
  assert.equal(pauseRes.json?.paused, true);

  // While paused, HTTP enqueue must return 503 enqueue_paused!
  const blockedEnq = await srv.req('/api/tasks/t_leg/run', { method: 'POST', body: {} });
  assert.equal(blockedEnq.status, 503, blockedEnq.text);
  assert.equal(blockedEnq.json?.error, 'enqueue_paused');

  // Drain must exit 3 because write_in_flight=1 is unresolved!
  const dFail = runCli(['worker', 'drain', '--data-dir', dir, '--timeout-ms', '500', '--verify-empty']);
  assert.equal(dFail.status, 3, dFail.stdout);
  assert.equal(dFail.json?.error, 'reconcile_required');

  const dWa = await srv.req(`/api/tasks/jobs/${jWa}`);
  assert.equal(dWa.json?.status, 'interrupted');
  assert.equal(dWa.json?.write_in_flight, true);

  // Rollback safety gate: under sync_legacy, running t_wa MUST return 409 while unreconciled!
  await srv.stop();
  const legSrv = await startServe(t, dir, { AUTOSKILL_TASK_WORKER_MODE: 'sync_legacy' });
  const legRefused = await legSrv.req('/api/tasks/t_wa/run', { method: 'POST', body: {} });
  assert.equal(legRefused.status, 409, legRefused.text);
  assert.equal(legRefused.json?.error, 'active_or_unreconciled_jobs');
  await legSrv.stop();

  // Reconcile jWa as --applied -> strictly stays "interrupted", effect_applied=true, allow_retry=false!
  const recWa = runCli(['worker', 'reconcile', '--data-dir', dir, '--job', jWa, '--applied']);
  assert.equal(recWa.status, 0, recWa.stdout);
  assert.equal(recWa.json?.status, 'interrupted');
  assert.equal(recWa.json?.recon_state, 'observed_applied');
  assert.equal(recWa.json?.duplicate_write_avoided, true);
  assert.equal(recWa.json?.allow_retry, false);
  assert.equal(hits.writeApplied, 1);

  // Now drain --verify-empty succeeds with exit 0!
  const dOk = runCli(['worker', 'drain', '--data-dir', dir, '--timeout-ms', '500', '--verify-empty']);
  assert.equal(dOk.status, 0, dOk.stdout);
  assert.equal(dOk.json?.drained, true);

  // Restart with AUTOSKILL_TASK_WORKER_MODE=sync_legacy -> t_leg executes synchronously once!
  const legSrv2 = await startServe(t, dir, { AUTOSKILL_TASK_WORKER_MODE: 'sync_legacy' });
  const legOk = await legSrv2.req('/api/tasks/t_leg/run', { method: 'POST', body: {} });
  assert.equal(legOk.status, 200, legOk.text);
  assert.equal(hits.legacy, 1);
  await legSrv2.stop();

  // Resume async mode and test Case 2 (write_in_flight=1 -> --not-applied) & Case 3 (read-only auto-retry).
  const srv2 = await startServe(t, dir, { AUTOSKILL_TASK_WORKER_EMBED: '0' });
  Object.assign(srv, srv2);
  const resR = runCli(['worker', 'resume', '--data-dir', dir]);
  assert.equal(resR.status, 0, resR.stdout + resR.stderr);

  const jWna = await crashWorkerMidJob('t_wna', 'wna', 2);
  const recWna = runCli(['worker', 'reconcile', '--data-dir', dir, '--job', jWna, '--not-applied']);
  assert.equal(recWna.status, 0, recWna.stdout + recWna.stderr);
  assert.equal(recWna.json?.status, 'interrupted');
  assert.equal(recWna.json?.recon_state, 'observed_not_applied');
  assert.equal(recWna.json?.allow_retry, true);

  // Case 3: read-only GET task with max_attempts=2 -> SIGKILL -> worker once --recover spawns linked retry (parent_id=jRo) and completes it!
  const jRo = await crashWorkerMidJob('t_ro', 'ro', 2);
  const wOnce = await runCliAsync(['worker', 'once', '--data-dir', dir, '--recover']);
  assert.equal(wOnce.status, 0, wOnce.stdout + wOnce.stderr);
  assert.equal(wOnce.json?.worked, true, wOnce.stdout);
  assert.equal(wOnce.json?.status, 'passed', wOnce.stdout);
  const roOld = await srv2.req(`/api/tasks/jobs/${jRo}`);
  const roNew = await srv2.req(`/api/tasks/jobs/${wOnce.json.job_id}`);
  assert.equal(roOld.json?.status, 'interrupted');
  assert.equal(roNew.json?.parent_id, jRo);
  assert.equal(roNew.json?.attempt, 1);
  assert.equal(roNew.json?.status, 'passed');
  assert.equal(hits.readOnly, 2);

  await srv2.stop();
});
