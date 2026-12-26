// Verification/publication orchestration, submit API, replay lookup, and pending verification.
import { textOrEmpty } from './core/text.mts';
import * as candidatePublication from './candidate-publication.mts';
import {
  POSITIVE_API_LOGIN_KEY,
  POSITIVE_UI_LOGIN_KEY,
  computeCaseKey,
  extractRuntimeBatchTitleSuffix,
  findExistingCaseByKey,
  hasRuntimeBatchTitleSuffix,
  isPositiveLoginFlow,
} from './case-key.mts';
import { hexId, isRecord, sha256, stableJson } from './files.mts';
import { withProjectLock } from './locking.mts';
import { withWorkspace, workspace } from './paths.mts';
import * as projects from './projects.mts';
import { elapsedMs, info as logInfo } from './runtime-log.mts';
import {
  awaitCandidateRuns,
  buildEntriesFromExistingTask,
  buildIdempotentTaskReceipt,
  collectExistingPublishedState,
  dbOne,
  findInFlightQueuedState,
  ignoreHeldRun,
  settleFinishedTaskBatches,
} from './case-submission-await.mts';
import {
  allocateCaseId,
  assertLoginPrerequisite,
  automationFingerprint,
  buildCandidateCase,
  ensureRequirementRecords,
  inferPlanCaseFromSheet,
  loadProjectPlanSheet,
  mergeUniqueCovers,
  parseOptionalStr,
  readPlanProgressSafe,
  remapAllocatedCaseId,
  validateCaseHeader,
} from './case-submission-design-gate.mts';
import { inspectUiCases } from './case-submission-normalize.mts';
import {
  makeCodedError,
  type CandidateEntry,
  type CandidateTask,
  type CaseAuth,
  type CaseRecord,
  type CliLike,
  type JsonRecord,
  type LoadedPlan,
  type ParsedSubmitItem,
  type PlanExecLike,
  type PlanLike,
  type PreflightWarning,
  type PublicationState,
  type QueuedRunState,
  type RunnerLike,
  type RunSummary,
  type WaitDiagnostic,
} from './case-submission-types.mts';

const pubQueue = candidatePublication.queue as unknown as (
  candidateId: string,
  opts: Record<string, unknown>,
) => Promise<QueuedRunState>;
const pubStage = candidatePublication.stage as unknown as (
  projectId: string,
  cases: CaseRecord[],
  auth: CaseAuth,
  source: JsonRecord,
  opts: Record<string, unknown>,
) => CandidateTask;
const pubMergePending = candidatePublication.mergePending as unknown as (
  projectId: string,
  opts: { root: string; caseIds: string[] | null },
) => { id: string; cases: unknown[] } | null;
const pubResumable = candidatePublication.resumable as unknown as (
  projectId: string,
  opts: { root: string; caseIds: string[] | null },
) => { task: CandidateTask; retry_ids: unknown[]; run_ids: string[] } | null;

function extractDesignCaseId(entry: CandidateEntry | undefined): string | null {
  if (!entry) return null;
  const binding = entry.case.extensions?.design_binding;
  const bindingCaseId = typeof binding?.case_id === 'string' && binding.case_id.trim()
    ? binding.case_id.trim()
    : null;
  const planCaseId = typeof entry.plan_case === 'string' && entry.plan_case.trim()
    ? entry.plan_case.trim()
    : null;
  const bindingDesignId = typeof binding?.design_id === 'string' && binding.design_id.trim()
    ? binding.design_id.trim()
    : null;
  return bindingCaseId ?? planCaseId ?? bindingDesignId ?? null;
}

function buildCaseIdMap(
  entries: readonly CandidateEntry[],
): Array<{ design_case_id: string | null; published_case_id: string }> {
  return entries.map((e) => ({
    design_case_id: extractDesignCaseId(e),
    published_case_id: e.case.id,
  }));
}

async function verifyAndPublish(
  projectId: string,
  task: CandidateTask,
  entries: CandidateEntry[],
  planFolders: string[],
  preflightWarnings: PreflightWarning[],
  {
    isBatch,
    headed,
    waitSeconds,
    deferPlanSync = false,
    allowInProcessFallback,
    reusedExistingTask = false,
    existingQueued = null,
    runner,
    jobs,
    planMod,
    cliMod,
    started,
    root,
  }: {
    isBatch: boolean;
    headed: boolean | null;
    waitSeconds: number | string | null;
    deferPlanSync?: boolean;
    allowInProcessFallback: boolean;
    reusedExistingTask?: boolean;
    existingQueued?: QueuedRunState | null;
    runner: RunnerLike | null;
    jobs: unknown;
    planMod: PlanLike | null;
    cliMod: CliLike | null;
    started: number;
    root: string;
  },
): Promise<JsonRecord> {
  const firstEntry = entries[0];
  const resolvedCaseIds = entries.map((e) => e.case.id);
  let singlePlanReceipt: JsonRecord | null = null;
  const planGroups = new Map<string, CandidateEntry[]>();
  for (const entry of entries) {
    if (entry.plan_case && entry.plan_folder_path) {
      let group = planGroups.get(entry.plan_folder_path);
      if (!group) {
        group = [];
        planGroups.set(entry.plan_folder_path, group);
      }
      group.push(entry);
      if (!planFolders.includes(entry.plan_folder_path)) planFolders.push(entry.plan_folder_path);
    } else if (!isBatch && entry.plan_case && entry.design_note) {
      singlePlanReceipt = { case: entry.plan_case, error: entry.design_note };
    }
  }
  if (planGroups.size) {
    const plan = (planMod ?? await import('./plan.mts')) as unknown as PlanLike;
    for (const [folder, group] of planGroups) {
      if (typeof plan.bindExecutionBatch === 'function') {
        const boundList = plan.bindExecutionBatch(
          group.map((entry) => ({ planCase: entry.plan_case ?? '', candidateCase: entry.case })),
          projectId,
          { folder, candidateId: task.id, sync: false },
        );
        if (!isBatch) {
          const picked = Array.isArray(boundList) ? boundList[0] : boundList;
          singlePlanReceipt = isRecord(picked) ? (picked as JsonRecord) : null;
        }
      } else if (typeof plan.bindExecution === 'function') {
        for (const entry of group) {
          const bound = plan.bindExecution(entry.plan_case ?? '', projectId, entry.case, null, {
            folder, candidateId: task.id, sync: false,
          });
          if (!isBatch) singlePlanReceipt = isRecord(bound) ? (bound as JsonRecord) : null;
        }
      }
    }
  }

  const willAwaitRun = waitSeconds !== null && waitSeconds !== undefined && Number(waitSeconds) > 0;
  const queued = existingQueued ?? await pubQueue(task.id, {
    headed: headed === null ? false : headed,
    planCase: !isBatch && firstEntry?.plan_folder_path ? firstEntry.plan_case : null,
    planPath: isBatch ? (planFolders[0] ?? null) : (firstEntry?.plan_folder_path ?? null),
    deferPlanSync: Boolean(deferPlanSync || willAwaitRun),
    runner,
    jobs,
    planMod,
    root,
  });
  if (planFolders.length && !queued.run_ids?.length) {
    const plan = (planMod ?? await import('./plan.mts')) as unknown as PlanLike;
    if (isBatch) {
      for (const folder of planFolders) {
        plan.sync?.({ quiet: true, folder });
      }
    } else if (singlePlanReceipt) {
      singlePlanReceipt.sync = plan.sync?.({ quiet: true, folder: planFolders[0] });
    }
  }

  let pub: PublicationState = queued.publication ?? {};
  let runsOut: RunSummary[] | null = null;
  let diagnostics: WaitDiagnostic[] = [];
  let timedOut = false;
  if (willAwaitRun && queued.run_ids?.length) {
    const awaited = await awaitCandidateRuns(queued.run_ids, waitSeconds, {
      workerStatus: queued.worker_status ?? 'running',
      allowInProcessFallback,
      runner,
      cliMod,
      root,
    });
    runsOut = awaited.runs;
    diagnostics = awaited.diagnostics;
    timedOut = awaited.timed_out;
    if (awaited.publication) pub = awaited.publication;
  }

  const commonTail: JsonRecord = {
    run_id: queued.run_id ?? null,
    run_ids: [...(queued.run_ids ?? [])],
    status: pub.status ?? 'pending',
    published_ids: [...(pub.published_ids ?? [])],
    resolved_case_ids: resolvedCaseIds,
    case_id_map: buildCaseIdMap(entries),
    unpublished: { ...pub.unpublished },
    ...(reusedExistingTask ? { idempotent: true } : {}),
  };
  const receipt: JsonRecord = isBatch
    ? {
        candidate_id: task.id,
        case_ids: entries.map((e) => e.case.id),
        cases: entries.map((e) => ({
          case_id: e.case.id,
          design_case_id: extractDesignCaseId(e),
          published_case_id: e.case.id,
          action: e.action,
          revision: e.case.revision,
          plan: e.plan_case,
          ...(e.design_note ? { plan_error: e.design_note } : {}),
        })),
        ...commonTail,
      }
    : {
        candidate_id: task.id,
        case_id: firstEntry?.case.id ?? null,
        design_case_id: extractDesignCaseId(firstEntry),
        published_case_id: firstEntry?.case.id ?? null,
        action: firstEntry?.action ?? 'create',
        revision: firstEntry?.case.revision ?? 1,
        ...commonTail,
      };

  if (!isBatch && singlePlanReceipt !== null) receipt.plan = singlePlanReceipt;
  if (runsOut !== null) {
    receipt.runs = runsOut;
    if (diagnostics.length) receipt.diagnostics = diagnostics;
  }
  if (preflightWarnings.length) receipt.warnings = preflightWarnings;
  if (timedOut) receipt.timed_out = true;
  const planProgress = await readPlanProgressSafe(projectId, {
    folder: planFolders[0] ?? firstEntry?.plan_folder_path ?? null,
    sync: (runsOut !== null || (willAwaitRun && timedOut)) && entries.length <= 50,
    runId: queued.run_ids?.[queued.run_ids.length - 1] ?? null,
    planMod,
    root,
  });
  if (planProgress) receipt.plan_progress = planProgress;

  logInfo('task', isBatch ? 'case.submit_batch' : 'case.submit', {
    project_id: projectId,
    ms: elapsedMs(started),
    status: receipt.status,
    meta: isBatch
      ? { case_ids: receipt.case_ids, count: entries.length, run_ids: receipt.run_ids }
      : { case_id: receipt.case_id, action: receipt.action, run_ids: receipt.run_ids },
  });
  return receipt;
}

export interface SubmitOptions {
  apiRequest?: JsonRecord | null;
  planCase?: string | null;
  updateCaseId?: string | null;
  updateExpected?: boolean;
  upsert?: boolean;
  fromBrowserDraft?: boolean;
  headed?: boolean | null;
  waitSeconds?: number | string | null;
  deferPlanSync?: boolean;
  allowInProcessFallback?: boolean;
  deferVerify?: boolean;
  idempotencyKey?: string | null;
  idempotency_key?: string | null;
  submissionId?: string | null;
  submission_id?: string | null;
  hostSessionId?: string;
  taskSessionId?: string;
  runner?: RunnerLike | null;
  jobs?: unknown;
  planMod?: PlanLike | null;
  planExecMod?: PlanExecLike | null;
  cliMod?: CliLike | null;
  root?: string;
}

interface SubmitKernelOptions extends SubmitOptions {
  isBatch?: boolean;
}

async function submitKernel(
  projectId: string,
  items: unknown[],
  {
    apiRequest = null,
    isBatch = false,
    planCase = null,
    updateCaseId = null,
    updateExpected = false,
    upsert = false,
    fromBrowserDraft = false,
    headed = null,
    waitSeconds = null,
    deferPlanSync = false,
    allowInProcessFallback = false,
    deferVerify = false,
    idempotencyKey = null,
    idempotency_key: snakeIdempotencyKey = null,
    submissionId: explicitSubmissionId = null,
    submission_id: snakeSubmissionId = null,
    hostSessionId = '',
    taskSessionId = '',
    runner = null,
    jobs = null,
    planMod = null,
    planExecMod = null,
    cliMod = null,
    root = workspace(),
  }: SubmitKernelOptions = {},
): Promise<JsonRecord> {
  const started = performance.now();
  if (isBatch && (!Array.isArray(items) || !items.length)) throw new Error('批量用例输入必须是非空 JSON 数组');
  const firstRawItem = isRecord(items[0]) ? (items[0] as JsonRecord) : null;
  const rawSubId = textOrEmpty(explicitSubmissionId
      ?? snakeSubmissionId
      ?? idempotencyKey
      ?? snakeIdempotencyKey
      ?? firstRawItem?.submission_id
      ?? firstRawItem?.idempotency_key).trim();
  const idempotentCandidateId = rawSubId
    ? candidatePublication.identity(projectId, { kind: 'idempotent_submission', submission_id: rawSubId })
    : null;
  const TRANSPORT_ENVELOPE_KEYS = new Set([
    'project_id', 'binding_id', 'binding_token', 'host_session_id', 'task_session_id',
    'browser_session', 'from_browser_draft', 'idempotency_key', 'submission_id',
    'wait', 'wait_seconds', 'defer_verify', 'headed', 'allow_in_process_fallback',
  ]);
  const stripEnvelope = (entry: unknown): unknown => (
    isRecord(entry)
      ? Object.fromEntries(Object.entries(entry as JsonRecord).filter(([k]) => !TRANSPORT_ENVELOPE_KEYS.has(k)))
      : entry
  );
  const inputPayloadHash = rawSubId
    ? sha256(stableJson((apiRequest && !isBatch ? [apiRequest] : items).map(stripEnvelope)))
    : null;
  let supersededExisting = false;
  if (idempotentCandidateId) {
    let existingTask: CandidateTask | null = null;
    let resolvedCandidateId = idempotentCandidateId;
    try {
      existingTask = candidatePublication.read(idempotentCandidateId, root) as CandidateTask | null;
    } catch { /* No existing idempotent candidate yet; proceed with submission. */ }
    const visitedIds = new Set([idempotentCandidateId]);
    while (
      existingTask?.superseded_by
      && existingTask.superseded_by !== 'discarded'
      && !visitedIds.has(existingTask.superseded_by)
    ) {
      visitedIds.add(existingTask.superseded_by);
      try {
        resolvedCandidateId = existingTask.superseded_by;
        existingTask = candidatePublication.read(resolvedCandidateId, root) as CandidateTask | null;
      } catch {
        break;
      }
    }
    if (existingTask?.superseded_by) {
      supersededExisting = true;
    } else if (existingTask && existingTask.project_id === projectId) {
      if (existingTask.source?.payload_hash && existingTask.source.payload_hash !== inputPayloadHash) {
        throw makeCodedError('idempotency_conflict', '同一 idempotency_key 已绑定不同提交内容');
      }
      existingTask = await settleFinishedTaskBatches(existingTask, resolvedCandidateId, root);
      const state = collectExistingPublishedState(existingTask, projectId, root);
      if (state.isPublished) {
        return buildIdempotentTaskReceipt(existingTask, {
          isBatch,
          status: 'published',
          publishedIds: state.publishedList,
          existingIdsList: state.existingIdsList,
          unpublished: state.lastPub?.unpublished ?? {},
          runIds: state.lastRunIds,
        });
      }
      if (deferVerify) {
        return buildIdempotentTaskReceipt(existingTask, {
          isBatch,
          status: 'staged',
          deferredVerify: true,
          publishedIds: [],
          existingIdsList: state.existingIdsList,
        });
      }
      const { entries: reusedEntries, planFolders: reusedFolders } = buildEntriesFromExistingTask(existingTask, {
        isBatch, planCase, runnerMod: runner, root,
      });
      const existingQueued = findInFlightQueuedState(existingTask, root);
      return verifyAndPublish(projectId, existingTask, reusedEntries, reusedFolders, [], {
        isBatch, headed, waitSeconds, deferPlanSync, allowInProcessFallback,
        reusedExistingTask: true, existingQueued,
        runner, jobs, planMod, cliMod, started, root,
      });
    }
  }
  let loadedPlan: LoadedPlan | null = null;
  const ensureLoadedPlan = async (): Promise<LoadedPlan> => {
    if (!loadedPlan) loadedPlan = await loadProjectPlanSheet(projectId, { planMod, planExecMod, root });
    return loadedPlan;
  };
  const usedPlanIds = new Set<string>();
  const parsedItems: ParsedSubmitItem[] = [];
  for (let idx = 0; idx < items.length; idx += 1) {
    const rawItem = items[idx];
    const [title, kind] = validateCaseHeader(rawItem, isBatch ? idx + 1 : null);
    const item = rawItem as JsonRecord;
    let itemPlan = isBatch ? parseOptionalStr(item, 'plan') : (planCase ?? parseOptionalStr(item, 'plan'));
    const itemUpdate = isBatch ? parseOptionalStr(item, 'update') : (updateCaseId ?? parseOptionalStr(item, 'update'));
    const itemUpdateExp = isBatch ? Boolean(item.update_expected) : Boolean(updateExpected || item.update_expected);
    const itemUpsert = isBatch ? Boolean(item.upsert) : Boolean(upsert || item.upsert);
    if (!itemPlan) itemPlan = inferPlanCaseFromSheet((await ensureLoadedPlan()).sheet, item, usedPlanIds);
    if (itemPlan) usedPlanIds.add(itemPlan);
    parsedItems.push({ item, title, kind, planCase: itemPlan, updateCaseId: itemUpdate, updateExpected: itemUpdateExp, upsert: itemUpsert });
  }
  assertLoginPrerequisite(projectId, parsedItems, { root });
  // Build the login case first so business cases in the same batch depend on it whatever order they arrived in.
  if (isBatch) parsedItems.sort((a, b) => Number(Boolean(b.item.as_login)) - Number(Boolean(a.item.as_login)));

  const [reservedIds, seenCaseIds, batchActiveIds] = [new Set<string>(), new Set<string>(), new Set<string>()];
  const candidateAuth: CaseAuth = { ...(projects.auth(projectId, root) as CaseAuth) };
  const initialActiveCases = (projects.cases(projectId, { activeOnly: true, root }) as CaseRecord[])
    .filter((item) => item?.status !== 'deleted' && item?.active !== false);
  const initialStagedCases = candidatePublication.projectCandidateCases(projectId, root) as CaseRecord[];
  const seenCaseKeysInBatch = new Map<string, string>();
  const reusedItems: Array<{
    case_id: string;
    existing_case_id: string;
    case_key: string;
    reused: true;
    reused_login: boolean;
    is_published: boolean;
    note: string;
  }> = [];
  const builtCases: CaseRecord[] = [];
  const entries: CandidateEntry[] = [];
  const planFolders: string[] = [];
  const rawItemsByCaseId = new Map<string, JsonRecord>();

  for (const parsed of parsedItems) {
    const { item, title, kind, planCase: itemPlan, updateCaseId: itemUpdate, updateExpected: itemUpdateExp, upsert: itemUpsert } = parsed;
    const explicitUpdateId = itemUpdate;
    const authKey = kind === 'api' ? 'api_case' : 'ui_case';
    const hasActionsInput = Boolean(
      (Array.isArray(item.actions) && item.actions.length > 0)
      || (isRecord(item.automation) && Array.isArray((item.automation as JsonRecord).actions) && ((item.automation as JsonRecord).actions as unknown[]).length > 0),
    );
    // Fast-path singleton login reuse when caller invokes as_login:true without update/upsert and login already exists with no actions or from browser-reopen draft.
    if (!explicitUpdateId && !itemUpsert && Boolean(item.as_login) && (!hasActionsInput || fromBrowserDraft)) {
      const loginKey = kind === 'api' ? POSITIVE_API_LOGIN_KEY : POSITIVE_UI_LOGIN_KEY;
      const loginHit = findExistingCaseByKey(loginKey, initialActiveCases, initialStagedCases, candidateAuth);
      if (loginHit) {
        if (seenCaseKeysInBatch.has(loginKey)) {
          throw makeCodedError(
            'DUPLICATE_CASE_KEY',
            `批量提交中包含重复的正向登录用例（${loginKey}），项目内仅允许保留 1 条正向登录用例`,
            { existing_case_id: loginHit.caseRecord.id, case_key: loginKey, next_action: { operation: 'case.submit', update: loginHit.caseRecord.id } },
          );
        }
        seenCaseKeysInBatch.set(loginKey, loginHit.caseRecord.id);
        candidateAuth[authKey] = loginHit.caseRecord.id;
        batchActiveIds.add(loginHit.caseRecord.id);
        reusedItems.push({
          case_id: loginHit.caseRecord.id,
          existing_case_id: loginHit.caseRecord.id,
          case_key: loginKey,
          reused: true,
          reused_login: true,
          is_published: loginHit.isPublished,
          note: `项目已有登录用例（${loginHit.caseRecord.id}），无需重复提交，请直接开始测试业务功能`,
        });
        continue;
      }
    }

    if (itemPlan) await ensureLoadedPlan();
    let [c, current, planFolderPath, designNote, autoAllocated] = await buildCandidateCase(projectId, item, {
      title,
      kind,
      updateCaseId: explicitUpdateId,
      updateExpected: itemUpdateExp,
      planCase: itemPlan,
      reservedIds: isBatch ? reservedIds : null,
      extraActiveIds: isBatch ? batchActiveIds : null,
      batchAuth: isBatch ? candidateAuth : null,
      loadedPlan,
      planMod,
      planExecMod,
      runnerMod: runner,
      hostSessionId,
      taskSessionId,
      root,
    });

    const caseKey = textOrEmpty(c.extensions?.case_key).trim() || computeCaseKey(item, c);
    if (caseKey) c.extensions.case_key = caseKey;
    const isPosLogin = caseKey === POSITIVE_UI_LOGIN_KEY || caseKey === POSITIVE_API_LOGIN_KEY || isPositiveLoginFlow(item, c);
    if (caseKey && seenCaseKeysInBatch.has(caseKey)) {
      const priorId = seenCaseKeysInBatch.get(caseKey)!;
      throw makeCodedError(
        'DUPLICATE_CASE_KEY',
        `批量提交中包含重复业务用例键（${caseKey}），与本批用例 ${priorId} 冲突；请合并为 1 条用例`,
        { existing_case_id: priorId, case_key: caseKey, next_action: { operation: 'case.submit', update: priorId } },
      );
    }

    const existingHit = !explicitUpdateId && caseKey
      ? findExistingCaseByKey(caseKey, initialActiveCases, initialStagedCases, candidateAuth)
      : null;
    if (existingHit) {
      const existingCase = existingHit.caseRecord;
      const incomingFp = automationFingerprint(c);
      const existingFp = automationFingerprint(existingCase);
      const equivalent = Boolean(incomingFp && existingFp && incomingFp === existingFp);

      if (itemUpsert) {
        if (existingHit.isPublished) {
          if (current?.id !== existingCase.id) {
            [c, current, planFolderPath, designNote, autoAllocated] = await buildCandidateCase(projectId, {
              ...item,
              ...(isPosLogin ? { as_login: true } : {}),
            }, {
              title,
              kind,
              updateCaseId: existingCase.id,
              updateExpected: Boolean(itemUpdateExp || isPosLogin),
              planCase: itemPlan,
              reservedIds: isBatch ? reservedIds : null,
              extraActiveIds: isBatch ? batchActiveIds : null,
              batchAuth: isBatch ? candidateAuth : null,
              loadedPlan,
              planMod,
              planExecMod,
              runnerMod: runner,
              hostSessionId,
              taskSessionId,
              root,
            });
            if (caseKey) c.extensions.case_key = caseKey;
          }
        } else {
          c.id = existingCase.id;
          autoAllocated = false;
        }
      } else if (equivalent || (isPosLogin && Boolean(item.as_login) && fromBrowserDraft)) {
        seenCaseKeysInBatch.set(caseKey, existingCase.id);
        if (isPosLogin) candidateAuth[authKey] = existingCase.id;
        batchActiveIds.add(existingCase.id);
        reusedItems.push({
          case_id: existingCase.id,
          existing_case_id: existingCase.id,
          case_key: caseKey,
          reused: true,
          reused_login: isPosLogin,
          is_published: existingHit.isPublished,
          note: isPosLogin
            ? `项目已有登录用例（${existingCase.id}），无需重复提交，请直接开始测试业务功能`
            : `项目已有等价用例（${existingCase.id}，case_key=${caseKey}），已直接复用`,
        });
        continue;
      } else {
        const suffixHint = isPosLogin
          ? `项目内已存在正向登录用例 ${existingCase.id}（case_key=${caseKey}），禁止重复新建登录用例；若新增了登录后弹窗关闭步骤，请将弹窗规则写入知识库 modal_dismiss 并使用 update:"${existingCase.id}"（或 upsert:true）原地升级`
          : `项目内已存在同业务键用例 ${existingCase.id}（case_key=${caseKey}），禁止重复新建；请复用或使用 update:"${existingCase.id}"（或 upsert:true）原地升级`;
        throw makeCodedError('DUPLICATE_CASE_KEY', suffixHint, {
          existing_case_id: existingCase.id,
          case_key: caseKey,
          next_action: { operation: 'case.submit', update: existingCase.id },
        });
      }
    } else if (!explicitUpdateId && !itemUpsert && hasRuntimeBatchTitleSuffix(title)) {
      const badSuffix = extractRuntimeBatchTitleSuffix(title);
      throw makeCodedError(
        'RUNTIME_BATCH_TITLE_FORBIDDEN',
        `用例标题「${title}」包含运行态批次/日期后缀「${badSuffix}」，禁止把运行轮次拼进用例标题；请去掉后缀并将批次信息写在 tags 或执行批次中`,
      );
    }

    if (caseKey) seenCaseKeysInBatch.set(caseKey, c.id);
    if (seenCaseIds.has(c.id)) throw new Error(`批量提交中包含重复的目标用例编号：${c.id}`);
    seenCaseIds.add(c.id);
    batchActiveIds.add(c.id);
    rawItemsByCaseId.set(c.id, item);
    if (item.as_login || isPosLogin) candidateAuth[authKey] = c.id;
    const itemBinding = isRecord(item.design_binding) ? (item.design_binding as JsonRecord) : null;
    const explicitDesignCase = Boolean(
      itemPlan || item.case_id || item.design_id || itemBinding?.case_id || itemBinding?.design_id,
    );
    builtCases.push(c);
    entries.push({
      case: c,
      action: current ? 'update' : 'create',
      auto_allocated: Boolean(autoAllocated),
      explicit_design_case: explicitDesignCase,
      plan_case: itemPlan,
      plan_folder_path: planFolderPath,
      design_note: designNote,
    });
  }

  if (entries.length === 0 && reusedItems.length > 0) {
    const firstReused = reusedItems[0]!;
    if (!isBatch) {
      return {
        project_id: projectId,
        case_id: firstReused.case_id,
        existing_case_id: firstReused.existing_case_id,
        case_key: firstReused.case_key,
        reused: true,
        ...(firstReused.reused_login ? { reused_login: true } : {}),
        status: 'reused',
        run_id: null,
        run_ids: [],
        published_ids: firstReused.is_published ? [firstReused.case_id] : [],
        resolved_case_ids: [firstReused.case_id],
        unpublished: {},
        note: firstReused.note,
      };
    }
    return {
      project_id: projectId,
      case_ids: reusedItems.map((r) => r.case_id),
      reused: true,
      ...(reusedItems.some((r) => r.reused_login) ? { reused_login: true } : {}),
      reused_cases: reusedItems.map((r) => ({
        case_id: r.case_id,
        existing_case_id: r.existing_case_id,
        case_key: r.case_key,
        reused: true,
        ...(r.reused_login ? { reused_login: true } : {}),
      })),
      status: 'reused',
      run_id: null,
      run_ids: [],
      published_ids: reusedItems.filter((r) => r.is_published).map((r) => r.case_id),
      resolved_case_ids: reusedItems.map((r) => r.case_id),
      unpublished: {},
      note: firstReused.note,
    };
  }

  const preflightWarnings = inspectUiCases(projectId, builtCases, { rawItemsByCaseId, root });
  let task: CandidateTask | null = null;
  let racedExistingTask: CandidateTask | null = null;
  withProjectLock(projectId, () => {
    if (idempotentCandidateId && !supersededExisting) {
      try {
        const concurrent = candidatePublication.read(idempotentCandidateId, root) as CandidateTask | null;
        if (concurrent && concurrent.project_id === projectId && !concurrent.superseded_by) {
          racedExistingTask = concurrent;
          task = concurrent;
          return;
        }
      } catch { /* Proceed to stage under project lock. */ }
    }
    const allExistingCases = projects.cases(projectId, { activeOnly: false, root }) as CaseRecord[];
    const activeCases = allExistingCases.filter((item) => item?.status !== 'deleted' && item?.active !== false);
    const activeCaseIds = new Set(activeCases.map((item) => item.id));
    const stagedCases = candidatePublication.projectCandidateCases(projectId, root) as CaseRecord[];
    const fingerprintMap = new Map<string, CaseRecord>();
    for (const item of [...activeCases, ...stagedCases]) {
      const fp = automationFingerprint(item);
      if (fp && !fingerprintMap.has(fp)) fingerprintMap.set(fp, item);
    }
    const existingIds = new Set([
      ...allExistingCases.map((item) => item.id),
      ...stagedCases.map((item) => item.id),
    ]);
    for (const entry of entries) {
      if (!entry.auto_allocated && entry.case?.id) existingIds.add(entry.case.id);
    }
    for (const entry of entries) {
      if (!entry.auto_allocated) continue;
      const oldId = entry.case.id;
      const fp = automationFingerprint(entry.case);
      const dup = fp ? fingerprintMap.get(fp) ?? null : null;
      if (dup?.id && !builtCases.some((bc) => bc !== entry.case && bc.id === dup.id)) {
        remapAllocatedCaseId(entry, builtCases, candidateAuth, oldId, dup.id);
        entry.action = activeCaseIds.has(dup.id) ? 'update' : 'create';
        entry.auto_allocated = false;
        mergeUniqueCovers(entry.case, dup);
        existingIds.add(dup.id);
        continue;
      }
      const entryKey = typeof entry.case.case_key === 'string' ? entry.case.case_key.trim() : '';
      if (entryKey) {
        const keyHit = findExistingCaseByKey(entryKey, activeCases, stagedCases, candidateAuth);
        if (keyHit?.caseRecord?.id && !builtCases.some((bc) => bc !== entry.case && bc.id === keyHit.caseRecord.id)) {
          throw makeCodedError(
            'DUPLICATE_CASE_KEY',
            `并发提交触发重复业务用例键（${entryKey}），与已存在用例 ${keyHit.caseRecord.id} 冲突；请改用 update 或 upsert`,
            { existing_case_id: keyHit.caseRecord.id, case_key: entryKey, next_action: { operation: 'case.submit', update: keyHit.caseRecord.id } },
          );
        }
      }
      if (existingIds.has(oldId)) {
        const freshId = allocateCaseId(projectId, entry.case.kind, existingIds, root);
        remapAllocatedCaseId(entry, builtCases, candidateAuth, oldId, freshId);
      } else {
        existingIds.add(oldId);
      }
      if (fp && !fingerprintMap.has(fp)) fingerprintMap.set(fp, entry.case);
    }
    for (const c of builtCases) {
      ensureRequirementRecords(projectId, c, root);
    }
    const submissionId = (rawSubId && !supersededExisting) ? rawSubId : hexId();
    const firstBuilt = builtCases[0];
    const firstEntry = entries[0];
    const source: JsonRecord = isBatch
      ? {
          kind: 'case_submit_batch',
          case_ids: builtCases.map((c) => c.id),
          submission_id: submissionId,
          ...(inputPayloadHash ? { payload_hash: inputPayloadHash } : {}),
        }
      : {
          kind: 'case_submit',
          action: firstEntry?.action ?? 'create',
          case_id: firstBuilt?.id ?? '',
          submission_id: submissionId,
          ...(inputPayloadHash ? { payload_hash: inputPayloadHash } : {}),
          ...(firstRawItem?.update_reason ? { update_reason: String(firstRawItem.update_reason).trim() } : {}),
        };
    task = pubStage(projectId, builtCases, candidateAuth, source, {
      ...(idempotentCandidateId && !supersededExisting ? { candidateId: idempotentCandidateId } : {}),
      root,
    });
    if (idempotentCandidateId && supersededExisting) {
      candidatePublication.linkSuperseded(idempotentCandidateId, task.id, { root });
    }
  }, root);

  const raced = racedExistingTask as CandidateTask | null;
  if (raced && idempotentCandidateId) {
    const settledRace = await settleFinishedTaskBatches(raced, idempotentCandidateId, root);
    const raceState = collectExistingPublishedState(settledRace, projectId, root);
    if (raceState.isPublished) {
      return buildIdempotentTaskReceipt(settledRace, {
        isBatch,
        status: 'published',
        publishedIds: raceState.publishedList,
        existingIdsList: raceState.existingIdsList,
        unpublished: raceState.lastPub?.unpublished ?? {},
        runIds: raceState.lastRunIds,
      });
    }
    if (deferVerify) {
      return buildIdempotentTaskReceipt(settledRace, {
        isBatch,
        status: 'staged',
        deferredVerify: true,
        publishedIds: [],
        existingIdsList: raceState.existingIdsList,
      });
    }
    const { entries: raceEntries, planFolders: raceFolders } = buildEntriesFromExistingTask(settledRace, {
      isBatch, planCase, runnerMod: runner, root,
    });
    const existingQueued = findInFlightQueuedState(settledRace, root);
    return verifyAndPublish(projectId, settledRace, raceEntries, raceFolders, [], {
      isBatch, headed, waitSeconds, deferPlanSync, allowInProcessFallback,
      reusedExistingTask: true, existingQueued,
      runner, jobs, planMod, cliMod, started, root,
    });
  }

  const stagedTask = task as CandidateTask | null;
  if (!stagedTask) throw new Error('未能暂存候选用例');
  const firstEntry = entries[0];
  const resolvedCaseIds = entries.map((e) => e.case.id);
  if (deferVerify) {
    const tail: JsonRecord = {
      run_id: null,
      run_ids: [],
      status: 'staged',
      deferred_verify: true,
      published_ids: [],
      resolved_case_ids: resolvedCaseIds,
      case_id_map: buildCaseIdMap(entries),
      unpublished: {},
    };
    const stagedReceipt: JsonRecord = isBatch
      ? {
          candidate_id: stagedTask.id,
          case_ids: entries.map((e) => e.case.id),
          cases: entries.map((e) => ({
            case_id: e.case.id,
            design_case_id: extractDesignCaseId(e),
            published_case_id: e.case.id,
            action: e.action,
            revision: e.case.revision,
            plan: e.plan_case,
            ...(e.design_note ? { plan_error: e.design_note } : {}),
          })),
          ...tail,
        }
      : {
          candidate_id: stagedTask.id,
          case_id: firstEntry?.case.id ?? null,
          design_case_id: extractDesignCaseId(firstEntry),
          published_case_id: firstEntry?.case.id ?? null,
          action: firstEntry?.action ?? 'create',
          revision: firstEntry?.case.revision ?? 1,
          ...tail,
        };
    if (preflightWarnings.length) stagedReceipt.warnings = preflightWarnings;
    if (reusedItems.length) {
      stagedReceipt.reused_cases = reusedItems.map((r) => ({
        case_id: r.case_id,
        existing_case_id: r.existing_case_id,
        case_key: r.case_key,
        reused: true,
        ...(r.reused_login ? { reused_login: true } : {}),
      }));
    }
    logInfo('task', isBatch ? 'case.submit_batch' : 'case.submit', {
      project_id: projectId,
      ms: elapsedMs(started),
      status: 'staged',
      meta: isBatch
        ? { case_ids: stagedReceipt.case_ids, count: entries.length, deferred: true }
        : { case_id: firstEntry?.case.id ?? null, action: stagedReceipt.action, deferred: true },
    });
    return stagedReceipt;
  }

  const finalReceipt = await verifyAndPublish(projectId, stagedTask, entries, planFolders, preflightWarnings, {
    isBatch, headed, waitSeconds, deferPlanSync, allowInProcessFallback,
    runner, jobs, planMod, cliMod, started, root,
  });
  if (reusedItems.length) {
    finalReceipt.reused_cases = reusedItems.map((r) => ({
      case_id: r.case_id,
      existing_case_id: r.existing_case_id,
      case_key: r.case_key,
      reused: true,
      ...(r.reused_login ? { reused_login: true } : {}),
    }));
  }
  return finalReceipt;
}

/** The result a verification left for one case, or null when no run got as far as that case. */
export function replayRow(
  runIds: readonly string[] | null | undefined,
  caseId: string,
  { root = workspace() }: { root?: string } = {},
): JsonRecord | null {
  for (const runId of [...(Array.isArray(runIds) ? runIds : [])].reverse()) {
    const row = dbOne(
      'SELECT status, category, reason, actual FROM results WHERE run_id = ? AND case_id = ? AND prerequisite = 0 ORDER BY id DESC LIMIT 1',
      [runId, caseId],
      root,
    ) as JsonRecord | null;
    if (row) return row;
  }
  return null;
}

async function runPreparedCandidatesInProcess(
  runIds: readonly string[],
  { runner = null, root = workspace() }: { runner?: RunnerLike | null; root?: string } = {},
): Promise<void> {
  const runnerMod = (runner ?? await import('./runner.mts')) as unknown as RunnerLike;
  if (typeof runnerMod.execute !== 'function') return;
  const prevHeaded = process.env.AUTOSKILL_HEADED;
  process.env.AUTOSKILL_HEADED = '0';
  try {
    for (const rid of runIds) {
      const execPromise = withWorkspace(root, () => runnerMod.execute?.(rid)) as Promise<unknown>;
      await execPromise.catch(ignoreHeldRun);
    }
  } finally {
    if (prevHeaded === undefined) delete process.env.AUTOSKILL_HEADED;
    else {
      process.env.AUTOSKILL_HEADED = prevHeaded;
    }
  }
}

export interface VerifyPendingOptions {
  caseIds?: string[] | null;
  engine?: string;
  headed?: boolean | null;
  waitSeconds?: number | string | null;
  allowInProcessFallback?: boolean;
  runner?: RunnerLike | null;
  jobs?: unknown;
  planMod?: PlanLike | null;
  cliMod?: CliLike | null;
  root?: string;
}

export async function verifyPending(
  projectId: string,
  {
    caseIds = null,
    engine = 'playwright',
    headed = null,
    waitSeconds = 300,
    allowInProcessFallback = true,
    runner = null,
    jobs = null,
    planMod = null,
    cliMod = null,
    root = workspace(),
  }: VerifyPendingOptions = {},
): Promise<JsonRecord> {
  let merged = pubMergePending(projectId, { root, caseIds });
  let queued: QueuedRunState | null = null;
  let retryIds: unknown[] | null = null;
  if (!merged) {
    // Nothing newly staged: rejoin a verification cut short by a timeout, or retry cases the environment blocked.
    const resume = pubResumable(projectId, { root, caseIds });
    if (!resume) {
      return { verified: 0, candidate_id: null, run_id: null, run_ids: [], status: 'noop', published_ids: [], unpublished: {} };
    }
    merged = {
      id: resume.task.id,
      cases: resume.retry_ids.length ? resume.retry_ids : (resume.task.cases ?? []),
    };
    if (resume.retry_ids.length) retryIds = resume.retry_ids;
    else {
      const lastBatch = resume.task.batches?.at(-1);
      queued = {
        run_id: resume.run_ids[0] ?? null,
        run_ids: resume.run_ids,
        publication: lastBatch?.publication ?? {},
        worker_status: 'running',
      };
    }
  }
  const directInProcess = Boolean(
    !queued
    && !headed
    && allowInProcessFallback
    && !runner
    && !jobs
    && waitSeconds !== null
    && waitSeconds !== undefined
    && Number(waitSeconds) > 0,
  );
  queued ??= await pubQueue(merged.id, {
    caseIds: retryIds,
    engine,
    headed: headed === null ? false : headed,
    start: !directInProcess,
    trigger: 'candidate',
    runner,
    jobs,
    planMod,
    root,
  });
  let pub: PublicationState = queued.publication ?? {};
  let runsOut: RunSummary[] | null = null;
  let diagnostics: WaitDiagnostic[] = [];
  let timedOut = false;
  if (waitSeconds !== null && waitSeconds !== undefined && Number(waitSeconds) > 0 && queued.run_ids?.length) {
    if (directInProcess) {
      await runPreparedCandidatesInProcess(queued.run_ids, { runner, root });
    }
    const awaited = await awaitCandidateRuns(queued.run_ids, waitSeconds, {
      workerStatus: queued.worker_status ?? 'running',
      allowInProcessFallback,
      runner,
      cliMod,
      root,
    });
    runsOut = awaited.runs;
    diagnostics = awaited.diagnostics;
    timedOut = awaited.timed_out;
    if (awaited.publication) pub = awaited.publication;
  }
  return {
    verified: merged.cases.length,
    candidate_id: merged.id,
    run_id: queued.run_id ?? null,
    run_ids: [...(queued.run_ids ?? [])],
    status: pub.status ?? 'pending',
    published_ids: [...(pub.published_ids ?? [])],
    unpublished: { ...pub.unpublished },
    ...(runsOut !== null ? { runs: runsOut } : {}),
    ...(diagnostics.length ? { diagnostics } : {}),
    ...(timedOut ? { timed_out: true } : {}),
  };
}

export function submit(
  projectId: string,
  payload: unknown,
  { planCase = null, updateCaseId = null, updateExpected = false, ...rest }: SubmitOptions = {},
): Promise<JsonRecord> {
  if (Array.isArray(payload)) {
    if (planCase || updateCaseId || updateExpected) {
      throw new Error('批量提交 JSON 数组时不能在顶层指定 --plan / --update / --update-expected，请在数组内每条用例对象中分别设置 "plan"、"update" 或 "update_expected"');
    }
    return submitKernel(projectId, payload, { ...rest, isBatch: true });
  }
  return submitKernel(projectId, [payload], { ...rest, isBatch: false, planCase, updateCaseId, updateExpected });
}
