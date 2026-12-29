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
