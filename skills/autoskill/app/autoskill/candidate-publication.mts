// Keep generated definitions private until their own complete execution evidence qualifies them.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolve as resolveDataRef } from './data-refs.mts';
import { FINISHED, now, one, rows as queryRows } from './database.mts';
import * as executionInputs from './execution-inputs.mts';
import { hexId, isFile, isRecord, readJsonStrict, stableJson } from './files.mts';
import * as knowledgeSync from './knowledge-sync.mts';
import { withProjectLock } from './locking.mts';
import { localPath, withWorkspace, workspace } from './paths.mts';
import * as projects from './projects.mts';
import * as ir from './replay/ir.mts';
import { elapsedMs, info as logInfo } from './runtime-log.mts';
import { hasBusinessActions, hasValidAssertions } from './testing/index.mts';

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): value is JsonRecord {
  return isRecord(value);
}

export const STABILITY_GRADES = Object.freeze({
  DRAFT: 'Draft',
  RECORDED: 'Recorded',
  VERIFIED: 'Verified',
  STABLE: 'Stable',
  FLAKY: 'Flaky',
  BROKEN: 'Broken',
  BLOCKED: 'Blocked',
} as const);

export type StabilityGrade = (typeof STABILITY_GRADES)[keyof typeof STABILITY_GRADES];

export const ADMISSION_TYPES = Object.freeze({
  READONLY: 'readonly',
  CORE: 'core',
  CI_BLOCKING: 'ci_blocking',
  SIDE_EFFECT: 'side_effect',
} as const);

export type AdmissionType = (typeof ADMISSION_TYPES)[keyof typeof ADMISSION_TYPES];

export const VALID_STABILITY_TRANSITIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  Draft: Object.freeze(['Draft', 'Recorded', 'Broken', 'Blocked']),
  Recorded: Object.freeze(['Recorded', 'Verified', 'Stable', 'Flaky', 'Broken', 'Blocked']),
  Verified: Object.freeze(['Verified', 'Stable', 'Flaky', 'Broken', 'Blocked']),
  Stable: Object.freeze(['Stable', 'Flaky', 'Broken', 'Blocked']),
  Flaky: Object.freeze(['Recorded', 'Verified', 'Stable', 'Flaky', 'Broken', 'Blocked']),
  Broken: Object.freeze(['Draft', 'Recorded', 'Verified', 'Broken', 'Blocked']),
  Blocked: Object.freeze(['Recorded', 'Verified', 'Stable', 'Flaky', 'Broken', 'Blocked']),
});

const ADMISSION_TOKEN_MAP: Readonly<Record<string, AdmissionType>> = Object.freeze({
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

const ADMISSION_DEFAULTS: Readonly<Record<string, readonly [number, StabilityGrade]>> = Object.freeze({
  [ADMISSION_TYPES.READONLY]: [1, STABILITY_GRADES.VERIFIED],
  [ADMISSION_TYPES.CORE]: [3, STABILITY_GRADES.VERIFIED],
  [ADMISSION_TYPES.CI_BLOCKING]: [5, STABILITY_GRADES.STABLE],
});

interface CaseLike extends JsonRecord {
  id: string;
  kind?: string;
  title?: string;
  module?: string;
  priority?: string;
  lifecycle?: string;
  risk?: string;
  mutating?: boolean;
  admission_type?: string;
  case_type?: string;
  isolated_resettable?: boolean;
  tags?: unknown[];
  depends_on?: string[];
  extensions?: JsonRecord;
}

interface AdmissionOptions {
  admissionType?: string | null;
  admission_type?: string | null;
  repetitions?: number | null;
  isolatedResettable?: boolean;
  isolated_resettable?: boolean;
  resetHook?: ((ctx: JsonRecord) => unknown) | null;
  reset_hook?: ((ctx: JsonRecord) => unknown) | null;
}

interface AdmissionPolicy {
  type: AdmissionType;
  required_repetitions: number;
  target_grade: StabilityGrade;
  isolated_resettable: boolean;
  dirty_repetition_blocked: boolean;
}

interface StabilityHistoryEntry extends JsonRecord {
  from: string | null;
  to: string;
  at: string;
  total: number;
  passed: number;
  failed: number;
  blocked: number;
  stability_ratio: string | number;
}

interface StabilityLedgerEntry extends JsonRecord {
  case_id?: string;
  project_id?: string;
  grade: string;
  previous_grade?: string | null;
  total?: number;
  passed?: number;
  failed?: number;
  blocked?: number;
  pass_rate?: number;
  stability_ratio?: string | number;
  admission_type?: string;
  intermittent_failure?: boolean;
  first_failure_index?: number | null;
  history?: StabilityHistoryEntry[];
  updated_at?: string;
}

type StabilityLedger = Record<string, StabilityLedgerEntry>;

interface EvaluatedStability extends JsonRecord {
  case_id: string;
  previous_grade: string;
  grade: StabilityGrade;
  total: number;
  passed: number;
  failed: number;
  blocked: number;
  pass_rate: number;
  stability_ratio: string;
  intermittent_failure: boolean;
  first_failure_index: number | null;
  admission_type?: string;
}

interface OutcomeInput {
  status?: unknown;
  business_status?: unknown;
  detail?: JsonRecord;
}

interface CandidatePublication extends JsonRecord {
  status?: string;
  complete?: boolean;
  published_ids: string[];
  unpublished: Record<string, string>;
  conflict?: boolean;
  stability?: Record<string, EvaluatedStability>;
}

interface CandidateBatch extends JsonRecord {
  id: string;
  case_ids: string[];
  run_ids: string[];
  repetitions: number;
  policy_by_case?: Record<string, AdmissionPolicy> | null;
  recording_observations: boolean;
  preparation_errors: Record<string, string>;
  publication?: CandidatePublication;
}

interface CandidateTask extends JsonRecord {
  schema_version?: number;
  id: string;
  project_id: string;
  created_at?: string;
  cases: CaseLike[];
  auth: JsonRecord;
  original_auth?: JsonRecord;
  published_auth?: JsonRecord;
  source?: JsonRecord;
  batches: CandidateBatch[];
  expected_hashes: Record<string, string | null>;
  superseded_by?: string;
}

interface TaskStateModLike {
  caseOutcome?: (row: JsonRecord, detail: JsonRecord, options: { evidenceValid: boolean }) => string;
}

interface KbModLike {
  distillLoginFlow?: (projectId: string, payload: JsonRecord) => unknown;
  distillNavPrefix?: (projectId: string, payload: JsonRecord) => unknown;
  distillFailureQuirk?: (projectId: string, payload: JsonRecord) => unknown;
}

interface RunnerModLike {
  prepare: (projectId: string, caseIds: string[], engine: string, options: JsonRecord) => Promise<JsonRecord>;
  enqueue: (run: JsonRecord) => unknown;
  execute: (runId: string) => Promise<JsonRecord>;
  planFolder?: (val: unknown) => string;
}

interface PlanModLike {
  bindExecutionBatch?: (group: JsonRecord[], projectId: string, options: JsonRecord) => unknown;
  bindExecution: (designId: unknown, projectId: string, c: CaseLike, runId: unknown, options: JsonRecord) => unknown;
  sync: (options: JsonRecord) => unknown;
}

interface JobsModLike {
  ensureWorker?: () => { status?: string } | null | undefined;
  wakeWorkers?: () => unknown;
}

interface RunInspectionContext {
  manifest: ReturnType<typeof executionInputs.load>;
  planOrder: string[];
  executed: Set<string>;
  rowsByCaseId: Map<string, JsonRecord[]>;
  error: null;
}

type RunInspectionCache = Map<string, RunInspectionContext | { error: unknown }>;
type SourceCheckCache = Map<string, unknown>;

const completionBackoff = new Map<string, [number, number]>();
const rootFolder = (rootDir: string = workspace()): string => join(localPath(rootDir), 'case-candidates');
const stabilityFile = (projectId: string, rootDir: string = workspace()): string => (
  join(localPath(rootDir), 'case-stability', `${String(projectId).replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
);

export function canTransitionStability(fromGrade: string, toGrade: string): boolean {
  const allowed = VALID_STABILITY_TRANSITIONS[fromGrade];
  return Array.isArray(allowed) && allowed.includes(toGrade);
}

export function transitionStabilityGrade(fromGrade: string, toGrade: string): string {
  if (!canTransitionStability(fromGrade, toGrade)) {
    throw new Error(`非法的用例稳定性状态迁移：${String(fromGrade)} -> ${String(toGrade)}`);
  }
  return toGrade;
}

export function formatStabilityRatio(passed: number, total: number): string {
  if (!Number.isInteger(total) || total <= 0) return '0/0 = 0%';
  const pct = Number(((passed / total) * 100).toFixed(2));
  return `${passed}/${total} = ${pct}%`;
}

function collectAdmissionHints(caseObj: CaseLike | null | undefined, explicitType: string | null | undefined): unknown[] {
  const ext = asRecord(caseObj?.extensions) ? caseObj.extensions : {};
  const stab = asRecord(ext.stability) ? ext.stability : {};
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

export function classifyAdmissionType(caseObj: CaseLike | null | undefined, explicitType: string | null = null): AdmissionType {
  for (const raw of collectAdmissionHints(caseObj, explicitType)) {
    const token = String(raw ?? '').trim().toLowerCase();
    if (token && Object.hasOwn(ADMISSION_TOKEN_MAP, token)) {
      return ADMISSION_TOKEN_MAP[token]!;
    }
  }
  const ext = asRecord(caseObj?.extensions) ? caseObj.extensions : {};
  const stab = asRecord(ext.stability) ? ext.stability : {};
  if (ext.side_effect === true || ext.mutating === true || stab.mutating === true || caseObj?.mutating === true) {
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

function isIsolatedResettable(caseObj: CaseLike | null | undefined, options: AdmissionOptions = {}): boolean {
  const ext = asRecord(caseObj?.extensions) ? caseObj.extensions : {};
  const stab = asRecord(ext.stability) ? ext.stability : {};
  const exec = asRecord(ext.execution) ? ext.execution : {};
  const flag = Boolean(
    options.isolatedResettable
    ?? options.isolated_resettable
    ?? stab.isolated_resettable
    ?? exec.isolated_resettable
    ?? ext.isolated_resettable
    ?? caseObj?.isolated_resettable,
  );
  const hook = options.resetHook ?? options.reset_hook ?? null;
  return flag && typeof hook === 'function';
}

function resolveSideEffectPolicy(
  caseObj: CaseLike | null | undefined,
  options: AdmissionOptions,
  requested: number | null,
  hasExplicitReps: boolean,
): AdmissionPolicy {
  const resettable = isIsolatedResettable(caseObj, options);
  if (!resettable) {
    if (hasExplicitReps && requested !== null && requested > 1) {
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
  const reps = hasExplicitReps && requested !== null ? requested : 3;
  return {
    type: ADMISSION_TYPES.SIDE_EFFECT,
    required_repetitions: reps,
    target_grade: reps >= 5 ? STABILITY_GRADES.STABLE : STABILITY_GRADES.VERIFIED,
    isolated_resettable: true,
    dirty_repetition_blocked: false,
  };
}

function resolveNonMutatingTargetGrade(type: AdmissionType, reps: number, defaultTarget: StabilityGrade): StabilityGrade {
  if (reps >= 20) return STABILITY_GRADES.STABLE;
  if (type === ADMISSION_TYPES.CI_BLOCKING && reps >= 5) return STABILITY_GRADES.STABLE;
  return defaultTarget;
}

export function resolveAdmissionPolicy(caseObj: CaseLike | null | undefined, options: AdmissionOptions = {}): AdmissionPolicy {
  const type = classifyAdmissionType(caseObj, options.admissionType ?? options.admission_type ?? null);
  const requested = options.repetitions ?? null;
  const hasExplicitReps = typeof requested === 'number' && Number.isInteger(requested) && requested >= 1;
  if (type === ADMISSION_TYPES.SIDE_EFFECT) {
    return resolveSideEffectPolicy(caseObj, options, requested, hasExplicitReps);
  }
  const [defaultReps, defaultTarget] = ADMISSION_DEFAULTS[type] ?? [1, STABILITY_GRADES.VERIFIED];
  const reps = hasExplicitReps && requested !== null ? requested : defaultReps;
  return {
    type,
    required_repetitions: reps,
    target_grade: resolveNonMutatingTargetGrade(type, reps, defaultTarget),
    isolated_resettable: false,
    dirty_repetition_blocked: false,
  };
}

function readStabilityLedger(projectId: string, root: string = workspace()): StabilityLedger {
  const file = stabilityFile(projectId, root);
  if (!isFile(file)) return {};
  try {
    const parsed = readJsonStrict(file);
    return asRecord(parsed) ? (parsed as StabilityLedger) : {};
  } catch {
    return {};
  }
}

export function getCaseStability(projectId: string, caseId: string, { root = workspace() }: { root?: string } = {}): StabilityLedgerEntry | null {
  const ledger = readStabilityLedger(projectId, root);
  const entry = ledger[caseId];
  return entry ? structuredClone(entry) : null;
}

function applyStabilityLedgerEntry(
  ledger: StabilityLedger,
  projectId: string,
  caseId: string,
  entry: StabilityLedgerEntry,
  stamp: string = now(),
): StabilityLedgerEntry {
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
  const saved: StabilityLedgerEntry = {
    case_id: caseId,
    project_id: projectId,
    ...entry,
    previous_grade: fromGrade,
    updated_at: stamp,
    history: history.slice(-20),
  };
  ledger[caseId] = saved;
  return saved;
}

export function recordCaseStability(
  projectId: string,
  caseId: string,
  entry: StabilityLedgerEntry,
  { root = workspace() }: { root?: string } = {},
): StabilityLedgerEntry {
  return withProjectLock(projectId, () => {
    const ledger = readStabilityLedger(projectId, root);
    const saved = applyStabilityLedgerEntry(ledger, projectId, caseId, entry);
    executionInputs.writeJson(stabilityFile(projectId, root), ledger);
    return structuredClone(saved);
  }, root);
}

export function registerDraftCase(
  projectId: string,
  caseId: string,
  { admissionType = null, root = workspace() }: { admissionType?: string | null; root?: string } = {},
): StabilityLedgerEntry {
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

function classifySingleOutcome(item: OutcomeInput | null | undefined): 'pass' | 'fail' | 'blocked' {
  if (!item) return 'blocked';
  const status = String(item.status ?? '').trim().toLowerCase();
  const detail = asRecord(item.detail) ? item.detail : undefined;
  const biz = String(item.business_status ?? detail?.business_status ?? '').trim().toLowerCase();
  if (status === 'fail' || status === 'failed' || biz === 'fail') return 'fail';
  if (status === 'pass' && (biz === '' || biz === 'pass')) return 'pass';
  return 'blocked';
}

interface EvaluatedGradeState {
  validDesign: boolean;
  total: number;
  passed: number;
  failed: number;
  blocked: number;
  recordingFailed: boolean;
  requiredRuns: number;
  targetGrade: StabilityGrade;
  previousGrade: string;
}

function abnormalEvaluatedGrade({ total, passed, failed, blocked, recordingFailed }: EvaluatedGradeState): StabilityGrade | null {
  const effectiveFailed = failed + (recordingFailed ? 1 : 0);
  if (passed > 0 && effectiveFailed > 0) return STABILITY_GRADES.FLAKY;
  if (passed === 0 && effectiveFailed > 0) return STABILITY_GRADES.BROKEN;
  if (blocked > 0 && total > 0) return STABILITY_GRADES.BLOCKED;
  return null;
}

function decideEvaluatedGrade(state: EvaluatedGradeState): string {
  if (!state.validDesign) return state.total > 0 ? STABILITY_GRADES.BROKEN : STABILITY_GRADES.DRAFT;
  const abnormal = abnormalEvaluatedGrade(state);
  if (abnormal) return abnormal;
  if (state.passed === state.total && state.total >= state.requiredRuns) {
    return state.total >= 20 ? STABILITY_GRADES.STABLE : state.targetGrade;
  }
  return state.previousGrade || STABILITY_GRADES.RECORDED;
}

export function evaluateStabilityRuns(
  caseObj: CaseLike | null | undefined,
  outcomes: OutcomeInput[] = [],
  {
    requiredRuns = 1,
    targetGrade = STABILITY_GRADES.VERIFIED,
    previousGrade = STABILITY_GRADES.RECORDED,
    checkRecordingFailure = false,
  }: {
    requiredRuns?: number;
    targetGrade?: StabilityGrade;
    previousGrade?: string;
    checkRecordingFailure?: boolean;
  } = {},
): EvaluatedStability {
  const validDesign = hasBusinessActions(caseObj) && hasValidAssertions(caseObj);
  let passed = 0;
  let failed = 0;
  let blocked = 0;
  let firstFailureIndex: number | null = null;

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
  const ext = asRecord(caseObj?.extensions) ? caseObj.extensions : {};
  const recordingResult = asRecord(ext.recording_result) ? ext.recording_result : {};
  const recordingFailed = checkRecordingFailure && recordingResult.status === 'Fail' && !coldReplayAllPassed;
  if (recordingFailed && firstFailureIndex === null) firstFailureIndex = 0;

  const total = outcomes.length;
  const grade = decideEvaluatedGrade({
    validDesign, total, passed, failed, blocked, recordingFailed, requiredRuns, targetGrade, previousGrade,
  }) as StabilityGrade;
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

function candidateFile(candidateId: string, rootDir: string = workspace()): string {
  if (typeof candidateId !== 'string' || !/^candidate-[a-f0-9]{32}$/.test(candidateId)) throw new Error('候选任务标识无效');
  return join(rootFolder(rootDir), candidateId, 'candidate.json');
}

function listCandidateTasks(rootDir: string = workspace()): CandidateTask[] {
  const root = rootFolder(rootDir);
  if (!existsSync(root)) return [];
  const tasks: CandidateTask[] = [];
  for (const dir of readdirSync(root)) {
    if (!dir.startsWith('candidate-')) continue;
    const file = join(root, dir, 'candidate.json');
    if (!isFile(file)) continue;
    try { tasks.push(readJsonStrict(file) as CandidateTask); } catch { /* Skip unreadable candidate snapshots. */ }
  }
  return tasks;
}

export function identity(projectId: string, source: unknown): string {
  return `candidate-${executionInputs.contentHash({ project_id: projectId, source }).slice(0, 32)}`;
}

export function read(candidateId: string, rootDir: string = workspace()): CandidateTask {
  const file = candidateFile(candidateId, rootDir);
  if (!isFile(file)) throw new Error('找不到候选任务；请使用 record stop 或工作流返回的 candidate_id');
  return readJsonStrict(file) as CandidateTask;
}

export function nextCaseId(projectId: string, kind: string, rootDir: string = workspace()): string {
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

export function unresolvedCredentials(rootDir: string = workspace()): Set<string> {
  const names = new Set<string>();
  for (const task of listCandidateTasks(rootDir)) {
    for (const c of task.cases ?? []) {
      const ext = asRecord(c.extensions) ? c.extensions : {};
      const exec = asRecord(ext.execution) ? ext.execution : {};
      const creds = Array.isArray(exec.unresolved_recorded_credentials) ? exec.unresolved_recorded_credentials : [];
      for (const name of creds) names.add(String(name));
    }
  }
  return names;
}

function initializeStagedCaseStability(projectId: string, cases: CaseLike[], root: string): void {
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

export function stage(
  projectId: string,
  cases: CaseLike[],
  auth: JsonRecord,
  source: JsonRecord,
  { candidateId = null, candidate_id = null, root = workspace() }: { candidateId?: string | null; candidate_id?: string | null; root?: string } = {},
): CandidateTask {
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
    const catalog: Record<string, CaseLike> = { ...current, ...stagedMap, ...Object.fromEntries(cases.map((c) => [c.id, c])) };
    const expectedHashes: Record<string, string | null> = Object.fromEntries(
      executionInputs.buildPlan(cases.map((c) => c.id), catalog)
        .map(([cid]) => [cid, Object.hasOwn(current, cid) ? executionInputs.contentHash(current[cid]) : null]),
    );
    const task: CandidateTask = {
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

function attemptFailed(detail: JsonRecord, root: string = workspace()): boolean {
  const attempts = Array.isArray(detail.attempts) ? detail.attempts : [];
  for (const ref of attempts) {
    if (!asRecord(ref)) continue;
    const loaded = readJsonStrict(resolveDataRef(ref.path, root));
    const outcome = asRecord(loaded) && asRecord(loaded.outcome) ? loaded.outcome : {};
    if (outcome.business_status === 'Fail' || outcome.performance_status === 'Fail') return true;
  }
  return false;
}

function defaultCaseOutcome(row: JsonRecord, detail: JsonRecord, evidenceValid: boolean): string {
  if (!evidenceValid) return 'unverified';
  if (row.status === 'Pass' && detail.business_status === 'Pass') return 'pass';
  if (row.status === 'Fail' || detail.business_status === 'Fail') return 'fail';
  return String(row.status || 'unverified').toLowerCase();
}

function validateCaseDesignMetadata(c: CaseLike): string {
  if (!hasBusinessActions(c)) return '用例缺少可执行业务步骤，不能发布';
  if (!hasValidAssertions(c)) return '用例缺少有效业务断言，不能发布';
  const ext = asRecord(c.extensions) ? c.extensions : {};
  const designBinding = asRecord(ext.design_binding) ? ext.design_binding : {};
  const oracle = asRecord(ext.oracle) ? ext.oracle : {};
  const functionalDesign = asRecord(ext.functional_design) ? ext.functional_design : {};
  if (c.kind === 'ui' && ext.verification === 'unverified') return '录制缺少业务断言，不能发布';
  if (designBinding.verified === false) return '候选设计绑定未通过验证，不能发布';
  if (oracle.source === 'observation' || functionalDesign.state === 'unmapped') {
    return '候选缺少已关联的独立业务预期';
  }
  return '';
}

interface RowQualificationOptions {
  coldApi: boolean;
  taskStateMod?: TaskStateModLike | null;
  manifest?: ReturnType<typeof executionInputs.load> | null;
  sourceChecks?: SourceCheckCache | null;
  root?: string;
}

function rowQualification(
  c: CaseLike,
  run: JsonRecord,
  row: JsonRecord,
  { coldApi, taskStateMod = null, manifest: cachedManifest = null, sourceChecks = null, root = workspace() }: RowQualificationOptions,
): [boolean, string, string, 'pass' | 'fail' | 'blocked'] {
  const detailRaw = typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail ?? {});
  const detail: JsonRecord = asRecord(detailRaw) ? detailRaw : {};
  if (row.status === 'Fail' || detail.business_status === 'Fail' || detail.performance_status === 'Fail') {
    return [false, String(row.reason || '失败用例禁止发布到用例库'), '', 'fail'];
  }
  const designErr = validateCaseDesignMetadata(c);
  if (designErr) return [false, designErr, '', 'fail'];
  const evidenceValid = executionInputs.resultEvidence(
    run,
    row,
    c,
    { sourceChecks, root } as unknown as Parameters<typeof executionInputs.resultEvidence>[3],
  );
  if (!evidenceValid) return [false, '实际执行证据缺失或与候选版本不一致', '', 'blocked'];
  const outcome = taskStateMod?.caseOutcome
    ? taskStateMod.caseOutcome(row, detail, { evidenceValid })
    : defaultCaseOutcome(row, detail, evidenceValid);
  if (outcome !== 'pass') return [false, String(row.reason || '用例没有通过'), '', outcome === 'fail' ? 'fail' : 'blocked'];
  if (attemptFailed(detail, root)) return [false, '本批已有业务或性能失败，后续重试不能覆盖原失败', '', 'fail'];
  const manifest = cachedManifest ?? executionInputs.load(
    run,
    { sourceChecks, root } as unknown as Parameters<typeof executionInputs.load>[1],
  );
  if (coldApi && c.kind === 'api' && !manifest.api_only) {
    return [false, '尚无独立 HTTP 冷启动证据；请对这些接口候选执行 --api-only', '', 'blocked'];
  }
  return [true, '', manifest.scope_hashes[c.id] ?? '', 'pass'];
}

function loadRunInspectionContext(
  run: JsonRecord,
  { sourceChecks = null, runInspectionCache = null, root = workspace() }: {
    sourceChecks?: SourceCheckCache | null;
    runInspectionCache?: RunInspectionCache | null;
    root?: string;
  } = {},
): RunInspectionContext {
  const runId = String(run.id);
  if (runInspectionCache?.has(runId)) {
    const cached = runInspectionCache.get(runId)!;
    if ('error' in cached && cached.error) throw cached.error;
    return cached as RunInspectionContext;
  }
  try {
    const manifest = executionInputs.load(
      run,
      { sourceChecks, root } as unknown as Parameters<typeof executionInputs.load>[1],
    );
    const planOrder = executionInputs.buildPlan(manifest.selected, manifest.cases).map(([id]) => id);
    const executed = new Set(planOrder);
    const allRows = queryRows(
      'SELECT * FROM results WHERE run_id = ? ORDER BY id',
      [run.id] as unknown as Parameters<typeof queryRows>[1],
      root,
    ) as JsonRecord[];
    const rowsByCaseId = new Map<string, JsonRecord[]>();
    for (const row of allRows) {
      const cid = String(row.case_id);
      let bucket = rowsByCaseId.get(cid);
      if (!bucket) {
        bucket = [];
        rowsByCaseId.set(cid, bucket);
      }
      bucket.push(row);
    }
    const ctx: RunInspectionContext = { manifest, planOrder, executed, rowsByCaseId, error: null };
    runInspectionCache?.set(runId, ctx);
    return ctx;
  } catch (error: unknown) {
    runInspectionCache?.set(runId, { error });
    throw error;
  }
}

interface InspectRunResult {
  skipped?: boolean;
  pendingReason?: string;
  outcomes?: OutcomeInput[];
  scopes?: string[];
  firstError?: string;
}

function inspectNonApiColdRows(rows: JsonRecord[], root: string): InspectRunResult {
  for (const row of rows) {
    const detailRaw = JSON.parse(String(row.detail));
    const detail: JsonRecord = asRecord(detailRaw) ? detailRaw : {};
    if (detail.business_status === 'Fail' || detail.performance_status === 'Fail' || attemptFailed(detail, root)) {
      return { outcomes: [{ status: 'Fail' }], firstError: String(row.reason || '本批已有失败结果，不能被后续冷启动通过覆盖') };
    }
  }
  return { skipped: true };
}

function evaluateQualifiedRows(
  c: CaseLike,
  run: JsonRecord,
  rows: JsonRecord[],
  options: RowQualificationOptions,
): InspectRunResult {
  const outcomes: OutcomeInput[] = [];
  const scopes: string[] = [];
  let firstError = '';
  for (const row of rows) {
    const [ok, reason, scope, kind] = rowQualification(c, run, row, options);
    outcomes.push({ status: ok ? 'Pass' : (kind === 'fail' ? 'Fail' : 'Blocked') });
    if (ok) scopes.push(scope);
    else if (!firstError) firstError = reason;
  }
  return { outcomes, scopes, firstError };
}

interface InspectRunOptions {
  coldApi: boolean;
  taskStateMod?: TaskStateModLike | null;
  sourceChecks?: SourceCheckCache | null;
  runInspectionCache?: RunInspectionCache | null;
  root: string;
}

function inspectRunRowsForCase(
  c: CaseLike,
  run: JsonRecord,
  { coldApi, taskStateMod = null, sourceChecks = null, runInspectionCache = null, root }: InspectRunOptions,
): InspectRunResult {
  const ctx = loadRunInspectionContext(run, { sourceChecks, runInspectionCache, root });
  const { manifest, executed, rowsByCaseId } = ctx;
  const rows = rowsByCaseId.get(c.id) ?? [];
  if (!executed.has(c.id) && !rows.length) return { skipped: true };
  if (!FINISHED.includes(String(run.status))) return { pendingReason: '等待本批全部执行完成' };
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

function qualificationFailureMessage(
  c: CaseLike,
  report: EvaluatedStability,
  repetitions: number,
  recordingObservations: boolean,
  coldApi: boolean,
  firstError: string,
  scopeCount: number,
): string {
  const coldReplayAllPassed = report.total >= repetitions && report.passed === report.total && report.failed === 0 && report.blocked === 0;
  const ext = asRecord(c.extensions) ? c.extensions : {};
  const recordingResult = asRecord(ext.recording_result) ? ext.recording_result : {};
  if (recordingObservations && recordingResult.status === 'Fail' && !coldReplayAllPassed) {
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

function checkPreDesignErrors(c: CaseLike): string {
  if (!hasBusinessActions(c)) return '用例缺少可执行业务步骤，不能发布';
  if (!hasValidAssertions(c)) return '用例缺少有效业务断言，不能发布';
  return '';
}

interface AggregatedOutcomes {
  collectedOutcomes?: OutcomeInput[];
  scopes?: Set<string>;
  firstError?: string;
  pendingReason: string;
}

function collectOutcomesAcrossRuns(c: CaseLike, runs: JsonRecord[], options: InspectRunOptions): AggregatedOutcomes {
  const collectedOutcomes: OutcomeInput[] = [];
  const scopes = new Set<string>();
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

function evaluateCaseQualification(
  c: CaseLike,
  runs: JsonRecord[],
  repetitions: number,
  recordingObservations: boolean,
  coldApi: boolean,
  {
    targetGrade = STABILITY_GRADES.VERIFIED,
    previousGrade = STABILITY_GRADES.RECORDED,
    taskStateMod = null,
    sourceChecks = null,
    runInspectionCache = null,
    root = workspace(),
  }: {
    targetGrade?: StabilityGrade;
    previousGrade?: string;
    taskStateMod?: TaskStateModLike | null;
    sourceChecks?: SourceCheckCache | null;
    runInspectionCache?: RunInspectionCache | null;
    root?: string;
  },
): [string, EvaluatedStability | null] {
  const preDesignErr = checkPreDesignErrors(c);
  if (preDesignErr) {
    return [preDesignErr, evaluateStabilityRuns(c, [], { requiredRuns: repetitions, targetGrade, previousGrade })];
  }
  const agg = collectOutcomesAcrossRuns(c, runs, { coldApi, taskStateMod, sourceChecks, runInspectionCache, root });
  if (agg.pendingReason) return [agg.pendingReason, null];

  const report = evaluateStabilityRuns(c, agg.collectedOutcomes ?? [], {
    requiredRuns: repetitions,
    targetGrade,
    previousGrade,
    checkRecordingFailure: recordingObservations,
  });
  const reason = qualificationFailureMessage(
    c, report, repetitions, recordingObservations, coldApi, agg.firstError ?? '', agg.scopes?.size ?? 0,
  );
  return [reason, report];
}

function findBlockedDependencies(casesMap: Record<string, CaseLike>, remaining: Set<string>, eligible: Set<string>): Record<string, string> {
  const blocked: Record<string, string> = {};
  for (const id of remaining) {
    const item = casesMap[id];
    const ext = asRecord(item?.extensions) ? item.extensions : {};
    const postconditions = Array.isArray(ext.postconditions) ? (ext.postconditions as string[]) : [];
    const deps = [...projects.dependsOn(item), ...postconditions];
    const bad = deps.find((d) => !eligible.has(d)) ?? null;
    if (bad) blocked[id] = bad;
  }
  return blocked;
}

function dependencyClosure(
  casesMap: Record<string, CaseLike>,
  chosen: Set<string>,
  eligible: Set<string>,
  rejected: Record<string, string>,
): Set<string> {
  const remaining = new Set(chosen);
  while (true) {
    const blocked = findBlockedDependencies(casesMap, remaining, eligible);
    const removed = Object.keys(blocked);
    if (!removed.length) return remaining;
    for (const id of removed) {
      const dep = blocked[id]!;
      const relation = projects.dependsOn(casesMap[id]).includes(dep) ? '前置用例' : '后置验证';
      rejected[id] = `${relation} ${dep} 未满足本批通过条件：${rejected[dep] ?? '依赖未完整验证'}`;
      remaining.delete(id);
      eligible.delete(id);
    }
  }
}

function resolvePublishCaseOrder(
  orderedCandidates: CaseLike[] | null,
  candidates: CaseLike[],
  current: Record<string, CaseLike>,
  runs: JsonRecord[],
  root: string,
  { sourceChecks = null, runInspectionCache = null }: {
    sourceChecks?: SourceCheckCache | null;
    runInspectionCache?: RunInspectionCache | null;
  } = {},
): { source: Record<string, CaseLike>; sourceOrder: string[] } {
  const source: Record<string, CaseLike> = Object.fromEntries((orderedCandidates || candidates).map((c) => [c.id, c]));
  if (orderedCandidates) {
    return {
      source,
      sourceOrder: executionInputs.buildPlan(Object.keys(source), { ...current, ...source })
        .map(([id]) => id)
        .filter((id) => Object.hasOwn(source, id)),
    };
  }
  const sourceOrder: string[] = [];
  for (const run of runs) {
    const { planOrder } = loadRunInspectionContext(run, { sourceChecks, runInspectionCache, root });
    for (const id of planOrder) {
      if (Object.hasOwn(source, id) && !sourceOrder.includes(id)) sourceOrder.push(id);
    }
  }
  return { source, sourceOrder };
}

function persistStabilityReports(
  projectId: string,
  candidateIds: Set<string>,
  stabilityReports: Record<string, EvaluatedStability>,
  chosen: Set<string>,
  reasons: Record<string, string>,
  root: string,
  stabilityLedger: StabilityLedger | null = null,
): void {
  const ledger = stabilityLedger ?? readStabilityLedger(projectId, root);
  const stamp = now();
  let dirty = false;
  for (const cid of candidateIds) {
    const report = stabilityReports[cid];
    if (!report) continue;
    const isDepBlocked = !chosen.has(cid)
      && Object.hasOwn(reasons, cid)
      && ([STABILITY_GRADES.VERIFIED, STABILITY_GRADES.STABLE] as string[]).includes(report.grade);
    const finalReport: EvaluatedStability = isDepBlocked ? { ...report, grade: STABILITY_GRADES.BLOCKED } : report;
    stabilityReports[cid] = finalReport;
    const prev = ledger[cid] ?? null;
    if (!prev || canTransitionStability(prev.grade, finalReport.grade)) {
      applyStabilityLedgerEntry(ledger, projectId, cid, finalReport, stamp);
      dirty = true;
    }
  }
  if (dirty) executionInputs.writeJson(stabilityFile(projectId, root), ledger);
}

function resolveCaseQualificationTargets(
  projectId: string,
  id: string,
  c: CaseLike,
  isCand: boolean,
  repetitions: number,
  policyByCase: Record<string, AdmissionPolicy> | null | undefined,
  root: string,
  stabilityLedger: StabilityLedger | null = null,
): { casePolicy: AdmissionPolicy; reqReps: number; targetGrade: StabilityGrade; prevGrade: string } {
  const casePolicy = policyByCase?.[id] ?? resolveAdmissionPolicy(c, { repetitions });
  const reqReps = isCand ? (casePolicy.required_repetitions ?? repetitions) : repetitions;
  const targetGrade: StabilityGrade = casePolicy.target_grade ?? (reqReps >= 5 ? STABILITY_GRADES.STABLE : STABILITY_GRADES.VERIFIED);
  const prevEntry = stabilityLedger ? stabilityLedger[id] : getCaseStability(projectId, id, { root });
  const prevGrade = prevEntry?.grade ?? STABILITY_GRADES.RECORDED;
  return { casePolicy, reqReps, targetGrade, prevGrade };
}

function qualifyRequiredCases({
  projectId, required, definitions, candidateIds, runs, repetitions,
  recordingObservations, coldApi, policyByCase, taskStateMod,
  stabilityLedger = null, sourceChecks = null, runInspectionCache = null, root,
}: {
  projectId: string;
  required: Set<string>;
  definitions: Record<string, CaseLike>;
  candidateIds: Set<string>;
  runs: JsonRecord[];
  repetitions: number;
  recordingObservations: boolean;
  coldApi: boolean;
  policyByCase: Record<string, AdmissionPolicy> | null | undefined;
  taskStateMod: TaskStateModLike | null;
  stabilityLedger?: StabilityLedger | null;
  sourceChecks?: SourceCheckCache | null;
  runInspectionCache?: RunInspectionCache | null;
  root: string;
}): { reasons: Record<string, string>; stabilityReports: Record<string, EvaluatedStability> } {
  const reasons: Record<string, string> = {};
  const stabilityReports: Record<string, EvaluatedStability> = {};
  for (const id of required) {
    const c = definitions[id]!;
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
          .map((run) => loadRunInspectionContext(run, { sourceChecks, runInspectionCache, root })?.manifest?.cases?.[id] as CaseLike | undefined)
          .filter((item): item is CaseLike => Boolean(item));
        const firstFrozen = frozenDefs[0];
        if (
          firstFrozen
          && frozenDefs.length === runs.length
          && frozenDefs.every((fd) => fd.id === c.id && fd.kind === c.kind && fd.revision === c.revision && executionInputs.contentHash(fd) === executionInputs.contentHash(firstFrozen))
        ) {
          [reason, report] = evaluateCaseQualification(
            firstFrozen, runs, reqReps, false, coldApi,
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
}: {
  projectId: string;
  candidates: CaseLike[];
  current: Record<string, CaseLike>;
  definitions: Record<string, CaseLike>;
  chosen: Set<string>;
  expectedHashes: Record<string, string | null>;
  orderedCandidates: CaseLike[] | null;
  runs: JsonRecord[];
  reasons: Record<string, string>;
  sourceChecks?: SourceCheckCache | null;
  runInspectionCache?: RunInspectionCache | null;
  root: string;
}): { finalChosen: Set<string>; conflict: boolean } {
  const closure = new Set(executionInputs.buildPlan([...chosen].sort(), definitions).map(([id]) => id));
  const expected: Record<string, string | null> = Object.fromEntries(
    [...closure].filter((id) => Object.hasOwn(expectedHashes, id)).map((id) => [id, expectedHashes[id] ?? null]),
  );
  const ready = candidates.filter((c) => chosen.has(c.id));
  const unchanged = new Set(ready.filter((c) => Object.hasOwn(current, c.id) && stableJson(current[c.id]) === stableJson(c)).map((c) => c.id));
  const changed = ready.filter((c) => !unchanged.has(c.id));
  const { source, sourceOrder } = resolvePublishCaseOrder(
    orderedCandidates, candidates, current, runs, root, { sourceChecks, runInspectionCache },
  );
  const after: Record<string, CaseLike> = { ...current, ...Object.fromEntries(ready.map((c) => [c.id, c])) };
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
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    for (const c of changed) reasons[c.id] = msg;
    return { finalChosen: unchanged, conflict: error instanceof projects.CaseConflictError };
  }
}

export function publish(
  projectId: string,
  candidates: CaseLike[],
  runIds: string[],
  {
    repetitions = 1,
    expectedHashes,
    recordingObservations = true,
    coldApi = true,
    orderedCandidates = null,
    policyByCase = null,
    taskStateMod = null,
    root = workspace(),
  }: {
    repetitions?: number;
    expectedHashes: Record<string, string | null>;
    recordingObservations?: boolean;
    coldApi?: boolean;
    orderedCandidates?: CaseLike[] | null;
    policyByCase?: Record<string, AdmissionPolicy> | null;
    taskStateMod?: TaskStateModLike | null;
    root?: string;
  },
): CandidatePublication {
  return withProjectLock(projectId, () => executionInputs.stampScope(() => {
    const runs = [...new Set(runIds)].map((rid) => one(
      'SELECT * FROM runs WHERE id = ?',
      [rid] as unknown as Parameters<typeof one>[1],
      root,
    ) as JsonRecord | null | undefined);
    if (runs.some((r) => !r)) {
      return {
        published_ids: [],
        unpublished: Object.fromEntries(candidates.map((c) => [c.id, '本批执行记录缺失'])),
        stability: {},
      };
    }
    const validRuns = runs.filter((r): r is JsonRecord => Boolean(r));
    const sourceChecks: SourceCheckCache = new Map();
    const runInspectionCache: RunInspectionCache = new Map();
    const stabilityLedger = readStabilityLedger(projectId, root);
    const current: Record<string, CaseLike> = Object.fromEntries(projects.cases(projectId, { activeOnly: false, root }).map((c) => [c.id, c as CaseLike]));
    const definitions: Record<string, CaseLike> = { ...current, ...Object.fromEntries(candidates.map((c) => [c.id, c])) };
    const candidateIds = new Set(candidates.map((c) => c.id));
    const required = new Set(executionInputs.buildPlan([...candidateIds].sort(), definitions).map(([id]) => id));
    const { reasons, stabilityReports } = qualifyRequiredCases({
      projectId, required, definitions, candidateIds, runs: validRuns, repetitions,
      recordingObservations, coldApi, policyByCase, taskStateMod,
      stabilityLedger, sourceChecks, runInspectionCache, root,
    });
    const eligible = new Set([...required].filter((id) => !Object.hasOwn(reasons, id)));
    const initialChosen = dependencyClosure(definitions, new Set([...candidateIds].filter((id) => !Object.hasOwn(reasons, id))), eligible, reasons);
    const { finalChosen, conflict } = saveQualifiedCases({
      projectId, candidates, current, definitions, chosen: initialChosen, expectedHashes, orderedCandidates, runs: validRuns, reasons,
      sourceChecks, runInspectionCache, root,
    });
    if (validRuns.every((r) => FINISHED.includes(String(r.status)))) {
      persistStabilityReports(projectId, candidateIds, stabilityReports, finalChosen, reasons, root, stabilityLedger);
    }
    const unpublished = Object.fromEntries(Object.entries(reasons).filter(([id]) => candidateIds.has(id)));
    return { published_ids: [...finalChosen].sort(), unpublished, conflict, stability: stabilityReports };
  }), root);
}

function publishAuthInternal(task: CandidateTask, published: Set<string>, root: string = workspace()): void {
  const current = projects.auth(task.project_id, root);
  if (stableJson(current) !== stableJson(task.original_auth) && stableJson(current) !== stableJson(task.published_auth ?? null)) return;
  const configured: JsonRecord = structuredClone(current);
  for (const key of ['ui_case', 'api_case', 'api_check_case']) {
    const val = task.auth[key];
    if (typeof val === 'string' && published.has(val)) configured[key] = val;
  }
  if (stableJson(configured) !== stableJson(current)) projects.setAuth(task.project_id, configured, root);
  task.published_auth = configured;
}

export function noteCompletionFailure(runId: string): number {
  const attempts = (completionBackoff.get(runId)?.[0] ?? 0) + 1;
  const delay = Math.min(60.0, 2 ** Math.min(attempts - 1, 6));
  completionBackoff.set(runId, [attempts, performance.now() / 1000 + delay]);
  return delay;
}

export function clearCompletionFailure(runId: string): void {
  completionBackoff.delete(runId);
}

const KB_PREFIX_NAV_ACTIONS = new Set(['click', 'frame_enter', 'frame_exit', 'hover', 'wait_visible', 'wait_hidden']);

function extractOverlaySelectorFromText(text: unknown): string {
  const raw = String(text || '');
  const m = /[（(]([^）)]+)[）)]/.exec(raw);
  return m?.[1] ? m[1].trim() : '';
}

function extractLeadingNavPrefixForKb(caseObj: CaseLike): JsonRecord[] {
  const ext = asRecord(caseObj?.extensions) ? caseObj.extensions : {};
  const auto = asRecord(ext.automation) ? ext.automation : {};
  const actions = Array.isArray(auto.actions) ? auto.actions : [];
  const prefix: JsonRecord[] = [];
  for (const step of actions) {
    if (!asRecord(step) || Object.hasOwn(step, 'assertion') || !KB_PREFIX_NAV_ACTIONS.has(String(step.action))) break;
    prefix.push(step);
  }
  return prefix;
}

function extractPostLoginModalFromCase(caseObj: CaseLike): { dismiss_text: string; dismiss_selector: string } | null {
  const ext = asRecord(caseObj?.extensions) ? caseObj.extensions : {};
  const auto = asRecord(ext.automation) ? ext.automation : {};
  const actions = Array.isArray(auto.actions) ? auto.actions : [];
  let submitIdx = -1;
  for (let i = 0; i < actions.length; i += 1) {
    const act = actions[i];
    if (asRecord(act) && ['fill', 'type', 'captcha'].includes(String(act.action))) submitIdx = i;
  }
  if (submitIdx < 0) return null;
  const tail = actions.slice(submitIdx + 2).find((s) => asRecord(s) && s.action === 'click' && ir.locators(s).length > 0);
  if (!tail) return null;
  const loc = ir.locators(tail)[0] as JsonRecord | undefined;
  return {
    dismiss_text: loc?.by === 'text' || loc?.by === 'role' ? String(loc.name || loc.value || '') : '',
    dismiss_selector: loc?.by === 'css' ? String(loc.value || '') : '',
  };
}

export function distillCandidateOutcomeToKb(
  task: CandidateTask,
  batch: CandidateBatch,
  res: CandidatePublication | null | undefined,
  { root = workspace(), kbMod = knowledgeSync }: { root?: string; kbMod?: KbModLike | null } = {},
): void {
  if (!task?.project_id || !kbMod) return;
  const projectId = task.project_id;
  const publishedSet = new Set(Array.isArray(res?.published_ids) ? res.published_ids : []);
  const unpublished = asRecord(res?.unpublished) ? res.unpublished : {};
  const batchIds = new Set(Array.isArray(batch?.case_ids) ? batch.case_ids : []);
  const batchCases = (task.cases ?? []).filter((c) => !batchIds.size || batchIds.has(c.id));

  for (const c of batchCases) {
    const ext = asRecord(c.extensions) ? c.extensions : {};
    const auto = asRecord(ext.automation) ? ext.automation : {};
    if (publishedSet.has(c.id)) {
      const isUiLogin = task.auth?.ui_case === c.id || Boolean(ext.as_login);
      if (isUiLogin && typeof kbMod.distillLoginFlow === 'function') {
        try {
          kbMod.distillLoginFlow(projectId, {
            entryUrl: String(auto.start_url || ''),
            finalLoginUrl: String(auto.start_url || ''),
            landedUrl: String(ext.login_landing_path || auto.landed_url || ''),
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
            const frameLocs = Array.isArray(frameStep?.locators) ? frameStep.locators : [];
            const firstFrameLoc = asRecord(frameLocs[0]) ? frameLocs[0] : {};
            const navPrefix = asRecord(ext.nav_prefix) ? ext.nav_prefix : {};
            const frameSelector = String(firstFrameLoc.value || navPrefix.frame_selector || '');
            const route = String(navPrefix.route || frameStep?.frame_url || auto.start_url || '');
            kbMod.distillNavPrefix(projectId, {
              route,
              module: String(c.module || ''),
              prefixActions,
              frameSelector,
              entryUrl: String(auto.start_url || ''),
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
          ? one(
              'SELECT reason, detail FROM results WHERE run_id = ? AND case_id = ? ORDER BY id DESC LIMIT 1',
              [lastRunId, c.id] as unknown as Parameters<typeof one>[1],
              root,
            ) as JsonRecord | null | undefined
          : null;
        let detail: JsonRecord | null = null;
        try {
          const parsedDetail = row?.detail ? (typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail) : null;
          detail = asRecord(parsedDetail) ? parsedDetail : null;
        } catch {
          detail = null;
        }
        const steps = Array.isArray(detail?.steps) ? detail.steps : [];
        const failedStep = steps.find((s) => asRecord(s) && s.status === 'failed') as JsonRecord | undefined;
        const note = String(unpublished[c.id] || row?.reason || '').trim();
        const actions = Array.isArray(auto.actions) ? auto.actions : [];
        const frameAction = actions.find((s) => asRecord(s) && s.action === 'frame_enter') as JsonRecord | undefined;
        const frameLocs = Array.isArray(frameAction?.locators) ? frameAction.locators : [];
        const firstFrameLoc = asRecord(frameLocs[0]) ? frameLocs[0] : {};
        kbMod.distillFailureQuirk(projectId, {
          route: String(auto.start_url || ''),
          frame: String(frameAction?.frame_url || firstFrameLoc.value || ''),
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

export function receipt(runId: string, rootDir: string = workspace()): JsonRecord | null {
  const linkFile = join(rootFolder(rootDir), 'run-links', `${runId}.json`);
  if (!isFile(linkFile)) return null;
  const link = readJsonStrict(linkFile) as JsonRecord;
  const task = read(String(link.candidate_id), rootDir);
  const batch = task.batches.find((item) => item.id === link.batch_id)!;
  return { candidate_id: task.id, batch_id: batch.id, ...batch.publication };
}

function appendReadyBatchRuns(batch: CandidateBatch, nowSec: number, pending: JsonRecord[], rootDir: string): void {
  if (batch.publication?.complete || !batch.run_ids?.length) return;
  const runs = batch.run_ids.map((id) => one(
    'SELECT * FROM runs WHERE id = ?',
    [id] as unknown as Parameters<typeof one>[1],
    rootDir,
  ) as JsonRecord | null | undefined);
  if (!runs.every((r) => r && FINISHED.includes(String(r.status)))) return;
  for (const r of runs) {
    if (r && nowSec >= (completionBackoff.get(String(r.id))?.[1] ?? 0)) pending.push(r);
  }
}

export function pendingCompletions(rootDir: string = workspace()): JsonRecord[] {
  const pending: JsonRecord[] = [];
  const nowSec = performance.now() / 1000;
  for (const task of listCandidateTasks(rootDir)) {
    if (task.superseded_by) continue;
    for (const batch of task.batches ?? []) {
      appendReadyBatchRuns(batch, nowSec, pending, rootDir);
    }
  }
  return pending;
}

export function designBindings(
  run: JsonRecord,
  planCase: string | null = null,
  { runner = null, sourceChecks = null, root = workspace() }: {
    runner?: RunnerModLike | null;
    sourceChecks?: SourceCheckCache | null;
    root?: string;
  } = {},
): [unknown, CaseLike, string][] {
  const manifest = executionInputs.load(
    run,
    { sourceChecks, root } as unknown as Parameters<typeof executionInputs.load>[1],
  );
  const bindings: [unknown, CaseLike, string][] = [];
  const resolvePlanFolder = (val: unknown): string => (runner?.planFolder ? runner.planFolder(val) : resolveDataRef(val, root));
  for (const [id, prerequisite] of executionInputs.buildPlan(manifest.selected, manifest.cases)) {
    const c = manifest.cases[id] as CaseLike;
    const ext = asRecord(c.extensions) ? c.extensions : {};
    const doc = asRecord(ext.test_case_document) ? ext.test_case_document : {};
    const source = asRecord(doc.source) ? doc.source : {};
    const designId = source.kind === 'case_plan' ? source.case_id : (c.kind === 'ui' && !prerequisite ? planCase : null);
    if (designId) {
      const folder = resolvePlanFolder(source.file || run.plan_path);
      bindings.push([designId, c, String(folder).toLowerCase().endsWith('.xlsx') ? join(folder, '..') : folder]);
    }
  }
  return bindings;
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
      for (const item of Array.isArray(bound) ? bound : [bound]) receipts.push(item);
    }
  } else {
    for (const [designId, c, folder] of bindings) {
      receipts.push(plan.bindExecution(designId, String(run.project_id), c, run.id, { folder, candidateId, sync: false }));
      folders.add(folder);
    }
  }
  if (sync) for (const folder of folders) plan.sync({ quiet: true, folder, runId: run.id });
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
    for (const dep of projects.dependsOn(item)) stack.push(dep);
    const ext = asRecord(item?.extensions) ? item.extensions : {};
    const postconditions = Array.isArray(ext.postconditions) ? ext.postconditions : [];
    for (const post of postconditions) stack.push(String(post));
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
          for (const id of targets) preparationErrors[id] = msg;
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
          for (const id of ready) preparationErrors[id] = msg;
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
    for (const cid of caseIdSet) if (!selectedSet.has(cid)) throw new Error('选择包含不在当前候选任务中的用例');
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
      for (const id of job.ready) batch.preparation_errors[id] = msg;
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

  for (const run of prepared) await withWorkspace(root, () => runnerMod.enqueue(run));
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

function resolveCandidateStatus(isRunning: boolean, isBlocked: boolean, isFailed: boolean): string {
  if (isRunning) return 'pending';
  if (isBlocked) return 'blocked';
  return isFailed ? 'failed' : 'pending';
}

function lastBatchAndRunId(task: CandidateTask): { batch: CandidateBatch | null; lastRunId: string | null } {
  const batch = Array.isArray(task.batches) && task.batches.length ? (task.batches.at(-1) ?? null) : null;
  const runIds = Array.isArray(batch?.run_ids) ? batch.run_ids : [];
  return { batch, lastRunId: runIds.length ? (runIds.at(-1) ?? null) : null };
}

function queryLastRunAndResult(lastRunId: string | null, caseId: string, root: string): {
  lastRun: JsonRecord | null;
  lastResult: JsonRecord | null;
} {
  if (!lastRunId) return { lastRun: null, lastResult: null };
  return {
    lastRun: (one(
      'SELECT status, reason, started_at FROM runs WHERE id = ?',
      [lastRunId] as unknown as Parameters<typeof one>[1],
      root,
    ) as JsonRecord | null | undefined) ?? null,
    lastResult: (one(
      'SELECT status, reason, started_at FROM results WHERE run_id = ? AND case_id = ? ORDER BY id DESC LIMIT 1',
      [lastRunId, caseId] as unknown as Parameters<typeof one>[1],
      root,
    ) as JsonRecord | null | undefined) ?? null,
  };
}

interface CandidateRunMeta {
  candidate_status: string;
  stability_grade: string;
  unpublished_reason: string;
  last_run_id: string | null;
  last_run_at: unknown;
  last_status: unknown;
  published_in_batch: boolean;
}

function candidateRunMeta(task: CandidateTask, caseId: string, root: string): CandidateRunMeta {
  const { batch, lastRunId } = lastBatchAndRunId(task);
  const pub = batch?.publication || null;
  const { lastRun, lastResult } = queryLastRunAndResult(lastRunId, caseId, root);
  const unpublishedReason = String(pub?.unpublished?.[caseId] || lastResult?.reason || lastRun?.reason || '').trim();
  const isRunning = pub?.complete === false || ['Queued', 'Running'].includes(String(lastRun?.status ?? ''));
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

function isLoginCandidate(task: CandidateTask | null | undefined, caseObj: CaseLike | null | undefined): boolean {
  const authKey = caseObj?.kind === 'api' ? 'api_case' : 'ui_case';
  return Boolean(task?.auth?.[authKey] && task.auth[authKey] === caseObj?.id);
}

interface ProjectMeta {
  active: Set<string> | null;
  name: string;
  pubLogin: Record<string, boolean>;
}

function projectMetaLookup(root: string): (projectId: string) => ProjectMeta {
  const activeIds = new Map<string, Set<string> | null>();
  const names = new Map<string, string>();
  const publishedLogin = new Map<string, Record<string, boolean>>();
  return (projectId: string): ProjectMeta => {
    if (!activeIds.has(projectId)) {
      const row = one(
        'SELECT id, name FROM projects WHERE id = ?',
        [projectId] as unknown as Parameters<typeof one>[1],
        root,
      ) as JsonRecord | null | undefined;
      if (!row) {
        activeIds.set(projectId, null);
        names.set(projectId, projectId);
        publishedLogin.set(projectId, { ui: false, api: false });
      } else {
        const active = new Set(projects.cases(projectId, { root }).map((c) => c.id));
        const auth = projects.auth(projectId, root);
        activeIds.set(projectId, active);
        names.set(projectId, String(row.name || projectId));
        publishedLogin.set(projectId, {
          ui: Boolean(auth?.ui_case && active.has(String(auth.ui_case))),
          api: Boolean(auth?.api_case && active.has(String(auth.api_case))),
        });
      }
    }
    return {
      active: activeIds.get(projectId) ?? null,
      name: names.get(projectId) ?? projectId,
      pubLogin: publishedLogin.get(projectId) ?? { ui: false, api: false },
    };
  };
}

function candidateRowState(meta: CandidateRunMeta): { lifecycle: string; outcome: string; current: boolean } {
  if (meta.candidate_status === 'pending') return { lifecycle: 'active', outcome: 'not_run', current: true };
  return { lifecycle: 'settled', outcome: meta.candidate_status === 'blocked' ? 'blocked' : 'fail', current: true };
}

export function findStagedLogin(
  projectId: string,
  kind: string = 'ui',
  rootDir: string = workspace(),
): { task: CandidateTask; candidate_id: string; case_id: string; case_obj: CaseLike } | null {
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

export function listPendingStaged(projectId: string, rootDir: string = workspace()): CandidateTask[] {
  return listCandidateTasks(rootDir)
    .filter((t) => t.project_id === projectId && !t.superseded_by && (!Array.isArray(t.batches) || t.batches.length === 0))
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
}

export function projectCandidateCases(projectId: string, rootDir: string = workspace()): CaseLike[] {
  return listCandidateTasks(rootDir)
    .filter((t) => t.project_id === projectId && !t.superseded_by)
    .flatMap((t) => (Array.isArray(t.cases) ? t.cases : []));
}

export function discard(candidateId: string, { root = workspace() }: { root?: string } = {}): void {
  const projectId = read(candidateId, root).project_id;
  withProjectLock(projectId, () => {
    const task = read(candidateId, root);
    if (!task.superseded_by) executionInputs.writeJson(candidateFile(candidateId, root), { ...task, superseded_by: 'discarded' });
  }, root);
}

export function linkSuperseded(oldCandidateId: string, newCandidateId: string, { root = workspace() }: { root?: string } = {}): void {
  if (!oldCandidateId || !newCandidateId || oldCandidateId === newCandidateId) return;
  try {
    const task = read(oldCandidateId, root);
    executionInputs.writeJson(candidateFile(oldCandidateId, root), { ...task, superseded_by: newCandidateId });
  } catch { /* Ignore if prior candidate file was cleaned up. */ }
}

function removeDiscardedFromProject(projectId: string, caseIds: Set<string>, root: string): void {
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

export function discardCases(
  items: readonly { candidate_id: string; case_id: string }[],
  { root = workspace() }: { root?: string } = {},
): { deleted: { project_id: string; case_id: string }[]; errors: { candidate_id: string; case_id: string; message: string }[] } {
  const deleted: { project_id: string; case_id: string }[] = [];
  const errors: { candidate_id: string; case_id: string; message: string }[] = [];
  const byProject = new Map<string, Set<string>>();
  for (const { candidate_id: candidateId, case_id: caseId } of items) {
    try {
      const projectId = read(candidateId, root).project_id;
      if (!byProject.has(projectId)) byProject.set(projectId, new Set());
      byProject.get(projectId)!.add(caseId);
    } catch (error: unknown) {
      errors.push({ candidate_id: candidateId, case_id: caseId, message: error instanceof Error ? error.message : String(error) });
    }
  }
  for (const [projectId, caseIds] of byProject) {
    removeDiscardedFromProject(projectId, caseIds, root);
    for (const caseId of caseIds) deleted.push({ project_id: projectId, case_id: caseId });
  }
  return { deleted, errors };
}

export function restage(candidateId: string, { root = workspace() }: { root?: string } = {}): CandidateTask | null {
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

export function resumable(
  projectId: string,
  { caseIds = null, root = workspace() }: { caseIds?: Set<string> | null; root?: string } = {},
): { task: CandidateTask; run_ids: string[]; retry_ids: string[] } | null {
  const active = new Set(projects.cases(projectId, { root }).map((c) => c.id));
  const tasks = listCandidateTasks(root)
    .filter((t) => t.project_id === projectId && !t.superseded_by && Array.isArray(t.batches) && t.batches.length > 0)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  for (const task of tasks) {
    if (caseIds && !task.cases.some((c) => caseIds.has(c.id))) continue;
    const lastBatch = task.batches.at(-1);
    const runIds = Array.isArray(lastBatch?.run_ids) ? lastBatch.run_ids : [];
    const inFlight = runIds.some((id) => ['Queued', 'Running'].includes(String(
      (one('SELECT status FROM runs WHERE id = ?', [id] as unknown as Parameters<typeof one>[1], root) as JsonRecord | null | undefined)?.status ?? '',
    )));
    if (inFlight) return { task, run_ids: runIds, retry_ids: [] };
    if (task.batches.length >= MAX_VERIFY_BATCHES) continue;
    const retryIds = task.cases
      .filter((c) => (!caseIds || caseIds.has(c.id)) && !active.has(c.id) && candidateRunMeta(task, c.id, root).candidate_status === 'blocked')
      .map((c) => c.id);
    if (retryIds.length) return { task, run_ids: [], retry_ids: retryIds };
  }
  return null;
}

function rewriteLoginDeps(caseObj: CaseLike, rewrites: Map<string, string>): CaseLike {
  if (!rewrites.size) return caseObj;
  const next = structuredClone(caseObj);
  const mapList = (arr: unknown[]): string[] => [...new Set(arr.map((id) => {
    const s = String(id);
    return rewrites.get(s) ?? s;
  }))];
  if (Array.isArray(next.depends_on)) next.depends_on = mapList(next.depends_on);
  if (asRecord(next.extensions) && Array.isArray(next.extensions.depends_on)) {
    next.extensions.depends_on = mapList(next.extensions.depends_on);
  }
  return next;
}

function expandRequiredStagedIds(allTasks: CandidateTask[], caseIds: Iterable<string>): Set<string> {
  const required = new Set(caseIds);
  const owners = new Map<string, CandidateTask>(allTasks.flatMap((task) => task.cases.map((c) => [c.id, task] as [string, CandidateTask])));
  for (const id of required) {
    for (const c of owners.get(id)?.cases ?? []) {
      for (const dep of projects.dependsOn(c)) required.add(dep);
    }
  }
  return required;
}

function absorbStagedCase(
  task: CandidateTask,
  rawCase: CaseLike,
  casesMap: Map<string, CaseLike>,
  mergedAuth: JsonRecord,
  loginByKind: Record<string, string>,
  rewrites: Map<string, string>,
): void {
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

function mergePendingCaseList(pending: CandidateTask[], projectId: string, root: string): { mergedCases: CaseLike[]; mergedAuth: JsonRecord } {
  const casesMap = new Map<string, CaseLike>();
  const mergedAuth: JsonRecord = { ...projects.auth(projectId, root) };
  const loginByKind: Record<string, string> = {};
  const rewrites = new Map<string, string>();
  for (const task of pending) {
    for (const rawCase of task.cases ?? []) {
      absorbStagedCase(task, rawCase, casesMap, mergedAuth, loginByKind, rewrites);
    }
  }
  return { mergedCases: [...casesMap.values()], mergedAuth };
}

export function mergePending(
  projectId: string,
  { caseIds = null, root = workspace() }: { caseIds?: Iterable<string> | null; root?: string } = {},
): CandidateTask | null {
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
    const source = { kind: 'verify_pending', submission_id: hexId(), merged_ids: pending.map((t) => t.id) };
    const mergedTask = stage(projectId, mergedCases, mergedAuth, source, { root });
    for (const task of pending) {
      executionInputs.writeJson(candidateFile(task.id, root), { ...task, superseded_by: mergedTask.id });
    }
    return mergedTask;
  }, root);
}

function buildUnpublishedItem(pid: string, name: string, task: CandidateTask, c: CaseLike, meta: CandidateRunMeta): JsonRecord {
  const ext = asRecord(c.extensions) ? c.extensions : {};
  return {
    project_id: pid,
    project_name: name,
    case_id: c.id,
    kind: c.kind || 'ui',
    title: c.title || c.id,
    module: c.module || '',
    priority: c.priority || 'P1',
    category: ext.category || '',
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

function shouldSkipUnpublishedCase({
  pid, task, c, active, pubLogin, kind, seen, seenLogin,
}: {
  pid: string;
  task: CandidateTask;
  c: CaseLike;
  active: Set<string>;
  pubLogin: Record<string, boolean>;
  kind: string | null;
  seen: Set<string>;
  seenLogin: Set<string>;
}): boolean {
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

function collectTaskUnpublishedItems({
  task, pid, active, name, pubLogin, kind, seen, seenLogin, items, root,
}: {
  task: CandidateTask;
  pid: string;
  active: Set<string>;
  name: string;
  pubLogin: Record<string, boolean>;
  kind: string | null;
  seen: Set<string>;
  seenLogin: Set<string>;
  items: JsonRecord[];
  root: string;
}): void {
  for (const c of task.cases ?? []) {
    if (shouldSkipUnpublishedCase({ pid, task, c, active, pubLogin, kind, seen, seenLogin })) continue;
    const meta = candidateRunMeta(task, c.id, root);
    if (!meta.published_in_batch) items.push(buildUnpublishedItem(pid, name, task, c, meta));
  }
}

export function listUnpublished({
  projectIds = null,
  kind = null,
  root = workspace(),
}: {
  projectIds?: string[] | null;
  kind?: string | null;
  root?: string;
} = {}): JsonRecord[] {
  const filterProjects = Array.isArray(projectIds) && projectIds.length ? new Set(projectIds) : null;
  const tasks = listCandidateTasks(root)
    .filter((t) => !t.superseded_by)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  const lookup = projectMetaLookup(root);
  const seen = new Set<string>();
  const seenLogin = new Set<string>();
  const items: JsonRecord[] = [];
  for (const task of tasks) {
    const pid = task?.project_id;
    if (!pid || (filterProjects && !filterProjects.has(pid))) continue;
    const { active, name, pubLogin } = lookup(pid);
    if (active) collectTaskUnpublishedItems({ task, pid, active, name, pubLogin, kind, seen, seenLogin, items, root });
  }
  return items;
}

export function getCandidateCase(
  candidateId: string,
  caseId: string,
  { root = workspace() }: { root?: string } = {},
): JsonRecord {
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

function cleanDefectCandidateForRetest(rawCase: CaseLike): CaseLike {
  const copy = structuredClone(rawCase);
  if (asRecord(copy.extensions) && Object.hasOwn(copy.extensions, 'recording_result')) {
    Reflect.deleteProperty(copy.extensions, 'recording_result');
  }
  copy.lifecycle = 'active';
  return copy;
}

export function retestableDefectCandidates(
  projectId: string,
  { caseIds = null, root = workspace() }: { caseIds?: string[] | null; root?: string } = {},
): CaseLike[] {
  if (!projectId) return [];
  const activeIds = new Set(projects.cases(projectId, { activeOnly: true, root }).map((c) => c.id));
  const wantedIds = Array.isArray(caseIds) && caseIds.length > 0 ? new Set(caseIds) : null;
  const tasks = listCandidateTasks(root)
    .filter((t) => t.project_id === projectId && !t.superseded_by)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  const chosenById = new Map<string, CaseLike>();
  for (const task of tasks) {
    for (const rawCase of task.cases ?? []) {
      if (!asRecord(rawCase) || !rawCase.id || activeIds.has(rawCase.id) || chosenById.has(rawCase.id)) continue;
      if (isLoginCandidate(task, rawCase)) continue;
      const ext = asRecord(rawCase.extensions) ? rawCase.extensions : {};
      const recordingResult = asRecord(ext.recording_result) ? ext.recording_result : {};
      const isDefect = recordingResult.status === 'Fail';
      if (!isDefect && (!wantedIds?.has(rawCase.id))) continue;
      if (wantedIds && !wantedIds.has(rawCase.id)) continue;
      const cleaned = cleanDefectCandidateForRetest(rawCase);
      if (!ir.is_replayable(cleaned)) continue;
      chosenById.set(cleaned.id, cleaned);
    }
  }
  return [...chosenById.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function markPromotedCandidatesSuperseded(projectId: string, promotedIds: Set<string>, root: string): void {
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

export function promoteRetestedCandidates(
  run: JsonRecord | null | undefined,
  { root = workspace() }: { root?: string } = {},
): { promoted_ids: string[] } {
  if (!asRecord(run) || !run.id || !run.project_id) return { promoted_ids: [] };
  if (['candidate', 'login', 'stability_observation'].includes(String(run.trigger || ''))) {
    return { promoted_ids: [] };
  }
  const projectId = String(run.project_id);
  return withProjectLock(projectId, () => {
    const candidates = retestableDefectCandidates(projectId, { root });
    if (!candidates.length) return { promoted_ids: [] };
    const passRows = queryRows(
      "SELECT case_id, status, detail FROM results WHERE run_id = ? AND prerequisite = 0 AND status = 'Pass'",
      [run.id] as unknown as Parameters<typeof queryRows>[1],
      root,
    ) as JsonRecord[];
    const passedSet = new Set<string>();
    for (const row of passRows) {
      let detail: JsonRecord = {};
      try {
        const parsed = typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail ?? {});
        detail = asRecord(parsed) ? parsed : {};
      } catch {
        detail = {};
      }
      const total = Number(detail?.assertions_total ?? 0);
      const passed = Number(detail?.assertions_passed ?? 0);
      if (total > 0 && passed === total) passedSet.add(String(row.case_id));
    }
    const toPromote = candidates.filter((c) => passedSet.has(c.id));
    if (!toPromote.length) return { promoted_ids: [] };
    projects.saveCases(projectId, toPromote, { root });
    const promotedSet = new Set(toPromote.map((c) => c.id));
    markPromotedCandidatesSuperseded(projectId, promotedSet, root);
    const ledger = readStabilityLedger(projectId, root);
    const stamp = now();
    for (const c of toPromote) {
      applyStabilityLedgerEntry(
        ledger,
        projectId,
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
    executionInputs.writeJson(stabilityFile(projectId, root), ledger);
    logInfo('task', 'candidate.retest_promoted', {
      project_id: projectId,
      run_id: run.id,
      meta: { promoted_ids: [...promotedSet] },
    });
    return { promoted_ids: [...promotedSet] };
  }, root);
}

export const complete_run = completeRun;
export const pending_completions = pendingCompletions;
export const design_bindings = designBindings;
export const note_completion_failure = noteCompletionFailure;
