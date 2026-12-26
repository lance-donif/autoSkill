// Runner lifecycle: browser temp profiles, driver launch/close, cancellation, and run creation.

import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { headed } from './browser-config.mts';
import * as candidatePublication from './candidate-publication-core.mts';
import * as dataRefs from './data-refs.mts';
import * as database from './database.mts';
import * as executionInputs from './execution-inputs.mts';
import { shortSha256 } from './files.mts';
import * as paths from './paths.mts';
import * as platformAccounts from './platform-accounts.mts';
import { PlaywrightDriver } from './replay/playwright-driver.mts';
import * as runtimeLog from './runtime-log.mts';
import * as sessions from './sessions.mts';
import * as taskContext from './task-context.mts';
import * as taskState from './task-state.mts';
import {
  asErrorLike,
  asRecord,
  type DbConnection,
  type JsonRecord,
  type RunnerAccountSummary,
  type RunnerActiveSessionMap,
  type RunnerBrowserProcess,
  type RunnerChildMap,
  type RunnerConfig,
  type RunnerDriver,
  type RunnerManifest,
  type RunnerOutcome,
  type RunnerPlanMod,
  type RunnerPrepareOptions,
  type RunnerRecord,
  type RunnerTaskStateMod,
} from './runner-types.mts';

export const RUNNER_ENTRY_FILE = fileURLToPath(new URL('./runner.mts', import.meta.url));
export const ENGINES: readonly string[] = ['playwright'];
export const MAX_PARALLEL = 2;

export const children: RunnerChildMap = new Map();
export const activeSessions: RunnerActiveSessionMap = new Map();

let browserLaunchChain: Promise<unknown> = Promise.resolve();
let lastWorkerStartedAt = 0;

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolveFn) => setTimeout(resolveFn, ms));
}

export function nextWorkerStartedAt(): number {
  const raw = Number((performance.timeOrigin + performance.now()).toFixed(6));
  const monotonic = raw > lastWorkerStartedAt ? raw : Number((lastWorkerStartedAt + 0.001).toFixed(6));
  lastWorkerStartedAt = monotonic;
  return monotonic;
}

export function browserProfileTempDir(runId: string | null | undefined): string {
  const safeId = String(runId ?? 'default').replace(/[^A-Za-z0-9_.-]/g, '_');
  const rootTmp = process.platform === 'linux' ? '/tmp' : tmpdir();
  return join(rootTmp, `as-pw-${safeId}`);
}

export function releaseBrowserProfileTempDir(runId: string | null | undefined): void {
  if (!runId) return;
  const dir = browserProfileTempDir(runId);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (!existsSync(dir)) return;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
      if (!existsSync(dir)) return;
    } catch {
      // Retry when dying Chromium utility subprocesses briefly recreate files (ENOTEMPTY).
    }
  }
}

export function notifyCancel(runId: string): void {
  const active = activeSessions.get(runId);
  if (active) active.abortActiveIo();
}

export function replayEngine(engine: string): 'playwright' {
  if (engine !== 'playwright' && engine !== 'selenium') {
    throw new Error('页面回放引擎为 Playwright');
  }
  return 'playwright';
}

export function planFolder(value: string): string {
  try {
    return dataRefs.resolve(value);
  } catch (error) {
    if (!(error instanceof dataRefs.UnmappedPathError)) throw error;
    const external = paths.expandHome(String(value));
    if (!isAbsolute(external)) throw error;
    return resolve(external);
  }
}

export function planReference(value: string): string {
  try {
    return dataRefs.store(value);
  } catch (error) {
    if (!(error instanceof dataRefs.UnmappedPathError)) throw error;
    return planFolder(value);
  }
}

function resolveAccountLockAndBatch(
  projectId: string,
  envId: string,
  platformId: string,
  resolvedAccountId: string,
  batchId: string | null,
): { lockKey: string; effectiveBatchId: string | null } {
  const lockKey = sessions.accountLockKey({
    platformId,
    environmentId: envId,
    accountId: resolvedAccountId,
  }) || (resolvedAccountId ? `account:${projectId}:${envId || 'default'}:${resolvedAccountId}` : '');
  const effectiveBatchId = batchId ?? (
    resolvedAccountId
      ? `flow-${shortSha256(`${projectId}:${envId}`, 12)}`
      : null
  );
  return { lockKey, effectiveBatchId };
}

async function capturePlanLinkIfNeeded(
  candidateCases: unknown,
  planMod: RunnerPlanMod | null,
  prepared: RunnerRecord,
  manifest: RunnerManifest,
): Promise<void> {
  if (candidateCases !== null) return;
  const plan = (planMod ?? await import('./plan.mts').catch(() => null)) as RunnerPlanMod | null;
  const capFn = plan?.captureLinkedExecution ?? plan?.capture_linked_execution;
  if (typeof capFn === 'function') capFn(prepared, manifest);
}

export async function prepare(
  projectId: string,
  caseIds: string[] | null = null,
  engine = 'playwright',
  {
    trigger = 'manual',
    taskId = null,
    batchId = null,
    headed: headedArg = null,
    forceLogin = false,
    sessionId = null,
    candidateCases = null,
    planPath = null,
    candidateAuth = null,
    apiOnly = false,
    uiOnly = false,
    mixed = false,
    inputs = null,
    environmentId = null,
    accountId = null,
    strictVariables = false,
    useActiveContext = true,
    regression = null,
    repetitionIndex = 1,
    repetitionTotal = 1,
    designVersion = null,
    planMod = null,
  }: RunnerPrepareOptions = {},
): Promise<RunnerRecord> {
  const chosenEngine = replayEngine(engine);
  const freezeFn = executionInputs.freeze as (
    projectId: string,
    caseIds: string[] | null,
    engine: string,
    options: JsonRecord,
  ) => [JsonRecord, RunnerManifest];
  const [frozen, manifest] = freezeFn(projectId, caseIds, chosenEngine, {
    candidateCases,
    candidateAuth,
    apiOnly,
    uiOnly,
    mixed,
    inputs,
    environmentId,
    accountId,
    strictVariables,
    useActiveContext,
    trigger,
    regression,
    repetitionIndex,
    repetitionTotal,
    designVersion,
  });
  const chosen = manifest.selected;
  const identity = (sessionId === null || sessionId === undefined ? taskContext.sessionId() : sessionId) || '';
  const selectedPlan = taskContext.withSession(identity || null, () => (
    planPath ? planFolder(planPath) : paths.caseSkill()
  )) as unknown as string;
  const env = manifest.environment ?? {};
  const acc = manifest.account ?? {};
  const envId = String(env.id || '');
  const resolvedAccountId = String(acc.account_id || '');
  const platformId = String(acc.platform_id || env.platform_id || '');
  const { lockKey, effectiveBatchId } = resolveAccountLockAndBatch(
    projectId, envId, platformId, resolvedAccountId, batchId,
  );
  const prepared: RunnerRecord = {
    ...frozen,
    id: database.newId('run'),
    batch_id: effectiveBatchId,
    project_id: projectId,
    engine: chosenEngine,
    trigger,
    task_id: taskId,
    status: 'Queued',
    case_ids: chosen,
    total: chosen.length,
    created_at: database.now(),
    headed: Number(headedArg === null ? headed() : Boolean(headedArg)),
    force_login: Number(Boolean(forceLogin)),
    session_id: String(identity),
    family: 'replay',
    plan_path: String(selectedPlan ?? ''),
    environment_id: envId,
    environment_name: String(env.name || ''),
    account_id: resolvedAccountId,
    account_label: String(acc.label || ''),
    account_lock_key: lockKey,
  };
  await capturePlanLinkIfNeeded(candidateCases, planMod, prepared, manifest);
  return prepared;
}

export function publicRunSync(
  run: RunnerRecord,
  { state = null, taskStateMod = null }: { state?: unknown; taskStateMod?: RunnerTaskStateMod | null } = {},
): RunnerRecord {
  const result: RunnerRecord = { ...run };
  const publication = candidatePublication.receipt(run.id) as ({ complete?: boolean } & JsonRecord) | null;
  if (publication !== null) result.publication = publication;
  if (result.input_manifest) {
    try {
      result.input_manifest = String(dataRefs.resolve(result.input_manifest));
    } catch {
      // Unmapped historical locations remain visible instead of being guessed.
    }
  }
  if (result.plan_path) {
    try {
      result.plan_path = String(planFolder(result.plan_path));
    } catch {
      // Foreign external sheets remain provenance strings.
    }
  }
  if (Object.hasOwn(run, 'status') && Object.hasOwn(run, 'input_hash') && Object.hasOwn(run, 'total')) {
    const mod: RunnerTaskStateMod = taskStateMod ?? (taskState as RunnerTaskStateMod);
    if (state !== null) result.state = state;
    else if (mod && typeof mod.run === 'function') result.state = mod.run(run);
  }
  return result;
}

export function publicRun(
  run: RunnerRecord,
  { state = null, taskStateMod = null }: { state?: unknown; taskStateMod?: RunnerTaskStateMod | null } = {},
): Promise<RunnerRecord> {
  return Promise.resolve(publicRunSync(run, { state, taskStateMod: taskStateMod ?? (taskState as RunnerTaskStateMod) }));
}

function insertRunRecord(conn: DbConnection, prepared: RunnerRecord): RunnerRecord {
  const deleted = conn.prepare('SELECT 1 FROM deleted_runs WHERE id = ?').get(prepared.id);
  if (deleted) throw new Error('此执行记录已删除，请新建运行');
  const colRows = conn.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
  const cols = new Set(colRows.map((row) => row.name));
  const stored: JsonRecord = {};
  for (const [k, v] of Object.entries(prepared)) {
    if (cols.has(k)) stored[k] = v;
  }
  if (typeof stored.input_manifest === 'string' && stored.input_manifest) {
    stored.input_manifest = dataRefs.store(stored.input_manifest);
  }
  if (typeof stored.plan_path === 'string' && stored.plan_path) {
    stored.plan_path = planReference(stored.plan_path);
  }
  const keys = Object.keys(stored);
  const marks = keys.map(() => '?').join(', ');
  const values = keys.map((k) => {
    const val = stored[k];
    return val !== null && typeof val === 'object' ? JSON.stringify(val) : val;
  });
  conn.prepare(`INSERT INTO runs (${keys.join(', ')}) VALUES (${marks})`).run(...values);
  return stored as RunnerRecord;
}

export function enqueue(
  prepared: RunnerRecord,
  { connection = null, taskStateMod = null }: { connection?: DbConnection | null; taskStateMod?: RunnerTaskStateMod | null } = {},
): Promise<RunnerRecord> {
  const stored = connection
    ? insertRunRecord(connection, prepared)
    : database.withConnection((conn) => insertRunRecord(conn as unknown as DbConnection, prepared));
  runtimeLog.info('runner', 'run.queued', {
    run_id: stored.id,
    project_id: stored.project_id,
    task_id: stored.task_id,
    status: stored.status,
    meta: {
      family: stored.family || 'replay',
      engine: stored.engine,
      trigger: stored.trigger,
      total: stored.total ?? 0,
    },
  });
  return publicRun(stored, { taskStateMod });
}

export async function create(
  projectId: string,
  caseIds: string[] | null = null,
  engine = 'playwright',
  options: RunnerPrepareOptions = {},
): Promise<RunnerRecord> {
  const prepared = await prepare(projectId, caseIds, engine, options);
  return enqueue(prepared, { taskStateMod: options.taskStateMod ?? null });
}

export function evidenceDir(runId: string): string {
  return join(paths.localPath(), 'runs', runId);
}

export function makeDriver(
  engine: string,
  config: RunnerConfig,
  { headless = null }: { headless?: boolean | null } = {},
): Promise<RunnerDriver> {
  if (!ENGINES.includes(engine)) {
    throw new Error('旧执行器已下线，请用 Playwright 重新运行');
  }
  const resolvedHeadless = headless === null ? !headed() : Boolean(headless);
  return PlaywrightDriver.create(config, resolvedHeadless) as unknown as Promise<RunnerDriver>;
}

export async function waitBrowserProcessExit(proc: RunnerBrowserProcess | null | undefined, budgetMs = 250): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    proc.kill('SIGKILL');
  } catch {
    return;
  }
  await Promise.race([
    new Promise<void>((resolveFn) => {
      proc.once('exit', () => resolveFn());
    }),
    sleepMs(budgetMs),
  ]);
}

export function safeSerializeBody(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string') return json;
  } catch {
    // Fall back to String conversion for circular/BigInt/throwing objects.
  }
  try {
    return String(value);
  } catch {
    return '[unserializable]';
  }
}

export async function closeDriverBounded(driver: RunnerDriver | null | undefined, timeoutMs = 2500): Promise<void> {
  if (!driver) return;
  const wasPooled = Boolean(driver.isPooledBrowser);
  const pooledSlot = wasPooled ? (driver._pooledSlot ?? null) : null;
  const proc = !wasPooled && typeof driver.browser?.process === 'function' ? driver.browser.process() : null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closeSettled = false;
  let closeFailed = false;
  let timedOut = false;
  const releasePooledSlot = (): void => {
    if (!pooledSlot) return;
    pooledSlot.busy = false;
    pooledSlot.lastUsed = Date.now();
    if (Array.isArray(pooledSlot.handles)) {
      for (const h of pooledSlot.handles) {
        try { h.unref?.(); } catch { /* ignore handle errors */ }
      }
    }
    if (driver._pooledSlot === pooledSlot) driver._pooledSlot = null;
  };
  try {
    const closePromise = Promise.resolve()
      .then(() => driver.close())
      .then(
        () => {
          closeSettled = true;
          if (timedOut && pooledSlot && driver._pooledSlot === pooledSlot) {
            releasePooledSlot();
          }
        },
        () => {
          closeSettled = true;
          closeFailed = true;
          if (timedOut) releasePooledSlot();
        },
      );
    await Promise.race([
      closePromise,
      new Promise<void>((resolveFn) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolveFn();
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (pooledSlot && closeSettled && closeFailed) {
      releasePooledSlot();
    }
  }
  if (!wasPooled) await waitBrowserProcessExit(proc);
}

export function launchDriverInIsolatedTemp(
  engine: string,
  config: RunnerConfig,
  { headless, profileDir }: { headless: boolean; profileDir: string },
): Promise<RunnerDriver> {
  const next = browserLaunchChain.then(async () => {
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const hadTmp = Object.hasOwn(process.env, 'TMPDIR');
    const prevTmp = process.env.TMPDIR;
    process.env.TMPDIR = profileDir;
    try {
      return await makeDriver(engine, config, { headless });
    } finally {
      if (hadTmp) process.env.TMPDIR = prevTmp;
      else {
        Reflect.deleteProperty(process.env, 'TMPDIR');
      }
    }
  });
  browserLaunchChain = next.catch(() => null);
  return next;
}

export function formatDriverLaunchError(error: unknown): string {
  const err = asErrorLike(error);
  const msg = String(err.message ?? error);
  if (err.name === 'Error' && !msg.includes('launch')) return msg;
  const reason = paths.restricted();
  const detail = (msg.trim().split(/\r?\n/)[0] ?? '').slice(0, 200);
  return `浏览器无法启动：${err.name || 'Error'}`
    + (detail ? `（${detail}）` : '')
    + (reason ? `。当前进程受限：${reason}` : '。运行 autoskill doctor --launch 可以单独检查浏览器');
}

export function blocked(reason: string, category: string): RunnerOutcome {
  return {
    status: 'Blocked',
    target_started: false,
    reason,
    category,
    actual: '',
    assertions: [],
    duration_ms: 0,
  };
}

export function cancelled(): RunnerOutcome {
  return { ...blocked('运行已取消', 'cancelled'), status: 'Cancelled' };
}

export function emptyAccountSummary(mode: string): RunnerAccountSummary {
  const summary = platformAccounts.summaryForResult(null, { mode });
  if (summary && typeof summary === 'object') return asRecord(summary) as RunnerAccountSummary;
  return {
    account_id: '',
    label: '',
    username: '',
    platform_id: '',
    platform_name: '',
    environment_key: '',
    environment_name: '',
    mode,
  };
}
