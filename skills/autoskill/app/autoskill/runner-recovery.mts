// Runner recovery: child reaping, interrupted receipt recovery, failure archive, locator heals, and plan sync.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, parse as parsePath, resolve } from 'node:path';
import * as candidatePublication from './candidate-publication-core.mts';
import * as database from './database.mts';
import * as executionInputs from './execution-inputs.mts';
import * as failureArchive from './failure-archive.mts';
import { readJsonStrict, sha256, stableJson } from './files.mts';
import * as paths from './paths.mts';
import * as projects from './projects.mts';
import * as ir from './replay/ir.mts';
import * as runtimeIdentity from './runtime-identity.mts';
import * as runtimeLog from './runtime-log.mts';
import { isProcessAlive } from './win32.mts';
import {
  children,
  evidenceDir,
  MAX_PARALLEL,
  planFolder,
  releaseBrowserProfileTempDir,
} from './runner-lifecycle.mts';
import {
  asErrorLike,
  asRecord,
  type DbConnection,
  type JsonRecord,
  type RunnerAttemptReceipt,
  type RunnerCase,
  type RunnerHealingAction,
  type RunnerLocator,
  type RunnerManifest,
  type RunnerPlanMod,
  type RunnerRecord,
  type RunnerTaskReportsMod,
} from './runner-types.mts';

export function parallelLimit(): number {
  const parsed = Number.parseInt(process.env.AUTOSKILL_MAX_PARALLEL ?? String(MAX_PARALLEL), 10);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : MAX_PARALLEL;
}

export function reapChildren(): boolean {
  for (const [pid, child] of children.entries()) {
    if (child.exitCode !== null || child.signalCode !== null || !processAlive(pid)) {
      children.delete(pid);
    }
  }
  return children.size > 0;
}

export function processAlive(pid: number | null | undefined): boolean {
  if (typeof pid !== 'number' || !isProcessAlive(pid)) return false;
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen >= 0) {
        const state = stat.slice(closeParen + 2, closeParen + 3);
        if (state === 'Z' || state === 'X') return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function isValidInterruptedReceipt(
  receipt: RunnerAttemptReceipt | null,
  name: string,
  run: RunnerRecord,
  manifest: RunnerManifest,
  identity: string,
): receipt is RunnerAttemptReceipt {
  return Boolean(receipt)
    && receipt?.target_started === true
    && receipt.run_id === run.id
    && parsePath(name).name === receipt.id
    && receipt.input_hash === run.input_hash
    && receipt.case_content_hash === manifest.case_hashes[identity]
    && receipt.case_scope_hash === manifest.scope_hashes[identity]
    && typeof receipt.started_at === 'string';
}

function insertInterruptedCaseResult(
  conn: DbConnection,
  run: RunnerRecord,
  caseObj: RunnerCase,
  identity: string,
  receipt: RunnerAttemptReceipt,
): void {
  const detail: JsonRecord = {
    target_started: true,
    case_scope_hash: receipt.case_scope_hash,
    interrupted_attempt: receipt.id,
  };
  conn.prepare(
    'INSERT INTO results (run_id,project_id,case_id,case_title,kind,engine,status,category,reason,started_at,'
    + "case_revision,case_content_hash,input_hash,detail) VALUES (?,?,?,?,?,?,'Fail','environment',?,?,?,?,?,?)",
  ).run(
    run.id, run.project_id, identity, caseObj.title, caseObj.kind,
    caseObj.kind === 'api' ? 'http' : run.engine,
    '执行中断，缺少完整结果记录', receipt.started_at, caseObj.revision, receipt.case_content_hash,
    run.input_hash, JSON.stringify(detail),
  );
  conn.prepare(
    'UPDATE runs SET done=(SELECT count(*) FROM results WHERE run_id=? AND prerequisite=0), '
    + "failed=(SELECT count(*) FROM results WHERE run_id=? AND prerequisite=0 AND status='Fail') WHERE id=?",
  ).run(run.id, run.id, run.id);
}

function readReceiptJsonSafe(file: string): RunnerAttemptReceipt | null {
  try {
    return readJsonStrict(file) as RunnerAttemptReceipt;
  } catch {
    return null;
  }
}

export function recoverInterruptedTargets(
  conn: DbConnection,
  run: RunnerRecord,
  cachedManifest: RunnerManifest | null = null,
): void {
  if (run.family !== 'replay' || !run.input_manifest) return;
  let manifest = cachedManifest;
  if (!manifest) {
    try {
      manifest = executionInputs.load(run) as RunnerManifest;
    } catch {
      return;
    }
  }
  const existingRows = conn.prepare('SELECT case_id FROM results WHERE run_id=?').all(run.id) as Array<{ case_id: string }>;
  const existingIds = new Set(existingRows.map((r) => r.case_id));
  const missing = new Set(manifest.selected.filter((id) => !existingIds.has(id)));
  const attemptsDir = join(evidenceDir(run.id), 'attempts');
  if (!existsSync(attemptsDir) || !missing.size) return;
  for (const name of readdirSync(attemptsDir).sort()) {
    if (!missing.size) break;
    if (!name.endsWith('.json')) continue;
    const receipt = readReceiptJsonSafe(join(attemptsDir, name));
    const identity = receipt?.case_id;
    const targetCase = typeof identity === 'string' ? manifest.cases[identity] : undefined;
    if (
      typeof identity === 'string'
      && targetCase
      && missing.has(identity)
      && isValidInterruptedReceipt(receipt, name, run, manifest, identity)
    ) {
      insertInterruptedCaseResult(conn, run, targetCase, identity, receipt);
      missing.delete(identity);
    }
  }
}

export function archiveFailures(runId: string): void {
  const archiveMod = failureArchive as {
    forRun?: (id: string) => unknown;
    for_run?: (id: string) => unknown;
    archiveExternal: (id: string) => unknown;
  };
  try {
    const fn = archiveMod.forRun ?? archiveMod.for_run;
    if (typeof fn === 'function') fn(runId);
  } catch (error) {
    runtimeLog.warn('report', 'archive.failed', { exc: asErrorLike(error), run_id: runId });
  }
  try {
    archiveMod.archiveExternal(runId);
  } catch (error) {
    runtimeLog.warn('report', 'archive.external_failed', { exc: asErrorLike(error), run_id: runId });
  }
}

function collectPlanSyncFolders(run: RunnerRecord): Set<string> {
  const folders = new Set([resolve(run.plan_path ? planFolder(run.plan_path) : paths.caseSkill())]);
  if (run.family === 'replay') {
    try {
      const pubMod = candidatePublication as unknown as {
        designBindings?: (r: RunnerRecord) => Array<[unknown, unknown, unknown]>;
        design_bindings?: (r: RunnerRecord) => Array<[unknown, unknown, unknown]>;
      };
      const bindFn = pubMod.designBindings ?? pubMod.design_bindings;
      if (typeof bindFn === 'function') {
        for (const [, , folder] of bindFn(run)) folders.add(resolve(String(folder)));
      }
    } catch {
      // Ignore unmapped bindings.
    }
  }
  return folders;
}

async function completeCandidateForSync(run: RunnerRecord): Promise<void> {
  const pubMod = candidatePublication as {
    completeRun?: (r: RunnerRecord) => Promise<unknown>;
    complete_run?: (r: RunnerRecord) => Promise<unknown>;
    noteCompletionFailure?: (id: string) => unknown;
    note_completion_failure?: (id: string) => unknown;
  };
  try {
    const fn = pubMod.completeRun ?? pubMod.complete_run;
    const publication = typeof fn === 'function' ? await fn(run) : null;
    if (publication !== null && publication !== undefined) {
      run.publication = publication as { complete?: boolean } & JsonRecord;
    }
  } catch (error) {
    const noteFn = pubMod.noteCompletionFailure ?? pubMod.note_completion_failure;
    if (typeof noteFn === 'function') noteFn(run.id);
    run.publication_error = asErrorLike(error).message ?? String(error);
    runtimeLog.warn('report', 'sync_plan.failed', { exc: asErrorLike(error), run_id: run.id, project_id: run.project_id });
  }
}

function promoteListLocator(
  rawList: RunnerLocator[] | undefined,
  selectedIndex: number | undefined,
  promotedLocator: RunnerLocator | undefined,
): RunnerLocator[] | null {
  if (!Array.isArray(rawList) || rawList.length === 0) return null;
  if (JSON.stringify(rawList).includes('{{')) return null;
  if (promotedLocator && typeof promotedLocator === 'object' && ir.LOCATOR_KINDS.includes(promotedLocator.by)) {
    const sig = JSON.stringify(promotedLocator);
    if (JSON.stringify(rawList[0]) === sig) return null;
    const dedupRest = rawList.filter((item) => JSON.stringify(item) !== sig);
    return [structuredClone(promotedLocator), ...dedupRest];
  }
  if (typeof selectedIndex === 'number' && Number.isInteger(selectedIndex) && selectedIndex > 0 && selectedIndex < rawList.length) {
    const winner = rawList[selectedIndex];
    if (!winner) return null;
    const rest = rawList.filter((_, idx) => idx !== selectedIndex);
    return [winner, ...rest];
  }
  return null;
}

function applyLocatorHealsToCase(caseObj: RunnerCase, heals: RunnerHealingAction[]): RunnerCase | null {
  const automation = caseObj?.extensions?.automation;
  if (!automation || typeof automation !== 'object') return null;
  const nextAuto = structuredClone(automation);
  let mutated = false;
  for (const heal of heals) {
    if (heal?.kind !== 'locator_healed' || heal.setup_case_id) continue;
    const idx = heal.step_index;
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0) continue;
    if (heal.scope === 'action' && Array.isArray(nextAuto.actions) && nextAuto.actions[idx]) {
      const step = nextAuto.actions[idx];
      const updated = promoteListLocator(step.locators, heal.selected_index, heal.promoted_locator);
      if (updated) {
        step.locators = updated;
        mutated = true;
      }
    } else if (heal.scope === 'destination' && Array.isArray(nextAuto.actions) && nextAuto.actions[idx]) {
      const step = nextAuto.actions[idx];
      const updated = promoteListLocator(step.destination, heal.selected_index, heal.promoted_locator);
      if (updated) {
        step.destination = updated;
        mutated = true;
      }
    } else if (heal.scope === 'assertion' && Array.isArray(nextAuto.assertions) && nextAuto.assertions[idx]) {
      const step = nextAuto.assertions[idx];
      const updated = promoteListLocator(step.locators, heal.selected_index, heal.promoted_locator);
      if (updated) {
        step.locators = updated;
        mutated = true;
      }
    }
  }
  if (!mutated) return null;
  ir.validate(nextAuto);
  return {
    ...caseObj,
    extensions: {
      ...caseObj.extensions,
      automation: nextAuto,
    },
  };
}

export function shouldPromoteHealedLocator(run: RunnerRecord | null | undefined, row: JsonRecord | null = null): boolean {
  if (!run?.id || !run?.project_id) return false;
  if (run.trigger === 'candidate' || run.trigger === 'login') return false;
  if (run.publication && run.publication.complete === false) return false;
  if (row && (row.prerequisite === 1 || row.prerequisite === true)) return false;
  return true;
}

function promoteHealedLocatorsForRun(run: RunnerRecord): void {
  if (!shouldPromoteHealedLocator(run)) return;
  try {
    const rowsFn = database.rows as (sql: string, args?: unknown[]) => unknown[];
    const passedRows = rowsFn(
      "SELECT case_id, prerequisite, detail FROM results WHERE run_id = ? AND status = 'Pass'",
      [run.id],
    ) as Array<{ case_id: string; prerequisite?: number | boolean; detail?: string | JsonRecord }>;
    for (const row of passedRows) {
      if (!shouldPromoteHealedLocator(run, row)) continue;
      let detail: JsonRecord | null = null;
      try {
        detail = typeof row.detail === 'string' ? asRecord(JSON.parse(row.detail)) : asRecord(row.detail);
      } catch {
        detail = null;
      }
      const rawHeals = detail?.healing_actions;
      const heals = Array.isArray(rawHeals)
        ? (rawHeals as RunnerHealingAction[]).filter((h) => h?.kind === 'locator_healed' && !h.setup_case_id)
        : [];
      if (!heals.length) continue;
      const activeCases = projects.cases(run.project_id, { activeOnly: true }) as RunnerCase[];
      const saved = activeCases.find((c) => c.id === row.case_id);
      if (saved?.kind !== 'ui') continue;
      const allCases = projects.cases(run.project_id, { activeOnly: false }) as RunnerCase[];
      const rawItem = allCases.find((c) => c.id === row.case_id) ?? saved;
      const oldHash = sha256(Buffer.from(stableJson(rawItem), 'utf8'));
      const updated = applyLocatorHealsToCase(rawItem, heals);
      if (!updated) continue;
      projects.saveCases(run.project_id, [updated], { expectedHashes: { [saved.id]: oldHash } });
    }
  } catch (error) {
    runtimeLog.warn('runner', 'locator_heal_promote.failed', { exc: asErrorLike(error), run_id: run.id, project_id: run.project_id });
  }
}

export async function syncPlan(
  run: RunnerRecord,
  { planMod = null, deferPlanSync = false }: { planMod?: RunnerPlanMod | null; deferPlanSync?: boolean } = {},
): Promise<void> {
  if (run.family === 'load') return;
  await completeCandidateForSync(run);
  promoteHealedLocatorsForRun(run);
  if (deferPlanSync || (run.trigger === 'candidate' && run.publication?.complete === false)) return;
  const plan = (planMod ?? await import('./plan.mts').catch(() => null)) as RunnerPlanMod | null;
  if (!plan || typeof plan.sync !== 'function') return;
  for (const folder of collectPlanSyncFolders(run)) {
    if (!existsSync(folder)) continue;
    try {
      if (readdirSync(folder).some((f) => f.endsWith('.xlsx'))) {
        plan.sync({ quiet: true, folder, runId: run.id, run_id: run.id });
      }
    } catch (error) {
      runtimeLog.warn('report', 'sync_plan.failed', { exc: asErrorLike(error), run_id: run.id, project_id: run.project_id });
    }
  }
}

function markOrphanRunRecovered(run: RunnerRecord): number {
  return database.withConnection((conn) => {
    const dbConn = conn as unknown as DbConnection;
    const res = dbConn.prepare(
      "UPDATE runs SET status = CASE WHEN cancel = 1 THEN 'Cancelled' ELSE 'Blocked' END, "
      + "current = '', finished_at = ?, claim_token = '', pid = NULL, "
      + "reason = CASE WHEN cancel = 1 THEN '' ELSE ? END "
      + "WHERE id = ? AND status = 'Running' AND pid IS ? AND claim_token = ? AND owner_identity = ?",
    ).run(
      database.now(),
      '运行进程已结束或不属于当前数据位置，未自动重放未确认的操作（若在独立命令中使用 --async 且未运行 autoskill dashboard，子进程会在命令结束时被系统清理；请改用同步 run 或保持 dashboard 运行）',
      run.id,
      run.pid,
      run.claim_token,
      run.owner_identity,
    );
    if (res.changes) recoverInterruptedTargets(dbConn, run);
    return res.changes ?? 0;
  });
}

function isExecutionBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return msg.includes('正在执行中');
}

function tryFinalizeRunReport(forRunFn: ((id: string) => unknown) | undefined, runId: string): boolean {
  if (typeof forRunFn !== 'function') return true;
  try {
    forRunFn(runId);
    return true;
  } catch (err) {
    if (isExecutionBusyError(err)) {
      runtimeLog.warn('runner', 'run.report_deferred_busy', {
        run_id: runId,
        meta: { reason: 'execution_lock_busy' },
      });
      return false;
    }
    throw err;
  }
}

async function finalizeRecoveredRun(
  runId: string,
  forRunFn: ((id: string) => unknown) | undefined,
  planMod: RunnerPlanMod | null,
): Promise<void> {
  const oneFn = database.one as (sql: string, args?: unknown[]) => unknown;
  const current = oneFn('SELECT * FROM runs WHERE id = ?', [runId]) as RunnerRecord | null;
  if (!current || current.delete_requested) return;
  await syncPlan(current, { planMod });
  if (!tryFinalizeRunReport(forRunFn, runId)) return;
  archiveFailures(runId);
}

export async function recoverRuns(
  { taskReportsMod = null, planMod = null }: { taskReportsMod?: RunnerTaskReportsMod | null; planMod?: RunnerPlanMod | null } = {},
): Promise<void> {
  reapChildren();
  const taskReports = (taskReportsMod ?? await import('./task-reports.mts').catch(() => null)) as RunnerTaskReportsMod | null;
  const forRunFn = taskReports?.forRun ?? taskReports?.for_run;

  const runningRuns = database.rows("SELECT * FROM runs WHERE status = 'Running'") as RunnerRecord[];
  for (const run of runningRuns) {
    if (typeof run.pid === 'number' && processAlive(run.pid) && runtimeIdentity.owns(run.pid, run.owner_identity)) continue;
    if (!markOrphanRunRecovered(run)) continue;
    releaseBrowserProfileTempDir(run.id);
    runtimeLog.warn('runner', 'run.recovered', {
      run_id: run.id,
      project_id: run.project_id,
      meta: { dead_pid: run.pid },
    });
    await finalizeRecoveredRun(run.id, forRunFn, planMod);
  }
  const pubMod = candidatePublication as unknown as {
    pendingCompletions?: () => RunnerRecord[];
    pending_completions?: () => RunnerRecord[];
  };
  const pendingFn = pubMod.pendingCompletions ?? pubMod.pending_completions;
  if (typeof pendingFn === 'function') {
    for (const completed of pendingFn()) {
      await syncPlan(completed, { planMod });
      if (!tryFinalizeRunReport(forRunFn, completed.id)) continue;
      archiveFailures(completed.id);
    }
  }
}
