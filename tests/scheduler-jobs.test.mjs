import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as runner from '../skills/autoskill/app/autoskill/runner.mjs';
import * as deliveries from '../skills/autoskill/app/autoskill/server/deliveries.mjs';
import * as jobs from '../skills/autoskill/app/autoskill/server/jobs.mjs';
import * as scheduler from '../skills/autoskill/app/autoskill/server/scheduler.mjs';

function makeWorkspace(t, prefix = 'autoskill-sched-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const prevWorkspace = process.env.AUTOSKILL_WORKSPACE;
  const prevIdle = process.env.AUTOSKILL_QUEUE_IDLE_SECONDS;
  process.env.AUTOSKILL_WORKSPACE = dir;
  process.env.AUTOSKILL_QUEUE_IDLE_SECONDS = '0.1';
  t.after(() => {
    if (prevWorkspace === undefined) delete process.env.AUTOSKILL_WORKSPACE;
    else process.env.AUTOSKILL_WORKSPACE = prevWorkspace;
    if (prevIdle === undefined) delete process.env.AUTOSKILL_QUEUE_IDLE_SECONDS;
    else process.env.AUTOSKILL_QUEUE_IDLE_SECONDS = prevIdle;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function waitFor(predicate, timeoutMs = 15_000, message = 'condition timed out') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await delay(40);
  }
  throw new Error(message);
}

test('scheduler describe and nextDue support interval, daily, weekly and once rules', () => {
  assert.equal(scheduler.describe({ kind: 'interval', minutes: 15 }), '每 15 分钟');
  assert.equal(scheduler.describe({ kind: 'interval', minutes: 120 }), '每 2 小时');
  assert.equal(scheduler.describe({ kind: 'daily', time: '09:30' }), '每天 09:30');
  assert.equal(scheduler.describe({ kind: 'weekly', days: [0, 1, 2, 3, 4], time: '08:00' }), '每周工作日 08:00');
  assert.equal(scheduler.describe({ kind: 'weekly', days: [5, 6], time: '10:00' }), '每周 周六、周日 10:00');
  assert.equal(scheduler.describe({ kind: 'at', at: '2026-06-01T12:00:00+08:00' }), '仅一次');

  const now = new Date('2026-05-01T10:00:00Z');
  const nextInterval = scheduler.nextDue({ kind: 'interval', minutes: 30 }, now, now);
  assert.equal(nextInterval.getTime() - now.getTime(), 30 * 60 * 1000);
});

test('scheduler CRUD supports idempotency receipts, optimistic revision lock, enable toggle and delete', (t) => {
  makeWorkspace(t);
  database.init();
  const project = projects.createProject('定时项目', 'http://127.0.0.1:8790');
  const c1 = builder.api_case('TC-SCH-001', '检查状态', 'GET', '/health', { status: 200 });
  projects.saveCases(project.id, [c1]);

  const spec = {
    title: '每日巡检',
    project_id: project.id,
    case_ids: [c1.id],
    rule: { kind: 'daily', time: '08:00' },
    idempotency_key: 'idem-create-1',
  };
  const created = scheduler.create(spec);
  assert.equal(created.revision, 1);
  assert.equal(created.enabled, true);

  const duplicate = scheduler.create(spec);
  assert.equal(duplicate.id, created.id);

  assert.throws(
    () => scheduler.create({ ...spec, title: '另一名称', idempotency_key: 'idem-create-1' }),
    /相同幂等键/,
  );

  const updated = scheduler.update(created.id, {
    title: '高频巡检',
    rule: { kind: 'interval', minutes: 10 },
    expected_revision: 1,
  });
  assert.equal(updated.revision, 2);
  assert.equal(updated.title, '高频巡检');

  assert.throws(
    () => scheduler.setEnabled(created.id, false, { expectedRevision: 1 }),
    /已被其他会话修改/,
  );

  const paused = scheduler.setEnabled(created.id, false, { expectedRevision: 2 });
  assert.equal(paused.enabled, false);
  assert.equal(paused.next_due, null);

  assert.equal(scheduler.listAll([project.id]).length, 1);
  scheduler.deleteTask(created.id);
  assert.equal(scheduler.listAll([project.id]).length, 0);
});

test('scheduler fire, runNow and tick respect overlap skip policy when a run is active', async (t) => {
  makeWorkspace(t);
  database.init();
  const project = projects.createProject('重入策略项目', 'http://127.0.0.1:8790');
  const c1 = builder.api_case('TC-OV-001', '接口检查', 'GET', '/ok', { status: 200 });
  projects.saveCases(project.id, [c1]);

  const task = scheduler.create({
    title: '重叠跳过测试',
    project_id: project.id,
    case_ids: [c1.id],
    rule: { kind: 'interval', minutes: 5 },
    overlap: 'skip',
  });

  const firstRun = await scheduler.runNow(task.id, { idempotencyKey: 'run-now-1' });
  assert.equal(firstRun.status, 'Queued');
  const dupRun = await scheduler.runNow(task.id, { idempotencyKey: 'run-now-1' });
  assert.equal(dupRun.id, firstRun.id);

  // Move next_due into the past so tick() sees it as due while firstRun is still Queued.
  const past = new Date(Date.now() - 60_000).toISOString().replace(/Z$/, '+00:00');
  database.execute('UPDATE tasks SET next_due = ? WHERE id = ?', [past, task.id]);

  const ticked = await scheduler.tick(new Date());
  assert.deepEqual(ticked, []);
  const occ = database.one("SELECT status, reason FROM schedule_occurrences WHERE task_id = ? AND status = 'skipped'", [task.id]);
  assert.ok(occ);
  assert.match(occ.reason, /重叠策略跳过/);
});

test('deliveries lifecycle covers claim, release, lease expiration to unknown, resolve retry and ack', (t) => {
  makeWorkspace(t);
  database.init();
  const ts = database.now();
  const taskId = database.newId('task');
  const occId = database.newId('occurrence');
  const delId = database.newId('del');
  database.insert('schedule_occurrences', {
    id: occId,
    task_id: taskId,
    revision: 1,
    due_at: ts,
    status: 'awaiting_host',
    created_at: ts,
  });
  database.insert('host_outbox', {
    id: delId,
    task_id: taskId,
    occurrence_id: occId,
    host: 'dsh',
    payload: JSON.stringify({ run_id: 'RUN-1' }),
    state: 'pending',
    created_at: ts,
    updated_at: ts,
  });

  const initial = deliveries.pendingDeliveries('dsh');
  assert.equal(initial.total, 1);

  const claimed = deliveries.claimDelivery(delId, 'worker-A', { leaseSeconds: 60 });
  assert.equal(claimed.state, 'dispatching');
  assert.ok(claimed.token);

  const otherClaim = deliveries.claimDelivery(delId, 'worker-B', { leaseSeconds: 60 });
  assert.equal(otherClaim.token, '');

  const released = deliveries.releaseDelivery(delId, claimed.token, '宿主忙碌稍后重试');
  assert.equal(released.state, 'pending');

  const _claimedAgain = deliveries.claimDelivery(delId, 'worker-A', { leaseSeconds: 60 });
  const expiredAt = new Date(Date.now() - 5000).toISOString().replace(/Z$/, '+00:00');
  database.execute('UPDATE host_outbox SET lease_until = ? WHERE id = ?', [expiredAt, delId]);

  const afterExpire = deliveries.pendingDeliveries('dsh');
  assert.equal(afterExpire.items[0].state, 'unknown');

  const resolvedRetry = deliveries.resolveDelivery(delId, { retry: true, reason: '宿主未收到请求' });
  assert.equal(resolvedRetry.state, 'pending');

  const finalClaim = deliveries.claimDelivery(delId, 'worker-C', { leaseSeconds: 60 });
  const acked = deliveries.ackDelivery(delId, finalClaim.token, { message_id: 'msg-123' });
  assert.equal(acked.state, 'delivered');
  assert.equal(deliveries.pendingDeliveries('dsh').total, 0);
});

test('jobs.ensureWorker launches detached worker that locks queue-worker.lock and finishes queued run', async (t) => {
  const workspace = makeWorkspace(t, 'autoskill-worker-');
  const biz = createServer((_req, res) => {
    const body = Buffer.from(JSON.stringify({ ok: true }));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(body.length) });
    res.end(body);
  });
  await new Promise((done) => biz.listen(0, '127.0.0.1', done));
  const bizOrigin = `http://127.0.0.1:${biz.address().port}`;
  t.after(async () => {
    await new Promise((done) => {
      biz.close(() => done());
      biz.closeIdleConnections?.();
    });
  });

  database.init();
  const project = projects.createProject('队列测试项目', bizOrigin);
  const c1 = builder.api_case('TC-JOB-001', '检查接口通过', 'GET', '/health', { status: 200, json_equals: { '/ok': true } });
  projects.saveCases(project.id, [c1]);

  const prepared = await runner.prepare(project.id, [c1.id], 'playwright', { trigger: 'manual' });
  const queued = await runner.enqueue(prepared);
  assert.equal(queued.status, 'Queued');

  const started = jobs.ensureWorker();
  assert.ok(started.status === 'started' || started.status === 'running', JSON.stringify(started));
  const workerStateFile = join(paths.localPath(), 'queue-worker.json');
  assert.equal(existsSync(workerStateFile), true);
  const workerPid = JSON.parse(readFileSync(workerStateFile, 'utf8')).pid;
  t.after(() => {
    if (workerPid && runner.processAlive(workerPid)) {
      try {
        process.kill(workerPid, 'SIGTERM');
      } catch {
        // Already exited.
      }
    }
  });

  const finished = await waitFor(() => {
    const row = database.one('SELECT status FROM runs WHERE id = ?', [queued.id]);
    return row && database.FINISHED.includes(row.status) ? row : null;
  }, 15_000, `Queued run ${queued.id} did not reach terminal status in workspace ${workspace}`);
  assert.equal(finished.status, 'Pass');

  await waitFor(
    () => !existsSync(workerStateFile) && (!workerPid || !runner.processAlive(workerPid)),
    10_000,
    'Detached queue worker did not exit cleanly after becoming idle',
  );
});
