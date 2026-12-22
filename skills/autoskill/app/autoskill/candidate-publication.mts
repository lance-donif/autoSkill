// Candidate run orchestration (completeRun, bindRun, queue, admitCandidate, observeCaseStability).
// Re-exports 100% of candidate-publication-core.mts for full API compatibility.
import { join } from 'node:path';
import { FINISHED, one } from './database.mts';
import * as executionInputs from './execution-inputs.mts';
import { hexId, isFile, readJsonStrict } from './files.mts';
import { withProjectLock } from './locking.mts';
import { withWorkspace, workspace } from './paths.mts';
import * as projects from './projects.mts';
import { elapsedMs, info as logInfo } from './runtime-log.mts';
import {
  asRecord,
  type CandidateBatch,
  candidateFile,
  type CandidatePublication,
  type CandidateTask,
  type CaseLike,
  classifyAdmissionType,
  clearCompletionFailure,
  designBindings,
  distillCandidateOutcomeToKb,
  evaluateStabilityRuns,
  getCaseStability,
  type JobsModLike,
  type JsonRecord,
  type OutcomeInput,
  type PlanModLike,
  publish,
  publishAuthInternal,
  read,
  receipt,
  recordCaseStability,
  resolveAdmissionPolicy,
  rootFolder,
  type RunnerModLike,
  type SourceCheckCache,
  STABILITY_GRADES,
  type StabilityLedgerEntry,
  type TaskStateModLike,
  type AdmissionOptions,
  type AdmissionPolicy,
} from './candidate-publication-core.mts';

export * from './candidate-publication-core.mts';

export async function completeRun(
  run: JsonRecord,
  { root = workspace(), taskStateMod = null }: { root?: string; taskStateMod?: TaskStateModLike | null } = {},
): Promise<JsonRecord | null> {
  const runId = String(run.id);
  const linkFile = join(rootFolder(root), 'run-links', `${runId}.json`);
  if (!isFile(linkFile)) return null;
  const started = performance.now();
  const link = readJsonStrict(linkFile) as JsonRecord;
  const initialTask = read(String(link.candidate_id), root);
  const tsMod: TaskStateModLike | null = taskStateMod ?? await import('./task-state.mts').catch(() => null);
  const newlyCompleted = { value: false };
  const result = withProjectLock(initialTask.project_id, () => {
    const task = read(initialTask.id, root);
    const batch = task.batches.find((item) => item.id === link.batch_id)!;
    if (batch.publication?.complete) {
      clearCompletionFailure(runId);
      return { candidate_id: task.id, batch_id: batch.id, ...batch.publication };
    }
    const batchIds = new Set(batch.case_ids);
    const res = publish(task.project_id, task.cases.filter((c) => batchIds.has(c.id)), batch.run_ids, {
      repetitions: batch.repetitions, expectedHashes: task.expected_hashes, recordingObservations: batch.recording_observations,
      orderedCandidates: task.cases, policyByCase: batch.policy_by_case ?? null, taskStateMod: tsMod, root,
    });
    Object.assign(res.unpublished, batch.preparation_errors);
    const complete = batch.run_ids.every((id) => FINISHED.includes(String(
      (one('SELECT status FROM runs WHERE id = ?', [id] as unknown as Parameters<typeof one>[1], root) as JsonRecord | null | undefined)?.status,
    )));
    Object.assign(res, { status: complete ? 'complete' : 'pending', complete });
    batch.publication = res;
    publishAuthInternal(task, new Set(res.published_ids), root);
    executionInputs.writeJson(candidateFile(task.id, root), task);
    if (complete) {
      distillCandidateOutcomeToKb(task, batch, res, { root });
      newlyCompleted.value = true;
    }
    clearCompletionFailure(runId);
    logInfo('task', 'candidate.publish', {
      project_id: task.project_id, run_id: run.id, ms: elapsedMs(started), status: res.status,
      meta: { candidate_id: task.id, published: res.published_ids.length, rejected: Object.keys(res.unpublished).length },
    });
    return { candidate_id: task.id, batch_id: batch.id, ...res };
  }, root);
  if (newlyCompleted.value) {
    try {
      const folders = new Set<string>();
      for (const [, , folder] of designBindings(run, null, { root })) {
        if (folder) folders.add(folder);
      }
      if (folders.size > 0) {
        const plan: PlanModLike = await import('./plan.mts') as unknown as PlanModLike;
        for (const folder of folders) {
          try {
            withWorkspace(root, () => plan.sync({ quiet: true, folder, runId: run.id }));
          } catch {
            // Best-effort plan sync after candidate completion commit.
          }
        }
      }
    } catch {
      // Best-effort plan sync after candidate completion commit.
    }
  }
  return result;
}

export async function bindRun(
  run: JsonRecord,
  {
    candidateId = null,
    planCase = null,
    sync = true,
    runner = null,
    planMod = null,
    sourceChecks = null,
    root = workspace(),
  }: {
    candidateId?: string | null;
    planCase?: string | null;
    sync?: boolean;
    runner?: RunnerModLike | null;
    planMod?: PlanModLike | null;
    sourceChecks?: SourceCheckCache | null;
    root?: string;
  } = {},
): Promise<unknown[]> {
  const plan: PlanModLike = planMod ?? (await import('./plan.mts') as unknown as PlanModLike);
  const receipts: unknown[] = [];
  const folders = new Set<string>();
  const bindings = designBindings(run, planCase, { runner, sourceChecks, root });
  if (typeof plan.bindExecutionBatch === 'function' && bindings.length > 0) {
    const groups = new Map<string, JsonRecord[]>();
    for (const [designId, c, folder] of bindings) {
      if (!groups.has(folder)) groups.set(folder, []);
      groups.get(folder)!.push({ planCase: designId, candidateCase: c, runId: run.id });
      folders.add(folder);
    }
    for (const [folder, group] of groups) {
      const bound = plan.bindExecutionBatch(group, String(run.project_id), { folder, candidateId, sync: false });
      for (const item of Array.isArray(bound) ? bound : [bound]) {
        receipts.push(item);
      }
    }
  } else {
    for (const [designId, c, folder] of bindings) {
      receipts.push(plan.bindExecution(designId, String(run.project_id), c, run.id, { folder, candidateId, sync: false }));
      folders.add(folder);
    }
  }
  if (sync) {
    for (const folder of folders) {
      plan.sync({ quiet: true, folder, runId: run.id });
    }
  }
  return receipts;
}

function computeBatchPolicies(
  selectedTargets: CaseLike[],
  repetitions: number | null,
  policyOptions: AdmissionOptions,
): { policyByCase: Record<string, AdmissionPolicy>; effectiveRepetitions: number } {
  const policyByCase: Record<string, AdmissionPolicy> = {};
  let effectiveRepetitions = repetitions ?? 1;
  let cappedByNonResettableSideEffect = false;

  for (const c of selectedTargets) {
    const policy = resolveAdmissionPolicy(c, { ...policyOptions, repetitions });
    policyByCase[c.id] = policy;
    if (policy.dirty_repetition_blocked) cappedByNonResettableSideEffect = true;
    if (repetitions === null || repetitions === undefined) {
      effectiveRepetitions = Math.max(effectiveRepetitions, policy.required_repetitions);
    }
  }
  if (cappedByNonResettableSideEffect && (repetitions === null || repetitions === undefined)) {
    effectiveRepetitions = 1;
  }
  if (!Number.isInteger(effectiveRepetitions) || effectiveRepetitions < 1) {
    throw new Error('验证次数必须为正整数');
  }
  return { policyByCase, effectiveRepetitions };
}

function subsetCandidateCasesForTarget(targetId: string, task: CandidateTask): CaseLike[] {
  const allCandidates = Array.isArray(task.cases) ? task.cases : [];
  const byId = new Map(allCandidates.map((c) => [c.id, c]));
  const authIds = ['ui_case', 'api_case', 'api_check_case']
    .map((k) => task.auth?.[k])
    .filter((id): id is string => typeof id === 'string' && Boolean(id) && byId.has(id));
  const keep = new Set<string>();
  const stack: string[] = [targetId, ...authIds];
  while (stack.length) {
    const cid = stack.pop();
    if (!cid || keep.has(cid) || !byId.has(cid)) continue;
    keep.add(cid);
    const item = byId.get(cid);
    for (const dep of projects.dependsOn(item)) {
      stack.push(dep);
    }
    const ext = asRecord(item?.extensions) ? item.extensions : {};
    const postconditions = Array.isArray(ext.postconditions) ? ext.postconditions : [];
    for (const post of postconditions) {
      stack.push(String(post));
    }
  }
  return allCandidates.filter((c) => keep.has(c.id));
}

interface PrepareJob {
  kind: string;
  ready: string[];
}

function collectQueuePrepareJobs(
  task: CandidateTask,
  selected: CaseLike[],
  requestedIds: Set<string>,
  engine: string,
  inputs: unknown,
  root: string,
): { prepareJobs: PrepareJob[]; preparationErrors: Record<string, string> } {
  return executionInputs.stampScope(() => {
    const prepareJobs: PrepareJob[] = [];
    const preparationErrors: Record<string, string> = {};
    const allCases = Array.isArray(task.cases) ? task.cases : [];
    const hasDuplicateCandidateIds = new Set(allCases.map((c) => c?.id)).size !== allCases.length;

    for (const kind of ['ui', 'api']) {
      const targets = selected.filter((c) => c.kind === kind && requestedIds.has(c.id)).map((c) => c.id);
      if (!targets.length) continue;
      const apiOnly = kind === 'api';

      try {
        executionInputs.capture(task.project_id, targets, engine, {
          candidateCases: task.cases, candidateAuth: task.auth, apiOnly, inputs, persist: false, root,
        } as unknown as Parameters<typeof executionInputs.capture>[3]);
        prepareJobs.push({ kind, ready: targets });
        continue;
      } catch (batchError: unknown) {
        if (targets.length === 1 || hasDuplicateCandidateIds) {
          const msg = batchError instanceof Error ? batchError.message : String(batchError);
          for (const id of targets) {
            preparationErrors[id] = msg;
          }
          continue;
        }
      }

      const ready: string[] = [];
      for (const id of targets) {
        try {
          executionInputs.capture(task.project_id, [id], engine, {
            candidateCases: subsetCandidateCasesForTarget(id, task),
            candidateAuth: task.auth,
            apiOnly,
            inputs,
            persist: false,
            root,
          } as unknown as Parameters<typeof executionInputs.capture>[3]);
          ready.push(id);
        } catch (error: unknown) {
          preparationErrors[id] = error instanceof Error ? error.message : String(error);
        }
      }
      if (ready.length) {
        try {
          executionInputs.capture(task.project_id, ready, engine, {
            candidateCases: task.cases, candidateAuth: task.auth, apiOnly, inputs, persist: false, root,
          } as unknown as Parameters<typeof executionInputs.capture>[3]);
          prepareJobs.push({ kind, ready });
        } catch (globalError: unknown) {
          const msg = globalError instanceof Error ? globalError.message : String(globalError);
          for (const id of ready) {
            preparationErrors[id] = msg;
          }
        }
      }
    }
    return { prepareJobs, preparationErrors };
  });
}

function selectQueueCandidates(
  task: CandidateTask,
  caseIds: string[] | null,
  apiOnly: boolean,
  root: string,
): { selected: CaseLike[]; requestedTargets: CaseLike[]; requestedIds: Set<string> } {
  const caseIdSet = caseIds ? new Set(caseIds) : null;
  let selected = task.cases.filter((c) => (!caseIdSet || caseIdSet.has(c.id)) && (!apiOnly || c.kind === 'api'));
  if (!selected.length) throw new Error('没有符合条件的候选用例');
  if (caseIdSet) {
    const selectedSet = new Set(selected.map((c) => c.id));
    for (const cid of caseIdSet) {
      if (!selectedSet.has(cid)) throw new Error('选择包含不在当前候选任务中的用例');
    }
  }
  const requestedTargets = [...selected];
  const requestedIds = new Set(selected.map((c) => c.id));
  const catalog: Record<string, CaseLike> = Object.fromEntries([...projects.cases(task.project_id, { root }), ...task.cases].map((c) => [c.id, c as CaseLike]));
  const required = new Set(executionInputs.buildPlan(selected.map((c) => c.id), catalog).map(([id]) => id));
  selected = task.cases.filter((c) => required.has(c.id) && (!apiOnly || c.kind === 'api'));
  return { selected, requestedTargets, requestedIds };
}

export function shouldForceLoginForCandidateJob(
  taskSnapshot: CandidateTask,
  job: PrepareJob | null | undefined,
  { root = workspace() }: { root?: string } = {},
): boolean {
  const authKey = job?.kind === 'api' ? 'api_case' : 'ui_case';
  const activeAuth = projects.auth(taskSnapshot.project_id, root);
  const loginCaseId = (taskSnapshot.auth?.[authKey] || activeAuth?.[authKey] || null) as string | null;
  if (!loginCaseId) return false;
  // Always force fresh login when the login case itself is being verified in this candidate/batch.
  const isLoginBeingVerified = (taskSnapshot.cases ?? []).some((c) => c.id === loginCaseId)
    || (job?.ready ?? []).includes(loginCaseId);
  if (isLoginBeingVerified) return true;
  // Reuse validated saved session (via _probeSavedUiLogin, with automatic fallback if probe fails)
  // whenever auth.ui_case / auth.api_case is already active.
  const activeLoginCase = projects.findCase(taskSnapshot.project_id, loginCaseId, root) as CaseLike | null;
  return !(activeLoginCase && activeLoginCase.lifecycle === 'active');
}

async function prepareCandidateRuns({
  prepareJobs, effectiveRepetitions, taskSnapshot, engine, inputs, headed, sessionId, planPath, trigger, batch, runnerMod, root,
}: {
  prepareJobs: PrepareJob[];
  effectiveRepetitions: number;
  taskSnapshot: CandidateTask;
  engine: string;
  inputs: unknown;
  headed: boolean | null;
  sessionId: string | null;
  planPath: string | null;
  trigger: string;
  batch: CandidateBatch;
  runnerMod: RunnerModLike;
  root: string;
}): Promise<JsonRecord[]> {
  const prepared: JsonRecord[] = [];
  for (const job of prepareJobs) {
    try {
      const forceLogin = shouldForceLoginForCandidateJob(taskSnapshot, job, { root });
      for (let r = 0; r < effectiveRepetitions; r += 1) {
        const run = await withWorkspace(root, () => runnerMod.prepare(taskSnapshot.project_id, job.ready, engine, {
          candidateCases: taskSnapshot.cases, candidateAuth: taskSnapshot.auth, apiOnly: job.kind === 'api',
          inputs, forceLogin, headed, sessionId, planPath, trigger,
          repetitionIndex: r + 1, repetitionTotal: effectiveRepetitions,
        }));
        prepared.push(run);
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      for (const id of job.ready) {
        batch.preparation_errors[id] = msg;
      }
    }
  }
  return prepared;
}

async function syncQueuedPlanFolders(
  prepared: JsonRecord[],
  syncFolders: Map<string, string>,
  candidateId: string,
  planCase: string | null,
  runnerMod: RunnerModLike,
  planMod: PlanModLike | null,
  root: string,
  sourceChecks: SourceCheckCache | null = null,
  { skipSync = false }: { skipSync?: boolean } = {},
): Promise<void> {
  if (!prepared.length || !syncFolders.size) return;
  const plan: PlanModLike = planMod ?? (await import('./plan.mts') as unknown as PlanModLike);
  let boundCount = 0;
  for (const run of prepared) {
    const receipts = await bindRun(run, { candidateId, planCase, sync: false, runner: runnerMod, planMod: plan, sourceChecks, root });
    boundCount += Array.isArray(receipts) ? receipts.length : 1;
  }
  // Explicit defer (skipSync) or large batches (>50 rows) both skip inline sync; post-run sync handles them.
  if (skipSync || boundCount > 50) return;
  for (const [folder, lastRunId] of syncFolders.entries()) {
    plan.sync({ quiet: true, folder, runId: lastRunId });
  }
}

export async function flushDeferredPlanSync(
  syncEntries: unknown[] = [],
  { planMod = null }: { planMod?: PlanModLike | null } = {},
): Promise<string[]> {
  if (!Array.isArray(syncEntries) || !syncEntries.length) return [];
  const plan: PlanModLike = planMod ?? (await import('./plan.mts') as unknown as PlanModLike);
  const dedup = new Map<string, string | null>();
  for (const item of syncEntries) {
    if (Array.isArray(item) && item[0]) dedup.set(String(item[0]), item[1] ? String(item[1]) : null);
    else if (asRecord(item) && item.folder) dedup.set(String(item.folder), (item.runId || item.run_id) ? String(item.runId || item.run_id) : null);
  }
  const synced: string[] = [];
  for (const [folder, lastRunId] of dedup.entries()) {
    plan.sync({ quiet: true, folder, ...(lastRunId ? { runId: lastRunId } : {}) });
    synced.push(folder);
  }
  return synced;
}

export async function queue(
  candidateId: string,
  {
    caseIds = null,
    engine = 'playwright',
    inputs = null,
    apiOnly = false,
    repetitions = null,
    admissionType = null,
    isolatedResettable = false,
    isolated_resettable = false,
    resetHook = null,
    planCase = null,
    start = true,
    headed = null,
    sessionId = null,
    planPath = null,
    deferPlanSync = false,
    defer_plan_sync = false,
    trigger = 'candidate',
    runner = null,
    jobs = null,
    planMod = null,
    root = workspace(),
  }: {
    caseIds?: string[] | null;
    engine?: string;
    inputs?: unknown;
    apiOnly?: boolean;
    repetitions?: number | null;
    admissionType?: string | null;
    isolatedResettable?: boolean;
    isolated_resettable?: boolean;
    resetHook?: ((ctx: JsonRecord) => unknown) | null;
    planCase?: string | null;
    start?: boolean;
    headed?: boolean | null;
    sessionId?: string | null;
    planPath?: string | null;
    deferPlanSync?: boolean;
    defer_plan_sync?: boolean;
    trigger?: string;
    runner?: RunnerModLike | null;
    jobs?: JobsModLike | null;
    planMod?: PlanModLike | null;
    root?: string;
  } = {},
): Promise<JsonRecord & {
  candidate_id: string;
  batch_id: string;
  repetitions: number;
  run_id: string | null;
  run_ids: string[];
  publication: CandidatePublication;
}> {
  const runnerMod: RunnerModLike = runner ?? (await import('./runner.mts') as unknown as RunnerModLike);
  const initialTask = read(candidateId, root);
  const syncFolders = new Map<string, string>();
  const skipPlanSync = Boolean(deferPlanSync || defer_plan_sync);
  let prepareJobs: PrepareJob[] = [];
  let batch!: CandidateBatch;
  let taskSnapshot!: CandidateTask;
  let effectiveRepetitions = 1;

  withProjectLock(initialTask.project_id, () => {
    const task = read(candidateId, root);
    const { selected, requestedTargets, requestedIds } = selectQueueCandidates(task, caseIds, apiOnly, root);
    const computed = computeBatchPolicies(requestedTargets, repetitions, {
      admissionType,
      isolatedResettable: Boolean(isolatedResettable || isolated_resettable),
      resetHook,
    });
    effectiveRepetitions = computed.effectiveRepetitions;
    projects.syncRequirementRecords(task.project_id, [], { candidateCases: task.cases, root });
    const collected = collectQueuePrepareJobs(task, selected, requestedIds, engine, inputs, root);
    prepareJobs = collected.prepareJobs;
    batch = {
      id: `validation-${hexId()}`,
      case_ids: selected.map((c) => c.id),
      run_ids: [],
      repetitions: effectiveRepetitions,
      policy_by_case: computed.policyByCase,
      recording_observations: !task.batches.length,
      preparation_errors: collected.preparationErrors,
    };
    taskSnapshot = task;
  }, root);

  const prepared = await prepareCandidateRuns({
    prepareJobs, effectiveRepetitions, taskSnapshot, engine, inputs, headed, sessionId, planPath, trigger, batch, runnerMod, root,
  });

  const queueSourceChecks: SourceCheckCache = new Map();
  withProjectLock(initialTask.project_id, () => {
    const task = read(candidateId, root);
    batch.run_ids = prepared.map((run) => String(run.id));
    batch.publication = {
      status: prepared.length ? 'pending' : 'complete', complete: !prepared.length,
      published_ids: [], unpublished: { ...batch.preparation_errors },
    };
    task.batches.push(batch);
    executionInputs.writeJson(candidateFile(candidateId, root), task);
    for (const run of prepared) {
      const runId = String(run.id);
      executionInputs.writeJson(join(rootFolder(root), 'run-links', `${runId}.json`), { candidate_id: candidateId, batch_id: batch.id });
      for (const [, , folder] of designBindings(run, planCase, { runner: runnerMod, sourceChecks: queueSourceChecks, root })) {
        syncFolders.set(folder, runId);
      }
    }
  }, root);

  for (const run of prepared) {
    await withWorkspace(root, () => runnerMod.enqueue(run));
  }
  await syncQueuedPlanFolders(prepared, syncFolders, candidateId, planCase, runnerMod, planMod, root, queueSourceChecks, { skipSync: skipPlanSync });

  let workerStatus = 'running';
  if (start && prepared.length) {
    const jobsMod: JobsModLike = jobs ?? (await import('./server/jobs.mts') as unknown as JobsModLike);
    workerStatus = jobsMod.ensureWorker?.()?.status ?? 'running';
    jobsMod.wakeWorkers?.();
  }
  const publication = batch.publication!;
  return {
    candidate_id: candidateId, batch_id: batch.id, repetitions: effectiveRepetitions,
    run_id: prepared.length ? (batch.run_ids[0] ?? null) : null, run_ids: batch.run_ids,
    ...(skipPlanSync && syncFolders.size ? { deferred_plan_sync_folders: [...syncFolders.entries()] } : {}),
    worker_status: workerStatus, ...publication, publication,
    note: '候选已保留；只有实际业务验证通过且依赖完整的用例才会进入可复用库',
  };
}

export async function admitCandidate(
  candidateId: string,
  {
    caseIds = null,
    engine = 'playwright',
    inputs = null,
    apiOnly = false,
    repetitions = null,
    admissionType = null,
    isolatedResettable = false,
    isolated_resettable = false,
    resetHook = null,
    headed = false,
    runner = null,
    root = workspace(),
  }: {
    caseIds?: string[] | null;
    engine?: string;
    inputs?: unknown;
    apiOnly?: boolean;
    repetitions?: number | null;
    admissionType?: string | null;
    isolatedResettable?: boolean;
    isolated_resettable?: boolean;
    resetHook?: ((ctx: JsonRecord) => unknown) | null;
    headed?: boolean;
    runner?: RunnerModLike | null;
    root?: string;
  } = {},
): Promise<JsonRecord> {
  const runnerMod: RunnerModLike = runner ?? (await import('./runner.mts') as unknown as RunnerModLike);
  const queued = await queue(candidateId, {
    caseIds, engine, inputs, apiOnly, repetitions, admissionType,
    isolatedResettable, isolated_resettable, resetHook,
    headed, start: false, runner: runnerMod, root,
  });
  const completedRuns: JsonRecord[] = [];
  for (let i = 0; i < queued.run_ids.length; i += 1) {
    const rid = queued.run_ids[i]!;
    if (typeof resetHook === 'function') {
      await resetHook({
        repetitionIndex: i + 1,
        totalRepetitions: queued.run_ids.length,
        projectId: read(candidateId, root).project_id,
        candidateId,
        runId: rid,
      });
    }
    const finished = await withWorkspace(root, () => runnerMod.execute(rid));
    completedRuns.push(finished);
  }
  const lastRunId = queued.run_ids.length ? queued.run_ids[queued.run_ids.length - 1]! : null;
  const finalReceipt = lastRunId
    ? (receipt(lastRunId, root) ?? queued.publication)
    : queued.publication;
  return {
    candidate_id: candidateId,
    batch_id: queued.batch_id,
    repetitions: queued.repetitions,
    run_ids: queued.run_ids,
    runs: completedRuns,
    ...finalReceipt,
  };
}

function collectObservedCaseOutcomes(runIds: string[], caseId: string, root: string): OutcomeInput[] {
  return runIds.map((rid) => {
    const row = one(
      'SELECT status, detail FROM results WHERE run_id = ? AND case_id = ? ORDER BY id DESC LIMIT 1',
      [rid, caseId] as unknown as Parameters<typeof one>[1],
      root,
    ) as JsonRecord | null | undefined;
    if (!row) return { status: 'Blocked' };
    const detailRaw = typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail ?? {});
    const detail = asRecord(detailRaw) ? detailRaw : {};
    return { status: row.status, business_status: detail.business_status };
  });
}

export async function observeCaseStability(
  projectId: string,
  caseIds: string[] | null = null,
  {
    repetitions = 20,
    engine = 'playwright',
    inputs = null,
    environmentId = null,
    accountId = null,
    headed = false,
    isolatedResettable = false,
    isolated_resettable = false,
    resetHook = null,
    runner = null,
    root = workspace(),
  }: {
    repetitions?: number;
    engine?: string;
    inputs?: unknown;
    environmentId?: string | null;
    accountId?: string | null;
    headed?: boolean;
    isolatedResettable?: boolean;
    isolated_resettable?: boolean;
    resetHook?: ((ctx: JsonRecord) => unknown) | null;
    runner?: RunnerModLike | null;
    root?: string;
  } = {},
): Promise<JsonRecord> {
  if (!Number.isInteger(repetitions) || repetitions < 1) {
    throw new Error('稳定性观察运行次数必须为正整数');
  }
  const runnerMod: RunnerModLike = runner ?? (await import('./runner.mts') as unknown as RunnerModLike);
  const activeCases = projects.cases(projectId, { root }) as CaseLike[];
  const caseById = new Map(activeCases.map((c) => [c.id, c]));
  const targets = (caseIds?.length ? caseIds : activeCases.map((c) => c.id)).map((id) => {
    const c = caseById.get(id);
    if (!c) throw new Error(`待观察用例 ${id} 不存在或未入库`);
    return c;
  });
  for (const c of targets) {
    resolveAdmissionPolicy(c, {
      repetitions,
      isolatedResettable: Boolean(isolatedResettable || isolated_resettable),
      resetHook,
    });
  }

  const targetIds = targets.map((c) => c.id);
  const runIds: string[] = [];
  for (let r = 0; r < repetitions; r += 1) {
    if (typeof resetHook === 'function') {
      await resetHook({ repetitionIndex: r + 1, totalRepetitions: repetitions, projectId, caseIds: targetIds });
    }
    const prepared = await withWorkspace(root, () => runnerMod.prepare(projectId, targetIds, engine, {
      trigger: 'stability_observation',
      // Intentional: stability observation repeats from a clean cold login each repetition (resetHook),
      // unlike candidate verification which reuses a validated active login. Do not "optimize" this away.
      forceLogin: true,
      headed,
      inputs,
      environmentId,
      accountId,
      repetitionIndex: r + 1,
      repetitionTotal: repetitions,
    }));
    const preparedId = String(prepared.id);
    await withWorkspace(root, () => runnerMod.enqueue(prepared));
    await withWorkspace(root, () => runnerMod.execute(preparedId));
    runIds.push(preparedId);
  }

  const reports: Record<string, StabilityLedgerEntry> = {};
  for (const c of targets) {
    const prevGrade = getCaseStability(projectId, c.id, { root })?.grade ?? STABILITY_GRADES.VERIFIED;
    const outcomes = collectObservedCaseOutcomes(runIds, c.id, root);
    const evaluated = evaluateStabilityRuns(c, outcomes, {
      requiredRuns: repetitions,
      targetGrade: repetitions >= 20 ? STABILITY_GRADES.STABLE : STABILITY_GRADES.VERIFIED,
      previousGrade: prevGrade,
    });
    reports[c.id] = recordCaseStability(projectId, c.id, {
      ...evaluated,
      admission_type: classifyAdmissionType(c),
      observation_runs: runIds,
    }, { root });
  }

  return {
    project_id: projectId,
    repetitions,
    run_ids: runIds,
    cases: reports,
  };
}

export const complete_run = completeRun;
