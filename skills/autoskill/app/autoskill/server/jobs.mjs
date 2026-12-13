// Run queue: start queued runs in their own processes, fire schedules, notice dead runs.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as database from '../database.mjs';
import * as deletion from '../deletion.mjs';
import * as executionInputs from '../execution-inputs.mjs';
import { isFile } from '../files.mjs';
import { withMaintenance, withNamedLock } from '../locking.mjs';
import { tryLock } from '../native-locks.mjs';
import * as paths from '../paths.mjs';
import * as projects from '../projects.mjs';
import { buildRegressionExecutionOrder } from '../regression/scheduler.mjs';
import * as runner from '../runner.mjs';
import * as runtimeIdentity from '../runtime-identity.mjs';
import * as runtimeLog from '../runtime-log.mjs';
import * as syncImport from '../sync-import.mjs';
import * as taskReports from '../task-reports.mjs';
import * as scheduler from './scheduler.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const SLEEP_INT = new Int32Array(new SharedArrayBuffer(4));

export const _dispatchers = new Map();
const _executors = new Map();
let _inProcessWorkers = 0;
const _workerWakeWaiters = new Set();

export function wakeWorkers() {
  for (const wake of _workerWakeWaiters) wake();
  _workerWakeWaiters.clear();
}
let checkpointAfter = 0;

function sleepSync(ms) {
  Atomics.wait(SLEEP_INT, 0, 0, Math.max(1, ms));
}

function stateFile() {
  return join(paths.localPath(), 'queue-worker.json');
}

function readState() {
  try {
    const val = JSON.parse(readFileSync(stateFile(), 'utf8'));
    return val && typeof val === 'object' && Number.isInteger(val.pid) ? val : {};
  } catch {
    return {};
  }
}

function unlinkQuiet(file) {
  try {
    unlinkSync(file);
  } catch {
    // Ignore missing/locked files.
  }
}

function withWorkerLock(callback) {
  const local = paths.localPath();
  mkdirSync(local, { recursive: true });
  const release = tryLock(join(local, 'queue-worker.lock'), true);
  if (!release) return callback(false);
  try {
    return callback(true);
  } finally {
    release();
  }
}

function launchDispatcher(token) {
  const baseOpts = {
    cwd: paths.APP,
    env: paths.childEnv(),
    stdio: 'ignore',
    windowsHide: true,
  };
  let child;
  try {
    child = spawn(process.execPath, [THIS_FILE, '--token', token], { ...baseOpts, detached: true });
  } catch (err) {
    if (process.platform === 'win32' && (err?.code === 'EACCES' || err?.code === 'EPERM')) {
      child = spawn(process.execPath, [THIS_FILE, '--token', token], { ...baseOpts, detached: false });
    } else {
      throw err;
    }
  }
  const entry = { child, pid: child.pid, exited: false, status: null };
  child.once('exit', (code) => {
    entry.exited = true;
    entry.status = code;
  });
  child.unref();
  _dispatchers.set(child.pid, entry);
  return entry;
}

function reapExecutors() {
  for (const [pid, entry] of _executors.entries()) {
    if (entry.exitCode !== null || entry.signalCode !== null || !runner.processAlive(pid)) {
      _executors.delete(pid);
    }
  }
  return _executors.size > 0;
}

async function handleSpawnFailure(runId, token, error) {
  runtimeLog.error('runner', 'run.spawn_failed', { exc: error, run_id: runId });
  database.execute(
    "UPDATE runs SET status = CASE WHEN cancel = 1 THEN 'Cancelled' ELSE 'Blocked' END, "
    + "reason = CASE WHEN cancel = 1 THEN '' ELSE ? END, finished_at = ?, claim_token = '', pid = NULL "
    + "WHERE id = ? AND status = 'Running' AND claim_token = ?",
    [`无法启动运行进程：${error?.name || 'Error'}`, database.now(), runId, token],
  );
  const current = database.one('SELECT * FROM runs WHERE id = ?', [runId]);
  if (current && !current.delete_requested) {
    await runner.syncPlan(current);
    taskReports.forRun(runId);
  }
}

async function spawnRun(runId) {
  const token = randomUUID().replaceAll('-', '');
  if (!database.claimRun(runId, process.pid, runner.parallelLimit(), token)) {
    return null;
  }
  let child;
  try {
    child = spawn(process.execPath, [THIS_FILE, '--exec-run', runId, token], {
      cwd: paths.APP,
      env: paths.childEnv(),
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch (error) {
    await handleSpawnFailure(runId, token, error);
    return null;
  }
  _executors.set(child.pid, child);
  child.once('exit', () => {
    _executors.delete(child.pid);
    wakeWorkers();
  });
  const owner = runtimeIdentity.current(child.pid);
  const ownerJson = `{${Object.entries(owner).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ')}}`;
  database.execute(
    "UPDATE runs SET pid = ?, owner_identity = ? WHERE id = ? AND status = 'Running' AND claim_token = ?",
    [child.pid, ownerJson, runId, token],
  );
  return child.pid;
}

function reapDispatchers() {
  for (const [pid, entry] of _dispatchers.entries()) {
    if (entry.exited || !runner.processAlive(pid)) {
      _dispatchers.delete(pid);
    }
  }
}

function checkExistingWorkerOrLock() {
  let freeLock = false;
  const early = withWorkerLock((free) => {
    freeLock = free;
    const state = readState();
    if (!free && runner.processAlive(state.pid)) {
      return { status: 'running', pid: state.pid, reason: '' };
    }
    if (free) unlinkQuiet(stateFile());
    return null;
  });
  return { early, freeLock };
}

function tryStartOrConfirmDispatcher(entry, token) {
  if (entry === null) {
    const { early, freeLock } = checkExistingWorkerOrLock();
    if (early) return { done: early, entry: null };
    if (!freeLock) return { done: null, entry: null };
    try {
      return { done: null, entry: launchDispatcher(token) };
    } catch (error) {
      runtimeLog.error('worker', 'worker.start_failed', { exc: error });
      return { done: { status: 'unavailable', pid: null, reason: `后台队列无法启动：${error.name || 'Error'}` }, entry: null };
    }
  }
  const state = readState();
  if (state.token === token && runner.processAlive(state.pid) && !entry.exited) {
    return { done: { status: 'started', pid: state.pid, reason: '' }, entry };
  }
  return { done: null, entry };
}

function pollEnsureWorkerStartup() {
  const preState = readState();
  if (preState.pid === process.pid) {
    return { status: 'running', pid: preState.pid, reason: '' };
  }
  const deadline = performance.now() + 10_000;
  const token = randomUUID().replaceAll('-', '');
  let entry = null;
  while (performance.now() < deadline) {
    const step = tryStartOrConfirmDispatcher(entry, token);
    if (step.done) return step.done;
    entry = step.entry;
    if (entry !== null && (entry.exited || !runner.processAlive(entry.pid))) {
      runtimeLog.error('worker', 'worker.start_failed', { status: entry.status, err: '后台队列在启动期间退出' });
      return { status: 'unavailable', pid: null, reason: '后台队列在启动期间退出；运行已保存，可重试启动现有队列' };
    }
    sleepSync(20);
  }
  runtimeLog.error('worker', 'worker.start_failed', { err: '后台队列启动未确认' });
  return { status: 'unavailable', pid: null, reason: '后台队列启动未确认；运行已保存，可重试启动现有队列' };
}

export function ensureWorker() {
  if (_inProcessWorkers > 0) {
    return { status: 'running', pid: process.pid, reason: '' };
  }
  reapDispatchers();
  return withNamedLock('queue-dispatcher', 'startup', pollEnsureWorkerStartup);
}

function hasPending() {
  return withMaintenance(paths.workspace(), () => Boolean(
    database.one("SELECT id FROM runs WHERE status IN ('Queued', 'Running') OR delete_requested = 1 LIMIT 1")
    || database.one("SELECT id FROM tasks WHERE enabled = 1 AND kind != 'maintenance' LIMIT 1"),
  ));
}

function idleSeconds() {
  const parsed = Number.parseFloat(process.env.AUTOSKILL_QUEUE_IDLE_SECONDS ?? '3');
  return Number.isFinite(parsed) ? Math.max(0.1, parsed) : 3.0;
}

function shouldExitOnIdle(idleSince) {
  if ((performance.now() - idleSince) / 1000 < idleSeconds()) return false;
  return withNamedLock('queue-dispatcher', 'startup', () => {
    if (!hasPending() && !runner.reapChildren() && !reapExecutors()) {
      unlinkQuiet(stateFile());
      return true;
    }
    return false;
  });
}

async function runDispatcherLoop(dbPath) {
  let initialized = false;
  let idleSince = performance.now();
  let stamp = null;
  let deadline = 0;
  while (true) {
    if (!isFile(dbPath)) return 'missing_db';
    try {
      if (!initialized) {
        database.init();
        initialized = true;
      }
      [stamp, deadline] = await serviceQueue(stamp, deadline);
      if (Number.isFinite(deadline)) idleSince = performance.now();
      else if (shouldExitOnIdle(idleSince)) return 'idle';
    } catch (error) {
      runtimeLog.emitDedup('error', 'worker', 'loop_error', { exc: error });
    }
    await delay(200);
  }
}

export async function _dispatch(token) {
  const dbPath = join(paths.localPath(), 'autoskill.db');
  if (!isFile(dbPath)) return;
  const local = paths.localPath();
  mkdirSync(local, { recursive: true });
  const release = tryLock(join(local, 'queue-worker.lock'), true);
  if (!release) return;
  let exitReason = 'stopped';
  try {
    executionInputs.writeJson(stateFile(), { pid: process.pid, token });
    runtimeLog.info('worker', 'worker.start');
    exitReason = await runDispatcherLoop(dbPath);
  } finally {
    try {
      if (readState().token === token) unlinkQuiet(stateFile());
      runner.reapChildren();
      runtimeLog.info('worker', 'worker.exit', { meta: { reason: exitReason } });
    } finally {
      release();
    }
  }
}

export function alive(pid) {
  return runner.processAlive(pid);
}

export async function sweep({ fromDeletion = false } = {}) {
  reapDispatchers();
  reapExecutors();
  await runner.recoverRuns();
  if (!fromDeletion) {
    await deletion.sweep({ deps: { jobs: { sweep: () => 0 } } });
  }
}

function checkpointIfLarge(nowMs) {
  if (nowMs < checkpointAfter) return;
  checkpointAfter = nowMs + 60_000;
  const wal = join(paths.localPath(), 'autoskill.db-wal');
  if (!existsSync(wal)) return;
  try {
    const { size } = statSync(wal);
    if (size >= 64 * 1024 * 1024) {
      database.withConnection((conn) => {
        conn.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
      });
    }
  } catch (error) {
    if (error?.code && error.code !== 'ENOENT') throw error;
  }
}

function replayRunsConflict(row, other) {
  if (row.account_lock_key && row.account_lock_key === other.account_lock_key) return true;
  if (row.project_id !== other.project_id) return false;
  const distinctFlowAccounts = Boolean(
    row.batch_id?.startsWith('flow-')
    && row.batch_id === other.batch_id
    && row.account_id
    && other.account_id
    && row.account_id !== other.account_id,
  );
  return !distinctFlowAccounts;
}

function computeRunRegressionRank(row, rankCache) {
  if (row.family !== 'replay' || row.trigger !== 'regression') return 999;
  if (!rankCache.has(row.project_id)) {
    try {
      const projectCases = projects.cases(row.project_id);
      const auth = projects.auth(row.project_id);
      const history = executionInputs.latestProjectHistory(row.project_id);
      const ordered = buildRegressionExecutionOrder({ cases: projectCases, auth, history, modelFreeOnly: true });
      rankCache.set(row.project_id, ordered.by_case_id);
    } catch {
      rankCache.set(row.project_id, {});
    }
  }
  const byCaseId = rankCache.get(row.project_id) ?? {};
  let caseIds = [];
  try {
    caseIds = typeof row.case_ids === 'string' ? JSON.parse(row.case_ids) : (row.case_ids ?? []);
  } catch {
    caseIds = [];
  }
  let best = 999;
  for (const cid of caseIds) {
    const order = byCaseId[cid]?.execution_order;
    if (Number.isInteger(order) && order < best) best = order;
  }
  return best;
}

function prioritizeQueuedRuns(queued) {
  if (queued.length <= 1 || !queued.some((r) => r.trigger === 'regression')) return queued;
  const rankCache = new Map();
  const decorated = queued.map((row, index) => ({
    row,
    index,
    regRank: computeRunRegressionRank(row, rankCache),
  }));
  decorated.sort((a, b) => (a.regRank !== b.regRank ? a.regRank - b.regRank : a.index - b.index));
  return decorated.map((d) => d.row);
}

function selectQueuedCandidates(queuedRows, activeRows, slots) {
  const replay = activeRows.filter((row) => row.family === 'replay');
  const picked = [];
  for (const row of prioritizeQueuedRuns(queuedRows)) {
    if (row.family === 'replay') {
      if (replay.some((other) => replayRunsConflict(row, other))) continue;
      replay.push(row);
    }
    picked.push(row.id);
    if (picked.length === slots) break;
  }
  return picked;
}

export async function startQueued() {
  reapExecutors();
  await runner.recoverRuns();

  const cancelled = database.withConnection((conn) => (
    conn.prepare("UPDATE runs SET status = 'Cancelled', finished_at = ? WHERE status = 'Queued' AND cancel = 1 RETURNING id")
      .all(database.now())
  ));
  for (const run of cancelled) {
    taskReports.forRun(run.id);
  }

  const candidates = database.withConnection((conn) => {
    conn.exec('BEGIN');
    try {
      const active = conn.prepare(
        "SELECT family, project_id, batch_id, account_id, account_lock_key FROM runs WHERE status = 'Running'",
      ).all();
      const slots = runner.parallelLimit() - active.length;
      if (slots <= 0) {
        conn.exec('COMMIT');
        return [];
      }
      const queued = conn.prepare(
        'SELECT id, family, trigger, case_ids, project_id, batch_id, account_id, account_lock_key '
        + "FROM runs WHERE status = 'Queued' AND cancel = 0 AND delete_requested = 0 ORDER BY created_at, rowid",
      ).all();
      const picked = selectQueuedCandidates(queued, active, slots);
      conn.exec('COMMIT');
      return picked;
    } catch (error) {
      if (conn.isTransaction) conn.exec('ROLLBACK');
      throw error;
    }
  });
  for (const runId of candidates) {
    await spawnRun(runId);
  }
}

async function queuePass() {
  await scheduler.tick();
  const activity = withMaintenance(paths.workspace(), () => database.one(
    "SELECT EXISTS(SELECT 1 FROM runs WHERE status = 'Running') AS running,"
    + "EXISTS(SELECT 1 FROM runs WHERE status = 'Queued') AS queued,"
    + 'EXISTS(SELECT 1 FROM runs WHERE delete_requested = 1) AS deleting,'
    + "(SELECT min(next_due) FROM tasks WHERE enabled = 1 AND kind != 'maintenance') AS next_due "
    + 'FROM state_revision WHERE id=1',
  ));
  reapDispatchers();
  reapExecutors();
  if (activity.running) {
    await runner.recoverRuns();
  } else {
    runner.reapChildren();
  }
  if (activity.deleting) {
    await deletion.sweep({ deps: { jobs: { sweep: () => 0 } } });
  }
  if (activity.queued) {
    await startQueued();
  } else if (!activity.running && !activity.deleting) {
    checkpointIfLarge(performance.now());
  }
  syncImport.autoscan();
  if (activity.running || activity.queued || activity.deleting) return 0;
  return activity.next_due ? Date.parse(activity.next_due) : Infinity;
}

async function serviceQueue(stamp, deadline) {
  const observed = JSON.stringify(database.changeStamp(paths.workspace()));
  if (observed !== stamp || Date.now() >= deadline) {
    return [observed, await queuePass()];
  }
  reapDispatchers();
  reapExecutors();
  runner.reapChildren();
  syncImport.autoscan();
  return [stamp, deadline];
}

export function cancel(runId) {
  const run = database.one('SELECT * FROM runs WHERE id = ?', [runId]);
  if (!run) throw new Error('运行不存在');
  database.execute(
    "UPDATE runs SET cancel = 1, finished_at = CASE WHEN status = 'Queued' THEN ? ELSE finished_at END, "
    + "status = CASE WHEN status = 'Queued' THEN 'Cancelled' ELSE status END "
    + "WHERE id = ? AND status IN ('Queued', 'Running')",
    [database.now(), runId],
  );
  runner.notifyCancel(runId);
  wakeWorkers();
  const result = database.one('SELECT * FROM runs WHERE id = ?', [runId]);
  if (!result) throw new Error('运行已删除');
  runtimeLog.info('runner', 'run.cancel', { run_id: runId, project_id: result.project_id, status: result.status });
  return { ...result, test_report: taskReports.forRun(runId) };
}

function waitForNextWorkerWake(abortSignal) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const onWake = () => {
      if (timer) clearTimeout(timer);
      abortSignal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      _workerWakeWaiters.delete(onWake);
      reject(new Error('aborted'));
    };
    if (abortSignal.aborted) {
      onAbort();
      return;
    }
    abortSignal.addEventListener('abort', onAbort, { once: true });
    _workerWakeWaiters.add(onWake);
    timer = setTimeout(onWake, 200);
    timer.unref?.();
  });
}

export class Worker {
  constructor() {
    this._stopped = false;
    this._loopPromise = null;
    this._abort = new AbortController();
  }

  start() {
    if (this._loopPromise || this._stopped) return;
    _inProcessWorkers += 1;
    this._counted = true;
    this._loopPromise = (async () => {
      let stamp = null;
      let deadline = 0;
      while (!this._stopped) {
        try {
          [stamp, deadline] = await serviceQueue(stamp, deadline);
        } catch (error) {
          runtimeLog.emitDedup('error', 'worker', 'loop_error', { exc: error });
        }
        if (this._stopped) break;
        try {
          await waitForNextWorkerWake(this._abort.signal);
        } catch {
          break;
        }
      }
    })();
  }

  async close() {
    if (this._counted) {
      _inProcessWorkers = Math.max(0, _inProcessWorkers - 1);
      this._counted = false;
    }
    this._stopped = true;
    this._abort.abort();
    if (this._loopPromise) {
      const timeoutAbort = new AbortController();
      try {
        await Promise.race([
          this._loopPromise.catch(() => { /* ignore */ }),
          delay(5000, undefined, { signal: timeoutAbort.signal, ref: false }).catch(() => { /* ignore */ }),
        ]);
      } finally {
        timeoutAbort.abort();
      }
    }
    for (const [pid, entry] of _executors.entries()) {
      try { entry.kill?.('SIGKILL'); } catch { /* ignore */ }
      _executors.delete(pid);
    }
    for (const [pid, entry] of _dispatchers.entries()) {
      try { entry.child?.kill?.('SIGKILL'); } catch { /* ignore */ }
      _dispatchers.delete(pid);
    }
  }
}

export const ensure_worker = ensureWorker;
export const start_queued = startQueued;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const execIdx = process.argv.indexOf('--exec-run');
  if (execIdx >= 0 && process.argv[execIdx + 1]) {
    const runId = process.argv[execIdx + 1];
    const claimToken = process.argv[execIdx + 2] ?? null;
    setImmediate(() => {
      void runner.execute(runId, false, { claimToken }).catch((error) => {
        runtimeLog.error('runner', 'run.crash', { exc: error, run_id: runId ?? null });
        process.exitCode = 1;
      });
    });
  } else {
    const idx = process.argv.indexOf('--token');
    const token = idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : randomUUID().replaceAll('-', '');
    setImmediate(() => {
      void _dispatch(token).catch((error) => {
        runtimeLog.error('worker', 'worker.crash', { exc: error });
        process.exitCode = 1;
      });
    });
  }
}
