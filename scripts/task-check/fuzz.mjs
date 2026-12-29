import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { startOperation } from '../../frontend/js/start-operation.js';
import { actions, trace } from './live.mjs';

function loadTool(pkgName) {
  const candidates = [
    process.env.TASK_TOOLS,
    join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'autoskill-task-tools'),
    '/tmp/tools/npm',
    process.cwd(),
  ].filter(Boolean);
  for (const dir of candidates) {
    const pkgPath = resolve(dir, 'package.json');
    if (!existsSync(pkgPath)) continue;
    try {
      return createRequire(pkgPath)(pkgName);
    } catch {
      // Try next local candidate.
    }
  }
  console.error(
    `ERROR: Unable to load '${pkgName}'. TASK_TOOLS is ${process.env.TASK_TOOLS ? `'${process.env.TASK_TOOLS}'` : 'unset'}.`,
  );
  console.error(`Checked: ${candidates.join(', ')}`);
  console.error('Set TASK_TOOLS to a directory containing node_modules/' + pkgName + ' or run: bash scripts/check-tasks.sh tools --online');
  process.exit(1);
}

const fc = loadTool('fast-check');
const seed = Number(process.env.SEED ?? 424242);
const numRuns = Number(process.env.RUNS ?? 40);
const path = process.env.REPLAY;
assert.ok(Number.isSafeInteger(seed) && Number.isSafeInteger(numRuns) && numRuns > 0);
const tasks = {
  lifecycle: fc.property(fc.array(fc.constantFrom(...actions), { minLength: 1, maxLength: 10 }),
    async ops => { await trace(ops); }),
  ...Object.fromEntries(['edit', 'invalid'].map(last => [last, fc.property(
    fc.array(fc.constantFrom('restore', 'stale', 'pause', 'enable', 'manual', 'create'))
      .map(middle => ['manual', ...middle, last]),
    async ops => { await trace(ops); },
  )])),
  frontend_coalesce: fc.property(fc.scheduler(), fc.array(fc.record({
    key: fc.constantFrom('A', 'B'), fail: fc.boolean(),
  }), { minLength: 2, maxLength: 12 }), async (s, calls) => {
    const pending = new Map();
    const invoked = [];
    const owners = [];
    // Both call arrival and completion are scheduled. No wall-clock timing.
    const jobs = calls.map(({ key, fail }, i) => s.schedule(Promise.resolve(), 'start ' + i).then(async () => {
      const result = startOperation(key, () => {
        invoked.push(i);
        return s.schedule(Promise.resolve(i), 'finish ' + i).then(n => {
          if (fail) throw n;
          return n;
        });
      });
      const owner = pending.get(key);
      if (owner) assert.equal(result, owner);
      else {
        owners.push(i);
        pending.set(key, result);
        const done = () => pending.delete(key);
        result.then(done, done);
      }
      const value = await result.then(n => ({ n, failed: false }), n => ({ n, failed: true }));
      assert.equal(calls[value.n].key, key);
      assert.equal(value.failed, calls[value.n].fail);
      if (!owner) assert.equal(value.n, i);
    }));
    const completed = Promise.allSettled(jobs);
    await s.waitIdle();
    assert.equal(s.count(), 0);
    for (const job of await completed) if (job.status === 'rejected') throw job.reason;
    assert.deepEqual(invoked, owners);
    assert.equal(pending.size, 0);
  }),
  worker_interleave: fc.property(fc.scheduler(), fc.array(fc.record({
    kind: fc.constantFrom('enqueue_same', 'enqueue_other_proj', 'cancel', 'pause', 'resume', 'status'),
  }), { minLength: 3, maxLength: 10 }), async (s, ops) => {
    // Deterministic interleaving against a real Blood serve instance (AUTOSKILL_TASK_WORKER_EMBED=0).
    const { spawn } = await import('node:child_process');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { createInterface } = await import('node:readline');
    const { once } = await import('node:events');
    const bin = process.env.AUTOSKILL_BLOOD_BIN;
    assert.ok(bin, 'AUTOSKILL_BLOOD_BIN must be set for worker_interleave');
    const dir = mkdtempSync(join(tmpdir(), 'autoskill-fuzz-wi-'));
    const child = spawn(bin, ['serve', '0', '0', dir], {
      env: { ...process.env, AUTOSKILL_DATA_DIR: dir, AUTOSKILL_HOST_TOKEN: '', AUTOSKILL_TASK_WORKER_EMBED: '0' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      const rl = createInterface({ input: child.stdout });
      const [line] = await once(rl, 'line', { signal: AbortSignal.timeout(8000) });
      const base = `http://127.0.0.1:${JSON.parse(line).port}`;
      const call = async (p, method = 'GET', body, headers = {}) => {
        const res = await fetch(base + p, {
          method,
          headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(8000),
        });
        const text = await res.text();
        let json = null; try { json = JSON.parse(text); } catch {}
        return { status: res.status, json, text };
      };
      await call('/api/projects', 'POST', { id: 'p1', name: 'p1', base_url: 'http://127.0.0.1:9' });
      await call('/api/projects', 'POST', { id: 'p2', name: 'p2', base_url: 'http://127.0.0.1:9' });
      await call('/api/cases', 'POST', { id: 'c1', title: 'c1', project_id: 'p1', kind: 'api', api: { path: '/x', expect_contains: ['ok'] } });
      await call('/api/cases', 'POST', { id: 'c2', title: 'c2', project_id: 'p2', kind: 'api', api: { path: '/x', expect_contains: ['ok'] } });
      await call('/api/tasks', 'POST', { id: 't1', project_id: 'p1', title: 't1', case_ids: ['c1'] });
      await call('/api/tasks', 'POST', { id: 't2', project_id: 'p2', title: 't2', case_ids: ['c2'] });

      const p1JobIds = new Set();
      let cancelledSeen = false;
      const jobs = ops.map((op, i) => s.schedule(Promise.resolve(), `${op.kind}_${i}`).then(async () => {
        if (op.kind === 'enqueue_same') {
          const r = await call('/api/tasks/t1/run', 'POST', {}, { 'Idempotency-Key': 'ik-fuzz-1' });
          assert.ok([202, 503].includes(r.status), r.text);
          if (r.status === 202) p1JobIds.add(r.json.job_id);
        } else if (op.kind === 'enqueue_other_proj') {
          const r = await call('/api/tasks/t2/run', 'POST', {}, { 'Idempotency-Key': 'ik-fuzz-1' });
          assert.ok([202, 503].includes(r.status), r.text);
        } else if (op.kind === 'cancel') {
          const r = await call('/api/tasks/t1/cancel', 'POST', {});
          assert.ok([200, 404, 409].includes(r.status), r.text);
          if (r.status === 200) cancelledSeen = true;
        } else if (op.kind === 'pause') {
          const r = await call('/api/tasks/worker/pause', 'POST', { reason: 'fuzz' });
          assert.equal(r.status, 200, r.text);
        } else if (op.kind === 'resume') {
          const r = await call('/api/tasks/worker/resume', 'POST', {});
          assert.equal(r.status, 200, r.text);
        } else {
          const r = await call('/api/tasks/queue');
          assert.equal(r.status, 200, r.text);
          assert.equal(r.text.includes('claim_token'), false);
        }
      }));
      await s.waitIdle();
      await Promise.all(jobs);
      // Same (project, idempotency_key) creates AT MOST 1 distinct job_id across all interleavings.
      assert.ok(p1JobIds.size <= 1, `expected <=1 job_id for p1+ik-fuzz-1, got ${p1JobIds.size}`);
      if (cancelledSeen) {
        const st = await call('/api/tasks/t1/status');
        assert.equal(st.json?.latest_job?.status, 'cancelled');
      }
    } finally {
      child.kill('SIGTERM');
      await once(child, 'close').catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }),
};
const selected = process.argv[2] ? [process.argv[2]] : Object.keys(tasks);
if (path && selected.length !== 1) throw Error('REPLAY requires one property name');
for (const name of selected) {
  assert.ok(Object.hasOwn(tasks, name), name);
  console.log('fast-check', fc.__version, name, { seed, numRuns, path });
  try {
    await fc.assert(tasks[name], { seed, numRuns, ...(path ? { path, endOnFailure: true } : {}) });
    console.log('PASS', name);
  } catch (error) {
    console.error(name, error.message, error.cause ?? '');
    process.exitCode = 1;
  }
}
