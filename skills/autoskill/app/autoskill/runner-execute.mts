// Runner execution orchestration: parallel prefix grouping, concurrency guard, execute(), and spawn().

import { spawn as spawnChild, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as candidatePublication from './candidate-publication-core.mts';
import * as dataRefs from './data-refs.mts';
import * as database from './database.mts';
import * as executionInputs from './execution-inputs.mts';
import { hexId, sha256, stableJson } from './files.mts';
import { tryLock } from './native-locks.mts';
import * as paths from './paths.mts';
import * as projects from './projects.mts';
import * as ir from './replay/ir.mts';
import { classifyBrowserFailure } from './replay/ui-actions.mts';
import * as ui from './replay/ui.mts';
import * as runtimeIdentity from './runtime-identity.mts';
import * as runtimeLog from './runtime-log.mts';
import * as secrets from './secrets.mts';
import * as taskContext from './task-context.mts';
import { record } from './runner-evidence.mts';
import {
  activeSessions,
  blocked,
  children,
  evidenceDir,
  nextWorkerStartedAt,
  publicRun,
  releaseBrowserProfileTempDir,
  RUNNER_ENTRY_FILE,
  sleepMs,
} from './runner-lifecycle.mts';
import {
  buildExecutionPlanForSession,
  flowStartsWithAction,
  needs,
  postconditionOutcome,
  postLoginTailActions,
  sameUrl,
} from './runner-planning.mts';
import {
  archiveFailures,
  parallelLimit,
  recoverInterruptedTargets,
  recoverRuns,
  syncPlan,
} from './runner-recovery.mts';
import { Session } from './runner-session.mts';
import {
  asErrorLike,
  type DbConnection,
  type JsonRecord,
  type RunnerActionStep,
  type RunnerCase,
  type RunnerCounts,
  type RunnerDriver,
  type RunnerExecuteOptions,
  type RunnerLoadTestingMod,
  type RunnerNavPrefixInfo,
  type RunnerOutcome,
  type RunnerParallelGroup,
  type RunnerPlanEntry,
  type RunnerPlanMod,
  type RunnerPostconditionRow,
  type RunnerRecord,
  type RunnerSessionLike,
  type RunnerSpawnOptions,
  type RunnerTaskReportsMod,
  type RunnerTaskStateMod,
} from './runner-types.mts';

import type { UiDriver } from './replay/ui-locator.mts';
import { asUiCase, runUiCase } from './runner-session-ui.mts';

type ConcurrencyLimiter = <T>(fn: () => Promise<T>) => Promise<T>;
const dbOne = database.one as (sql: string, args?: unknown[]) => RunnerRecord | null;
const dbExecute = database.execute as (sql: string, args?: unknown[]) => void;

const STATUS_BUCKET_MAP: Record<string, 'passed' | 'failed'> = {
  Pass: 'passed',
  Fail: 'failed',
};

const PREFIX_SAFE_NAV_ACTIONS = new Set(['click', 'frame_enter', 'frame_exit', 'hover', 'wait_visible', 'wait_hidden']);

function acquire(runId: string, token: string | null): [RunnerRecord, boolean] {
  const claimed = token !== null
    ? database.activateRun(runId, process.pid, token)
    : database.claimRun(runId, process.pid, parallelLimit());
  const run = dbOne('SELECT * FROM runs WHERE id = ?', [runId]);
  if (!run) {
    if (token !== null) {
      return [{ id: runId, project_id: '', engine: 'playwright', status: 'Deleted', deleted: true }, false];
    }
    throw new Error(`运行 ${runId} 不存在`);
  }
  return [run, Boolean(claimed)];
}

async function withRunExecutionGuard<T>(runId: string, callback: () => Promise<T>): Promise<T> {
  const lockDir = join(paths.localPath(), 'locks');
  mkdirSync(lockDir, { recursive: true });
  const release = tryLock(join(lockDir, `exec-${runId}.lock`), true);
  if (!release) {
    throw new Error(`运行 ${runId} 正在执行中，请勿重复启动`);
  }
  try {
    return await callback();
  } finally {
    try {
      release();
    } catch {
      // OS releases handle on close.
    }
  }
}

function logCaseOutcome(
  run: RunnerRecord,
  caseObj: RunnerCase,
  outcome: RunnerOutcome,
  prerequisite: boolean,
  workerStartedAt: number,
): void {
  const status = outcome.status ?? 'Blocked';
  const level = status === 'Pass' ? 'info' : 'warn';
  const err = status === 'Pass' ? null : (outcome.reason || outcome.actual || '');
  runtimeLog.emit(level, 'runner', 'run.case', {
    run_id: run.id,
    project_id: run.project_id,
    case_id: caseObj.id,
    status,
    ms: Math.round(outcome.duration_ms ?? 0),
    err,
    meta: {
      kind: caseObj.kind,
      prereq: Boolean(prerequisite),
      steps: (outcome.steps ?? []).length,
      worker_started_at: workerStartedAt,
    },
  });
}

async function finalizePendingPostconditions(
  run: RunnerRecord,
  plan: RunnerPlanEntry[],
  pending: Map<string, [boolean, string, number]>,
  outcomes: Map<string, RunnerOutcome>,
  session: Session,
  taskStateMod: RunnerTaskStateMod | null,
): Promise<void> {
  for (const [caseId] of [...plan].reverse()) {
    const pendingInfo = pending.get(caseId);
    if (!pendingInfo) continue;
    const caseObj = session.cases[caseId];
    const source = outcomes.get(caseId);
    if (!caseObj || !source) continue;
    const targets = caseObj.extensions?.postconditions ?? [];
    const rows = targets.map((target) => (
      dbOne('SELECT * FROM results WHERE run_id = ? AND case_id = ? ORDER BY id DESC LIMIT 1', [run.id, target]) as unknown as RunnerPostconditionRow | null
    ));
    if (rows.every((r): r is RunnerPostconditionRow => r !== null)) {
      const derived = await session.attempt(caseObj, 'postcondition', () => postconditionOutcome(caseObj, source, rows, { taskStateMod }));
      outcomes.set(caseId, await session.summarize(caseObj, derived));
    }
    const finalOutcome = outcomes.get(caseId);
    if (!finalOutcome) continue;
    const [prerequisite, startedAt, workerStartedAt] = pendingInfo;
    record(run, caseObj, finalOutcome, prerequisite, startedAt, {
      caseContext: session.caseContexts.get(caseId) ?? null,
      workerStartedAt,
      manifest: session.frozenManifest ?? session.manifest,
    });
    logCaseOutcome(run, caseObj, finalOutcome, prerequisite, workerStartedAt);
  }
}

function recomputeRunCounts(chosen: string[], outcomes: Map<string, RunnerOutcome>, counts: RunnerCounts): void {
  counts.done = chosen.filter((id) => outcomes.has(id)).length;
  counts.passed = 0;
  counts.failed = 0;
  counts.blocked = 0;
  for (const id of chosen) {
    const outcome = outcomes.get(id);
    if (outcome) {
      const bucket = STATUS_BUCKET_MAP[outcome.status] ?? 'blocked';
      counts[bucket] += 1;
    }
  }
}

function caseRunLabel(caseObj: RunnerCase, prerequisite: boolean, isChosen: boolean): string {
  if (prerequisite) return `前置：${caseObj.title ?? caseObj.id}`;
  if (!isChosen) return `后置验证：${caseObj.title ?? caseObj.id}`;
  return caseObj.title ?? caseObj.id;
}

type BrowserFailureKind = 'browser_crashed' | 'page_crashed' | 'page_timeout';

interface BatchCrashState {
  consecutiveBrowserCrashes: number;
  environmentDown: boolean;
  quarantinedCases: string[];
  quarantineReasons: Record<string, string>;
}

const BROWSER_FAILURE_KINDS = new Set(['browser_crashed', 'page_crashed', 'page_timeout']);
const MAX_CONSECUTIVE_BROWSER_CRASHES = 3;

function detectOutcomeBrowserFailure(outcome: RunnerOutcome): BrowserFailureKind | null {
  const cat = String(outcome.category ?? '');
  if (BROWSER_FAILURE_KINDS.has(cat)) {
    return cat as BrowserFailureKind;
  }
  const blockerCat = String(outcome.execution_blocker?.category ?? '');
  if (BROWSER_FAILURE_KINDS.has(blockerCat)) {
    return blockerCat as BrowserFailureKind;
  }
  if (outcome.status === 'Pass') return null;
  return classifyBrowserFailure(outcome.reason || outcome.actual || '');
}

function hasBusinessStepProgress(outcome: RunnerOutcome): boolean {
  const steps = Array.isArray(outcome.steps) ? outcome.steps : [];
  return steps.some((step) => step?.status === 'done' && !step.entry);
}

function prerequisiteBlockedOutcome(
  brokenId: string,
  brokenCase: RunnerCase | undefined,
  brokenOutcome: RunnerOutcome | undefined,
): RunnerOutcome {
  const title = brokenCase?.title ?? brokenId;
  if (brokenOutcome?.quarantined) {
    const qReason = String(brokenOutcome.quarantine_reason ?? 'browser_failure');
    return {
      ...blocked(`前置用例 ${brokenId}「${title}」因浏览器故障（${qReason}）已隔离，本用例未执行`, 'prerequisite_failed'),
      quarantined: true,
      quarantine_reason: `prerequisite_quarantined:${qReason}`,
    };
  }
  return blocked(`前置用例 ${brokenId}「${title}」未通过，本用例没有执行`, 'prerequisite_failed');
}

function applyOutcomeQuarantine(
  caseId: string,
  outcome: RunnerOutcome,
  session: Session,
  crashState: BatchCrashState,
): BrowserFailureKind | null {
  const failureKind = detectOutcomeBrowserFailure(outcome);
  if (failureKind) {
    outcome.quarantined = true;
    outcome.quarantine_reason = failureKind;
    session._postLoginLive = null;
    if (!crashState.quarantinedCases.includes(caseId)) {
      crashState.quarantinedCases.push(caseId);
    }
    crashState.quarantineReasons[caseId] = failureKind;
  } else if (outcome.quarantined && !crashState.quarantinedCases.includes(caseId)) {
    crashState.quarantinedCases.push(caseId);
    crashState.quarantineReasons[caseId] = String(outcome.quarantine_reason ?? 'quarantined');
  }
  return failureKind;
}

function updateCrashCircuit(
  crashState: BatchCrashState,
  failureKind: BrowserFailureKind | null,
  hasProgress: boolean,
): void {
  if (failureKind === 'browser_crashed' && !hasProgress) {
    crashState.consecutiveBrowserCrashes += 1;
    if (crashState.consecutiveBrowserCrashes >= MAX_CONSECUTIVE_BROWSER_CRASHES) {
      crashState.environmentDown = true;
    }
  } else {
    crashState.consecutiveBrowserCrashes = 0;
  }
}

async function executeSinglePlannedCase({
  run, caseId, prerequisite, isChosen, session, outcomes, pending, counts, crashState,
}: {
  run: RunnerRecord;
  caseId: string;
  prerequisite: boolean;
  isChosen: boolean;
  session: Session;
  outcomes: Map<string, RunnerOutcome>;
  pending: Map<string, [boolean, string, number]>;
  counts: RunnerCounts;
  crashState: BatchCrashState;
}): Promise<{ failureKind: BrowserFailureKind | null; hasProgress: boolean; broken: boolean }> {
  const caseObj = session.cases[caseId];
  if (!caseObj) return { failureKind: null, hasProgress: false, broken: false };
  database.update('runs', run.id, { current: caseRunLabel(caseObj, prerequisite, isChosen) });
  const startedAt = database.now();
  const workerStartedAt = nextWorkerStartedAt();
  const broken = projects.dependsOn(caseObj).find((dep: string) => outcomes.get(dep)?.status !== 'Pass');
  const rawOutcome = broken
    ? prerequisiteBlockedOutcome(broken, session.cases[broken], outcomes.get(broken))
    : await session.runOne(caseObj);
  const outcome = await session.summarize(caseObj, rawOutcome);
  const failureKind = broken
    ? null
    : applyOutcomeQuarantine(caseId, outcome, session, crashState);
  if (broken && outcome.quarantined && !crashState.quarantinedCases.includes(caseId)) {
    crashState.quarantinedCases.push(caseId);
    crashState.quarantineReasons[caseId] = String(outcome.quarantine_reason ?? 'prerequisite_quarantined');
  }
  outcomes.set(caseId, outcome);
  if (caseObj.extensions?.postconditions?.length) {
    pending.set(caseId, [prerequisite, startedAt, workerStartedAt]);
  } else {
    record(run, caseObj, outcome, prerequisite, startedAt, {
      caseContext: session.caseContexts.get(caseId) ?? null,
      workerStartedAt,
      manifest: session.frozenManifest ?? session.manifest,
    });
    logCaseOutcome(run, caseObj, outcome, prerequisite, workerStartedAt);
  }
  if (isChosen) {
    counts.done += 1;
    const bucket = STATUS_BUCKET_MAP[outcome.status] ?? 'blocked';
    counts[bucket] += 1;
    database.update('runs', run.id, counts);
  }
  return { failureKind, hasProgress: hasBusinessStepProgress(outcome), broken: Boolean(broken) };
}

function resolveFinalRunStatus(interrupted: boolean, counts: RunnerCounts): string {
  if (interrupted) return 'Cancelled';
  if (counts.failed) return 'Fail';
  return counts.blocked ? 'Blocked' : 'Pass';
}

async function loadConcurrencyLimiter(limit: number): Promise<ConcurrencyLimiter> {
  for (const base of String(process.env.NODE_PATH || '').split(delimiter).filter(Boolean)) {
    try {
      const mod = await import(pathToFileURL(join(base, 'p-limit', 'index.js')).href) as { default?: (n: number) => ConcurrencyLimiter };
      if (typeof mod?.default === 'function') return mod.default(limit);
    } catch {
      // Try next NODE_PATH entry.
    }
  }
  let active = 0;
  interface QueueItem {
    fn: () => Promise<unknown>;
    resolve: (value: unknown) => void;
    reject: (reason?: unknown) => void;
  }
  const queue: QueueItem[] = [];
  const next = (): void => {
    while (active < limit && queue.length > 0) {
      const item = queue.shift();
      if (!item) break;
      active += 1;
      Promise.resolve()
        .then(item.fn)
        .then(item.resolve, item.reject)
        .finally(() => {
          active -= 1;
          next();
        });
    }
  };
  return <T,>(fn: () => Promise<T>): Promise<T> => new Promise<T>((resolveFn, rejectFn) => {
    queue.push({
      fn,
      resolve: (v) => resolveFn(v as T),
      reject: rejectFn,
    });
    next();
  });
}

function caseReplayConcurrency(): number {
  const raw = Number.parseInt(process.env.AUTOSKILL_CASE_CONCURRENCY ?? '3', 10);
  return Number.isInteger(raw) && raw >= 1 ? Math.min(raw, 12) : 3;
}

export function isParallelizableUiCase(
  caseObj: RunnerCase | null | undefined,
  prerequisite: boolean,
  session: Partial<RunnerSessionLike>,
  dependedOnIds: Set<string> | null = null,
): boolean {
  if (prerequisite || !caseObj || caseObj.kind !== 'ui') return false;
  if (dependedOnIds?.has(caseObj.id)) return false;
  if (caseObj.as_login || caseObj.extensions?.as_login || caseObj.extensions?.postconditions?.length || caseObj.extensions?.extract) return false;
  const sessWithMixed = session as Partial<RunnerSessionLike> & { mixed?: boolean };
  if (sessWithMixed.mixed || session.run?.engine !== 'playwright') return false;
  if (session.run?.headed) return false;
  const loginId = session.auth?.ui_case || session.auth?.ui_login_case || null;
  if (loginId && caseObj.id === loginId) return false;
  const deps: string[] = projects.dependsOn(caseObj) as string[];
  const authOnlyDeps = deps.length === 0 || (Boolean(loginId) && deps.every((d) => d === loginId));
  if (!authOnlyDeps) return false;
  const needsAuth = !caseObj.extensions?.no_login && (
    (loginId !== null && deps.includes(loginId))
    || Boolean(loginId)
    || Boolean(session.environment?.login_required)
  );
  const authOverrideMode = caseObj.extensions?.auth_override?.mode;
  if (authOverrideMode === 'account' || authOverrideMode === 'none') return false;
  if (caseObj.extensions?.entry && typeof caseObj.extensions.entry === 'object') return false;
  if (needsAuth) {
    if (caseObj.risk !== 'read') return false;
    if (caseObj.extensions?.auth?.mode === 'override' || caseObj.extensions?.account_id) return false;
  }
  const auto = caseObj.extensions?.automation;
  if (!auto || (auto.actions ?? []).some((s) => s?.action === 'captcha')) return false;
  return true;
}

export function extractNavPrefix(
  caseObj: RunnerCase | null | undefined,
  { authKey = 'anon', baseUrl = '' }: { authKey?: string; baseUrl?: string } = {},
): RunnerNavPrefixInfo {
  const auto = caseObj?.extensions?.automation;
  if (!auto || caseObj?.kind !== 'ui' || caseObj?.risk !== 'read' || auto.setup_cases?.length) {
    return { groupKey: '', prefixHash: '', prefixLength: 0, startUrl: '', authKey };
  }
  const actions = Array.isArray(auto.actions) ? auto.actions : [];
  const startUrl = String(auto.start_url || baseUrl || '').trim().replace(/\/+$/, '');
  const declaredLen = Number(caseObj?.extensions?.nav_prefix?.prefix_length || 0);
  let prefixLength = 0;
  if (Number.isInteger(declaredLen) && declaredLen > 0 && declaredLen <= actions.length) {
    const slice = actions.slice(0, declaredLen);
    if (slice.every((s) => s && !Object.hasOwn(s, 'assertion') && typeof s.action === 'string' && PREFIX_SAFE_NAV_ACTIONS.has(s.action))) {
      prefixLength = declaredLen;
    }
  }
  if (prefixLength === 0) {
    let idx = 0;
    while (idx < actions.length) {
      const step = actions[idx];
      if (!step || Object.hasOwn(step, 'assertion') || typeof step.action !== 'string' || !PREFIX_SAFE_NAV_ACTIONS.has(step.action)) break;
      idx += 1;
    }
    const hasAssertions = Array.isArray(auto.assertions) && auto.assertions.length > 0;
    if (idx > 0 && (idx < actions.length || hasAssertions)) {
      prefixLength = idx;
    }
  }
  if (prefixLength <= 0) {
    return { groupKey: '', prefixHash: '', prefixLength: 0, startUrl, authKey };
  }
  const prefixSteps = actions.slice(0, prefixLength).map((s) => ({
    action: s.action,
    locators: s.locators ?? null,
    context: s.context ?? null,
    frame_url: s.frame_url ?? null,
    to: s.to ?? null,
  }));
  const prefixHash = sha256(Buffer.from(stableJson({ authKey, startUrl, prefixSteps }), 'utf8')).slice(0, 16);
  const groupKey = `${authKey}|${startUrl}|${prefixHash}`;
  return { groupKey, prefixHash, prefixLength, startUrl, authKey };
}

export function groupParallelCasesByPrefix(
  parallelEntries: RunnerPlanEntry[],
  session: Partial<RunnerSessionLike> | null | undefined,
): RunnerParallelGroup[] {
  const loginId = session?.auth?.ui_case || session?.auth?.ui_login_case || null;
  const baseUrl = session?.config?.base_url || '';
  const groups: RunnerParallelGroup[] = [];
  const byKey = new Map<string, RunnerParallelGroup>();
  for (const entry of parallelEntries) {
    const [caseId] = entry;
    const caseObj = session?.cases?.[caseId];
    const needsAuth = Boolean(caseObj && !caseObj.extensions?.no_login && (loginId || session?.environment?.login_required));
    const authKey = needsAuth ? `auth:${loginId || 'env'}` : 'anon';
    const info = extractNavPrefix(caseObj, { authKey, baseUrl });
    if (info.groupKey && info.prefixLength > 0) {
      let grp = byKey.get(info.groupKey);
      if (!grp) {
        grp = { groupKey: info.groupKey, prefixLength: info.prefixLength, entries: [] };
        byKey.set(info.groupKey, grp);
        groups.push(grp);
      }
      grp.entries.push(entry);
    } else {
      groups.push({ groupKey: '', prefixLength: 0, entries: [entry] });
    }
  }
  return groups;
}

function parallelAuthStateForCase(
  session: Session,
  caseObj: RunnerCase,
): { state: unknown; signedIn: boolean; login: RunnerCase | null; postEnterActions: RunnerActionStep[] | null } {
  const loginId = session.auth?.ui_case || session.auth?.ui_login_case || null;
  const login = loginId ? (session.cases?.[loginId] ?? null) : null;
  const signedIn = Boolean(login) && needs(caseObj.id, login?.id, session.cases);
  const needsAuth = !caseObj.extensions?.no_login && (signedIn || Boolean(session.environment?.login_required));
  const state = needsAuth ? (session.saved?.ui ?? null) : null;
  let postEnterActions: RunnerActionStep[] | null = null;
  if (signedIn && login) {
    const firstFlow = caseObj.extensions?.automation;
    const firstStartUrl = firstFlow?.start_url ? session.absolute(String(ir.expand(firstFlow.start_url))) : (session.config.base_url || '');
    const tail = postLoginTailActions(login);
    const loginLanding = session.absolute(session._loginProbeUrl(login.extensions?.automation ?? null, firstStartUrl));
    if (tail.length && sameUrl(firstStartUrl, loginLanding) && !flowStartsWithAction(firstFlow, tail)) {
      postEnterActions = tail;
    }
  }
  return { state, signedIn, login, postEnterActions };
}

async function runIsolatedParallelUiCase(
  session: Session,
  caseObj: RunnerCase,
  { worker: existingWorker = null, keepPage = false, skipPrefixCount = 0 }: {
    worker?: RunnerDriver | null;
    keepPage?: boolean;
    skipPrefixCount?: number;
  } = {},
): Promise<RunnerOutcome> {
  const ownsWorker = !existingWorker;
  let worker = existingWorker;
  if (!worker) {
    const driver = await session.browser();
    if (!driver || typeof driver.createContextWorker !== 'function') return session.runOne(caseObj);
    worker = driver.createContextWorker();
    if (!worker) return session.runOne(caseObj);
  }
  const [authMode, accountMeta, scope] = session._effectiveAuth(caseObj);
  const { state, signedIn, postEnterActions } = parallelAuthStateForCase(session, caseObj);
  const effectiveCase = session._resolveEffectiveUiReplayCase(caseObj, { signedIn, authMode, scope });
  const automation = effectiveCase.extensions?.automation ?? {};
  const accId = accountMeta?.account_id || '';
  const irVars = accId ? { ...session.variables, ...session._accountRuntimeVars(accId), ...session.explicitInputs } : session.variables;
  session.count += 1;
  const seq = session.count;
  try {
    return await ir.with_expansion_scope(async () => {
      ir.set_rand(`${String(session.rand)}${seq}`);
      ir.set_variables(irVars);
      if (!keepPage) {
        await session._resetDriver(worker, state, automation);
      }
      const outcome = await session.attempt(effectiveCase, 'case', (attemptId) => runUiCase(
        worker as unknown as UiDriver,
        asUiCase(effectiveCase),
        session.config,
        evidenceDir(session.run.id),
        session.shot(attemptId),
        {
          keepPage,
          skipPrefixCount: keepPage ? skipPrefixCount : 0,
          ...(!keepPage && postEnterActions?.length ? { postEnterActions } : {}),
          projectId: session.run?.project_id || null,
        },
      ));
      if (keepPage && outcome.status !== 'Pass') {
        await session._resetDriver(worker, state, automation);
        return await session.attempt(effectiveCase, 'case', (attemptId) => runUiCase(
          worker as unknown as UiDriver,
          asUiCase(effectiveCase),
          session.config,
          evidenceDir(session.run.id),
          session.shot(attemptId),
          {
            keepPage: false,
            skipPrefixCount: 0,
            ...(postEnterActions?.length ? { postEnterActions } : {}),
            projectId: session.run?.project_id || null,
          },
        ));
      }
      return outcome;
    }, { seq });
  } catch (error) {
    const [classifiedCategory, detail] = ui.classify(error, worker as unknown as UiDriver);
    const browserFailureKind = (BROWSER_FAILURE_KINDS.has(classifiedCategory)
      ? classifiedCategory
      : classifyBrowserFailure(error)) as BrowserFailureKind | null;
    return blocked(`并发上下文执行失败：${detail}`, browserFailureKind ?? 'environment');
  } finally {
    if (ownsWorker) await worker.close().catch(() => { /* ignore */ });
  }
}

async function executeParallelGroup({
  run, group, chosenSet, session, outcomes, counts, crashState, shouldStop,
}: {
  run: RunnerRecord;
  group: RunnerParallelGroup;
  chosenSet: Set<string>;
  session: Session;
  outcomes: Map<string, RunnerOutcome>;
  counts: RunnerCounts;
  crashState: BatchCrashState;
  shouldStop: () => boolean;
}): Promise<void> {
  const entries = group.entries;
  if (!entries.length) return;
  const driver = await session.browser();
  const canUseWorker = Boolean(driver && typeof driver.createContextWorker === 'function');
  let worker: RunnerDriver | null = canUseWorker && driver?.createContextWorker ? driver.createContextWorker() : null;
  let liveUrlAfterPrev = '';
  let prevPassed = false;
  try {
    for (let idx = 0; idx < entries.length; idx += 1) {
      if (shouldStop()) break;
      const entry = entries[idx];
      if (!entry) continue;
      const [caseId] = entry;
      const caseObj = session.cases[caseId];
      if (!caseObj) continue;
      const isChosen = chosenSet.has(caseId);
      const startedAt = database.now();
      const workerStartedAt = nextWorkerStartedAt();
      const broken = projects.dependsOn(caseObj).find((dep: string) => outcomes.get(dep)?.status !== 'Pass');
      let rawOutcome: RunnerOutcome;
      if (broken) {
        rawOutcome = prerequisiteBlockedOutcome(broken, session.cases[broken], outcomes.get(broken));
        prevPassed = false;
        liveUrlAfterPrev = '';
      } else {
        if (canUseWorker && !worker && driver?.createContextWorker) {
          worker = driver.createContextWorker();
        }
        if (canUseWorker && !worker) {
          // Shared browser disconnected: never fall back to session.runOne() concurrently across groups.
          rawOutcome = blocked('共享浏览器已断连或崩溃，并发上下文不可重建', 'browser_crashed');
          prevPassed = false;
          liveUrlAfterPrev = '';
        } else {
          let canReusePrefix = false;
          if (worker && idx > 0 && prevPassed && group.prefixLength > 0 && caseObj.risk === 'read') {
            const curUrl = await Promise.resolve().then(() => worker?.url?.() ?? '').catch(() => '');
            if (curUrl && liveUrlAfterPrev && sameUrl(curUrl, liveUrlAfterPrev)) {
              canReusePrefix = true;
            }
          }
          rawOutcome = worker
            ? await runIsolatedParallelUiCase(session, caseObj, {
                worker,
                keepPage: canReusePrefix,
                skipPrefixCount: canReusePrefix ? group.prefixLength : 0,
              })
            : await session.runOne(caseObj);
          prevPassed = rawOutcome.status === 'Pass';
          liveUrlAfterPrev = prevPassed && worker
            ? await Promise.resolve().then(() => worker?.url?.() ?? '').catch(() => '')
            : '';
        }
      }
      const outcome = await session.summarize(caseObj, rawOutcome);
      const failureKind = broken
        ? null
        : applyOutcomeQuarantine(caseId, outcome, session, crashState);
      if (broken && outcome.quarantined && !crashState.quarantinedCases.includes(caseId)) {
        crashState.quarantinedCases.push(caseId);
        crashState.quarantineReasons[caseId] = String(outcome.quarantine_reason ?? 'prerequisite_quarantined');
      }
      if (!broken) {
        updateCrashCircuit(crashState, failureKind, hasBusinessStepProgress(outcome));
      }
      if (failureKind === 'browser_crashed' || failureKind === 'page_crashed') {
        prevPassed = false;
        liveUrlAfterPrev = '';
        if (worker) {
          await worker.close().catch(() => { /* ignore */ });
          worker = null;
        }
      }
      outcomes.set(caseId, outcome);
      record(run, caseObj, outcome, false, startedAt, {
        caseContext: session.caseContexts.get(caseId) ?? null,
        workerStartedAt,
        manifest: session.frozenManifest ?? session.manifest,
      });
      logCaseOutcome(run, caseObj, outcome, false, workerStartedAt);
      if (isChosen) {
        counts.done += 1;
        const bucket = STATUS_BUCKET_MAP[outcome.status] ?? 'blocked';
        counts[bucket] += 1;
        database.update('runs', run.id, counts);
      }
    }
  } finally {
    if (worker) await worker.close().catch(() => { /* ignore */ });
  }
}

async function runCases(
  run: RunnerRecord,
  chosen: string[],
  session: Session,
  counts: RunnerCounts,
  { taskStateMod = null }: { taskStateMod?: RunnerTaskStateMod | null } = {},
): Promise<{ status: string; reason: string }> {
  const outcomes = new Map<string, RunnerOutcome>();
  const pending = new Map<string, [boolean, string, number]>();
  const chosenSet = new Set<string>(chosen);
  let interrupted = false;
  const crashState: BatchCrashState = {
    consecutiveBrowserCrashes: 0,
    environmentDown: false,
    quarantinedCases: [],
    quarantineReasons: {},
  };
  const plan = buildExecutionPlanForSession(chosen, session);

  const dependedOnIds = new Set<string>(
    plan.flatMap(([cid]) => projects.dependsOn(session.cases[cid] ?? {}) as string[]),
  );
  const sequentialPlan: RunnerPlanEntry[] = [];
  const parallelPlan: RunnerPlanEntry[] = [];
  for (const entry of plan) {
    const [caseId, prerequisite] = entry;
    if (isParallelizableUiCase(session.cases[caseId], prerequisite, session, dependedOnIds)) {
      parallelPlan.push(entry);
    } else {
      sequentialPlan.push(entry);
    }
  }

  for (const [caseId, prerequisite] of sequentialPlan) {
    const live = dbOne('SELECT cancel FROM runs WHERE id = ?', [run.id]) as { cancel?: number | boolean } | null;
    if (!live || live.cancel) {
      interrupted = true;
      break;
    }
    const { failureKind, hasProgress, broken } = await executeSinglePlannedCase({
      run, caseId, prerequisite, isChosen: chosenSet.has(caseId), session, outcomes, pending, counts, crashState,
    });
    if (!broken) {
      updateCrashCircuit(crashState, failureKind, hasProgress);
      if (crashState.environmentDown) break;
    }
  }

  if (!interrupted && !crashState.environmentDown && parallelPlan.length > 0) {
    const concurrency = caseReplayConcurrency();
    const firstParallel = parallelPlan[0];
    if (parallelPlan.length === 1 && firstParallel) {
      const [caseId, prerequisite] = firstParallel;
      const { failureKind, hasProgress, broken } = await executeSinglePlannedCase({
        run, caseId, prerequisite, isChosen: chosenSet.has(caseId), session, outcomes, pending, counts, crashState,
      });
      if (!broken) {
        updateCrashCircuit(crashState, failureKind, hasProgress);
      }
    } else {
      await session.browser();
      const groups = groupParallelCasesByPrefix(parallelPlan, session);
      const limit = await loadConcurrencyLimiter(Math.max(1, concurrency));
      const checkStop = (): boolean => {
        if (crashState.environmentDown) return true;
        const live = dbOne('SELECT cancel FROM runs WHERE id = ?', [run.id]) as { cancel?: number | boolean } | null;
        if (!live || live.cancel) {
          interrupted = true;
          return true;
        }
        return false;
      };
      await Promise.all(groups.map((group) => limit(async () => {
        if (checkStop()) return;
        await executeParallelGroup({
          run, group, chosenSet, session, outcomes, counts, crashState, shouldStop: checkStop,
        });
      })));
    }
  }

  await finalizePendingPostconditions(run, plan, pending, outcomes, session, taskStateMod);
  recomputeRunCounts(chosen, outcomes, counts);
  database.update('runs', run.id, counts);
  if (crashState.quarantinedCases.length > 0) {
    runtimeLog.warn('runner', 'run.quarantine', {
      run_id: run.id,
      project_id: run.project_id,
      meta: {
        environment_down: crashState.environmentDown,
        quarantined_count: crashState.quarantinedCases.length,
        quarantined_cases: crashState.quarantinedCases,
        reasons: crashState.quarantineReasons,
      },
    });
  }
  if (crashState.environmentDown) {
    return {
      status: 'Blocked',
      reason: `environment_down: 连续 ${MAX_CONSECUTIVE_BROWSER_CRASHES} 条用例在无业务步骤进展前触发 browser_crashed，已熔断批次（已隔离 ${crashState.quarantinedCases.length} 条）`,
    };
  }
  return { status: resolveFinalRunStatus(interrupted, counts), reason: '' };
}

function classifyRunnerException(error: unknown, runId: string, projectId: string, started: number): string {
  const err = asErrorLike(error);
  if (err.name === 'Error' && !err.stack?.includes('TypeError')) {
    return err.message ?? String(error);
  }
  runtimeLog.error('runner', 'run.exception', {
    exc: asErrorLike(error),
    run_id: runId,
    project_id: projectId,
    ms: runtimeLog.elapsedMs(started),
  });
  return `运行器出错：${err.name || 'Error'}`;
}

async function executeClaimed(
  run: RunnerRecord,
  { taskStateMod = null }: { taskStateMod?: RunnerTaskStateMod | null } = {},
): Promise<RunnerRecord> {
  const started = performance.now();
  const runId = run.id;
  const chosen: string[] = typeof run.case_ids === 'string'
    ? (JSON.parse(run.case_ids) as string[])
    : (run.case_ids ?? []);
  const counts: RunnerCounts = { done: 0, passed: 0, failed: 0, blocked: 0 };
  let final = 'Pass';
  let reason = '';
  let session: Session | null = null;

  runtimeLog.info('runner', 'run.start', {
    run_id: runId,
    project_id: run.project_id,
    task_id: run.task_id,
    meta: {
      engine: run.engine,
      trigger: run.trigger,
      total: chosen.length,
      queue_ms: runtimeLog.sinceIsoMs(run.created_at),
    },
  });

  try {
    if (run.cancel) {
      database.finishRun(runId, process.pid, counts, 'Cancelled', '');
      runtimeLog.warn('runner', 'run.finish', {
        run_id: runId, project_id: run.project_id, status: 'Cancelled',
        ms: runtimeLog.elapsedMs(started), meta: counts,
      });
      return (dbOne('SELECT * FROM runs WHERE id = ?', [runId]))
        ?? { id: runId, project_id: run.project_id, engine: run.engine, status: 'Cancelled', trigger: run.trigger };
    }
    if (!run.input_hash) {
      const [frozen] = executionInputs.freeze(run.project_id, chosen, run.engine) as [JsonRecord, unknown];
      const manifestRef = typeof frozen.input_manifest === 'string' ? dataRefs.store(frozen.input_manifest) : frozen.input_manifest;
      database.update('runs', runId, { ...frozen, input_manifest: manifestRef });
      Object.assign(run, frozen);
    }
    session = new Session(run, Boolean(run.force_login));
    activeSessions.set(runId, session);
    session.startCancelWatch();
    const runOutcome = await secrets.withValues(session.manifest.credentials, () => runCases(run, chosen, session as Session, counts, { taskStateMod })) as { status: string; reason: string };
    final = runOutcome.status;
    if (runOutcome.reason) reason = runOutcome.reason;
  } catch (error) {
    final = 'Blocked';
    reason = classifyRunnerException(error, runId, run.project_id, started);
  } finally {
    activeSessions.delete(runId);
    if (session) await session.close().catch(() => { /* ignore */ });
    else {
      releaseBrowserProfileTempDir(runId);
    }
  }

  if (!dbOne('SELECT id FROM runs WHERE id = ?', [runId])) {
    runtimeLog.warn('runner', 'run.finish', {
      run_id: runId, project_id: run.project_id, task_id: run.task_id, status: 'Deleted',
      ms: runtimeLog.elapsedMs(started), err: '运行已删除',
      meta: { total_ms: runtimeLog.sinceIsoMs(run.created_at), ...counts },
    });
    return { id: runId, project_id: run.project_id, engine: run.engine, status: 'Deleted', deleted: true, trigger: run.trigger };
  }
  if (reason) {
    database.withConnection((conn) => {
      recoverInterruptedTargets(conn as unknown as DbConnection, run, session?.frozenManifest ?? null);
      const row = conn.prepare('SELECT done, failed FROM runs WHERE id=?').get(runId) as { done: number; failed: number } | undefined;
      if (row) {
        counts.done = row.done;
        counts.failed = row.failed;
      }
    });
  }
  database.finishRun(runId, process.pid, counts, final, reason);
  try {
    candidatePublication.promoteRetestedCandidates(run);
  } catch {
    // Non-fatal candidate promotion; run results remain intact.
  }
  runtimeLog.emit(final === 'Pass' ? 'info' : 'warn', 'runner', 'run.finish', {
    run_id: runId, project_id: run.project_id, task_id: run.task_id, status: final,
    ms: runtimeLog.elapsedMs(started), err: reason,
    meta: { total_ms: runtimeLog.sinceIsoMs(run.created_at), ...counts },
  });
  return (dbOne('SELECT * FROM runs WHERE id = ?', [runId]))
    ?? { id: runId, project_id: run.project_id, engine: run.engine, status: 'Deleted', deleted: true, trigger: run.trigger };
}

function executeGuarded(
  runId: string,
  forceLogin: boolean,
  claimToken: string | null,
  { loadTestingMod = null, planMod = null, taskStateMod = null }: {
    loadTestingMod?: RunnerLoadTestingMod | null;
    planMod?: RunnerPlanMod | null;
    taskStateMod?: RunnerTaskStateMod | null;
  } = {},
): Promise<RunnerRecord | null> | RunnerRecord | null {
  if (forceLogin) {
    dbExecute("UPDATE runs SET force_login = 1 WHERE id = ? AND status = 'Queued'", [runId]);
  }
  const [run, claimed] = acquire(runId, claimToken);
  if (run.deleted) return run;
  if (!claimed) {
    return claimToken !== null || database.FINISHED.includes(run.status) ? run : null;
  }
  return taskContext.withSession(run.session_id || null, async () => {
    try {
      if (run.family === 'load') {
        const loadTesting = (loadTestingMod ?? await import('./load-testing.mts')) as RunnerLoadTestingMod;
        return await loadTesting.executeClaimed(run);
      }
      return await executeClaimed(run, { taskStateMod });
    } finally {
      if (dbOne('SELECT id FROM runs WHERE id = ?', [runId])) {
        await syncPlan(run, { planMod });
      }
    }
  }) as Promise<RunnerRecord | null>;
}

function buildExecutionReport(
  result: RunnerRecord,
  runId: string,
  forRunFn: ((id: string) => JsonRecord) | undefined,
): JsonRecord {
  if (result.deleted) {
    return { status: 'skipped', reason: '运行已删除，报告已随记录清理', retryable: false };
  }
  if (result.trigger === 'login' || result.trigger === 'candidate' || result.trigger === 'stability_observation') {
    return { status: 'skipped', reason: '内部验证运行不单独生成运行报告', retryable: false };
  }
  return typeof forRunFn === 'function'
    ? forRunFn(runId)
    : { status: 'skipped', reason: '报告模块未加载', retryable: false };
}

export async function execute(
  runId: string,
  forceLogin = false,
  {
    claimToken = null,
    taskReportsMod = null,
    taskStateMod = null,
    loadTestingMod = null,
    planMod = null,
  }: RunnerExecuteOptions = {},
): Promise<RunnerRecord> {
  database.init();
  const taskReports = (taskReportsMod ?? await import('./task-reports.mts').catch(() => null)) as RunnerTaskReportsMod | null;
  const forRunFn = taskReports?.forRun ?? taskReports?.for_run;
  const envMaxAttempts = Number(process.env.AUTOSKILL_MAX_EXECUTE_ATTEMPTS);
  const maxAttempts = Number.isFinite(envMaxAttempts) && envMaxAttempts > 0
    ? Math.floor(envMaxAttempts)
    : 3000;
  let result: RunnerRecord | null = null;
  for (let attemptCount = 0; attemptCount < maxAttempts; attemptCount += 1) {
    result = await withRunExecutionGuard(runId, async () => executeGuarded(runId, forceLogin, claimToken, {
      loadTestingMod, planMod, taskStateMod,
    }));
    if (result !== null) break;
    await recoverRuns({ taskReportsMod, planMod });
    await sleepMs(60);
  }
  if (result === null) {
    throw new Error(`运行 ${runId} 等待执行超时：超过最大重试次数 (${maxAttempts})`);
  }
  result = { ...result, test_report: buildExecutionReport(result, runId, forRunFn) };
  if (!result.deleted) {
    archiveFailures(runId);
    if (!dbOne('SELECT id FROM runs WHERE id = ?', [runId])) {
      result.test_report = { status: 'skipped', reason: '运行已删除，报告已随记录清理', retryable: false };
    }
  }
  return publicRun(result, { taskStateMod });
}

export async function spawn(
  runId: string,
  forceLogin = false,
  { taskReportsMod = null, planMod = null }: RunnerSpawnOptions = {},
): Promise<number | null> {
  const token = hexId();
  if (forceLogin) {
    dbExecute("UPDATE runs SET force_login = 1 WHERE id = ? AND status = 'Queued'", [runId]);
  }
  if (!database.claimRun(runId, process.pid, parallelLimit(), token)) {
    return null;
  }
  const rollbackClaimedSpawn = async (reasonText: string): Promise<void> => {
    dbExecute(
      "UPDATE runs SET status = CASE WHEN cancel = 1 THEN 'Cancelled' ELSE 'Blocked' END, "
      + "reason = CASE WHEN cancel = 1 THEN '' ELSE ? END, finished_at = ?, claim_token = '', pid = NULL "
      + "WHERE id = ? AND status = 'Running' AND claim_token = ?",
      [reasonText, database.now(), runId, token],
    );
    const current = dbOne('SELECT * FROM runs WHERE id = ?', [runId]);
    if (current && !current.delete_requested) {
      await syncPlan(current, { planMod });
      const taskReports = (taskReportsMod ?? await import('./task-reports.mts').catch(() => null)) as RunnerTaskReportsMod | null;
      const forRunFn = taskReports?.forRun ?? taskReports?.for_run;
      if (typeof forRunFn === 'function') forRunFn(runId);
    }
  };
  let child: ChildProcess;
  try {
    const baseOpts = {
      cwd: paths.APP,
      env: paths.childEnv(),
      stdio: 'ignore' as const,
      windowsHide: true,
    };
    try {
      child = spawnChild(process.execPath, [RUNNER_ENTRY_FILE, runId, '--claim-token', token], { ...baseOpts, detached: true });
    } catch (err) {
      const code = asErrorLike(err).code;
      if (process.platform === 'win32' && (code === 'EACCES' || code === 'EPERM')) {
        child = spawnChild(process.execPath, [RUNNER_ENTRY_FILE, runId, '--claim-token', token], { ...baseOpts, detached: false });
      } else {
        throw err;
      }
    }
    child.on('error', (err) => {
      runtimeLog.error('runner', 'run.child_error', { exc: asErrorLike(err), run_id: runId });
    });
    child.unref();
  } catch (error) {
    runtimeLog.error('runner', 'run.spawn_failed', { exc: asErrorLike(error), run_id: runId });
    await rollbackClaimedSpawn(`无法启动运行进程：${asErrorLike(error).name || 'Error'}`);
    return null;
  }
  if (typeof child.pid !== 'number') {
    runtimeLog.error('runner', 'run.spawn_failed', { exc: new Error('spawn returned without pid'), run_id: runId });
    await rollbackClaimedSpawn('无法启动运行进程：未分配进程号');
    return null;
  }
  children.set(child.pid, child);
  const owner = runtimeIdentity.current(child.pid) as JsonRecord;
  const ownerJson = `{${Object.entries(owner).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ')}}`;
  dbExecute(
    "UPDATE runs SET pid = ?, owner_identity = ? WHERE id = ? AND status = 'Running' AND claim_token = ?",
    [child.pid, ownerJson, runId, token],
  );
  return child.pid;
}
