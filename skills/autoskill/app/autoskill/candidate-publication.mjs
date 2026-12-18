// Keep generated definitions private until their own complete execution evidence qualifies them.
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolve as resolveDataRef } from './data-refs.mjs';
import { FINISHED, now, one, rows as queryRows } from './database.mjs';
import * as executionInputs from './execution-inputs.mjs';
import { isFile, isRecord, stableJson } from './files.mjs';
import * as knowledgeSync from './knowledge-sync.mjs';
import { withProjectLock } from './locking.mjs';
import { localPath, withWorkspace, workspace } from './paths.mjs';
import * as projects from './projects.mjs';
import * as ir from './replay/ir.mjs';
import { elapsedMs, info as logInfo } from './runtime-log.mjs';
import { hasBusinessActions, hasValidAssertions } from './testing/index.mjs';

export const STABILITY_GRADES = Object.freeze({
  DRAFT: 'Draft',
  RECORDED: 'Recorded',
  VERIFIED: 'Verified',
  STABLE: 'Stable',
  FLAKY: 'Flaky',
  BROKEN: 'Broken',
  BLOCKED: 'Blocked',
});

export const ADMISSION_TYPES = Object.freeze({
  READONLY: 'readonly',
  CORE: 'core',
  CI_BLOCKING: 'ci_blocking',
  SIDE_EFFECT: 'side_effect',
});

export const VALID_STABILITY_TRANSITIONS = Object.freeze({
  Draft: Object.freeze(['Draft', 'Recorded', 'Broken', 'Blocked']),
  Recorded: Object.freeze(['Recorded', 'Verified', 'Stable', 'Flaky', 'Broken', 'Blocked']),
  Verified: Object.freeze(['Verified', 'Stable', 'Flaky', 'Broken', 'Blocked']),
  Stable: Object.freeze(['Stable', 'Flaky', 'Broken', 'Blocked']),
  Flaky: Object.freeze(['Recorded', 'Verified', 'Stable', 'Flaky', 'Broken', 'Blocked']),
  Broken: Object.freeze(['Draft', 'Recorded', 'Verified', 'Broken', 'Blocked']),
  Blocked: Object.freeze(['Recorded', 'Verified', 'Stable', 'Flaky', 'Broken', 'Blocked']),
});

const ADMISSION_TOKEN_MAP = Object.freeze({
  readonly: ADMISSION_TYPES.READONLY,
  read_only: ADMISSION_TYPES.READONLY,
  'read-only': ADMISSION_TYPES.READONLY,
  core: ADMISSION_TYPES.CORE,
  p0: ADMISSION_TYPES.CORE,
  ci_blocking: ADMISSION_TYPES.CI_BLOCKING,
  'ci-blocking': ADMISSION_TYPES.CI_BLOCKING,
  gate: ADMISSION_TYPES.CI_BLOCKING,
  side_effect: ADMISSION_TYPES.SIDE_EFFECT,
  'side-effect': ADMISSION_TYPES.SIDE_EFFECT,
  mutating: ADMISSION_TYPES.SIDE_EFFECT,
});

const ADMISSION_DEFAULTS = Object.freeze({
  [ADMISSION_TYPES.READONLY]: [1, STABILITY_GRADES.VERIFIED],
  [ADMISSION_TYPES.CORE]: [3, STABILITY_GRADES.VERIFIED],
  [ADMISSION_TYPES.CI_BLOCKING]: [5, STABILITY_GRADES.STABLE],
});

const completionBackoff = new Map();
const rootFolder = (rootDir = workspace()) => join(localPath(rootDir), 'case-candidates');
const stabilityFile = (projectId, rootDir = workspace()) => (
  join(localPath(rootDir), 'case-stability', `${String(projectId).replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
);

export function canTransitionStability(fromGrade, toGrade) {
  const allowed = VALID_STABILITY_TRANSITIONS[fromGrade];
  return Array.isArray(allowed) && allowed.includes(toGrade);
}

export function transitionStabilityGrade(fromGrade, toGrade) {
  if (!canTransitionStability(fromGrade, toGrade)) {
    throw new Error(`非法的用例稳定性状态迁移：${String(fromGrade)} -> ${String(toGrade)}`);
  }
  return toGrade;
}

export function formatStabilityRatio(passed, total) {
  if (!Number.isInteger(total) || total <= 0) return '0/0 = 0%';
  const pct = Number(((passed / total) * 100).toFixed(2));
  return `${passed}/${total} = ${pct}%`;
}

function collectAdmissionHints(caseObj, explicitType) {
  const ext = caseObj?.extensions ?? {};
  const stab = isRecord(ext.stability) ? ext.stability : {};
  const tags = Array.isArray(caseObj?.tags) ? caseObj.tags : [];
  return [
    explicitType,
    stab.type,
    stab.admission_type,
    ext.admission_type,
    caseObj?.admission_type,
    caseObj?.case_type,
    ext.category,
    ...tags,
  ];
}

export function classifyAdmissionType(caseObj, explicitType = null) {
  for (const raw of collectAdmissionHints(caseObj, explicitType)) {
    const token = String(raw ?? '').trim().toLowerCase();
    if (token && Object.hasOwn(ADMISSION_TOKEN_MAP, token)) {
      return ADMISSION_TOKEN_MAP[token];
    }
  }
  const ext = caseObj?.extensions ?? {};
  if (ext.side_effect === true || ext.mutating === true || ext.stability?.mutating === true || caseObj?.mutating === true) {
    return ADMISSION_TYPES.SIDE_EFFECT;
  }
  if (['delete', 'payment', 'refund'].includes(String(caseObj?.risk ?? '').toLowerCase())) {
    return ADMISSION_TYPES.SIDE_EFFECT;
  }
  if (String(caseObj?.priority ?? '').trim().toUpperCase() === 'P0') {
    return ADMISSION_TYPES.CORE;
  }
  return ADMISSION_TYPES.READONLY;
}

function isIsolatedResettable(caseObj, options = {}) {
  const flag = Boolean(
    options.isolatedResettable
    ?? options.isolated_resettable
    ?? caseObj?.extensions?.stability?.isolated_resettable
    ?? caseObj?.extensions?.execution?.isolated_resettable
    ?? caseObj?.extensions?.isolated_resettable
    ?? caseObj?.isolated_resettable,
  );
  const hook = options.resetHook ?? options.reset_hook ?? null;
  return flag && typeof hook === 'function';
}

function resolveSideEffectPolicy(caseObj, options, requested, hasExplicitReps) {
  const resettable = isIsolatedResettable(caseObj, options);
  if (!resettable) {
    if (hasExplicitReps && requested > 1) {
      throw new Error('有副作用写用例未声明可重置隔离环境（isolated_resettable + resetHook），禁止重复验证产生脏数据');
    }
    return {
      type: ADMISSION_TYPES.SIDE_EFFECT,
      required_repetitions: 1,
      target_grade: STABILITY_GRADES.VERIFIED,
      isolated_resettable: false,
      dirty_repetition_blocked: true,
    };
  }
  const reps = hasExplicitReps ? requested : 3;
  return {
    type: ADMISSION_TYPES.SIDE_EFFECT,
    required_repetitions: reps,
    target_grade: reps >= 5 ? STABILITY_GRADES.STABLE : STABILITY_GRADES.VERIFIED,
    isolated_resettable: true,
    dirty_repetition_blocked: false,
  };
}

function resolveNonMutatingTargetGrade(type, reps, defaultTarget) {
  if (reps >= 20) return STABILITY_GRADES.STABLE;
  if (type === ADMISSION_TYPES.CI_BLOCKING && reps >= 5) return STABILITY_GRADES.STABLE;
  return defaultTarget;
}

export function resolveAdmissionPolicy(caseObj, options = {}) {
  const type = classifyAdmissionType(caseObj, options.admissionType ?? options.admission_type ?? null);
  const requested = options.repetitions ?? null;
  const hasExplicitReps = Number.isInteger(requested) && requested >= 1;
  if (type === ADMISSION_TYPES.SIDE_EFFECT) {
    return resolveSideEffectPolicy(caseObj, options, requested, hasExplicitReps);
  }
  const [defaultReps, defaultTarget] = ADMISSION_DEFAULTS[type] ?? [1, STABILITY_GRADES.VERIFIED];
  const reps = hasExplicitReps ? requested : defaultReps;
  return {
    type,
    required_repetitions: reps,
    target_grade: resolveNonMutatingTargetGrade(type, reps, defaultTarget),
    isolated_resettable: false,
    dirty_repetition_blocked: false,
  };
}

function readStabilityLedger(projectId, root = workspace()) {
  const file = stabilityFile(projectId, root);
  if (!isFile(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function getCaseStability(projectId, caseId, { root = workspace() } = {}) {
  const ledger = readStabilityLedger(projectId, root);
  return ledger[caseId] ? structuredClone(ledger[caseId]) : null;
}

function applyStabilityLedgerEntry(ledger, projectId, caseId, entry, stamp = now()) {
  const prev = ledger[caseId] ?? null;
  const fromGrade = prev?.grade ?? null;
  const nextGrade = entry.grade;
  if (fromGrade && !canTransitionStability(fromGrade, nextGrade)) {
    throw new Error(`非法的用例稳定性状态迁移 (${caseId})：${fromGrade} -> ${nextGrade}`);
  }
  const history = Array.isArray(prev?.history) ? [...prev.history] : [];
  history.push({
    from: fromGrade,
    to: nextGrade,
    at: stamp,
    total: entry.total ?? 0,
    passed: entry.passed ?? 0,
    failed: entry.failed ?? 0,
    blocked: entry.blocked ?? 0,
    stability_ratio: entry.stability_ratio ?? formatStabilityRatio(entry.passed ?? 0, entry.total ?? 0),
  });
  const saved = {
    case_id: caseId,
    project_id: projectId,
    ...entry,
    previous_grade: fromGrade,
    updated_at: stamp,
    history,
  };
  ledger[caseId] = saved;
  return saved;
}

export function recordCaseStability(projectId, caseId, entry, { root = workspace() } = {}) {
  return withProjectLock(projectId, () => {
    const ledger = readStabilityLedger(projectId, root);
    const saved = applyStabilityLedgerEntry(ledger, projectId, caseId, entry);
    executionInputs.writeJson(stabilityFile(projectId, root), ledger);
    return structuredClone(saved);
  }, root);
}

export function registerDraftCase(projectId, caseId, { admissionType = null, root = workspace() } = {}) {
  return recordCaseStability(projectId, caseId, {
    grade: STABILITY_GRADES.DRAFT,
    admission_type: admissionType ?? ADMISSION_TYPES.READONLY,
    total: 0,
    passed: 0,
    failed: 0,
    blocked: 0,
    pass_rate: 0,
    stability_ratio: '0/0 = 0%',
    intermittent_failure: false,
    first_failure_index: null,
  }, { root });
}

function classifySingleOutcome(item) {
  if (!item) return 'blocked';
  const status = String(item.status ?? '').trim().toLowerCase();
  const biz = String(item.business_status ?? item.detail?.business_status ?? '').trim().toLowerCase();
  if (status === 'fail' || status === 'failed' || biz === 'fail') return 'fail';
  if (status === 'pass' && (biz === '' || biz === 'pass')) return 'pass';
  return 'blocked';
}

function abnormalEvaluatedGrade({ total, passed, failed, blocked, recordingFailed }) {
  const effectiveFailed = failed + (recordingFailed ? 1 : 0);
  if (passed > 0 && effectiveFailed > 0) return STABILITY_GRADES.FLAKY;
  if (passed === 0 && effectiveFailed > 0) return STABILITY_GRADES.BROKEN;
  if (blocked > 0 && total > 0) return STABILITY_GRADES.BLOCKED;
  return null;
}

function decideEvaluatedGrade(state) {
  if (!state.validDesign) return state.total > 0 ? STABILITY_GRADES.BROKEN : STABILITY_GRADES.DRAFT;
  const abnormal = abnormalEvaluatedGrade(state);
  if (abnormal) return abnormal;
  if (state.passed === state.total && state.total >= state.requiredRuns) {
    return state.total >= 20 ? STABILITY_GRADES.STABLE : state.targetGrade;
  }
  return state.previousGrade || STABILITY_GRADES.RECORDED;
}

export function evaluateStabilityRuns(caseObj, outcomes = [], {
  requiredRuns = 1,
  targetGrade = STABILITY_GRADES.VERIFIED,
  previousGrade = STABILITY_GRADES.RECORDED,
  checkRecordingFailure = false,
} = {}) {
  const validDesign = hasBusinessActions(caseObj) && hasValidAssertions(caseObj);
  let passed = 0;
  let failed = 0;
  let blocked = 0;
  let firstFailureIndex = null;

  for (let i = 0; i < outcomes.length; i += 1) {
    const kind = classifySingleOutcome(outcomes[i]);
    if (kind === 'pass') {
      passed += 1;
    } else if (kind === 'fail') {
      failed += 1;
      if (firstFailureIndex === null) firstFailureIndex = i + 1;
    } else {
      blocked += 1;
    }
  }

  // If cold-start replay passed 100% (with all final assertions verified), do NOT
  // poison the verdict as Flaky solely because an earlier exploratory check failed during recording.
  const coldReplayAllPassed = outcomes.length >= requiredRuns && passed === outcomes.length && failed === 0 && blocked === 0;
  const recordingFailed = checkRecordingFailure && caseObj?.extensions?.recording_result?.status === 'Fail' && !coldReplayAllPassed;
  if (recordingFailed && firstFailureIndex === null) firstFailureIndex = 0;

  const total = outcomes.length;
  const grade = decideEvaluatedGrade({
    validDesign, total, passed, failed, blocked, recordingFailed, requiredRuns, targetGrade, previousGrade,
  });
  const passRate = total > 0 ? Number((passed / total).toFixed(4)) : 0;

  return {
    case_id: caseObj?.id ?? '',
    previous_grade: previousGrade,
    grade,
    total,
    passed,
    failed,
    blocked,
    pass_rate: passRate,
    stability_ratio: formatStabilityRatio(passed, total),
    intermittent_failure: grade === STABILITY_GRADES.FLAKY,
    first_failure_index: firstFailureIndex,
  };
}

function candidateFile(candidateId, rootDir = workspace()) {
  if (typeof candidateId !== 'string' || !/^candidate-[a-f0-9]{32}$/.test(candidateId)) throw new Error('候选任务标识无效');
  return join(rootFolder(rootDir), candidateId, 'candidate.json');
}

function listCandidateTasks(rootDir = workspace()) {
  const root = rootFolder(rootDir);
  if (!existsSync(root)) return [];
  const tasks = [];
  for (const dir of readdirSync(root)) {
    if (!dir.startsWith('candidate-')) continue;
    const file = join(root, dir, 'candidate.json');
    if (!isFile(file)) continue;
    try { tasks.push(JSON.parse(readFileSync(file, 'utf8'))); } catch { /* Skip unreadable candidate snapshots. */ }
  }
  return tasks;
}

export function identity(projectId, source) {
  return `candidate-${executionInputs.contentHash({ project_id: projectId, source }).slice(0, 32)}`;
}

export function read(candidateId, rootDir = workspace()) {
  const file = candidateFile(candidateId, rootDir);
  if (!isFile(file)) throw new Error('找不到候选任务；请使用 record stop 或工作流返回的 candidate_id');
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function nextCaseId(projectId, kind, rootDir = workspace()) {
  const prefix = kind === 'ui' ? 'TC-UI-' : 'TC-API-';
  let number = Number.parseInt(projects.nextCaseId(projectId, kind, rootDir).slice(prefix.length), 10);
  for (const data of listCandidateTasks(rootDir)) {
    if (data.project_id !== projectId) continue;
    for (const c of data.cases ?? []) {
      const suffix = c.id?.startsWith(prefix) ? c.id.slice(prefix.length) : '';
      if (/^\d+$/.test(suffix)) number = Math.max(number, Number.parseInt(suffix, 10) + 1);
    }
  }
  return `${prefix}${String(number).padStart(3, '0')}`;
}

export function unresolvedCredentials(rootDir = workspace()) {
  const names = new Set();
  for (const task of listCandidateTasks(rootDir)) {
    for (const c of task.cases ?? []) {
      for (const name of c.extensions?.execution?.unresolved_recorded_credentials ?? []) names.add(name);
    }
  }
  return names;
}

function initializeStagedCaseStability(projectId, cases, root) {
  if (!cases.length) return;
  const ledger = readStabilityLedger(projectId, root);
  const stamp = now();
  let dirty = false;
  for (const c of cases) {
    const valid = hasBusinessActions(c) && hasValidAssertions(c);
    const prev = ledger[c.id] ?? null;
    const targetGrade = valid ? STABILITY_GRADES.RECORDED : STABILITY_GRADES.DRAFT;
    if (!prev || canTransitionStability(prev.grade, targetGrade)) {
      applyStabilityLedgerEntry(ledger, projectId, c.id, {
        grade: targetGrade,
        admission_type: classifyAdmissionType(c),
        total: 0,
        passed: 0,
        failed: 0,
        blocked: 0,
        pass_rate: 0,
        stability_ratio: '0/0 = 0%',
        intermittent_failure: false,
        first_failure_index: null,
      }, stamp);
      dirty = true;
    }
  }
  if (dirty) executionInputs.writeJson(stabilityFile(projectId, root), ledger);
}

export function stage(projectId, cases, auth, source, { candidateId = null, candidate_id = null, root = workspace() } = {}) {
  const taskId = (candidateId ?? candidate_id) || identity(projectId, source);
  return withProjectLock(projectId, () => {
    const file = candidateFile(taskId, root);
    if (isFile(file)) {
      const existing = read(taskId, root);
      if (stableJson(existing.cases) !== stableJson(cases) || stableJson(existing.auth) !== stableJson(auth)) {
        throw new Error('候选任务已有不同内容；修改候选需要新的任务版本');
      }
      return existing;
    }
    const current = Object.fromEntries(projects.cases(projectId, { activeOnly: false, root }).map((c) => [c.id, c]));
    const stagedMap = Object.fromEntries(
      listPendingStaged(projectId, root).flatMap((t) => (t.cases || []).map((c) => [c.id, c])),
    );
    const catalog = { ...current, ...stagedMap, ...Object.fromEntries(cases.map((c) => [c.id, c])) };
    const expectedHashes = Object.fromEntries(
      executionInputs.buildPlan(cases.map((c) => c.id), catalog)
        .map(([cid]) => [cid, Object.hasOwn(current, cid) ? executionInputs.contentHash(current[cid]) : null]),
    );
    const task = {
      schema_version: 1, id: taskId, project_id: projectId, created_at: now(),
      cases: structuredClone(cases), auth: structuredClone(auth), original_auth: projects.auth(projectId, root),
      source: structuredClone(source), batches: [], expected_hashes: expectedHashes,
    };
    executionInputs.writeJson(file, task);
    initializeStagedCaseStability(projectId, cases, root);
    logInfo('task', 'candidate.stage', { project_id: projectId, meta: { candidate_id: taskId, cases: cases.length } });
    return task;
  }, root);
}

function attemptFailed(detail, root = workspace()) {
  for (const ref of detail.attempts ?? []) {
    const outcome = JSON.parse(readFileSync(resolveDataRef(ref.path, root), 'utf8')).outcome;
    if (outcome.business_status === 'Fail' || outcome.performance_status === 'Fail') return true;
  }
  return false;
}

function fallbackCaseOutcome(row, detail, evidenceValid) {
  if (!evidenceValid) return 'unverified';
  if (row.status === 'Pass' && detail.business_status === 'Pass') return 'pass';
  if (row.status === 'Fail' || detail.business_status === 'Fail') return 'fail';
  return String(row.status || 'unverified').toLowerCase();
}

function validateCaseDesignMetadata(c) {
  if (!hasBusinessActions(c)) return '用例缺少可执行业务步骤，不能发布';
  if (!hasValidAssertions(c)) return '用例缺少有效业务断言，不能发布';
  if (c.kind === 'ui' && c.extensions?.verification === 'unverified') return '录制缺少业务断言，不能发布';
  if (c.extensions?.design_binding?.verified === false) return '候选设计绑定未通过验证，不能发布';
  if (c.extensions?.oracle?.source === 'observation' || c.extensions?.functional_design?.state === 'unmapped') {
    return '候选缺少已关联的独立业务预期';
  }
  return '';
}

function rowQualification(c, run, row, {
  coldApi, taskStateMod = null, manifest: cachedManifest = null, sourceChecks = null, root = workspace(),
}) {
  const detail = typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail ?? {});
  if (row.status === 'Fail' || detail.business_status === 'Fail' || detail.performance_status === 'Fail') {
    return [false, row.reason || '失败用例禁止发布到用例库', '', 'fail'];
  }
  const designErr = validateCaseDesignMetadata(c);
  if (designErr) return [false, designErr, '', 'fail'];
  const evidenceValid = executionInputs.resultEvidence(run, row, c, { sourceChecks, root });
  if (!evidenceValid) return [false, '实际执行证据缺失或与候选版本不一致', '', 'blocked'];
  const outcome = taskStateMod?.caseOutcome
    ? taskStateMod.caseOutcome(row, detail, { evidenceValid })
    : fallbackCaseOutcome(row, detail, evidenceValid);
  if (outcome !== 'pass') return [false, row.reason || '用例没有通过', '', outcome === 'fail' ? 'fail' : 'blocked'];
  if (attemptFailed(detail, root)) return [false, '本批已有业务或性能失败，后续重试不能覆盖原失败', '', 'fail'];
  const manifest = cachedManifest ?? executionInputs.load(run, { sourceChecks, root });
  if (coldApi && c.kind === 'api' && !manifest.api_only) {
    return [false, '尚无独立 HTTP 冷启动证据；请对这些接口候选执行 --api-only', '', 'blocked'];
  }
  return [true, '', manifest.scope_hashes[c.id], 'pass'];
}

function loadRunInspectionContext(run, { sourceChecks = null, runInspectionCache = null, root = workspace() } = {}) {
  if (runInspectionCache?.has(run.id)) {
    const cached = runInspectionCache.get(run.id);
    if (cached.error) throw cached.error;
    return cached;
  }
  try {
    const manifest = executionInputs.load(run, { sourceChecks, root });
    const planOrder = executionInputs.buildPlan(manifest.selected, manifest.cases).map(([id]) => id);
    const executed = new Set(planOrder);
    const allRows = queryRows('SELECT * FROM results WHERE run_id = ? ORDER BY id', [run.id], root);
    const rowsByCaseId = new Map();
    for (const row of allRows) {
      let bucket = rowsByCaseId.get(row.case_id);
      if (!bucket) {
        bucket = [];
        rowsByCaseId.set(row.case_id, bucket);
      }
      bucket.push(row);
    }
    const ctx = { manifest, planOrder, executed, rowsByCaseId, error: null };
    runInspectionCache?.set(run.id, ctx);
    return ctx;
  } catch (error) {
    runInspectionCache?.set(run.id, { error });
    throw error;
  }
}

function inspectNonApiColdRows(rows, root) {
  for (const row of rows) {
    const detail = JSON.parse(row.detail);
    if (detail.business_status === 'Fail' || detail.performance_status === 'Fail' || attemptFailed(detail, root)) {
      return { outcomes: [{ status: 'Fail' }], firstError: row.reason || '本批已有失败结果，不能被后续冷启动通过覆盖' };
    }
  }
  return { skipped: true };
}

function evaluateQualifiedRows(c, run, rows, options) {
  const outcomes = [];
  const scopes = [];
  let firstError = '';
  for (const row of rows) {
    const [ok, reason, scope, kind] = rowQualification(c, run, row, options);
    outcomes.push({ status: ok ? 'Pass' : (kind === 'fail' ? 'Fail' : 'Blocked') });
    if (ok) scopes.push(scope);
    else if (!firstError) firstError = reason;
  }
  return { outcomes, scopes, firstError };
}

function inspectRunRowsForCase(c, run, { coldApi, taskStateMod, sourceChecks = null, runInspectionCache = null, root }) {
  const ctx = loadRunInspectionContext(run, { sourceChecks, runInspectionCache, root });
  const { manifest, executed, rowsByCaseId } = ctx;
  const rows = rowsByCaseId.get(c.id) ?? [];
  if (!executed.has(c.id) && !rows.length) return { skipped: true };
  if (!FINISHED.includes(run.status)) return { pendingReason: '等待本批全部执行完成' };
  if (run.status === 'Cancelled') return { pendingReason: '本批执行已取消，保留已执行结果但不发布候选' };
  if (!rows.length) {
    const detail = String(run.reason || '').trim();
    const reason = detail ? `本批冷启运行被阻塞（${detail}），未产出该用例的执行结果` : '本批缺少这条用例的实际执行结果';
    return { outcomes: [{ status: 'Blocked' }], firstError: reason };
  }
  if (coldApi && c.kind === 'api' && !manifest.api_only) {
    return inspectNonApiColdRows(rows, root);
  }
  return evaluateQualifiedRows(c, run, rows, { coldApi, taskStateMod, manifest, sourceChecks, root });
}

function qualificationFailureMessage(c, report, repetitions, recordingObservations, coldApi, firstError, scopeCount) {
  const coldReplayAllPassed = report.total >= repetitions && report.passed === report.total && report.failed === 0 && report.blocked === 0;
  if (recordingObservations && c.extensions?.recording_result?.status === 'Fail' && !coldReplayAllPassed) {
    return '本批录制已观察到业务失败，后续通过不能覆盖原失败';
  }
  if (report.grade === STABILITY_GRADES.FLAKY) {
    return `检测到间歇性失败（Flaky，稳定性 ${report.stability_ratio}）：${firstError || '禁止将间歇失败用例作为稳定用例入库'}`;
  }
  if (firstError) return firstError;
  if (report.passed < repetitions) {
    return !report.passed && coldApi && c.kind === 'api'
      ? '尚无独立 HTTP 冷启动通过证据；请对这些接口候选执行 --api-only'
      : `需要 ${repetitions} 次通过的实际执行证据，目前只有 ${report.passed} 次`;
  }
  return scopeCount !== 1 ? '本批执行输入范围变化，不能合并为同一次验证' : '';
}

function checkPreDesignErrors(c) {
  if (!hasBusinessActions(c)) return '用例缺少可执行业务步骤，不能发布';
  if (!hasValidAssertions(c)) return '用例缺少有效业务断言，不能发布';
  return '';
}

function collectOutcomesAcrossRuns(c, runs, options) {
  const collectedOutcomes = [];
  const scopes = new Set();
  let firstError = '';
  for (const run of runs) {
    const inspected = inspectRunRowsForCase(c, run, options);
    if (inspected.skipped) continue;
    if (inspected.pendingReason) return { pendingReason: inspected.pendingReason };
    if (inspected.outcomes) collectedOutcomes.push(...inspected.outcomes);
    for (const sc of inspected.scopes ?? []) scopes.add(sc);
    if (inspected.firstError && !firstError) firstError = inspected.firstError;
  }
  return { collectedOutcomes, scopes, firstError, pendingReason: '' };
}

function evaluateCaseQualification(c, runs, repetitions, recordingObservations, coldApi, {
  targetGrade = STABILITY_GRADES.VERIFIED, previousGrade = STABILITY_GRADES.RECORDED, taskStateMod = null,
  sourceChecks = null, runInspectionCache = null, root = workspace(),
}) {
  const preDesignErr = checkPreDesignErrors(c);
  if (preDesignErr) {
    return [preDesignErr, evaluateStabilityRuns(c, [], { requiredRuns: repetitions, targetGrade, previousGrade })];
  }
  const agg = collectOutcomesAcrossRuns(c, runs, { coldApi, taskStateMod, sourceChecks, runInspectionCache, root });
  if (agg.pendingReason) return [agg.pendingReason, null];

  const report = evaluateStabilityRuns(c, agg.collectedOutcomes, {
    requiredRuns: repetitions,
    targetGrade,
    previousGrade,
    checkRecordingFailure: recordingObservations,
  });
  const reason = qualificationFailureMessage(
    c, report, repetitions, recordingObservations, coldApi, agg.firstError, agg.scopes.size,
  );
  return [reason, report];
}

function findBlockedDependencies(casesMap, remaining, eligible) {
  const blocked = {};
  for (const id of remaining) {
    const deps = [...projects.dependsOn(casesMap[id]), ...(casesMap[id].extensions?.postconditions ?? [])];
    const bad = deps.find((d) => !eligible.has(d)) ?? null;
    if (bad) blocked[id] = bad;
  }
  return blocked;
}

function dependencyClosure(casesMap, chosen, eligible, rejected) {
  const remaining = new Set(chosen);
  while (true) {
    const blocked = findBlockedDependencies(casesMap, remaining, eligible);
    const removed = Object.keys(blocked);
    if (!removed.length) return remaining;
    for (const id of removed) {
      const dep = blocked[id];
      const relation = projects.dependsOn(casesMap[id]).includes(dep) ? '前置用例' : '后置验证';
      rejected[id] = `${relation} ${dep} 未满足本批通过条件：${rejected[dep] ?? '依赖未完整验证'}`;
      remaining.delete(id);
      eligible.delete(id);
    }
  }
}

function resolvePublishCaseOrder(orderedCandidates, candidates, current, runs, root, {
  sourceChecks = null, runInspectionCache = null,
} = {}) {
  const source = Object.fromEntries((orderedCandidates || candidates).map((c) => [c.id, c]));
  if (orderedCandidates) {
    return {
      source,
      sourceOrder: executionInputs.buildPlan(Object.keys(source), { ...current, ...source })
        .map(([id]) => id)
        .filter((id) => Object.hasOwn(source, id)),
    };
  }
  const sourceOrder = [];
  for (const run of runs) {
    const { planOrder } = loadRunInspectionContext(run, { sourceChecks, runInspectionCache, root });
    for (const id of planOrder) {
      if (Object.hasOwn(source, id) && !sourceOrder.includes(id)) sourceOrder.push(id);
    }
  }
  return { source, sourceOrder };
}

function persistStabilityReports(projectId, candidateIds, stabilityReports, chosen, reasons, root, stabilityLedger = null) {
  const ledger = stabilityLedger ?? readStabilityLedger(projectId, root);
  const stamp = now();
  let dirty = false;
  for (const cid of candidateIds) {
    const report = stabilityReports[cid];
    if (!report) continue;
    const isDepBlocked = !chosen.has(cid)
      && Object.hasOwn(reasons, cid)
      && [STABILITY_GRADES.VERIFIED, STABILITY_GRADES.STABLE].includes(report.grade);
    const finalReport = isDepBlocked ? { ...report, grade: STABILITY_GRADES.BLOCKED } : report;
    stabilityReports[cid] = finalReport;
    const prev = ledger[cid] ?? null;
    if (!prev || canTransitionStability(prev.grade, finalReport.grade)) {
      applyStabilityLedgerEntry(ledger, projectId, cid, finalReport, stamp);
      dirty = true;
    }
  }
  if (dirty) executionInputs.writeJson(stabilityFile(projectId, root), ledger);
}

function resolveCaseQualificationTargets(projectId, id, c, isCand, repetitions, policyByCase, root, stabilityLedger = null) {
  const casePolicy = policyByCase?.[id] ?? resolveAdmissionPolicy(c, { repetitions });
  const reqReps = isCand ? (casePolicy.required_repetitions ?? repetitions) : repetitions;
  const targetGrade = casePolicy.target_grade ?? (reqReps >= 5 ? STABILITY_GRADES.STABLE : STABILITY_GRADES.VERIFIED);
  const prevEntry = stabilityLedger ? stabilityLedger[id] : getCaseStability(projectId, id, { root });
  const prevGrade = prevEntry?.grade ?? STABILITY_GRADES.RECORDED;
  return { casePolicy, reqReps, targetGrade, prevGrade };
}

function qualifyRequiredCases({
  projectId, required, definitions, candidateIds, runs, repetitions,
  recordingObservations, coldApi, policyByCase, taskStateMod,
  stabilityLedger = null, sourceChecks = null, runInspectionCache = null, root,
}) {
  const reasons = {};
  const stabilityReports = {};
  for (const id of required) {
    const c = definitions[id];
    const isCand = candidateIds.has(id);
    const { casePolicy, reqReps, targetGrade, prevGrade } = resolveCaseQualificationTargets(
      projectId, id, c, isCand, repetitions, policyByCase, root, stabilityLedger,
    );
    try {
      let [reason, report] = evaluateCaseQualification(
        c, runs, reqReps, recordingObservations && isCand, coldApi,
        { targetGrade, previousGrade: prevGrade, taskStateMod, sourceChecks, runInspectionCache, root },
      );
      if (!isCand && reason === '实际执行证据缺失或与候选版本不一致' && c?.lifecycle === 'active' && runs.length) {
        const frozenDefs = runs
          .map((run) => loadRunInspectionContext(run, { sourceChecks, runInspectionCache, root })?.manifest?.cases?.[id])
          .filter(Boolean);
        if (
          frozenDefs.length === runs.length
          && frozenDefs.every((fd) => fd.id === c.id && fd.kind === c.kind && fd.revision === c.revision && executionInputs.contentHash(fd) === executionInputs.contentHash(frozenDefs[0]))
        ) {
          [reason, report] = evaluateCaseQualification(
            frozenDefs[0], runs, reqReps, false, coldApi,
            { targetGrade, previousGrade: prevGrade, taskStateMod, sourceChecks, runInspectionCache, root },
          );
        }
      }
      if (report && isCand) stabilityReports[c.id] = { ...report, admission_type: casePolicy.type };
      if (reason) reasons[c.id] = reason;
    } catch {
      reasons[c.id] = '本批冻结输入或执行证据不可用';
    }
  }
  return { reasons, stabilityReports };
}

function saveQualifiedCases({
  projectId, candidates, current, definitions, chosen, expectedHashes, orderedCandidates, runs, reasons,
  sourceChecks = null, runInspectionCache = null, root,
}) {
  const closure = new Set(executionInputs.buildPlan([...chosen].sort(), definitions).map(([id]) => id));
  const expected = Object.fromEntries([...closure].filter((id) => Object.hasOwn(expectedHashes, id)).map((id) => [id, expectedHashes[id]]));
  const ready = candidates.filter((c) => chosen.has(c.id));
  const unchanged = new Set(ready.filter((c) => Object.hasOwn(current, c.id) && stableJson(current[c.id]) === stableJson(c)).map((c) => c.id));
  const changed = ready.filter((c) => !unchanged.has(c.id));
  const { source, sourceOrder } = resolvePublishCaseOrder(
    orderedCandidates, candidates, current, runs, root, { sourceChecks, runInspectionCache },
  );
  const after = { ...current, ...Object.fromEntries(ready.map((c) => [c.id, c])) };
  const caseOrder = sourceOrder.filter((id) => Object.hasOwn(after, id) && stableJson(after[id]) === stableJson(source[id]));
  const reordered = stableJson(Object.keys(after).filter((id) => caseOrder.includes(id))) !== stableJson(caseOrder);
  const candIdSet = new Set(candidates.map((c) => c.id));
  for (const id of closure) {
    if (!candIdSet.has(id) && Object.hasOwn(current, id) && current[id]?.lifecycle === 'active') {
      expected[id] = executionInputs.contentHash(current[id]);
    }
  }
  for (const id of unchanged) expected[id] = executionInputs.contentHash(current[id]);
  try {
    if (changed.length || reordered) projects.saveCases(projectId, changed, { expectedHashes: expected, caseOrder, root });
    return { finalChosen: chosen, conflict: false };
  } catch (error) {
    for (const c of changed) reasons[c.id] = error.message;
    return { finalChosen: unchanged, conflict: error instanceof projects.CaseConflictError };
  }
}

export function publish(projectId, candidates, runIds, {
  repetitions = 1, expectedHashes, recordingObservations = true, coldApi = true,
  orderedCandidates = null, policyByCase = null, taskStateMod = null, root = workspace(),
} = {}) {
  return withProjectLock(projectId, () => executionInputs.stampScope(() => {
    const runs = [...new Set(runIds)].map((rid) => one('SELECT * FROM runs WHERE id = ?', [rid], root));
    if (runs.some((r) => !r)) {
      return {
        published_ids: [],
        unpublished: Object.fromEntries(candidates.map((c) => [c.id, '本批执行记录缺失'])),
        stability: {},
      };
    }
    const sourceChecks = new Map();
    const runInspectionCache = new Map();
    const stabilityLedger = readStabilityLedger(projectId, root);
    const current = Object.fromEntries(projects.cases(projectId, { activeOnly: false, root }).map((c) => [c.id, c]));
    const definitions = { ...current, ...Object.fromEntries(candidates.map((c) => [c.id, c])) };
    const candidateIds = new Set(candidates.map((c) => c.id));
    const required = new Set(executionInputs.buildPlan([...candidateIds].sort(), definitions).map(([id]) => id));
    const { reasons, stabilityReports } = qualifyRequiredCases({
      projectId, required, definitions, candidateIds, runs, repetitions,
      recordingObservations, coldApi, policyByCase, taskStateMod,
      stabilityLedger, sourceChecks, runInspectionCache, root,
    });
    const eligible = new Set([...required].filter((id) => !Object.hasOwn(reasons, id)));
    const initialChosen = dependencyClosure(definitions, new Set([...candidateIds].filter((id) => !Object.hasOwn(reasons, id))), eligible, reasons);
    const { finalChosen, conflict } = saveQualifiedCases({
      projectId, candidates, current, definitions, chosen: initialChosen, expectedHashes, orderedCandidates, runs, reasons,
      sourceChecks, runInspectionCache, root,
    });
    if (runs.every((r) => FINISHED.includes(r.status))) {
      persistStabilityReports(projectId, candidateIds, stabilityReports, finalChosen, reasons, root, stabilityLedger);
    }
    const unpublished = Object.fromEntries(Object.entries(reasons).filter(([id]) => candidateIds.has(id)));
    return { published_ids: [...finalChosen].sort(), unpublished, conflict, stability: stabilityReports };
  }), root);
}

function publishAuthInternal(task, published, root = workspace()) {
  const current = projects.auth(task.project_id, root);
  if (stableJson(current) !== stableJson(task.original_auth) && stableJson(current) !== stableJson(task.published_auth ?? null)) return;
  const configured = structuredClone(current);
  for (const key of ['ui_case', 'api_case', 'api_check_case']) {
    if (published.has(task.auth[key])) configured[key] = task.auth[key];
  }
  if (stableJson(configured) !== stableJson(current)) projects.setAuth(task.project_id, configured, root);
  task.published_auth = configured;
}

export function publishAuth(candidateId, publishedIds, root = workspace()) {
  const task = read(candidateId, root);
  withProjectLock(task.project_id, () => {
    const fresh = read(candidateId, root);
    publishAuthInternal(fresh, new Set(publishedIds), root);
    executionInputs.writeJson(candidateFile(candidateId, root), fresh);
  }, root);
}

export function noteCompletionFailure(runId) {
  const attempts = (completionBackoff.get(runId)?.[0] ?? 0) + 1;
  const delay = Math.min(60.0, 2 ** Math.min(attempts - 1, 6));
  completionBackoff.set(runId, [attempts, performance.now() / 1000 + delay]);
  return delay;
}

export function clearCompletionFailure(runId) {
  completionBackoff.delete(runId);
}

const KB_PREFIX_NAV_ACTIONS = new Set(['click', 'frame_enter', 'frame_exit', 'hover', 'wait_visible', 'wait_hidden']);

function extractOverlaySelectorFromText(text) {
  const raw = String(text || '');
  const m = /[（(]([^）)]+)[）)]/.exec(raw);
  return m?.[1] ? m[1].trim() : '';
}

function extractLeadingNavPrefixForKb(caseObj) {
  const actions = Array.isArray(caseObj?.extensions?.automation?.actions) ? caseObj.extensions.automation.actions : [];
  const prefix = [];
  for (const step of actions) {
    if (!isRecord(step) || Object.hasOwn(step, 'assertion') || !KB_PREFIX_NAV_ACTIONS.has(step.action)) break;
    prefix.push(step);
  }
  return prefix;
}

function extractPostLoginModalFromCase(caseObj) {
  const actions = Array.isArray(caseObj?.extensions?.automation?.actions) ? caseObj.extensions.automation.actions : [];
  let submitIdx = -1;
  for (let i = 0; i < actions.length; i += 1) {
    if (['fill', 'type', 'captcha'].includes(actions[i]?.action)) submitIdx = i;
  }
  if (submitIdx < 0) return null;
  const tail = actions.slice(submitIdx + 2).find((s) => s?.action === 'click' && ir.locators(s).length > 0);
  if (!tail) return null;
  const loc = ir.locators(tail)[0];
  return {
    dismiss_text: loc?.by === 'text' || loc?.by === 'role' ? String(loc.name || loc.value || '') : '',
    dismiss_selector: loc?.by === 'css' ? String(loc.value || '') : '',
  };
}

export function distillCandidateOutcomeToKb(task, batch, res, { root = workspace(), kbMod = knowledgeSync } = {}) {
  if (!task?.project_id || !kbMod) return;
  const projectId = task.project_id;
  const publishedSet = new Set(Array.isArray(res?.published_ids) ? res.published_ids : []);
  const unpublished = isRecord(res?.unpublished) ? res.unpublished : {};
  const batchIds = new Set(Array.isArray(batch?.case_ids) ? batch.case_ids : []);
  const batchCases = (task.cases ?? []).filter((c) => !batchIds.size || batchIds.has(c.id));

  for (const c of batchCases) {
    if (publishedSet.has(c.id)) {
      const isUiLogin = task.auth?.ui_case === c.id || Boolean(c.extensions?.as_login);
      if (isUiLogin && typeof kbMod.distillLoginFlow === 'function') {
        try {
          const auto = c.extensions?.automation ?? {};
          kbMod.distillLoginFlow(projectId, {
            entryUrl: String(auto.start_url || ''),
            finalLoginUrl: String(auto.start_url || ''),
            landedUrl: String(c.extensions?.login_landing_path || auto.landed_url || ''),
            postLoginModal: extractPostLoginModalFromCase(c),
            authCaseId: c.id,
          });
        } catch {
          // Best-effort KB distillation must never break publication.
        }
      } else if (c.kind === 'ui' && typeof kbMod.distillNavPrefix === 'function') {
        try {
          const prefixActions = extractLeadingNavPrefixForKb(c);
          if (prefixActions.length > 0) {
            const frameStep = prefixActions.find((s) => s.action === 'frame_enter');
            const frameSelector = String(frameStep?.locators?.[0]?.value || c.extensions?.nav_prefix?.frame_selector || '');
            const route = String(c.extensions?.nav_prefix?.route || frameStep?.frame_url || c.extensions?.automation?.start_url || '');
            kbMod.distillNavPrefix(projectId, {
              route,
              module: String(c.module || ''),
              prefixActions,
              frameSelector,
              entryUrl: String(c.extensions?.automation?.start_url || ''),
            });
          }
        } catch {
          // Best-effort KB distillation.
        }
      }
    } else if (Object.hasOwn(unpublished, c.id) && typeof kbMod.distillFailureQuirk === 'function') {
      try {
        const lastRunId = Array.isArray(batch?.run_ids) && batch.run_ids.length ? batch.run_ids.at(-1) : null;
        const row = lastRunId
          ? one('SELECT reason, detail FROM results WHERE run_id = ? AND case_id = ? ORDER BY id DESC LIMIT 1', [lastRunId, c.id], root)
          : null;
        let detail = null;
        try { detail = row?.detail ? (typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail) : null; } catch { detail = null; }
        const failedStep = Array.isArray(detail?.steps) ? detail.steps.find((s) => s?.status === 'failed') : null;
        const note = String(unpublished[c.id] || row?.reason || '').trim();
        const frameAction = (c.extensions?.automation?.actions ?? []).find((s) => s?.action === 'frame_enter');
        kbMod.distillFailureQuirk(projectId, {
          route: String(c.extensions?.automation?.start_url || ''),
          frame: String(frameAction?.frame_url || frameAction?.locators?.[0]?.value || ''),
          errorCode: String(detail?.category || 'candidate_rejected'),
          failedTarget: String(failedStep?.text || ''),
          workingTarget: '',
          note,
          overlaySelector: extractOverlaySelectorFromText(note || detail?.reason || ''),
          dismissText: '',
        });
      } catch {
        // Best-effort KB distillation.
      }
    }
  }
}

export async function completeRun(run, { root = workspace(), taskStateMod = null } = {}) {
  const linkFile = join(rootFolder(root), 'run-links', `${run.id}.json`);
  if (!isFile(linkFile)) return null;
  const started = performance.now();
  const link = JSON.parse(readFileSync(linkFile, 'utf8'));
  const initialTask = read(link.candidate_id, root);
  const tsMod = taskStateMod ?? await import('./task-state.mjs').catch(() => null);
  return withProjectLock(initialTask.project_id, () => {
    const task = read(initialTask.id, root);
    const batch = task.batches.find((item) => item.id === link.batch_id);
    if (batch.publication?.complete) {
      clearCompletionFailure(run.id);
      return { candidate_id: task.id, batch_id: batch.id, ...batch.publication };
    }
    const batchIds = new Set(batch.case_ids);
    const res = publish(task.project_id, task.cases.filter((c) => batchIds.has(c.id)), batch.run_ids, {
      repetitions: batch.repetitions, expectedHashes: task.expected_hashes, recordingObservations: batch.recording_observations,
      orderedCandidates: task.cases, policyByCase: batch.policy_by_case ?? null, taskStateMod: tsMod, root,
    });
    Object.assign(res.unpublished, batch.preparation_errors);
    const complete = batch.run_ids.every((id) => FINISHED.includes(one('SELECT status FROM runs WHERE id = ?', [id], root)?.status));
    Object.assign(res, { status: complete ? 'complete' : 'pending', complete });
    batch.publication = res;
    publishAuthInternal(task, new Set(res.published_ids), root);
    executionInputs.writeJson(candidateFile(task.id, root), task);
    if (complete) {
      distillCandidateOutcomeToKb(task, batch, res, { root });
    }
    clearCompletionFailure(run.id);
    logInfo('task', 'candidate.publish', {
      project_id: task.project_id, run_id: run.id, ms: elapsedMs(started), status: res.status,
      meta: { candidate_id: task.id, published: res.published_ids.length, rejected: Object.keys(res.unpublished).length },
    });
    return { candidate_id: task.id, batch_id: batch.id, ...res };
  }, root);
}

export function receipt(runId, rootDir = workspace()) {
  const linkFile = join(rootFolder(rootDir), 'run-links', `${runId}.json`);
  if (!isFile(linkFile)) return null;
  const link = JSON.parse(readFileSync(linkFile, 'utf8'));
  const task = read(link.candidate_id, rootDir);
  const batch = task.batches.find((item) => item.id === link.batch_id);
  return { candidate_id: task.id, batch_id: batch.id, ...batch.publication };
}

function appendReadyBatchRuns(batch, nowSec, pending, rootDir) {
  if (batch.publication?.complete || !batch.run_ids?.length) return;
  const runs = batch.run_ids.map((id) => one('SELECT * FROM runs WHERE id = ?', [id], rootDir));
  if (!runs.every((r) => r && FINISHED.includes(r.status))) return;
  for (const r of runs) {
    if (nowSec >= (completionBackoff.get(r.id)?.[1] ?? 0)) pending.push(r);
  }
}

export function pendingCompletions(rootDir = workspace()) {
  const pending = [];
  const nowSec = performance.now() / 1000;
  for (const task of listCandidateTasks(rootDir)) {
    if (task.superseded_by) continue;
    for (const batch of task.batches ?? []) {
      appendReadyBatchRuns(batch, nowSec, pending, rootDir);
    }
  }
  return pending;
}

export function designBindings(run, planCase = null, { runner = null, sourceChecks = null, root = workspace() } = {}) {
  const manifest = executionInputs.load(run, { sourceChecks, root });
  const bindings = [];
  const resolvePlanFolder = (val) => (runner?.planFolder ? runner.planFolder(val) : resolveDataRef(val, root));
  for (const [id, prerequisite] of executionInputs.buildPlan(manifest.selected, manifest.cases)) {
    const c = manifest.cases[id];
    const source = isRecord(c.extensions?.test_case_document?.source) ? c.extensions.test_case_document.source : {};
    const designId = source.kind === 'case_plan' ? source.case_id : (c.kind === 'ui' && !prerequisite ? planCase : null);
    if (designId) {
      const folder = resolvePlanFolder(source.file || run.plan_path);
      bindings.push([designId, c, String(folder).toLowerCase().endsWith('.xlsx') ? join(folder, '..') : folder]);
    }
  }
  return bindings;
}

export async function bindRun(run, {
  candidateId = null, planCase = null, sync = true, runner = null, planMod = null, sourceChecks = null, root = workspace(),
} = {}) {
  const plan = planMod ?? await import('./plan.mjs');
  const receipts = [];
  const folders = new Set();
  const bindings = designBindings(run, planCase, { runner, sourceChecks, root });
  if (typeof plan.bindExecutionBatch === 'function' && bindings.length > 0) {
    const groups = new Map();
    for (const [designId, c, folder] of bindings) {
      if (!groups.has(folder)) groups.set(folder, []);
      groups.get(folder).push({ planCase: designId, candidateCase: c, runId: run.id });
      folders.add(folder);
    }
    for (const [folder, group] of groups) {
      const bound = plan.bindExecutionBatch(group, run.project_id, { folder, candidateId, sync: false });
      for (const item of Array.isArray(bound) ? bound : [bound]) receipts.push(item);
    }
  } else {
    for (const [designId, c, folder] of bindings) {
      receipts.push(plan.bindExecution(designId, run.project_id, c, run.id, { folder, candidateId, sync: false }));
      folders.add(folder);
    }
  }
  if (sync) for (const folder of folders) plan.sync({ quiet: true, folder, runId: run.id });
  return receipts;
}

function computeBatchPolicies(selectedTargets, repetitions, policyOptions) {
  const policyByCase = {};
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

function subsetCandidateCasesForTarget(targetId, task) {
  const allCandidates = Array.isArray(task.cases) ? task.cases : [];
  const byId = new Map(allCandidates.map((c) => [c.id, c]));
  const authIds = ['ui_case', 'api_case', 'api_check_case']
    .map((k) => task.auth?.[k])
    .filter((id) => Boolean(id) && byId.has(id));
  const keep = new Set();
  const stack = [targetId, ...authIds];
  while (stack.length) {
    const cid = stack.pop();
    if (!cid || keep.has(cid) || !byId.has(cid)) continue;
    keep.add(cid);
    const item = byId.get(cid);
    for (const dep of projects.dependsOn(item)) stack.push(dep);
    for (const post of item?.extensions?.postconditions ?? []) stack.push(post);
  }
  return allCandidates.filter((c) => keep.has(c.id));
}

function collectQueuePrepareJobs(task, selected, requestedIds, engine, inputs, root) {
  return executionInputs.stampScope(() => {
    const prepareJobs = [];
    const preparationErrors = {};
    const allCases = Array.isArray(task.cases) ? task.cases : [];
    const hasDuplicateCandidateIds = new Set(allCases.map((c) => c?.id)).size !== allCases.length;

    for (const kind of ['ui', 'api']) {
      const targets = selected.filter((c) => c.kind === kind && requestedIds.has(c.id)).map((c) => c.id);
      if (!targets.length) continue;
      const apiOnly = kind === 'api';

      try {
        executionInputs.capture(task.project_id, targets, engine, {
          candidateCases: task.cases, candidateAuth: task.auth, apiOnly, inputs, persist: false, root,
        });
        prepareJobs.push({ kind, ready: targets });
        continue;
      } catch (batchError) {
        if (targets.length === 1 || hasDuplicateCandidateIds) {
          for (const id of targets) preparationErrors[id] = batchError.message;
          continue;
        }
      }

      const ready = [];
      for (const id of targets) {
        try {
          executionInputs.capture(task.project_id, [id], engine, {
            candidateCases: subsetCandidateCasesForTarget(id, task),
            candidateAuth: task.auth,
            apiOnly,
            inputs,
            persist: false,
            root,
          });
          ready.push(id);
        } catch (error) {
          preparationErrors[id] = error.message;
        }
      }
      if (ready.length) {
        try {
          executionInputs.capture(task.project_id, ready, engine, {
            candidateCases: task.cases, candidateAuth: task.auth, apiOnly, inputs, persist: false, root,
          });
          prepareJobs.push({ kind, ready });
        } catch (globalError) {
          for (const id of ready) preparationErrors[id] = globalError.message;
        }
      }
    }
    return { prepareJobs, preparationErrors };
  });
}

function selectQueueCandidates(task, caseIds, apiOnly, root) {
  const caseIdSet = caseIds ? new Set(caseIds) : null;
  let selected = task.cases.filter((c) => (!caseIdSet || caseIdSet.has(c.id)) && (!apiOnly || c.kind === 'api'));
  if (!selected.length) throw new Error('没有符合条件的候选用例');
  if (caseIdSet) {
    const selectedSet = new Set(selected.map((c) => c.id));
    for (const cid of caseIdSet) if (!selectedSet.has(cid)) throw new Error('选择包含不在当前候选任务中的用例');
  }
  const requestedTargets = [...selected];
  const requestedIds = new Set(selected.map((c) => c.id));
  const catalog = Object.fromEntries([...projects.cases(task.project_id, { root }), ...task.cases].map((c) => [c.id, c]));
  const required = new Set(executionInputs.buildPlan(selected.map((c) => c.id), catalog).map(([id]) => id));
  selected = task.cases.filter((c) => required.has(c.id) && (!apiOnly || c.kind === 'api'));
  return { selected, requestedTargets, requestedIds };
}

export function shouldForceLoginForCandidateJob(taskSnapshot, job, { root = workspace() } = {}) {
  const authKey = job?.kind === 'api' ? 'api_case' : 'ui_case';
  const activeAuth = projects.auth(taskSnapshot.project_id, root);
  const loginCaseId = taskSnapshot.auth?.[authKey] || activeAuth?.[authKey] || null;
  if (!loginCaseId) return false;
  // Always force fresh login when the login case itself is being verified in this candidate/batch.
  const isLoginBeingVerified = (taskSnapshot.cases ?? []).some((c) => c.id === loginCaseId)
    || (job?.ready ?? []).includes(loginCaseId);
  if (isLoginBeingVerified) return true;
  // Reuse validated saved session (via _probeSavedUiLogin, with automatic fallback if probe fails)
  // whenever auth.ui_case / auth.api_case is already active.
  const activeLoginCase = projects.findCase(taskSnapshot.project_id, loginCaseId, root);
  return !(activeLoginCase && activeLoginCase.lifecycle === 'active');
}

async function prepareCandidateRuns({
  prepareJobs, effectiveRepetitions, taskSnapshot, engine, inputs, headed, sessionId, planPath, trigger, batch, runnerMod, root,
}) {
  const prepared = [];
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
    } catch (error) {
      for (const id of job.ready) batch.preparation_errors[id] = error.message;
    }
  }
  return prepared;
}

async function syncQueuedPlanFolders(prepared, syncFolders, candidateId, planCase, runnerMod, planMod, root, sourceChecks = null, { skipSync = false } = {}) {
  if (!prepared.length || !syncFolders.size) return;
  const plan = planMod ?? await import('./plan.mjs');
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

export async function flushDeferredPlanSync(syncEntries = [], { planMod = null } = {}) {
  if (!Array.isArray(syncEntries) || !syncEntries.length) return [];
  const plan = planMod ?? await import('./plan.mjs');
  const dedup = new Map();
  for (const item of syncEntries) {
    if (Array.isArray(item) && item[0]) dedup.set(String(item[0]), item[1] || null);
    else if (isRecord(item) && item.folder) dedup.set(String(item.folder), item.runId || item.run_id || null);
  }
  const synced = [];
  for (const [folder, lastRunId] of dedup.entries()) {
    plan.sync({ quiet: true, folder, ...(lastRunId ? { runId: lastRunId } : {}) });
    synced.push(folder);
  }
  return synced;
}

export async function queue(candidateId, {
  caseIds = null, engine = 'playwright', inputs = null, apiOnly = false, repetitions = null,
  admissionType = null, isolatedResettable = false, isolated_resettable = false, resetHook = null,
  planCase = null, start = true, headed = null, sessionId = null, planPath = null,
  deferPlanSync = false, defer_plan_sync = false,
  trigger = 'candidate', runner = null, jobs = null, planMod = null, root = workspace(),
} = {}) {
  const runnerMod = runner ?? await import('./runner.mjs');
  const initialTask = read(candidateId, root);
  const syncFolders = new Map();
  const skipPlanSync = Boolean(deferPlanSync || defer_plan_sync);
  let prepareJobs = [];
  let batch;
  let taskSnapshot;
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
      id: `validation-${randomUUID().replaceAll('-', '')}`,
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

  const queueSourceChecks = new Map();
  withProjectLock(initialTask.project_id, () => {
    const task = read(candidateId, root);
    batch.run_ids = prepared.map((run) => run.id);
    batch.publication = {
      status: prepared.length ? 'pending' : 'complete', complete: !prepared.length,
      published_ids: [], unpublished: { ...batch.preparation_errors },
    };
    task.batches.push(batch);
    executionInputs.writeJson(candidateFile(candidateId, root), task);
    for (const run of prepared) {
      executionInputs.writeJson(join(rootFolder(root), 'run-links', `${run.id}.json`), { candidate_id: candidateId, batch_id: batch.id });
      for (const [, , folder] of designBindings(run, planCase, { runner: runnerMod, sourceChecks: queueSourceChecks, root })) {
        syncFolders.set(folder, run.id);
      }
    }
  }, root);

  for (const run of prepared) await withWorkspace(root, () => runnerMod.enqueue(run));
  await syncQueuedPlanFolders(prepared, syncFolders, candidateId, planCase, runnerMod, planMod, root, queueSourceChecks, { skipSync: skipPlanSync });

  let workerStatus = 'running';
  if (start && prepared.length) {
    const jobsMod = jobs ?? await import('./server/jobs.mjs');
    workerStatus = jobsMod.ensureWorker?.()?.status ?? 'running';
    jobsMod.wakeWorkers?.();
  }
  return {
    candidate_id: candidateId, batch_id: batch.id, repetitions: effectiveRepetitions,
    run_id: prepared.length ? batch.run_ids[0] : null, run_ids: batch.run_ids,
    ...(skipPlanSync && syncFolders.size ? { deferred_plan_sync_folders: [...syncFolders.entries()] } : {}),
    worker_status: workerStatus, ...batch.publication, publication: batch.publication,
    note: '候选已保留；只有实际业务验证通过且依赖完整的用例才会进入可复用库',
  };
}

export async function admitCandidate(candidateId, {
  caseIds = null, engine = 'playwright', inputs = null, apiOnly = false, repetitions = null,
  admissionType = null, isolatedResettable = false, isolated_resettable = false, resetHook = null,
  headed = false, runner = null, root = workspace(),
} = {}) {
  const runnerMod = runner ?? await import('./runner.mjs');
  const queued = await queue(candidateId, {
    caseIds, engine, inputs, apiOnly, repetitions, admissionType,
    isolatedResettable, isolated_resettable, resetHook,
    headed, start: false, runner: runnerMod, root,
  });
  const completedRuns = [];
  for (let i = 0; i < queued.run_ids.length; i += 1) {
    if (typeof resetHook === 'function') {
      await resetHook({
        repetitionIndex: i + 1,
        totalRepetitions: queued.run_ids.length,
        projectId: read(candidateId, root).project_id,
        candidateId,
        runId: queued.run_ids[i],
      });
    }
    const finished = await withWorkspace(root, () => runnerMod.execute(queued.run_ids[i]));
    completedRuns.push(finished);
  }
  const finalReceipt = queued.run_ids.length
    ? (receipt(queued.run_ids[queued.run_ids.length - 1], root) ?? queued.publication)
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

function collectObservedCaseOutcomes(runIds, caseId, root) {
  return runIds.map((rid) => {
    const row = one('SELECT status, detail FROM results WHERE run_id = ? AND case_id = ? ORDER BY id DESC LIMIT 1', [rid, caseId], root);
    if (!row) return { status: 'Blocked' };
    const detail = typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail ?? {});
    return { status: row.status, business_status: detail.business_status };
  });
}

export async function observeCaseStability(projectId, caseIds = null, {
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
} = {}) {
  if (!Number.isInteger(repetitions) || repetitions < 1) {
    throw new Error('稳定性观察运行次数必须为正整数');
  }
  const runnerMod = runner ?? await import('./runner.mjs');
  const activeCases = projects.cases(projectId, { root });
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
  const runIds = [];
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
    await withWorkspace(root, () => runnerMod.enqueue(prepared));
    await withWorkspace(root, () => runnerMod.execute(prepared.id));
    runIds.push(prepared.id);
  }

  const reports = {};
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

function resolveCandidateStatus(isRunning, isBlocked, isFailed) {
  if (isRunning) return 'pending';
  if (isBlocked) return 'blocked';
  return isFailed ? 'failed' : 'pending';
}

function lastBatchAndRunId(task) {
  const batch = Array.isArray(task.batches) && task.batches.length ? task.batches.at(-1) : null;
  const runIds = Array.isArray(batch?.run_ids) ? batch.run_ids : [];
  return { batch, lastRunId: runIds.length ? runIds.at(-1) : null };
}

function queryLastRunAndResult(lastRunId, caseId, root) {
  if (!lastRunId) return { lastRun: null, lastResult: null };
  return {
    lastRun: one('SELECT status, reason, started_at FROM runs WHERE id = ?', [lastRunId], root),
    lastResult: one('SELECT status, reason, started_at FROM results WHERE run_id = ? AND case_id = ? ORDER BY id DESC LIMIT 1', [lastRunId, caseId], root),
  };
}

function candidateRunMeta(task, caseId, root) {
  const { batch, lastRunId } = lastBatchAndRunId(task);
  const pub = batch?.publication || null;
  const { lastRun, lastResult } = queryLastRunAndResult(lastRunId, caseId, root);
  const unpublishedReason = String(pub?.unpublished?.[caseId] || lastResult?.reason || lastRun?.reason || '').trim();
  const isRunning = pub?.complete === false || ['Queued', 'Running'].includes(lastRun?.status);
  const isBlocked = lastResult?.status === 'Blocked' || lastRun?.status === 'Blocked';
  const isFailed = lastResult?.status === 'Fail' || lastRun?.status === 'Fail' || Boolean(unpublishedReason);
  const stability = getCaseStability(task.project_id, caseId, { root });
  return {
    candidate_status: resolveCandidateStatus(isRunning, isBlocked, isFailed),
    stability_grade: pub?.stability?.[caseId]?.grade ?? stability?.grade ?? STABILITY_GRADES.RECORDED,
    unpublished_reason: unpublishedReason,
    last_run_id: lastRunId,
    last_run_at: lastResult?.started_at || lastRun?.started_at || null,
    last_status: lastResult?.status || lastRun?.status || null,
    published_in_batch: Boolean(pub?.published_ids?.includes(caseId)),
  };
}

function isLoginCandidate(task, caseObj) {
  const authKey = caseObj?.kind === 'api' ? 'api_case' : 'ui_case';
  return Boolean(task?.auth?.[authKey] && task.auth[authKey] === caseObj?.id);
}

function projectMetaLookup(root) {
  const activeIds = new Map();
  const names = new Map();
  const publishedLogin = new Map();
  return (projectId) => {
    if (!activeIds.has(projectId)) {
      const row = one('SELECT id, name FROM projects WHERE id = ?', [projectId], root);
      if (!row) {
        activeIds.set(projectId, null);
        names.set(projectId, projectId);
        publishedLogin.set(projectId, { ui: false, api: false });
      } else {
        const active = new Set(projects.cases(projectId, { root }).map((c) => c.id));
        const auth = projects.auth(projectId, root);
        activeIds.set(projectId, active);
        names.set(projectId, row.name || projectId);
        publishedLogin.set(projectId, {
          ui: Boolean(auth?.ui_case && active.has(auth.ui_case)),
          api: Boolean(auth?.api_case && active.has(auth.api_case)),
        });
      }
    }
    return { active: activeIds.get(projectId), name: names.get(projectId), pubLogin: publishedLogin.get(projectId) };
  };
}

function candidateRowState(meta) {
  if (meta.candidate_status === 'pending') return { lifecycle: 'active', outcome: 'not_run', current: true };
  return { lifecycle: 'settled', outcome: meta.candidate_status === 'blocked' ? 'blocked' : 'fail', current: true };
}

export function findStagedLogin(projectId, kind = 'ui', rootDir = workspace()) {
  const authKey = kind === 'api' ? 'api_case' : 'ui_case';
  const tasks = listCandidateTasks(rootDir)
    .filter((t) => !t.superseded_by && t.project_id === projectId && t.auth?.[authKey])
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  for (const task of tasks) {
    const loginId = task.auth[authKey];
    const found = (task.cases || []).find((c) => c.id === loginId && (c.kind || 'ui') === kind);
    if (found) return { task, candidate_id: task.id, case_id: found.id, case_obj: found };
  }
  return null;
}

export function listPendingStaged(projectId, rootDir = workspace()) {
  return listCandidateTasks(rootDir)
    .filter((t) => t.project_id === projectId && !t.superseded_by && (!Array.isArray(t.batches) || t.batches.length === 0))
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
}

export function projectCandidateCases(projectId, rootDir = workspace()) {
  return listCandidateTasks(rootDir)
    .filter((t) => t.project_id === projectId && !t.superseded_by)
    .flatMap((t) => (Array.isArray(t.cases) ? t.cases : []));
}

export function discard(candidateId, { root = workspace() } = {}) {
  const projectId = read(candidateId, root).project_id;
  withProjectLock(projectId, () => {
    const task = read(candidateId, root);
    if (!task.superseded_by) executionInputs.writeJson(candidateFile(candidateId, root), { ...task, superseded_by: 'discarded' });
  }, root);
}

export function linkSuperseded(oldCandidateId, newCandidateId, { root = workspace() } = {}) {
  if (!oldCandidateId || !newCandidateId || oldCandidateId === newCandidateId) return;
  try {
    const task = read(oldCandidateId, root);
    executionInputs.writeJson(candidateFile(oldCandidateId, root), { ...task, superseded_by: newCandidateId });
  } catch { /* Ignore if prior candidate file was cleaned up. */ }
}

function removeDiscardedFromProject(projectId, caseIds, root) {
  withProjectLock(projectId, () => {
    for (const task of listCandidateTasks(root)) {
      if (task.project_id !== projectId || task.superseded_by || !Array.isArray(task.cases)) continue;
      const rest = task.cases.filter((c) => !caseIds.has(c.id));
      if (rest.length === task.cases.length) continue;
      const next = rest.length ? { ...task, cases: rest } : { ...task, cases: rest, superseded_by: 'discarded' };
      executionInputs.writeJson(candidateFile(task.id, root), next);
    }
  }, root);
}

export function discardCases(items, { root = workspace() } = {}) {
  const deleted = [];
  const errors = [];
  const byProject = new Map();
  for (const { candidate_id: candidateId, case_id: caseId } of items) {
    try {
      const projectId = read(candidateId, root).project_id;
      if (!byProject.has(projectId)) byProject.set(projectId, new Set());
      byProject.get(projectId).add(caseId);
    } catch (error) {
      errors.push({ candidate_id: candidateId, case_id: caseId, message: error.message });
    }
  }
  for (const [projectId, caseIds] of byProject) {
    removeDiscardedFromProject(projectId, caseIds, root);
    for (const caseId of caseIds) deleted.push({ project_id: projectId, case_id: caseId });
  }
  return { deleted, errors };
}

export function restage(candidateId, { root = workspace() } = {}) {
  const task = read(candidateId, root);
  const active = new Set(projects.cases(task.project_id, { root }).map((c) => c.id));
  const rest = task.cases.filter((c) => !active.has(c.id));
  if (!rest.length || task.superseded_by) return null;
  const next = stage(task.project_id, rest, task.auth, { ...task.source, restaged_from: task.id }, { root });
  withProjectLock(task.project_id, () => {
    executionInputs.writeJson(candidateFile(candidateId, root), { ...read(candidateId, root), superseded_by: next.id });
  }, root);
  return next;
}

const MAX_VERIFY_BATCHES = 3;

export function resumable(projectId, { caseIds = null, root = workspace() } = {}) {
  const active = new Set(projects.cases(projectId, { root }).map((c) => c.id));
  const tasks = listCandidateTasks(root)
    .filter((t) => t.project_id === projectId && !t.superseded_by && Array.isArray(t.batches) && t.batches.length > 0)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  for (const task of tasks) {
    if (caseIds && !task.cases.some((c) => caseIds.has(c.id))) continue;
    const runIds = Array.isArray(task.batches.at(-1).run_ids) ? task.batches.at(-1).run_ids : [];
    const inFlight = runIds.some((id) => ['Queued', 'Running'].includes(one('SELECT status FROM runs WHERE id = ?', [id], root)?.status));
    if (inFlight) return { task, run_ids: runIds, retry_ids: [] };
    if (task.batches.length >= MAX_VERIFY_BATCHES) continue;
    const retryIds = task.cases
      .filter((c) => (!caseIds || caseIds.has(c.id)) && !active.has(c.id) && candidateRunMeta(task, c.id, root).candidate_status === 'blocked')
      .map((c) => c.id);
    if (retryIds.length) return { task, run_ids: [], retry_ids: retryIds };
  }
  return null;
}

function rewriteLoginDeps(caseObj, rewrites) {
  if (!rewrites.size) return caseObj;
  const next = structuredClone(caseObj);
  const mapList = (arr) => [...new Set(arr.map((id) => rewrites.get(id) ?? id))];
  if (Array.isArray(next.depends_on)) next.depends_on = mapList(next.depends_on);
  if (Array.isArray(next.extensions?.depends_on)) next.extensions.depends_on = mapList(next.extensions.depends_on);
  return next;
}

function expandRequiredStagedIds(allTasks, caseIds) {
  const required = new Set(caseIds);
  const owners = new Map(allTasks.flatMap((task) => task.cases.map((c) => [c.id, task])));
  for (const id of required) {
    for (const c of owners.get(id)?.cases ?? []) {
      for (const dep of projects.dependsOn(c)) required.add(dep);
    }
  }
  return required;
}

function absorbStagedCase(task, rawCase, casesMap, mergedAuth, loginByKind, rewrites) {
  const cKind = rawCase.kind || 'ui';
  if (isLoginCandidate(task, rawCase)) {
    const prevId = loginByKind[cKind];
    if (prevId && prevId !== rawCase.id) {
      casesMap.delete(prevId);
      rewrites.set(prevId, rawCase.id);
    }
    loginByKind[cKind] = rawCase.id;
    mergedAuth[cKind === 'api' ? 'api_case' : 'ui_case'] = rawCase.id;
  }
  casesMap.set(rawCase.id, rewriteLoginDeps(rawCase, rewrites));
}

function mergePendingCaseList(pending, projectId, root) {
  const casesMap = new Map();
  const mergedAuth = { ...projects.auth(projectId, root) };
  const loginByKind = {};
  const rewrites = new Map();
  for (const task of pending) {
    for (const rawCase of task.cases ?? []) {
      absorbStagedCase(task, rawCase, casesMap, mergedAuth, loginByKind, rewrites);
    }
  }
  return { mergedCases: [...casesMap.values()], mergedAuth };
}

export function mergePending(projectId, { caseIds = null, root = workspace() } = {}) {
  return withProjectLock(projectId, () => {
    const all = listPendingStaged(projectId, root);
    const pending = caseIds
      ? all.filter((t) => {
          const req = expandRequiredStagedIds(all, caseIds);
          return t.cases.some((c) => req.has(c.id));
        })
      : all;
    if (!pending.length) return null;
    const { mergedCases, mergedAuth } = mergePendingCaseList(pending, projectId, root);
    if (!mergedCases.length) return null;
    const source = { kind: 'verify_pending', submission_id: randomUUID().replaceAll('-', ''), merged_ids: pending.map((t) => t.id) };
    const mergedTask = stage(projectId, mergedCases, mergedAuth, source, { root });
    for (const task of pending) {
      executionInputs.writeJson(candidateFile(task.id, root), { ...task, superseded_by: mergedTask.id });
    }
    return mergedTask;
  }, root);
}

function buildUnpublishedItem(pid, name, task, c, meta) {
  return {
    project_id: pid,
    project_name: name,
    case_id: c.id,
    kind: c.kind || 'ui',
    title: c.title || c.id,
    module: c.module || '',
    priority: c.priority || 'P1',
    category: c.extensions?.category || '',
    replayable: 0,
    depends_on: JSON.stringify(projects.dependsOn(c)),
    created_at: task.created_at || null,
    is_candidate: true,
    candidate_id: task.id,
    candidate_status: meta.candidate_status,
    stability_grade: meta.stability_grade,
    unpublished_reason: meta.unpublished_reason,
    last_run_id: meta.last_run_id,
    last_run_at: meta.last_run_at,
    last_status: meta.last_status,
    state: candidateRowState(meta),
  };
}

function shouldSkipUnpublishedCase({ pid, task, c, active, pubLogin, kind, seen, seenLogin }) {
  const cKind = c.kind || 'ui';
  if (isLoginCandidate(task, c)) {
    const loginKey = `${pid}\0${cKind}`;
    if (pubLogin[cKind] || seenLogin.has(loginKey)) return true;
    seenLogin.add(loginKey);
  }
  const key = `${pid}\0${c.id}`;
  if (seen.has(key)) return true;
  seen.add(key);
  return active.has(c.id) || Boolean(kind && cKind !== kind);
}

function collectTaskUnpublishedItems({ task, pid, active, name, pubLogin, kind, seen, seenLogin, items, root }) {
  for (const c of task.cases ?? []) {
    if (shouldSkipUnpublishedCase({ pid, task, c, active, pubLogin, kind, seen, seenLogin })) continue;
    const meta = candidateRunMeta(task, c.id, root);
    if (!meta.published_in_batch) items.push(buildUnpublishedItem(pid, name, task, c, meta));
  }
}

export function listUnpublished({ projectIds = null, kind = null, root = workspace() } = {}) {
  const filterProjects = Array.isArray(projectIds) && projectIds.length ? new Set(projectIds) : null;
  const tasks = listCandidateTasks(root)
    .filter((t) => !t.superseded_by)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  const lookup = projectMetaLookup(root);
  const seen = new Set();
  const seenLogin = new Set();
  const items = [];
  for (const task of tasks) {
    const pid = task?.project_id;
    if (!pid || (filterProjects && !filterProjects.has(pid))) continue;
    const { active, name, pubLogin } = lookup(pid);
    if (active) collectTaskUnpublishedItems({ task, pid, active, name, pubLogin, kind, seen, seenLogin, items, root });
  }
  return items;
}

export function getCandidateCase(candidateId, caseId, { root = workspace() } = {}) {
  const task = read(candidateId, root);
  const found = (task.cases ?? []).find((c) => c.id === caseId);
  if (!found) throw new Error('候选用例不存在');
  return {
    project_id: task.project_id,
    candidate_id: task.id,
    case_obj: found,
    ...candidateRunMeta(task, caseId, root),
  };
}

function cleanDefectCandidateForRetest(rawCase) {
  const copy = structuredClone(rawCase);
  if (isRecord(copy.extensions) && Object.hasOwn(copy.extensions, 'recording_result')) {
    Reflect.deleteProperty(copy.extensions, 'recording_result');
  }
  copy.lifecycle = 'active';
  return copy;
}

export function retestableDefectCandidates(projectId, { caseIds = null, root = workspace() } = {}) {
  if (!projectId) return [];
  const activeIds = new Set(projects.cases(projectId, { activeOnly: true, root }).map((c) => c.id));
  const wantedIds = Array.isArray(caseIds) && caseIds.length > 0 ? new Set(caseIds) : null;
  const tasks = listCandidateTasks(root)
    .filter((t) => t.project_id === projectId && !t.superseded_by)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  const chosenById = new Map();
  for (const task of tasks) {
    for (const rawCase of task.cases ?? []) {
      if (!isRecord(rawCase) || !rawCase.id || activeIds.has(rawCase.id) || chosenById.has(rawCase.id)) continue;
      if (isLoginCandidate(task, rawCase)) continue;
      const isDefect = rawCase.extensions?.recording_result?.status === 'Fail';
      if (!isDefect && (!wantedIds?.has(rawCase.id))) continue;
      if (wantedIds && !wantedIds.has(rawCase.id)) continue;
      const cleaned = cleanDefectCandidateForRetest(rawCase);
      if (!ir.is_replayable(cleaned)) continue;
      chosenById.set(cleaned.id, cleaned);
    }
  }
  return [...chosenById.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function markPromotedCandidatesSuperseded(projectId, promotedIds, root) {
  const activeAfter = new Set(projects.cases(projectId, { activeOnly: true, root }).map((c) => c.id));
  for (const id of promotedIds) activeAfter.add(id);
  for (const task of listCandidateTasks(root)) {
    if (task.project_id !== projectId || task.superseded_by || !Array.isArray(task.cases)) continue;
    const touched = task.cases.some((c) => promotedIds.has(c.id));
    if (!touched) continue;
    const remaining = task.cases.filter((c) => !activeAfter.has(c.id));
    if (remaining.length === 0) {
      executionInputs.writeJson(candidateFile(task.id, root), { ...task, superseded_by: 'retest_promoted' });
    } else {
      executionInputs.writeJson(candidateFile(task.id, root), { ...task, cases: remaining });
    }
  }
}

export function promoteRetestedCandidates(run, { root = workspace() } = {}) {
  if (!isRecord(run) || !run.id || !run.project_id) return { promoted_ids: [] };
  if (['candidate', 'login', 'stability_observation'].includes(String(run.trigger || ''))) {
    return { promoted_ids: [] };
  }
  return withProjectLock(run.project_id, () => {
    const candidates = retestableDefectCandidates(run.project_id, { root });
    if (!candidates.length) return { promoted_ids: [] };
    const passRows = queryRows(
      "SELECT case_id, status, detail FROM results WHERE run_id = ? AND prerequisite = 0 AND status = 'Pass'",
      [run.id],
      root,
    );
    const passedSet = new Set();
    for (const row of passRows) {
      let detail = {};
      try {
        detail = typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail ?? {});
      } catch {
        detail = {};
      }
      const total = Number(detail?.assertions_total ?? 0);
      const passed = Number(detail?.assertions_passed ?? 0);
      if (total > 0 && passed === total) passedSet.add(row.case_id);
    }
    const toPromote = candidates.filter((c) => passedSet.has(c.id));
    if (!toPromote.length) return { promoted_ids: [] };
    projects.saveCases(run.project_id, toPromote, { root });
    const promotedSet = new Set(toPromote.map((c) => c.id));
    markPromotedCandidatesSuperseded(run.project_id, promotedSet, root);
    const ledger = readStabilityLedger(run.project_id, root);
    const stamp = now();
    for (const c of toPromote) {
      applyStabilityLedgerEntry(
        ledger,
        run.project_id,
        c.id,
        {
          grade: STABILITY_GRADES.VERIFIED,
          passed: 1,
          total: 1,
          required_runs: 1,
          stability_ratio: 1,
          admission_type: ADMISSION_TYPES.CORE,
        },
        stamp,
      );
    }
    executionInputs.writeJson(stabilityFile(run.project_id, root), ledger);
    logInfo('task', 'candidate.retest_promoted', {
      project_id: run.project_id,
      run_id: run.id,
      meta: { promoted_ids: [...promotedSet] },
    });
    return { promoted_ids: [...promotedSet] };
  }, root);
}

export const next_case_id = nextCaseId;
export const complete_run = completeRun;
export const pending_completions = pendingCompletions;
export const design_bindings = designBindings;
export const note_completion_failure = noteCompletionFailure;
