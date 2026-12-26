// Run queue: start queued runs in their own processes, fire schedules, notice dead runs.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as database from '../database.mts';
import { withTransaction } from '../database.mts';
import * as deletion from '../deletion.mts';
import * as executionInputs from '../execution-inputs.mts';
import { isFile } from '../files.mts';
import { withMaintenance, withNamedLock } from '../locking.mts';
import { tryLock } from '../native-locks.mts';
import * as paths from '../paths.mts';
import * as projects from '../projects.mts';
import { buildRegressionExecutionOrder } from '../regression/scheduler.mts';
import * as runner from '../runner.mts';
import * as runtimeIdentity from '../runtime-identity.mts';
import * as runtimeLog from '../runtime-log.mts';
import * as syncImport from '../sync-import.mts';
import * as taskReports from '../task-reports.mts';
import * as scheduler from './scheduler.mts';

const THIS_FILE = fileURLToPath(import.meta.url);
const SLEEP_INT = new Int32Array(new SharedArrayBuffer(4));

import type { ChildProcess } from 'node:child_process';

interface DispatcherEntry {
  child: ChildProcess;
  pid: number | undefined;
  exited: boolean;
  status: number | null;
}

interface SqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
}

interface SqliteConnection {
  prepare(sql: string): SqliteStatement;
}

interface WorkerState {
  pid?: number;
  token?: string;
}

interface WorkerResult {
  status: 'running' | 'started' | 'unavailable';
  pid: number | null;
  reason: string;
}

interface RunRow extends Record<string, unknown> {
  id: string;
  family?: string | null;
  trigger?: string | null;
  case_ids?: string | string[] | null;
  project_id?: string;
  batch_id?: string | null;
  account_id?: string | null;
  account_lock_key?: string | null;
  delete_requested?: number;
  status?: string;
}

interface QueueActivity {
  running?: number;
  queued?: number;
  deleting?: number;
  next_due?: string | null;
}

export const _dispatchers = new Map<number | undefined, DispatcherEntry>();
const _executors = new Map<number | undefined, ChildProcess>();
let _inProcessWorkers = 0;
const _workerWakeWaiters = new Set<() => void>();

export function wakeWorkers(): void {
  for (const wake of _workerWakeWaiters) {
    wake();
  }
  _workerWakeWaiters.clear();
}
let checkpointAfter = 0;

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_INT, 0, 0, Math.max(1, ms));
}

function stateFile(): string {
  return join(paths.localPath(), 'queue-worker.json');
}

function readState(): WorkerState {
  try {
    const val: unknown = JSON.parse(readFileSync(stateFile(), 'utf8'));
    if (val && typeof val === 'object' && Number.isInteger((val as WorkerState).pid)) {
      return val as WorkerState;
    }
    return {};
  } catch {
    return {};
  }
}

function unlinkQuiet(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // Ignore missing/locked files.
  }
}

function withWorkerLock<T>(callback: (free: boolean) => T): T {
  const local = paths.localPath();
  mkdirSync(local, { recursive: true });
  const release = tryLock(join(local, 'queue-worker.lock'), true) as (() => void) | null;
  if (!release) return callback(false);
  try {
    return callback(true);
  } finally {
    release();
  }
}

function launchDispatcher(token: string): DispatcherEntry {
  const baseOpts = {
    cwd: paths.APP,
    env: paths.childEnv(),
    stdio: 'ignore' as const,
    windowsHide: true,
  };
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [THIS_FILE, '--token', token], { ...baseOpts, detached: true });
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (process.platform === 'win32' && (code === 'EACCES' || code === 'EPERM')) {
      child = spawn(process.execPath, [THIS_FILE, '--token', token], { ...baseOpts, detached: false });
    } else {
      throw err;
    }
  }
  const entry: DispatcherEntry = { child, pid: child.pid, exited: false, status: null };
  child.once('error', (error: unknown) => {
    entry.exited = true;
    entry.status = null;
    if (child.pid !== undefined) _dispatchers.delete(child.pid);
    runtimeLog.error('worker', 'worker.start_failed', { exc: error as Error });
  });
  child.once('exit', (code) => {
    entry.exited = true;
    entry.status = code;
  });
  child.unref();
  if (child.pid !== undefined) _dispatchers.set(child.pid, entry);
  return entry;
}

function reapExecutors(): boolean {
  for (const [pid, entry] of _executors.entries()) {
    if (entry.exitCode !== null || entry.signalCode !== null || !runner.processAlive(pid)) {
      _executors.delete(pid);
    }
  }
  return _executors.size > 0;
}

async function handleSpawnFailure(runId: string, token: string, error: unknown): Promise<void> {
  runtimeLog.error('runner', 'run.spawn_failed', { exc: error as Error, run_id: runId });
  const errName = error instanceof Error ? error.name : 'Error';
  database.execute(
    "UPDATE runs SET status = CASE WHEN cancel = 1 THEN 'Cancelled' ELSE 'Blocked' END, "
    + "reason = CASE WHEN cancel = 1 THEN '' ELSE ? END, finished_at = ?, claim_token = '', pid = NULL "
    + "WHERE id = ? AND status = 'Running' AND claim_token = ?",
    [`无法启动运行进程：${errName}`, database.now(), runId, token] as never[],
  );
  const current = database.one('SELECT * FROM runs WHERE id = ?', [runId] as never[]) as RunRow | null | undefined;
  if (current && !current.delete_requested) {
    await runner.syncPlan(current as unknown as Parameters<typeof runner.syncPlan>[0]);
    taskReports.forRun(runId);
  }
}

async function spawnRun(runId: string): Promise<number | undefined | null> {
  const token = randomUUID().replaceAll('-', '');
  if (!database.claimRun(runId, process.pid, runner.parallelLimit(), token)) {
    return null;
  }
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [THIS_FILE, '--exec-run', runId, token], {
      cwd: paths.APP,
      env: paths.childEnv(),
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch (error: unknown) {
    await handleSpawnFailure(runId, token, error);
    return null;
  }
  if (child.pid !== undefined) _executors.set(child.pid, child);
  child.once('error', (error: unknown) => {
    _executors.delete(child.pid);
    void handleSpawnFailure(runId, token, error).catch((err: unknown) => {
      runtimeLog.error('runner', 'run.spawn_failed', { exc: err as Error, run_id: runId });
    }).finally(() => {
      wakeWorkers();
    });
  });
  child.once('exit', () => {
    _executors.delete(child.pid);
    wakeWorkers();
  });
  if (child.pid === undefined) return null;
  const owner = runtimeIdentity.current(child.pid) as Record<string, unknown>;
  const ownerJson = `{${Object.entries(owner).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ')}}`;
  database.execute(
    "UPDATE runs SET pid = ?, owner_identity = ? WHERE id = ? AND status = 'Running' AND claim_token = ?",
    [child.pid, ownerJson, runId, token] as never[],
  );
  return child.pid;
}

function reapDispatchers(): void {
  for (const [pid, entry] of _dispatchers.entries()) {
    if (entry.exited || !runner.processAlive(pid)) {
      _dispatchers.delete(pid);
    }
  }
}

function checkExistingWorkerOrLock(): { early: WorkerResult | null; freeLock: boolean } {
  let freeLock = false;
  const early = withWorkerLock((free: boolean) => {
    freeLock = free;
    const state = readState();
    if (!free && runner.processAlive(state.pid)) {
      return { status: 'running', pid: state.pid, reason: '' } as WorkerResult;
    }
    if (free) unlinkQuiet(stateFile());
    return null;
  }) as WorkerResult | null;
  return { early, freeLock };
}

function tryStartOrConfirmDispatcher(
  entry: DispatcherEntry | null,
  token: string,
): { done: WorkerResult | null; entry: DispatcherEntry | null } {
  if (entry === null) {
    const { early, freeLock } = checkExistingWorkerOrLock();
    if (early) return { done: early, entry: null };
    if (!freeLock) return { done: null, entry: null };
    try {
      return { done: null, entry: launchDispatcher(token) };
    } catch (error: unknown) {
      runtimeLog.error('worker', 'worker.start_failed', { exc: error as Error });
      const errName = error instanceof Error ? error.name || 'Error' : 'Error';
      return { done: { status: 'unavailable', pid: null, reason: `后台队列无法启动：${errName}` }, entry: null };
    }
  }
  const state = readState();
  if (state.token === token && runner.processAlive(state.pid) && !entry.exited) {
    return { done: { status: 'started', pid: state.pid ?? null, reason: '' }, entry };
  }
  return { done: null, entry };
}

function pollEnsureWorkerStartup(): WorkerResult {
  const preState = readState();
  if (preState.pid === process.pid) {
    return { status: 'running', pid: preState.pid, reason: '' };
  }
  const deadline = performance.now() + 10_000;
  const token = randomUUID().replaceAll('-', '');
  let entry: DispatcherEntry | null = null;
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

export function ensureWorker(): WorkerResult {
  if (_inProcessWorkers > 0) {
    return { status: 'running', pid: process.pid, reason: '' };
  }
  reapDispatchers();
  return withNamedLock('queue-dispatcher', 'startup', pollEnsureWorkerStartup) as WorkerResult;
}

function hasPending(): boolean {
  return Boolean(withMaintenance(paths.workspace(), () => Boolean(
    database.one("SELECT id FROM runs WHERE status IN ('Queued', 'Running') OR delete_requested = 1 LIMIT 1")
    || database.one("SELECT id FROM tasks WHERE enabled = 1 AND kind != 'maintenance' LIMIT 1"),
  )));
}

function idleSeconds(): number {
  const parsed = Number.parseFloat(process.env.AUTOSKILL_QUEUE_IDLE_SECONDS ?? '3');
  return Number.isFinite(parsed) ? Math.max(0.1, parsed) : 3.0;
}

function shouldExitOnIdle(idleSince: number): boolean {
  if ((performance.now() - idleSince) / 1000 < idleSeconds()) return false;
  return Boolean(withNamedLock('queue-dispatcher', 'startup', () => {
    if (!hasPending() && !runner.reapChildren() && !reapExecutors()) {
      unlinkQuiet(stateFile());
      return true;
    }
    return false;
  }));
}

async function runDispatcherLoop(dbPath: string): Promise<string> {
  let initialized = false;
  let idleSince = performance.now();
  let stamp: string | null = null;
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
    } catch (error: unknown) {
      runtimeLog.emitDedup('error', 'worker', 'loop_error', { exc: error as Error });
    }
    await delay(200);
  }
}

export async function _dispatch(token: string): Promise<void> {
  const dbPath = join(paths.localPath(), 'autoskill.db');
  if (!isFile(dbPath)) return;
  const local = paths.localPath();
  mkdirSync(local, { recursive: true });
  const release = tryLock(join(local, 'queue-worker.lock'), true) as (() => void) | null;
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

export async function sweep({ fromDeletion = false }: { fromDeletion?: boolean } = {}): Promise<void> {
  reapDispatchers();
  reapExecutors();
  await runner.recoverRuns();
  if (!fromDeletion) {
    await deletion.sweep({ deps: { jobs: { sweep: () => 0 } } });
  }
}

deletion.registerJobsSweeper({
  sweep: async () => {
    await sweep({ fromDeletion: true });
    return 0;
  },
});

function checkpointIfLarge(nowMs: number): void {
  if (nowMs < checkpointAfter) return;
  checkpointAfter = nowMs + 60_000;
  const wal = join(paths.localPath(), 'autoskill.db-wal');
  if (!existsSync(wal)) return;
  try {
    const { size } = statSync(wal);
    if (size >= 64 * 1024 * 1024) {
      database.withConnection((conn: SqliteConnection) => {
        conn.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
      });
    }
  } catch (error: unknown) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code && code !== 'ENOENT') throw error;
  }
}

function replayRunsConflict(row: RunRow, other: RunRow): boolean {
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

function computeRunRegressionRank(row: RunRow, rankCache: Map<string, Record<string, { execution_order?: number }>>): number {
  if (row.family !== 'replay' || row.trigger !== 'regression') return 999;
  const projectId = String(row.project_id ?? '');
  if (!rankCache.has(projectId)) {
    try {
      const projectCases = projects.cases(projectId);
      const auth = projects.auth(projectId);
      const history = executionInputs.latestProjectHistory(projectId);
      const ordered = buildRegressionExecutionOrder({ cases: projectCases, auth, history, modelFreeOnly: true }) as {
        by_case_id: Record<string, { execution_order?: number }>;
      };
      rankCache.set(projectId, ordered.by_case_id);
    } catch {
      rankCache.set(projectId, {});
    }
  }
  const byCaseId = rankCache.get(projectId) ?? {};
  let caseIds: string[] = [];
  try {
    caseIds = typeof row.case_ids === 'string'
      ? (JSON.parse(row.case_ids) as string[])
      : (Array.isArray(row.case_ids) ? (row.case_ids as string[]) : []);
  } catch {
    caseIds = [];
  }
  let best = 999;
  for (const cid of caseIds) {
    const order = byCaseId[cid]?.execution_order;
    if (order !== undefined && Number.isInteger(order) && order < best) best = order;
  }
  return best;
}

function prioritizeQueuedRuns(queued: RunRow[]): RunRow[] {
  if (queued.length <= 1 || !queued.some((r) => r.trigger === 'regression')) return queued;
  const rankCache = new Map<string, Record<string, { execution_order?: number }>>();
  const decorated = queued.map((row, index) => ({
    row,
    index,
    regRank: computeRunRegressionRank(row, rankCache),
  }));
  decorated.sort((a, b) => (a.regRank !== b.regRank ? a.regRank - b.regRank : a.index - b.index));
  return decorated.map((d) => d.row);
}

function selectQueuedCandidates(queuedRows: RunRow[], activeRows: RunRow[], slots: number): string[] {
  const replay = activeRows.filter((row) => row.family === 'replay');
  const picked: string[] = [];
  for (const row of prioritizeQueuedRuns(queuedRows)) {
    if (row.family === 'replay') {
      if (replay.some((other) => replayRunsConflict(row, other))) continue;
      replay.push(row);
    }
    if (row.id) picked.push(row.id);
    if (picked.length === slots) break;
  }
  return picked;
}

export async function startQueued(): Promise<void> {
  reapExecutors();
  await runner.recoverRuns();

  const cancelled = database.withConnection((conn: SqliteConnection) => (
    conn.prepare("UPDATE runs SET status = 'Cancelled', finished_at = ? WHERE status = 'Queued' AND cancel = 1 RETURNING id")
      .all(database.now()) as { id: string }[]
  )) as { id: string }[];
  for (const run of cancelled) {
    taskReports.forRun(run.id);
  }

  const candidates = database.withConnection((conn) => withTransaction(conn, () => {
    const active = conn.prepare(
      "SELECT family, project_id, batch_id, account_id, account_lock_key FROM runs WHERE status = 'Running'",
    ).all() as RunRow[];
    const slots = Number(runner.parallelLimit()) - active.length;
    if (slots <= 0) {
      return [] as string[];
    }
    const queued = conn.prepare(
      'SELECT id, family, trigger, case_ids, project_id, batch_id, account_id, account_lock_key '
      + "FROM runs WHERE status = 'Queued' AND cancel = 0 AND delete_requested = 0 ORDER BY created_at, rowid",
    ).all() as RunRow[];
    return selectQueuedCandidates(queued, active, slots);
  }, { immediate: false })) as string[];
  for (const runId of candidates) {
    await spawnRun(runId);
  }
}

async function queuePass(): Promise<number> {
  await scheduler.tick();
  const activity = withMaintenance(paths.workspace(), () => database.one(
    "SELECT EXISTS(SELECT 1 FROM runs WHERE status = 'Running') AS running,"
    + "EXISTS(SELECT 1 FROM runs WHERE status = 'Queued') AS queued,"
    + 'EXISTS(SELECT 1 FROM runs WHERE delete_requested = 1) AS deleting,'
    + "(SELECT min(next_due) FROM tasks WHERE enabled = 1 AND kind != 'maintenance') AS next_due "
    + 'FROM state_revision WHERE id=1',
  )) as QueueActivity;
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

async function serviceQueue(stamp: string | null, deadline: number): Promise<[string, number]> {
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

export function cancel(runId: string): Record<string, unknown> {
  const run = database.one('SELECT * FROM runs WHERE id = ?', [runId] as never[]);
  if (!run) throw new Error('运行不存在');
  database.execute(
    "UPDATE runs SET cancel = 1, finished_at = CASE WHEN status = 'Queued' THEN ? ELSE finished_at END, "
    + "status = CASE WHEN status = 'Queued' THEN 'Cancelled' ELSE status END "
    + "WHERE id = ? AND status IN ('Queued', 'Running')",
    [database.now(), runId] as never[],
  );
  runner.notifyCancel(runId);
  wakeWorkers();
  const result = database.one('SELECT * FROM runs WHERE id = ?', [runId] as never[]) as RunRow | null | undefined;
  if (!result) throw new Error('运行已删除');
  runtimeLog.info('runner', 'run.cancel', { run_id: runId, project_id: result.project_id, status: result.status });
  return { ...result, test_report: taskReports.forRun(runId) };
}

function waitForNextWorkerWake(abortSignal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onWake = (): void => {
      if (timer) clearTimeout(timer);
      abortSignal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = (): void => {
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
  _stopped: boolean;
  _loopPromise: Promise<void> | null;
  _abort: AbortController;
  _counted?: boolean;

  constructor() {
    this._stopped = false;
    this._loopPromise = null;
    this._abort = new AbortController();
  }

  start(): void {
    if (this._loopPromise || this._stopped) return;
    _inProcessWorkers += 1;
    this._counted = true;
    this._loopPromise = (async () => {
      let stamp: string | null = null;
      let deadline = 0;
      while (!this._stopped) {
        try {
          [stamp, deadline] = await serviceQueue(stamp, deadline);
        } catch (error: unknown) {
          runtimeLog.emitDedup('error', 'worker', 'loop_error', { exc: error as Error });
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

  async close(): Promise<void> {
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const execIdx = process.argv.indexOf('--exec-run');
  const execRunId = execIdx >= 0 ? process.argv[execIdx + 1] : undefined;
  if (execRunId) {
    const claimToken = process.argv[execIdx + 2] ?? null;
    setImmediate(() => {
      void (runner.execute as unknown as (id: string, fg: boolean, opts: { claimToken: string | null }) => Promise<unknown>)(execRunId, false, { claimToken }).catch((error: unknown) => {
        runtimeLog.error('runner', 'run.crash', { exc: error as Error, run_id: execRunId });
        process.exitCode = 1;
      });
    });
  } else {
    const idx = process.argv.indexOf('--token');
    const token = (idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : randomUUID().replaceAll('-', '')) as string;
    setImmediate(() => {
      void _dispatch(token).catch((error: unknown) => {
        runtimeLog.error('worker', 'worker.crash', { exc: error as Error });
        process.exitCode = 1;
      });
    });
  }
}
