import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import test from 'node:test';

const BIN = process.env.AUTOSKILL_BLOOD_BIN || '/tmp/autoskill-bin/autoskill-blood';

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarize(latencies) {
  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    count: sorted.length,
    min: sorted[0] ?? 0,
    median: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    max: sorted[sorted.length - 1] ?? 0,
  };
}

async function startServer(t) {
  const dir = await mkdtemp(join(tmpdir(), 'autoskill-worker-stress-'));
  const child = spawn(BIN, ['serve', '0', '0', dir], {
    env: { ...process.env, AUTOSKILL_DATA_DIR: dir, AUTOSKILL_HOST_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.pid && child.kill()) {
      await once(child, 'close');
    }
    await rm(dir, { recursive: true, force: true });
  });
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(8000) });
  const base = 'http://127.0.0.1:' + JSON.parse(line).port;

  async function req(path, { method = 'GET', body } = {}) {
    const t0 = performance.now();
    const res = await fetch(base + path, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    const elapsedMs = performance.now() - t0;
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text, elapsedMs };
  }

  return { dir, base, req };
}

test('concurrent /api/state-revision and /api/tasks stay well below 100ms median and P95', async (t) => {
  const { req } = await startServer(t);

  const proj = await req('/api/projects', {
    method: 'POST',
    body: { id: 'p_stress', name: 'stress', base_url: 'http://127.0.0.1:9' },
  });
  assert.equal(proj.status, 200, proj.text);

  // Create 6 tasks before measuring query latency.
  for (let i = 1; i <= 6; i++) {
    const created = await req('/api/tasks', {
      method: 'POST',
      body: {
        id: `t_stress_${i}`,
        project_id: 'p_stress',
        title: `Stress Task ${i}`,
        enabled: false,
        rule: { kind: 'manual' },
      },
    });
    assert.equal(created.status, 200, created.text);
  }

  // Warm up connection/server once.
  assert.equal((await req('/api/state-revision')).status, 200);
  assert.equal((await req('/api/tasks')).status, 200);

  const waves = 6;
  const concurrency = 6; // 6 * 6 = 36 samples per endpoint (>= 30)
  const revLatencies = [];
  const taskLatencies = [];

  for (let w = 0; w < waves; w++) {
    const jobs = [];
    for (let c = 0; c < concurrency; c++) {
      jobs.push(
        req('/api/state-revision').then((r) => {
          assert.equal(r.status, 200, r.text);
          assert.equal(typeof r.json?.revision, 'number');
          revLatencies.push(r.elapsedMs);
        }),
      );
      jobs.push(
        req('/api/tasks').then((r) => {
          assert.equal(r.status, 200, r.text);
          assert.equal(r.json?.total, 6);
          taskLatencies.push(r.elapsedMs);
        }),
      );
    }
    await Promise.all(jobs);
  }

  const revStats = summarize(revLatencies);
  const taskStats = summarize(taskLatencies);
  console.log(
    `[worker-stress] /api/state-revision n=${revStats.count} min=${revStats.min.toFixed(2)}ms median=${revStats.median.toFixed(2)}ms p95=${revStats.p95.toFixed(2)}ms max=${revStats.max.toFixed(2)}ms`,
  );
  console.log(
    `[worker-stress] /api/tasks n=${taskStats.count} min=${taskStats.min.toFixed(2)}ms median=${taskStats.median.toFixed(2)}ms p95=${taskStats.p95.toFixed(2)}ms max=${taskStats.max.toFixed(2)}ms`,
  );

  assert.ok(revStats.count >= 30);
  assert.ok(taskStats.count >= 30);
  assert.ok(revStats.median < 100, `state-revision median ${revStats.median}ms >= 100ms`);
  assert.ok(revStats.p95 < 100, `state-revision p95 ${revStats.p95}ms >= 100ms`);
  assert.ok(taskStats.median < 100, `tasks median ${taskStats.median}ms >= 100ms`);
  assert.ok(taskStats.p95 < 100, `tasks p95 ${taskStats.p95}ms >= 100ms`);
});

test('concurrent PATCH /api/tasks/:id with stale expected_revision returns 409 and zero miswrites', async (t) => {
  const { req } = await startServer(t);

  const proj = await req('/api/projects', {
    method: 'POST',
    body: { id: 'p_cas', name: 'cas', base_url: 'http://127.0.0.1:9' },
  });
  assert.equal(proj.status, 200, proj.text);

  const created = await req('/api/tasks', {
    method: 'POST',
    body: {
      id: 't_cas',
      project_id: 'p_cas',
      title: 'Initial Title',
      enabled: false,
      rule: { kind: 'manual' },
    },
  });
  assert.equal(created.status, 200, created.text);
  const rev0 = created.json.revision;

  // Fire 10 concurrent PATCHes all claiming expected_revision = rev0.
  const race = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      req('/api/tasks/t_cas', {
        method: 'PATCH',
        body: { title: `Winner_${i}`, expected_revision: rev0 },
      }),
    ),
  );
  const winners = race.filter((r) => r.status === 200);
  const conflicts = race.filter((r) => r.status === 409);

  assert.equal(winners.length, 1, `expected exactly 1 winner, got ${winners.length}`);
  assert.equal(conflicts.length, 9, `expected 9 conflicts, got ${conflicts.length}`);
  for (const c of conflicts) {
    assert.equal(c.json?.error, 'task_revision_changed', c.text);
  }

  const winningTitle = winners[0].json.title;
  const afterRace = await req('/api/tasks');
  assert.equal(afterRace.status, 200);
  const saved = afterRace.json.items.find((item) => item.id === 't_cas');
  assert.ok(saved);
  assert.equal(saved.revision, rev0 + 1);
  assert.equal(saved.title, winningTitle);

  // Follow-up batch of 5 stale PATCHes must all be rejected with 409 and zero miswrites.
  const staleBatch = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      req('/api/tasks/t_cas', {
        method: 'PATCH',
        body: { title: `Stale_${i}`, expected_revision: rev0 },
      }),
    ),
  );
  for (const r of staleBatch) {
    assert.equal(r.status, 409, r.text);
    assert.equal(r.json?.error, 'task_revision_changed', r.text);
  }

  const afterStale = await req('/api/tasks');
  assert.equal(afterStale.status, 200);
  const unchanged = afterStale.json.items.find((item) => item.id === 't_cas');
  assert.equal(unchanged.revision, rev0 + 1);
  assert.equal(unchanged.title, winningTitle);
});

test('active slow worker load: /api/state-revision & /api/tasks stay <100ms p95, 10x Idempotency-Key dedup, PUT /api/settings preserves lease, mid-batch cancel', async (t) => {
  const { createServer } = await import('node:http');
  const { DatabaseSync } = await import('node:sqlite');

  let slowHits = 0;
  let slowRelease;
  const slowStarted = new Promise((res) => { slowRelease = res; });
  let batchStartedResolve;
  const batchStarted = new Promise((res) => { batchStartedResolve = res; });
  let batchEndResponse = null;
  const sockets = [];
  const target = createServer((q, r) => {
    slowHits++;
    sockets.push(r);
    if (q.url === '/slow') {
      slowRelease();
      setTimeout(() => { if (!r.destroyed) r.end('ok'); }, 900);
    } else if (q.url === '/batch-slow') {
      batchStartedResolve();
      const timer = setTimeout(() => { if (!r.destroyed) r.end('ok'); }, 2000);
      batchEndResponse = () => {
        clearTimeout(timer);
        if (!r.destroyed) r.end('ok');
      };
    } else {
      r.end('ok');
    }
  });
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  t.after(() => {
    for (const s of sockets) { try { s.destroy(); } catch {} }
    target.close();
  });

  const { dir, req } = await startServer(t);
  const port = target.address().port;
  await req('/api/projects', { method: 'POST', body: { id: 'p_async', name: 'async', base_url: `http://127.0.0.1:${port}` } });
  await req('/api/cases', { method: 'POST', body: { id: 'c_slow', title: 'slow', project_id: 'p_async', kind: 'api', api: { path: '/slow', expect_contains: ['ok'] } } });
  await req('/api/cases', { method: 'POST', body: { id: 'c_b1', title: 'b1', project_id: 'p_async', kind: 'api', api: { path: '/batch-slow', expect_contains: ['ok'] } } });
  await req('/api/cases', { method: 'POST', body: { id: 'c_b2', title: 'b2', project_id: 'p_async', kind: 'api', api: { path: '/fast-after-cancel', expect_contains: ['ok'] } } });
  await req('/api/tasks', { method: 'POST', body: { id: 't_slow', project_id: 'p_async', title: 'slow', case_ids: ['c_slow'] } });
  await req('/api/tasks', { method: 'POST', body: { id: 't_batch', project_id: 'p_async', title: 'batch', case_ids: ['c_b1', 'c_b2'] } });

  // 10x concurrent POST /api/tasks/t_slow/run with identical Idempotency-Key -> 1 job, 1 run, 1 HTTP hit.
  const burst = await Promise.all(
    Array.from({ length: 10 }, () =>
      req('/api/tasks/t_slow/run', {
        method: 'POST',
        body: { idempotency_key: 'ik-stress-10x' },
      }),
    ),
  );
  const jobIds = new Set(burst.map((r) => r.json?.job_id));
  const runIds = new Set(burst.map((r) => r.json?.id));
  for (const r of burst) {
    assert.equal(r.status, 202, r.text);
  }
  const enqSummary = summarize(burst.map((r) => r.elapsedMs));
  console.log(`[worker-stress-active] 10x enqueue burst median=${enqSummary.median.toFixed(2)}ms p95=${enqSummary.p95.toFixed(2)}ms`);
  assert.ok(enqSummary.median < 400, `enqueue median too high: ${enqSummary.median}ms`);
  assert.equal(jobIds.size, 1, `expected 1 job_id across 10x burst, got ${jobIds.size}`);
  assert.equal(runIds.size, 1, `expected 1 run_id across 10x burst, got ${runIds.size}`);

  // Wait until the slow worker is actively executing inside /slow.
  await Promise.race([slowStarted, new Promise((_, rej) => setTimeout(() => rej(new Error('slow target not hit')), 5000))]);
  const db = new DatabaseSync(join(dir, 'autoskill.db'), { readOnly: true });
  const midRow = db.prepare('SELECT worker_status, claim_token, lease_until_ms FROM autoskill_tasks WHERE id = ?').get('t_slow');
  db.close();
  assert.equal(midRow.worker_status, 'running');
  assert.ok(midRow.claim_token !== '');
  assert.ok(Number(midRow.lease_until_ms) > 0);

  // PUT /api/settings while worker is running must NOT erase active lease cols (S2 + S5).
  const setRes = await req('/api/settings', { method: 'PUT', body: { theme: 'dark' } });
  assert.equal(setRes.status, 200, setRes.text);
  const db2 = new DatabaseSync(join(dir, 'autoskill.db'), { readOnly: true });
  const afterSetRow = db2.prepare('SELECT worker_status, claim_token, lease_until_ms FROM autoskill_tasks WHERE id = ?').get('t_slow');
  db2.close();
  assert.equal(afterSetRow.worker_status, 'running');
  assert.equal(afterSetRow.claim_token, midRow.claim_token);
  assert.equal(Number(afterSetRow.lease_until_ms), Number(midRow.lease_until_ms));

  // Measure /api/state-revision & /api/tasks while slow worker is STILL blocked in /slow!
  const revLat = [];
  const taskLat = [];
  for (let i = 0; i < 30; i++) {
    const [r1, r2] = await Promise.all([req('/api/state-revision'), req('/api/tasks')]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    revLat.push(r1.elapsedMs);
    taskLat.push(r2.elapsedMs);
  }
  const rs = summarize(revLat);
  const ts = summarize(taskLat);
  console.log(`[worker-stress-active] /api/state-revision median=${rs.median.toFixed(2)}ms p95=${rs.p95.toFixed(2)}ms`);
  console.log(`[worker-stress-active] /api/tasks median=${ts.median.toFixed(2)}ms p95=${ts.p95.toFixed(2)}ms`);
  assert.ok(rs.p95 < 100, `active state-revision p95 ${rs.p95}ms >= 100ms`);
  assert.ok(ts.p95 < 100, `active tasks p95 ${ts.p95}ms >= 100ms`);

  // Wait for slow job to finish cleanly and confirm exactly 1 HTTP hit.
  const jid = [...jobIds][0];
  let job;
  for (let i = 0; i < 60; i++) {
    job = await req(`/api/tasks/jobs/${jid}`);
    assert.equal(job.text.includes('claim_token'), false, 'claim_token must be redacted');
    if (job.json?.status === 'passed') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(job.json?.status, 'passed');
  assert.equal(slowHits, 1);

  // Mid-batch cancel: enqueue 2-case batch, wait until case 1 is actually in flight, cancel -> case 2 never executes.
  const hitsBefore = slowHits;
  const bEnq = await req('/api/tasks/t_batch/run', { method: 'POST', body: {} });
  assert.equal(bEnq.status, 202, bEnq.text);
  await Promise.race([batchStarted, new Promise((_, rej) => setTimeout(() => rej(new Error('batch-slow not hit')), 5000))]);
  const cRes = await req(`/api/tasks/jobs/${bEnq.json.job_id}/cancel`, { method: 'POST', body: {} });
  assert.equal(cRes.status, 200, cRes.text);
  assert.equal(cRes.json?.status, 'cancelled');
  batchEndResponse?.();
  await new Promise((r) => setTimeout(r, 150));
  const afterCancel = await req(`/api/tasks/jobs/${bEnq.json.job_id}`);
  assert.equal(afterCancel.json?.status, 'cancelled');
  assert.equal(slowHits, hitsBefore + 1, 'second case in batch must NOT execute after cancel');
});
