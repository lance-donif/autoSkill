// Candidate run awaiting, batch settlement, idempotent task receipts, and in-flight run lookup.
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as candidatePublication from './candidate-publication.mts';
import { resolve as resolveDataRef } from './data-refs.mts';
import * as database from './database.mts';
import { isFile, isRecord, readJsonStrict, stableJson } from './files.mts';
import { localPath, withWorkspace, workspace } from './paths.mts';
import * as projects from './projects.mts';
import { buildWaitDiagnostics } from './case-submission-normalize.mts';
import {
  asErrorWithMessage,
  asString,
  type CandidateEntry,
  type CandidateTask,
  type CaseRecord,
  type CliLike,
  type FailedCaseItem,
  type JsonRecord,
  type PublicationState,
  type QueuedRunState,
  type RunnerLike,
  type RunRow,
  type RunSummary,
  type TaskBatch,
  type WaitDiagnostic,
} from './case-submission-types.mts';

type SqlParam = string | number | boolean | null | undefined;

export const dbOne = database.one as unknown as (sql: string, params: readonly SqlParam[], root?: string) => unknown;
export const dbRows = database.rows as unknown as (sql: string, params: readonly SqlParam[], root?: string) => unknown[];
export const dbExecute = database.execute as unknown as (sql: string, params: readonly SqlParam[], root?: string) => unknown;
export const dbFinished: readonly string[] = database.FINISHED as readonly string[];

function isQueueWorkerAlive(rootDir: string, runnerMod: RunnerLike): boolean {
  const file = join(localPath(rootDir), 'queue-worker.json');
  if (!isFile(file)) return false;
  try {
    const val = readJsonStrict(file) as JsonRecord;
    return typeof val.pid === 'number' && Number.isInteger(val.pid)
      && typeof runnerMod.processAlive === 'function'
      && runnerMod.processAlive(val.pid);
  } catch {
    return false;
  }
}

function canKickQueuedRun(runRow: RunRow, runnerMod: RunnerLike, rootDir: string): boolean {
  const active = dbRows(
    "SELECT id, family, project_id, account_lock_key FROM runs WHERE status = 'Running'",
    [],
    rootDir,
  ) as RunRow[];
  if (active.length >= (typeof runnerMod.parallelLimit === 'function' ? runnerMod.parallelLimit() : 2)) return false;
  if (runRow.family === 'replay') {
    const lockKey = runRow.account_lock_key || '';
    if (active.some((a) => a.family === 'replay' && (a.project_id === runRow.project_id || (lockKey && a.account_lock_key === lockKey)))) {
      return false;
    }
  }
  return true;
}

// Another executor (the queue worker or a spawned child) already holds this run: keep polling for its result instead of failing the submit.
export function ignoreHeldRun(error: unknown): void {
  if (!/正在执行中/.test(asErrorWithMessage(error).message)) throw error;
}

export interface AwaitCandidateRunsOptions {
  workerStatus?: string;
  allowInProcessFallback?: boolean;
  runner?: RunnerLike | null;
  cliMod?: CliLike | null;
  root?: string;
}

export interface AwaitCandidateRunsResult {
  runs: RunSummary[];
  publication: PublicationState | null;
  diagnostics: WaitDiagnostic[];
  timed_out: boolean;
}

export async function awaitCandidateRuns(
  runIds: readonly string[],
  waitSeconds: number | string,
  {
    workerStatus = 'running',
    allowInProcessFallback = false,
    runner = null,
    cliMod = null,
    root = workspace(),
  }: AwaitCandidateRunsOptions = {},
): Promise<AwaitCandidateRunsResult> {
  if (!Array.isArray(runIds) || !runIds.length) {
    return { runs: [], publication: null, diagnostics: [], timed_out: false };
  }
  const cli = (cliMod ?? await import('./run-settlement.mts')) as unknown as CliLike;
  const runnerMod = (runner ?? await import('./runner.mts')) as unknown as RunnerLike;
  const summaryFn = cli.runSummary ?? cli.run_summary;
  const deadlineMs = performance.now() + Math.max(0, Number(waitSeconds)) * 1000;
  let timedOut = false;

  for (const rid of runIds) {
    const queuedSince = performance.now();
    let [lastRecover, spawnAttempted, inProcessAttempted] = [queuedSince, false, false];
    while (true) {
      const run = dbOne('SELECT * FROM runs WHERE id = ?', [rid], root) as RunRow | null;
      if (!run) throw new Error('运行不存在');
      if (
        allowInProcessFallback
        && !inProcessAttempted
        && run.status === 'Blocked'
        && String(run.reason || '').startsWith('无法启动运行进程')
        && typeof runnerMod.execute === 'function'
      ) {
        inProcessAttempted = true;
        dbExecute(
          "UPDATE runs SET status = 'Queued', reason = '', finished_at = NULL, started_at = NULL, pid = NULL, claim_token = '' WHERE id = ? AND status = 'Blocked'",
          [rid],
          root,
        );
        const prevHeaded = process.env.AUTOSKILL_HEADED;
        try {
          const execPromise = withWorkspace(root, () => runnerMod.execute?.(rid)) as Promise<unknown>;
          await execPromise.catch(ignoreHeldRun);
        } finally {
          if (prevHeaded === undefined) delete process.env.AUTOSKILL_HEADED;
          else {
            process.env.AUTOSKILL_HEADED = prevHeaded;
          }
        }
        continue;
      }
      if (dbFinished.includes(run.status)) break;
      const now = performance.now();
      if (run.status === 'Queued' && !spawnAttempted && typeof runnerMod.spawn === 'function') {
        const createdMs = Date.parse(asString(run.created_at));
        const queuedAgeMs = Math.max(now - queuedSince, Number.isFinite(createdMs) ? Date.now() - createdMs : 0);
        const needFallback = workerStatus === 'unavailable' || (queuedAgeMs > 1500 && !isQueueWorkerAlive(root, runnerMod));
        if (needFallback && canKickQueuedRun(run, runnerMod, root)) {
          spawnAttempted = true;
          let pid: number | null = null;
          let spawnErr: unknown = null;
          try { pid = (await withWorkspace(root, () => runnerMod.spawn?.(rid))) ?? null; } catch (error) { spawnErr = error; }
          if (pid === null && allowInProcessFallback && typeof runnerMod.execute === 'function') {
            const afterSpawn = dbOne('SELECT * FROM runs WHERE id = ?', [rid], root) as RunRow | null;
            const errCode = asErrorWithMessage(spawnErr).code ?? '';
            const sandboxDenied = ['EPERM', 'EACCES'].includes(errCode)
              || (afterSpawn?.status === 'Blocked' && String(afterSpawn.reason || '').startsWith('无法启动运行进程'));
            if (sandboxDenied) {
              dbExecute(
                "UPDATE runs SET status = 'Queued', reason = '', finished_at = NULL, started_at = NULL, pid = NULL, claim_token = '' WHERE id = ? AND status = 'Blocked'",
                [rid],
                root,
              );
              const prevHeaded = process.env.AUTOSKILL_HEADED;
              try {
                const execPromise = withWorkspace(root, () => runnerMod.execute?.(rid)) as Promise<unknown>;
                await execPromise.catch(ignoreHeldRun);
              } finally {
                if (prevHeaded === undefined) delete process.env.AUTOSKILL_HEADED;
                else {
                  process.env.AUTOSKILL_HEADED = prevHeaded;
                }
              }
              continue;
            }
          }
          continue;
        }
      }
      if (now >= deadlineMs) {
        timedOut = true;
        break;
      }
      if (now - lastRecover >= 5000 && typeof runnerMod.recoverRuns === 'function') {
        await withWorkspace(root, () => runnerMod.recoverRuns?.());
        lastRecover = performance.now();
      }
      await delay(Math.min(200, Math.max(40, deadlineMs - performance.now())));
    }
  }

  const lastRunId = runIds[runIds.length - 1] ?? '';
  let publication = candidatePublication.receipt(lastRunId, root) as PublicationState | null;
  if (!timedOut && publication && !publication.complete) {
    const settleUntil = Math.min(deadlineMs, performance.now() + 1500);
    while (publication && !publication.complete && performance.now() < settleUntil) {
      await delay(60);
      publication = candidatePublication.receipt(lastRunId, root) as PublicationState | null;
    }
    if (publication && !publication.complete) {
      for (const rid of runIds) {
        const row = dbOne('SELECT * FROM runs WHERE id = ?', [rid], root) as RunRow | null;
        if (row && dbFinished.includes(row.status)) {
          await candidatePublication.completeRun(row, { root });
        }
      }
      publication = candidatePublication.receipt(lastRunId, root) as PublicationState | null;
    }
  }

  const runsOut: RunSummary[] = [];
  for (const rid of runIds) {
    const row = dbOne('SELECT * FROM runs WHERE id = ?', [rid], root) as RunRow | null;
    const publicRun = await withWorkspace(root, () => runnerMod.publicRun?.(row));
    const summary: RunSummary = summaryFn ? summaryFn(publicRun, { brief: true }) : { id: rid, status: row?.status };
    if (!Array.isArray(summary.failed_cases)) {
      const badRows = dbRows(
        "SELECT case_id, status, category, reason, actual, prerequisite FROM results WHERE run_id = ? AND status != 'Pass' ORDER BY id",
        [rid],
        root,
      ) as FailedCaseItem[];
      if (badRows.length) summary.failed_cases = badRows;
    }
    runsOut.push(summary);
  }
  return { runs: runsOut, publication, diagnostics: buildWaitDiagnostics(runsOut), timed_out: timedOut };
}

export async function settleFinishedTaskBatches(
  initialTask: CandidateTask,
  candidateId: string,
  root: string,
): Promise<CandidateTask> {
  let currentTask = initialTask;
  for (const batch of currentTask.batches ?? []) {
    if (batch?.publication?.complete || !Array.isArray(batch?.run_ids) || !batch.run_ids.length) continue;
    const rows = batch.run_ids.map((rid) => dbOne('SELECT * FROM runs WHERE id = ?', [rid], root) as RunRow | null);
    if (rows.every((r): r is RunRow => r !== null && dbFinished.includes(r.status))) {
      for (const r of rows) {
        if (r) await candidatePublication.completeRun(r, { root });
      }
      currentTask = candidatePublication.read(candidateId, root) as CandidateTask;
    }
  }
  return currentTask;
}

export interface ExistingPublishedState {
  existingCases: CaseRecord[];
  existingIdsList: string[];
  publishedList: string[];
  lastBatch: TaskBatch | null;
  lastRunIds: string[];
  lastPub: PublicationState | null;
  isPublished: boolean;
}

export function collectExistingPublishedState(existingTask: CandidateTask, projectId: string, root: string): ExistingPublishedState {
  const existingCases = Array.isArray(existingTask.cases) ? existingTask.cases : [];
  const existingIdsList = existingCases.map((c) => c.id).filter(Boolean);
  const publishedSet = new Set<string>();
  if (existingTask.status === 'published') {
    for (const id of existingIdsList) {
      publishedSet.add(id);
    }
  }
  for (const batch of existingTask.batches ?? []) {
    for (const pid of batch?.publication?.published_ids ?? []) {
      if (pid) publishedSet.add(pid);
    }
  }
  if (existingCases.length > 0 && publishedSet.size < existingIdsList.length) {
    const activeCases = projects.cases(projectId, { root }) as CaseRecord[];
    const activeById = new Map(activeCases.map((c) => [c.id, c]));
    for (const c of existingCases) {
      const active = activeById.get(c.id);
      if (active && stableJson(active) === stableJson(c)) publishedSet.add(c.id);
    }
  }
  const lastBatch: TaskBatch | null = Array.isArray(existingTask.batches) && existingTask.batches.length
    ? (existingTask.batches.at(-1) ?? null)
    : null;
  const lastRunIds = Array.isArray(lastBatch?.run_ids) ? [...lastBatch.run_ids] : [];
  const lastPub = lastBatch?.publication ?? null;
  const allCasesPublished = existingIdsList.length > 0 && existingIdsList.every((id) => publishedSet.has(id));
  const settledWithPublished = publishedSet.size > 0 && lastPub?.complete !== false;
  const isPublished = existingTask.status === 'published' || allCasesPublished || settledWithPublished;
  const publishedList = existingTask.status === 'published' && !publishedSet.size
    ? existingIdsList
    : existingIdsList.filter((id) => publishedSet.has(id));
  return { existingCases, existingIdsList, publishedList, lastBatch, lastRunIds, lastPub, isPublished };
}

function resolveExistingCaseAction(existingTask: CandidateTask, caseObj: CaseRecord | undefined, isBatch: boolean): string {
  if (!isBatch && existingTask.source?.action) return existingTask.source.action;
  return (caseObj?.revision ?? 1) > 1 ? 'update' : 'create';
}

function extractExistingCasePlanMeta(
  caseObj: CaseRecord | undefined,
  isBatch: boolean,
  fallbackPlanCase: string | null,
  runnerMod: RunnerLike | null,
  root: string,
): { planId: string | null; folderPath: string | null } {
  const testCaseDoc = caseObj?.extensions?.test_case_document;
  const docSource = testCaseDoc && isRecord(testCaseDoc.source) ? testCaseDoc.source : null;
  if (docSource?.kind === 'case_plan') {
    const planId = docSource.case_id ?? null;
    let folderPath: string | null = null;
    if (docSource.file) {
      try {
        const resolved = runnerMod?.planFolder
          ? runnerMod.planFolder(docSource.file)
          : resolveDataRef(docSource.file, root);
        folderPath = String(resolved).toLowerCase().endsWith('.xlsx') ? dirname(String(resolved)) : String(resolved);
      } catch { /* Keep null folderPath when external plan ref is unmapped. */ }
    }
    return { planId, folderPath };
  }
  return { planId: !isBatch ? fallbackPlanCase : null, folderPath: null };
}

function extractDesignCaseIdFromCase(caseObj: CaseRecord | undefined): string | null {
  if (!caseObj) return null;
  const binding = caseObj.extensions?.design_binding;
  const bindingCaseId = typeof binding?.case_id === 'string' && binding.case_id.trim()
    ? binding.case_id.trim()
    : null;
  const testCaseDoc = caseObj.extensions?.test_case_document;
  const docSource = testCaseDoc && isRecord(testCaseDoc.source) ? testCaseDoc.source : null;
  const planCaseId = docSource?.kind === 'case_plan' && typeof docSource.case_id === 'string' && docSource.case_id.trim()
    ? docSource.case_id.trim()
    : null;
  const bindingDesignId = typeof binding?.design_id === 'string' && binding.design_id.trim()
    ? binding.design_id.trim()
    : null;
  return bindingCaseId ?? planCaseId ?? bindingDesignId ?? null;
}

export function buildIdempotentTaskReceipt(
  existingTask: CandidateTask,
  {
    isBatch,
    status,
    deferredVerify = null,
    publishedIds = [],
    existingIdsList = [],
    unpublished = {},
    runIds = [],
  }: {
    isBatch: boolean;
    status: string;
    deferredVerify?: boolean | null;
    publishedIds?: string[];
    existingIdsList?: string[];
    unpublished?: JsonRecord;
    runIds?: string[];
  },
): JsonRecord {
  const casesList = existingTask.cases ?? [];
  const caseIdMap: Array<{ design_case_id: string | null; published_case_id: string }> = casesList.map((c) => ({
    design_case_id: extractDesignCaseIdFromCase(c),
    published_case_id: c.id,
  }));
  const tail: JsonRecord = {
    run_id: runIds[0] ?? null,
    run_ids: [...runIds],
    status,
    ...(deferredVerify !== null ? { deferred_verify: deferredVerify } : {}),
    published_ids: [...publishedIds],
    resolved_case_ids: existingIdsList,
    case_id_map: caseIdMap,
    unpublished: { ...unpublished },
    idempotent: true,
  };
  if (isBatch) {
    return {
      candidate_id: existingTask.id,
      case_ids: casesList.map((c) => c.id),
      cases: casesList.map((c) => {
        const testCaseDoc = c.extensions?.test_case_document;
        const docSource = testCaseDoc && isRecord(testCaseDoc.source) ? testCaseDoc.source : null;
        return {
          case_id: c.id,
          design_case_id: extractDesignCaseIdFromCase(c),
          published_case_id: c.id,
          action: status === 'staged' ? 'create' : resolveExistingCaseAction(existingTask, c, true),
          revision: c.revision,
          plan: status === 'staged' ? null : (docSource?.kind === 'case_plan' ? (docSource.case_id ?? null) : null),
        };
      }),
      ...tail,
    };
  }
  const firstCase = casesList[0];
  return {
    candidate_id: existingTask.id,
    case_id: existingIdsList[0] ?? firstCase?.id ?? null,
    design_case_id: extractDesignCaseIdFromCase(firstCase),
    published_case_id: existingIdsList[0] ?? firstCase?.id ?? null,
    action: existingTask.source?.action ?? resolveExistingCaseAction(existingTask, firstCase, false),
    revision: firstCase?.revision ?? 1,
    ...tail,
  };
}

export function buildEntriesFromExistingTask(
  existingTask: CandidateTask,
  { isBatch, planCase, runnerMod, root }: {
    isBatch: boolean;
    planCase: string | null;
    runnerMod: RunnerLike | null;
    root: string;
  },
): { entries: CandidateEntry[]; planFolders: string[] } {
  const entries: CandidateEntry[] = [];
  const planFolders: string[] = [];
  for (const c of existingTask.cases ?? []) {
    const { planId, folderPath } = extractExistingCasePlanMeta(c, isBatch, planCase, runnerMod, root);
    if (folderPath && !planFolders.includes(folderPath)) planFolders.push(folderPath);
    entries.push({
      case: c,
      action: resolveExistingCaseAction(existingTask, c, isBatch),
      auto_allocated: false,
      explicit_design_case: Boolean(planId),
      plan_case: planId,
      plan_folder_path: folderPath,
      design_note: null,
    });
  }
  return { entries, planFolders };
}

export function findInFlightQueuedState(existingTask: CandidateTask, root: string): QueuedRunState | null {
  const lastBatch = Array.isArray(existingTask.batches) && existingTask.batches.length
    ? (existingTask.batches.at(-1) ?? null)
    : null;
  const runIds = Array.isArray(lastBatch?.run_ids) ? lastBatch.run_ids : [];
  if (!runIds.length || !lastBatch) return null;
  const inFlight = runIds.some((rid) => {
    const row = dbOne('SELECT status FROM runs WHERE id = ?', [rid], root) as { status?: string } | null;
    return row?.status !== undefined && ['Queued', 'Running'].includes(row.status);
  });
  if (!inFlight) return null;
  return {
    candidate_id: existingTask.id,
    batch_id: lastBatch.id,
    run_id: runIds[0] ?? null,
    run_ids: [...runIds],
    publication: lastBatch.publication ?? {},
    worker_status: 'running',
  };
}
