// 9-state task lifecycle state machine, SQLite-backed design persistence, idempotency, and per-task isolation.
import { textOrEmpty } from '../core/text.mts';
import {
  databasePath,
  hasTable,
  init as initDatabase,
  now,
  transaction,
  withConnection,
} from '../database.mts';
import { isFile, isRecord, sha256, stableJson } from '../files.mts';
import { withNamedLock } from '../locking.mts';
import { workspace } from '../paths.mts';
import * as taskContext from '../task-context.mts';
import { type CoverageMode, COVERAGE_MODES, detectCoverageMode } from './workflow-gate.mts';

export const PHASES = Object.freeze({
  INITIALIZED: 'INITIALIZED',
  DISCOVERING: 'DISCOVERING',
  DESIGNING: 'DESIGNING',
  REVIEWING: 'REVIEWING',
  READY: 'READY',
  EXECUTING: 'EXECUTING',
  VERIFYING: 'VERIFYING',
  AUDITING: 'AUDITING',
  COMPLETED: 'COMPLETED',
} as const);

export type LifecyclePhase = (typeof PHASES)[keyof typeof PHASES];

export interface DesignPlan {
  features: Record<string, unknown>[];
  scenarios: Record<string, unknown>[];
  cases: Record<string, unknown>[];
  out_of_scope: unknown[];
  case_lineage: Record<string, unknown>;
}

export interface VerificationEvidence {
  case_id: string;
  status: string;
  design_version: number | string | null;
  design_hash: string | null;
  case_hash: string | null;
  assertion_verified: boolean;
  cold_replay: boolean;
  verified_at: string;
}

export interface LifecycleRecord {
  schema: number;
  project_id: string;
  task_id: string;
  session: string;
  phase: LifecyclePhase;
  active_case_id: string | null;
  design_id: string | null;
  design_version: number | string | null;
  design_hash: string | null;
  frozen_at: string | null;
  discovery_round: number;
  incremental_discovery: boolean;
  coverage_mode?: CoverageMode;
  verifications: Record<string, unknown>;
  design: DesignPlan;
  history: Record<string, unknown>[];
  created_at: string | null;
  updated_at: string | null;
}

export interface ResolvedLifecycleScope extends Record<string, unknown> {
  scopeKey: string;
  taskId: string;
  session: string;
  root: string;
}

interface CodedError extends Error {
  code?: string;
}

interface SqliteStatement {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}

interface SqliteConnection {
  prepare(sql: string): SqliteStatement;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}

function isLifecyclePhase(value: unknown): value is LifecyclePhase {
  return typeof value === 'string' && Object.hasOwn(PHASES, value);
}

export const VALID_TRANSITIONS: Readonly<Record<LifecyclePhase, readonly LifecyclePhase[]>> = Object.freeze({
  [PHASES.INITIALIZED]: Object.freeze([PHASES.DISCOVERING]),
  [PHASES.DISCOVERING]: Object.freeze([PHASES.DESIGNING]),
  [PHASES.DESIGNING]: Object.freeze([PHASES.REVIEWING]),
  [PHASES.REVIEWING]: Object.freeze([PHASES.READY, PHASES.DESIGNING]),
  [PHASES.READY]: Object.freeze([PHASES.EXECUTING, PHASES.DISCOVERING, PHASES.DESIGNING]),
  [PHASES.EXECUTING]: Object.freeze([PHASES.VERIFYING, PHASES.DISCOVERING, PHASES.DESIGNING]),
  [PHASES.VERIFYING]: Object.freeze([
    PHASES.AUDITING,
    PHASES.EXECUTING,
    PHASES.DISCOVERING,
    PHASES.DESIGNING,
  ]),
  [PHASES.AUDITING]: Object.freeze([
    PHASES.COMPLETED,
    PHASES.EXECUTING,
    PHASES.DISCOVERING,
    PHASES.DESIGNING,
  ]),
  [PHASES.COMPLETED]: Object.freeze([]),
});

const INCREMENTAL_ROLLBACK_ORIGINS = new Set<string>([
  PHASES.EXECUTING,
  PHASES.VERIFYING,
  PHASES.AUDITING,
]);

const INCREMENTAL_ROLLBACK_TARGETS = new Set<string>([PHASES.DISCOVERING, PHASES.DESIGNING]);

const FROZEN_REQUIRED_PHASES = new Set<string>([
  PHASES.READY,
  PHASES.EXECUTING,
  PHASES.VERIFYING,
  PHASES.AUDITING,
  PHASES.COMPLETED,
]);

const PASS_STATUSES = new Set(['pass', 'passed', '通过']);

const SAFE_KEY_RE = /[^A-Za-z0-9._-]/g;
const DESIGN_APPEND_HOST = 'design.append';
const VOLATILE_CASE_KEYS = new Set([
  'status',
  'note',
  'replay',
  'execution_source',
  'needs_reverify',
  'reverify_reason',
  'updated_at',
  'created_at',
]);

function cleanStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function sha256Hex(value: unknown): string {
  const text = typeof value === 'string' ? value : stableJson(value);
  return sha256(text);
}

function normalizeProjectId(projectId: unknown): string {
  const id = cleanStr(projectId);
  if (!id) throw new Error('projectId must be a non-empty string');
  return id;
}

function safeLockToken(projectId: unknown, scopeKey: unknown): string {
  const p = normalizeProjectId(projectId).replace(SAFE_KEY_RE, '_');
  const s = String(scopeKey || 'default').replace(SAFE_KEY_RE, '_');
  return `${p}__${s}`;
}

export function resolveLifecycleScope(
  arg1: string | Record<string, unknown> = {},
  arg2: Record<string, unknown> = {},
): ResolvedLifecycleScope {
  const base: Record<string, unknown> =
    typeof arg1 === 'string'
      ? { ...(isPlainRecord(arg2) ? arg2 : {}), taskId: arg1, session: arg1 }
      : isPlainRecord(arg1)
        ? arg1
        : {};
  const explicitTask = cleanStr(base.taskId ?? base.task_id);
  const explicitSess = cleanStr(
    base.session
      ?? base.sessionId
      ?? base.session_id
      ?? base.taskSessionId
      ?? base.task_session_id
      ?? base.hostSessionId
      ?? base.host_session_id,
  );
  const ambientSess = cleanStr(taskContext.sessionId());
  const scopeKey = explicitTask || explicitSess || ambientSess || 'default';
  const root = typeof base.root === 'string' ? base.root : String(base.root ?? workspace());
  return {
    ...base,
    scopeKey,
    taskId: explicitTask || scopeKey,
    session: explicitSess || ambientSess || scopeKey,
    root,
  };
}

function emptyDesignPlan(): DesignPlan {
  return {
    features: [],
    scenarios: [],
    cases: [],
    out_of_scope: [],
    case_lineage: {},
  };
}

function hydrateDesignPlan(raw: unknown): DesignPlan {
  if (!isPlainRecord(raw)) return emptyDesignPlan();
  return {
    features: Array.isArray(raw.features) ? raw.features.filter(isPlainRecord) : [],
    scenarios: Array.isArray(raw.scenarios) ? raw.scenarios.filter(isPlainRecord) : [],
    cases: Array.isArray(raw.cases) ? raw.cases.filter(isPlainRecord) : [],
    out_of_scope: Array.isArray(raw.out_of_scope) ? raw.out_of_scope : [],
    case_lineage: isPlainRecord(raw.case_lineage) ? { ...raw.case_lineage } : {},
  };
}

function defaultLifecycle(
  projectId: string,
  { taskId = 'default', session = 'default' }: { taskId?: string; session?: string } = {},
): LifecycleRecord {
  return {
    schema: 2,
    project_id: projectId,
    task_id: taskId,
    session,
    phase: PHASES.INITIALIZED,
    active_case_id: null,
    design_id: null,
    design_version: null,
    design_hash: null,
    frozen_at: null,
    discovery_round: 0,
    incremental_discovery: false,
    verifications: {},
    design: emptyDesignPlan(),
    history: [],
    created_at: null,
    updated_at: null,
  };
}

function resolveHydratedVersion(raw: Record<string, unknown>, base: LifecycleRecord): number | string | null {
  if (raw.design_version !== null && raw.design_version !== undefined && raw.design_version !== '') {
    const asNum = Number(raw.design_version);
    if (Number.isInteger(asNum) && asNum > 0) return asNum;
    if (typeof raw.design_version === 'string' && raw.design_version.trim() !== '0') {
      return raw.design_version.trim();
    }
  }
  return base.design_version;
}

function isCoverageMode(value: unknown): value is CoverageMode {
  return typeof value === 'string' && (COVERAGE_MODES as readonly string[]).includes(value);
}

function hydrateLifecycle(
  projectId: string,
  raw: unknown,
  scope: { taskId?: string; session?: string },
): LifecycleRecord {
  const base = defaultLifecycle(projectId, scope);
  if (!isPlainRecord(raw)) return base;
  const phase: LifecyclePhase = isLifecyclePhase(raw.phase) ? raw.phase : base.phase;
  const round = raw.discovery_round;
  const coverageMode = isCoverageMode(raw.coverage_mode) ? raw.coverage_mode : undefined;
  return {
    ...base,
    task_id: cleanStr(raw.task_id) || base.task_id,
    session: cleanStr(raw.session) || base.session,
    phase,
    active_case_id: cleanStr(raw.active_case_id) || null,
    design_id: cleanStr(raw.design_id) || null,
    design_version: resolveHydratedVersion(raw, base),
    design_hash: cleanStr(raw.design_hash) || null,
    frozen_at: cleanStr(raw.frozen_at) || null,
    discovery_round: typeof round === 'number' && Number.isInteger(round) && round >= 0 ? round : 0,
    incremental_discovery: Boolean(raw.incremental_discovery),
    ...(coverageMode ? { coverage_mode: coverageMode } : {}),
    verifications: isPlainRecord(raw.verifications) ? structuredClone(raw.verifications) : {},
    design: hydrateDesignPlan(raw.design),
    history: Array.isArray(raw.history) ? raw.history.filter(isPlainRecord) : [],
    created_at: cleanStr(raw.created_at) || null,
    updated_at: cleanStr(raw.updated_at) || null,
  };
}

function parseSqliteLifecycleRow(row: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(row)) return null;
  let stateObj: Record<string, unknown> = {};
  if (typeof row.state_json === 'string' && row.state_json.trim()) {
    try {
      const parsed: unknown = JSON.parse(row.state_json);
      if (isPlainRecord(parsed)) stateObj = parsed;
    } catch {
      stateObj = {};
    }
  }
  const rowVersion = typeof row.design_version === 'number' ? row.design_version : Number(row.design_version);
  return {
    ...stateObj,
    project_id: row.project_id,
    phase: isLifecyclePhase(row.phase) ? row.phase : stateObj.phase,
    design_version:
      stateObj.design_version !== undefined && stateObj.design_version !== null
        ? stateObj.design_version
        : rowVersion > 0
          ? row.design_version
          : null,
    design_hash: cleanStr(row.design_hash) || cleanStr(stateObj.design_hash) || null,
    active_case_id: cleanStr(row.active_case_id) || cleanStr(stateObj.active_case_id) || null,
    updated_at: cleanStr(row.updated_at) || cleanStr(stateObj.updated_at) || null,
  };
}

function readLifecycleRow(projectId: string, scopeKey: string, root: string): Record<string, unknown> | null {
  if (!isFile(databasePath(root))) return null;
  return withConnection(
    (connection) => {
      if (!hasTable(connection, 'task_lifecycles')) return null;
      const conn = connection as SqliteConnection;
      const row = conn
        .prepare('SELECT * FROM task_lifecycles WHERE project_id = ? AND session_id = ? LIMIT 1')
        .get(projectId, scopeKey);
      return parseSqliteLifecycleRow(row);
    },
    { root, readOnly: true },
  ) as Record<string, unknown> | null;
}

function toNumericVersion(version: unknown): number {
  const num = Number(version);
  return Number.isInteger(num) && num >= 0 ? num : 0;
}

function writeLifecycleRow(record: LifecycleRecord, scopeKey: string, root: string): void {
  initDatabase(root);
  const stamp = record.updated_at || now();
  const payload = JSON.stringify({ ...record, updated_at: stamp });
  const versionCol = toNumericVersion(record.design_version);
  withConnection(
    (connection) =>
      transaction(connection, () => {
        const conn = connection as SqliteConnection;
        conn
          .prepare(
            `INSERT INTO task_lifecycles (
               project_id, session_id, phase, design_version, design_hash, active_case_id, state_json, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(project_id, session_id) DO UPDATE SET
               phase = excluded.phase,
               design_version = excluded.design_version,
               design_hash = excluded.design_hash,
               active_case_id = excluded.active_case_id,
               state_json = excluded.state_json,
               updated_at = excluded.updated_at`,
          )
          .run(
            record.project_id,
            scopeKey,
            record.phase,
            versionCol,
            record.design_hash ?? '',
            record.active_case_id ?? '',
            payload,
            stamp,
          );
      }),
    { root },
  );
}

export function canTransition(fromPhase: unknown, toPhase: unknown): boolean {
  if (!isLifecyclePhase(fromPhase) || !isLifecyclePhase(toPhase)) return false;
  const allowed = VALID_TRANSITIONS[fromPhase];
  return Array.isArray(allowed) && allowed.includes(toPhase);
}

export function getLifecycle(
  projectId: unknown,
  arg1: string | Record<string, unknown> = {},
  arg2: Record<string, unknown> = {},
): LifecycleRecord {
  const id = normalizeProjectId(projectId);
  const scope = resolveLifecycleScope(arg1, arg2);
  const raw = readLifecycleRow(id, scope.scopeKey, scope.root);
  return hydrateLifecycle(id, raw, scope);
}

function assertFrozenBeforePhase(current: LifecycleRecord, toPhase: LifecyclePhase): void {
  if (!FROZEN_REQUIRED_PHASES.has(toPhase)) return;
  const hasHash = Boolean(cleanStr(current.design_hash));
  const hasVer =
    current.design_version !== null
    && current.design_version !== undefined
    && current.design_version !== ''
    && String(current.design_version) !== '0';
  if (!hasHash || !hasVer) {
    const error: CodedError = new Error(
      `Lifecycle transition ${current.phase} -> ${toPhase} requires a frozen design (design_version & design_hash).`,
    );
    error.code = 'DESIGN_NOT_FROZEN';
    throw error;
  }
}

export function transitionPhase(
  projectId: unknown,
  toPhase: unknown,
  arg1: string | Record<string, unknown> = {},
  arg2: Record<string, unknown> = {},
): LifecycleRecord {
  const id = normalizeProjectId(projectId);
  if (!isLifecyclePhase(toPhase)) {
    throw new Error(`Invalid lifecycle phase: ${String(toPhase)}`);
  }
  const scope = resolveLifecycleScope(arg1, arg2);
  const reason = cleanStr(scope.reason);
  const metadata = isPlainRecord(scope.metadata) ? structuredClone(scope.metadata) : null;

  return withNamedLock(
    'lifecycles',
    safeLockToken(id, scope.scopeKey),
    () => {
      const current = getLifecycle(id, scope);
      if (!canTransition(current.phase, toPhase)) {
        const err: CodedError = new Error(
          `Invalid lifecycle transition for ${id} (${scope.taskId}): ${current.phase} -> ${toPhase}`,
        );
        err.code = 'INVALID_LIFECYCLE_TRANSITION';
        throw err;
      }
      assertFrozenBeforePhase(current, toPhase);
      if (toPhase === PHASES.COMPLETED && current.design.cases.length > 0) {
        const unverifiedCases: string[] = [];
        for (const c of current.design.cases) {
          const cid = cleanStr(c.case_id ?? c.id);
          if (!cid) continue;
          if (!isCaseEvidenceValid(id, cid, null, scope)) {
            unverifiedCases.push(cid);
          }
        }
        if (unverifiedCases.length > 0) {
          const err: CodedError = new Error(
            `无法流转到 COMPLETED：以下冻结用例缺少有效验证证据或证据已过期：${unverifiedCases.slice(0, 10).join('、')}`,
          );
          err.code = 'UNVERIFIED_FROZEN_CASES';
          throw err;
        }
      }

      const isRollback =
        INCREMENTAL_ROLLBACK_ORIGINS.has(current.phase)
        && INCREMENTAL_ROLLBACK_TARGETS.has(toPhase);
      const nextRound = isRollback ? current.discovery_round + 1 : current.discovery_round;
      const stamp = now();
      const entry: Record<string, unknown> = {
        from: current.phase,
        to: toPhase,
        at: stamp,
        ...(reason ? { reason } : isRollback ? { reason: 'incremental_design_rollback' } : {}),
        ...(metadata
          ? { metadata }
          : isRollback
            ? { metadata: { discovery_round: nextRound } }
            : {}),
      };
      const next: LifecycleRecord = {
        ...current,
        task_id: scope.taskId,
        session: scope.session,
        phase: toPhase,
        discovery_round: nextRound,
        incremental_discovery: isRollback
          ? true
          : toPhase === PHASES.EXECUTING
            ? false
            : current.incremental_discovery,
        history: [...current.history, entry],
        created_at: current.created_at || stamp,
        updated_at: stamp,
      };
      writeLifecycleRow(next, scope.scopeKey, scope.root);
      return next;
    },
    scope.root,
  ) as LifecycleRecord;
}

export const transitionLifecycle = transitionPhase;

function assertLifecycleMutable(current: LifecycleRecord, operation: string): void {
  if (current.phase === PHASES.COMPLETED) {
    const err: CodedError = new Error(
      `Cannot mutate design in terminal COMPLETED phase (${operation}) for ${current.project_id} (${current.task_id}).`,
    );
    err.code = 'INVALID_LIFECYCLE_TRANSITION';
    throw err;
  }
}

export function bindDesignFreeze(
  projectId: unknown,
  arg1: string | Record<string, unknown> = {},
  arg2: Record<string, unknown> = {},
): LifecycleRecord {
  const id = normalizeProjectId(projectId);
  const scope = resolveLifecycleScope(arg1, arg2);
  const designHash = cleanStr(scope.designHash ?? scope.design_hash);
  if (!designHash) throw new Error('bindDesignFreeze requires a non-empty designHash');
  const designVersion = scope.designVersion ?? scope.design_version;
  const validVersion =
    (typeof designVersion === 'number' && Number.isInteger(designVersion) && designVersion >= 1)
    || (typeof designVersion === 'string' && designVersion.trim().length > 0);
  if (!validVersion) throw new Error('bindDesignFreeze requires a valid designVersion');

  return withNamedLock(
    'lifecycles',
    safeLockToken(id, scope.scopeKey),
    () => {
      const current = getLifecycle(id, scope);
      assertLifecycleMutable(current, 'bindDesignFreeze');
      const stamp = now();
      const designPatch = isPlainRecord(scope.design) ? hydrateDesignPlan(scope.design) : current.design;
      const next: LifecycleRecord = {
        ...current,
        task_id: scope.taskId,
        session: scope.session,
        design_id: cleanStr(scope.designId ?? scope.design_id) || current.design_id,
        active_case_id: cleanStr(scope.activeCaseId ?? scope.active_case_id) || current.active_case_id,
        design_version: designVersion as number | string,
        design_hash: designHash,
        frozen_at: stamp,
        design: designPatch,
        created_at: current.created_at || stamp,
        updated_at: stamp,
      };
      writeLifecycleRow(next, scope.scopeKey, scope.root);
      return next;
    },
    scope.root,
  ) as LifecycleRecord;
}

function normalizeStepsList(steps: unknown, fallbackTitle = ''): string[] {
  if (Array.isArray(steps)) {
    const cleaned = steps.map((line) => cleanStr(String(line ?? ''))).filter(Boolean);
    if (cleaned.length) return cleaned;
  }
  if (typeof steps === 'string' && steps.trim()) {
    return steps
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }
  return fallbackTitle ? [fallbackTitle] : [];
}

function normalizeExpectedText(expected: unknown): string {
  if (Array.isArray(expected)) {
    return expected
      .map((line) => cleanStr(String(line ?? '')))
      .filter(Boolean)
      .join('\n');
  }
  return cleanStr(textOrEmpty(expected));
}

function stripVolatileCaseFields(item: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item)) {
    if (!VOLATILE_CASE_KEYS.has(k) && v !== undefined) out[k] = v;
  }
  return out;
}

export function canonicalCaseSemanticHash(caseItem: Record<string, unknown>): string {
  const steps = normalizeStepsList(caseItem.steps).map((s) => s.replace(/^\d+\.\s*/, '').trim());
  const expected = normalizeExpectedText(caseItem.expected);
  const covers = Array.isArray(caseItem.covers)
    ? [...new Set(caseItem.covers.map((c) => cleanStr(c)).filter(Boolean))].sort()
    : [];
  return sha256Hex({
    feature_id: cleanStr(caseItem.feature_id),
    scenario_id: cleanStr(caseItem.scenario_id ?? caseItem.scenario),
    covers,
    title: cleanStr(caseItem.title ?? caseItem.name).toLowerCase(),
    module: cleanStr(caseItem.module).toLowerCase(),
    preconditions: cleanStr(caseItem.preconditions),
    steps,
    expected,
    input: caseItem.input ?? null,
    expect_outcome: cleanStr(caseItem.expect_outcome),
  });
}

export function computeCanonicalDesignHash(projectId: unknown, design: unknown): string {
  const hydrated = hydrateDesignPlan(design);
  return sha256Hex({
    project_id: normalizeProjectId(projectId),
    features: hydrated.features,
    scenarios: hydrated.scenarios,
    cases: hydrated.cases.map(stripVolatileCaseFields),
    out_of_scope: hydrated.out_of_scope,
  });
}

interface NormalizedFeature extends Record<string, unknown> {
  id: string;
  feature_id: string;
  name: string;
  module: string;
}

interface NormalizedScenario extends Record<string, unknown> {
  id: string;
  scenario_id: string;
  feature_id: string;
  title: string;
  expected: string;
}

interface NormalizedCase extends Record<string, unknown> {
  id: string;
  case_id: string;
  feature_id: string;
  scenario_id: string;
  scenario: string;
  covers: unknown[];
  title: string;
  module: string;
  priority: string;
  preconditions: string;
  steps: string[];
  expected: string;
}

function normalizeIncomingFeature(raw: Record<string, unknown>, index: number): NormalizedFeature {
  const id = cleanStr(raw.feature_id ?? raw.id) || `F-${String(index + 1).padStart(3, '0')}`;
  return {
    ...structuredClone(raw),
    id,
    feature_id: id,
    name: cleanStr(raw.name ?? raw.title) || id,
    module: cleanStr(raw.module) || '默认模块',
  };
}

function normalizeIncomingScenario(raw: Record<string, unknown>, index: number): NormalizedScenario {
  const sid = cleanStr(raw.scenario_id ?? raw.id) || `S-${String(index + 1).padStart(3, '0')}`;
  const fid = cleanStr(raw.feature_id) || 'F-001';
  return {
    ...structuredClone(raw),
    id: sid,
    scenario_id: sid,
    feature_id: fid,
    title: cleanStr(raw.title ?? raw.name) || sid,
    expected: normalizeExpectedText(raw.expected) || cleanStr(raw.expect_outcome) || '符合预期结果',
  };
}

function allocateNextCaseId(usedIds: Set<string>, startAt: number): string {
  let num = Math.max(1, startAt);
  while (usedIds.has(`TC-${String(num).padStart(3, '0')}`)) {
    num += 1;
  }
  return `TC-${String(num).padStart(3, '0')}`;
}

function normalizeIncomingCase(
  raw: Record<string, unknown>,
  usedIds: Set<string>,
  startIndex: number,
): NormalizedCase {
  const explicitId = cleanStr(raw.case_id ?? raw.id);
  const cid = explicitId || allocateNextCaseId(usedIds, startIndex);
  const scenarioId =
    cleanStr(raw.scenario_id ?? raw.scenario)
    || (Array.isArray(raw.covers) && raw.covers.length ? cleanStr(raw.covers[0]) : '')
    || `S-${cid}`;
  const featureId = cleanStr(raw.feature_id) || 'F-001';
  const title = cleanStr(raw.title ?? raw.name) || `${featureId} ${scenarioId}`;
  const steps = normalizeStepsList(raw.steps, title);
  const expected =
    normalizeExpectedText(raw.expected) || cleanStr(raw.expect_outcome) || '业务断言通过';
  return {
    ...stripVolatileCaseFields(structuredClone(raw)),
    id: cid,
    case_id: cid,
    feature_id: featureId,
    scenario_id: scenarioId,
    scenario: scenarioId,
    covers: Array.isArray(raw.covers) && raw.covers.length ? [...raw.covers] : [scenarioId],
    title,
    module: cleanStr(raw.module) || '默认模块',
    priority: cleanStr(raw.priority) || 'P1',
    preconditions: cleanStr(raw.preconditions) || '已进入目标页面',
    steps,
    expected,
  };
}

function mergeFeaturesAndScenarios(
  existing: DesignPlan,
  payload: Record<string, unknown>,
): {
  features: Record<string, unknown>[];
  scenarios: Record<string, unknown>[];
  addedFeatures: number;
  addedScenarios: number;
} {
  const features = existing.features.map((f) => structuredClone(f));
  const featById = new Map<string, number>(features.map((f, idx) => [cleanStr(f.feature_id ?? f.id), idx]));
  let addedFeatures = 0;

  const rawFeatures = Array.isArray(payload.features) ? payload.features.filter(isPlainRecord) : [];
  const nestedScenarios: Record<string, unknown>[] = [];
  for (let i = 0; i < rawFeatures.length; i += 1) {
    const rawFeat = rawFeatures[i];
    if (!rawFeat) continue;
    const norm = normalizeIncomingFeature(rawFeat, features.length + i);
    if (Array.isArray(norm.scenarios)) {
      for (const sc of norm.scenarios.filter(isPlainRecord)) {
        nestedScenarios.push({ ...sc, feature_id: sc.feature_id ?? norm.feature_id });
      }
    }
    const existingIdx = featById.get(norm.feature_id);
    if (existingIdx === undefined) {
      featById.set(norm.feature_id, features.length);
      features.push(norm);
      addedFeatures += 1;
    } else {
      const currentFeat = features[existingIdx];
      if (stableJson(currentFeat) !== stableJson({ ...currentFeat, ...norm })) {
        features[existingIdx] = { ...currentFeat, ...norm };
        addedFeatures += 1;
      }
    }
  }

  const scenarios = existing.scenarios.map((s) => structuredClone(s));
  const scById = new Map<string, number>(scenarios.map((s, idx) => [cleanStr(s.scenario_id ?? s.id), idx]));
  const scHashes = new Set<string>(scenarios.map((s) => sha256Hex(s)));
  let addedScenarios = 0;

  const rawScenarios: Record<string, unknown>[] = [
    ...nestedScenarios,
    ...(Array.isArray(payload.scenarios) ? payload.scenarios.filter(isPlainRecord) : []),
  ];
  for (let i = 0; i < rawScenarios.length; i += 1) {
    const rawSc = rawScenarios[i];
    if (!rawSc) continue;
    const norm = normalizeIncomingScenario(rawSc, scenarios.length + i);
    const sig = sha256Hex(norm);
    if (scHashes.has(sig)) continue;
    const existingIdx = scById.get(norm.scenario_id);
    if (existingIdx === undefined) {
      scById.set(norm.scenario_id, scenarios.length);
      scenarios.push(norm);
      scHashes.add(sig);
      addedScenarios += 1;
    } else {
      const currentSc = scenarios[existingIdx];
      if (sha256Hex(currentSc) !== sig) {
        scenarios[existingIdx] = { ...currentSc, ...norm };
        scHashes.add(sig);
        addedScenarios += 1;
      }
    }
  }
  return { features, scenarios, addedFeatures, addedScenarios };
}

function extractIncomingCases(payload: Record<string, unknown>): Record<string, unknown>[] {
  if (Array.isArray(payload.cases) && payload.cases.length > 0) {
    return payload.cases.filter(isPlainRecord);
  }
  if (Array.isArray(payload.scenarios) && payload.scenarios.length > 0) {
    return payload.scenarios.filter(isPlainRecord);
  }
  return [];
}

function mergeCasesWithLineage(
  existingCases: Record<string, unknown>[],
  existingLineage: Record<string, unknown>,
  incomingRawCases: Record<string, unknown>[],
  candidateVersion: number,
): {
  cases: Record<string, unknown>[];
  lineage: Record<string, unknown>;
  appended: number;
  updated: number;
  deduplicated: number;
} {
  const cases = existingCases.map((c) => structuredClone(c));
  const lineage: Record<string, unknown> = { ...existingLineage };
  const byId = new Map<string, number>();
  const bySemantic = new Map<string, string>();
  const usedIds = new Set<string>();

  for (let i = 0; i < cases.length; i += 1) {
    const existingCase = cases[i];
    if (!existingCase) continue;
    const cid = cleanStr(existingCase.case_id ?? existingCase.id);
    const sem = canonicalCaseSemanticHash(existingCase);
    if (cid) {
      byId.set(cid, i);
      usedIds.add(cid);
    }
    bySemantic.set(sem, cid);
  }

  let appended = 0;
  let updated = 0;
  let deduplicated = 0;

  for (let i = 0; i < incomingRawCases.length; i += 1) {
    const raw = incomingRawCases[i];
    if (!raw) continue;
    const explicitId = cleanStr(raw.case_id ?? raw.id);
    const candidate = normalizeIncomingCase(raw, usedIds, cases.length + 1);
    const sem = canonicalCaseSemanticHash(candidate);

    if (bySemantic.has(sem) && (!explicitId || bySemantic.get(sem) === explicitId)) {
      deduplicated += 1;
      continue;
    }
    const existingIdx = explicitId ? byId.get(explicitId) : undefined;
    if (explicitId && existingIdx !== undefined) {
      const prevCase = cases[existingIdx];
      const prevSem = prevCase ? canonicalCaseSemanticHash(prevCase) : '';
      if (prevSem === sem) {
        deduplicated += 1;
        continue;
      }
      if (prevSem) bySemantic.delete(prevSem);
      cases[existingIdx] = candidate;
      bySemantic.set(sem, explicitId);
      lineage[explicitId] = {
        design_version: candidateVersion,
        case_hash: sem,
        feature_id: candidate.feature_id,
        scenario_id: candidate.scenario_id,
      };
      updated += 1;
      continue;
    }
    usedIds.add(candidate.id);
    byId.set(candidate.id, cases.length);
    bySemantic.set(sem, candidate.id);
    cases.push(candidate);
    lineage[candidate.id] = {
      design_version: candidateVersion,
      case_hash: sem,
      feature_id: candidate.feature_id,
      scenario_id: candidate.scenario_id,
    };
    appended += 1;
  }

  return { cases, lineage, appended, updated, deduplicated };
}

function readIdempotentAppendReceipt(
  projectId: string,
  scopeKey: string,
  idempotencyKey: string,
  payloadHash: string,
  root: string,
): Record<string, unknown> | null {
  if (!idempotencyKey || !isFile(databasePath(root))) return null;
  const sessionScope = `${projectId}::${scopeKey}`;
  return withConnection(
    (connection) => {
      if (!hasTable(connection, 'host_task_requests')) return null;
      const conn = connection as SqliteConnection;
      const row = conn
        .prepare(
          'SELECT payload_hash, response FROM host_task_requests WHERE host = ? AND host_session_id = ? AND request_key = ? LIMIT 1',
        )
        .get(DESIGN_APPEND_HOST, sessionScope, idempotencyKey);
      if (!isPlainRecord(row) || typeof row.response !== 'string' || !row.response) return null;
      if (typeof row.payload_hash === 'string' && row.payload_hash && row.payload_hash !== payloadHash) {
        const err: CodedError = new Error(
          `Idempotency key "${idempotencyKey}" was already used with a different design.append payload.`,
        );
        err.code = 'IDEMPOTENCY_KEY_CONFLICT';
        throw err;
      }
      try {
        const parsed: unknown = JSON.parse(row.response);
        return isPlainRecord(parsed) ? parsed : null;
      } catch {
        return null;
      }
    },
    { root, readOnly: true },
  ) as Record<string, unknown> | null;
}

function writeIdempotentAppendReceipt(
  projectId: string,
  scopeKey: string,
  idempotencyKey: string,
  payloadHash: string,
  response: Record<string, unknown>,
  root: string,
): void {
  if (!idempotencyKey) return;
  initDatabase(root);
  const sessionScope = `${projectId}::${scopeKey}`;
  withConnection(
    (connection) =>
      transaction(connection, () => {
        const conn = connection as SqliteConnection;
        conn
          .prepare(
            `INSERT INTO host_task_requests (
               host, host_session_id, request_key, payload_hash, response, created_at
             ) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(host, host_session_id, request_key) DO NOTHING`,
          )
          .run(
            DESIGN_APPEND_HOST,
            sessionScope,
            idempotencyKey,
            payloadHash,
            JSON.stringify(response),
            now(),
          );
      }),
    { root },
  );
}

function nextPhaseForDesignMutation(
  current: LifecycleRecord,
  stamp: string,
): {
  phase: LifecyclePhase;
  history: Record<string, unknown>[];
  round: number;
  incremental: boolean;
} {
  const history = [...current.history];
  let phase: LifecyclePhase = current.phase;
  assertLifecycleMutable(current, 'design.append');
  let round = current.discovery_round;
  let incremental = current.incremental_discovery;

  if (phase === PHASES.INITIALIZED) {
    history.push({ from: PHASES.INITIALIZED, to: PHASES.DISCOVERING, at: stamp, reason: 'design.append' });
    history.push({ from: PHASES.DISCOVERING, to: PHASES.DESIGNING, at: stamp, reason: 'design.append' });
    phase = PHASES.DESIGNING;
  } else if (phase === PHASES.DISCOVERING) {
    history.push({ from: PHASES.DISCOVERING, to: PHASES.DESIGNING, at: stamp, reason: 'design.append' });
    phase = PHASES.DESIGNING;
  } else if (INCREMENTAL_ROLLBACK_ORIGINS.has(phase) || phase === PHASES.READY || phase === PHASES.REVIEWING) {
    round = INCREMENTAL_ROLLBACK_ORIGINS.has(phase) ? round + 1 : round;
    incremental = INCREMENTAL_ROLLBACK_ORIGINS.has(phase) ? true : incremental;
    history.push({
      from: phase,
      to: PHASES.DESIGNING,
      at: stamp,
      reason: 'incremental_design_append',
      metadata: { discovery_round: round },
    });
    phase = PHASES.DESIGNING;
  }
  return { phase, history, round, incremental };
}

export function getDesignPlan(
  projectId: unknown,
  arg1: string | Record<string, unknown> = {},
  arg2: Record<string, unknown> = {},
): DesignPlan & {
  project_id: string;
  task_id: string;
  phase: LifecyclePhase;
  design_version: number | string | null;
  design_hash: string | null;
  frozen_at: string | null;
} {
  const lc = getLifecycle(projectId, arg1, arg2);
  return {
    project_id: lc.project_id,
    task_id: lc.task_id,
    phase: lc.phase,
    design_version: lc.design_version,
    design_hash: lc.design_hash,
    frozen_at: lc.frozen_at,
    ...lc.design,
  };
}

export function shouldBlockScopeAutoFreeze(
  projectId: string,
  taskId = 'default',
  root = workspace(),
): boolean {
  if (!projectId) return false;
  try {
    const lc = getLifecycle(projectId, { taskId: taskId || 'default', session: taskId || 'default', root });
    if (lc.coverage_mode === 'full_coverage') return true;
  } catch { /* ignore */ }
  try {
    const dbPath = databasePath(root);
    if (isFile(dbPath)) {
      const invHit = withConnection((connection) => {
        const conn = connection as SqliteConnection;
        const hasPages = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='inventory_pages'").get();
        if (hasPages) {
          const r = conn.prepare('SELECT 1 AS ok FROM inventory_pages WHERE project_id = ? LIMIT 1').get(projectId);
          if (r) return true;
        }
        const hasSrc = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='inventory_sources'").get();
        if (hasSrc) {
          const r = conn.prepare('SELECT 1 AS ok FROM inventory_sources WHERE project_id = ? LIMIT 1').get(projectId);
          if (r) return true;
        }
        return false;
      }, { root, readOnly: true });
      if (invHit) return true;
    }
  } catch { /* ignore */ }
  return false;
}

function toStringIdSet(raw: unknown): Set<string> {
  if (!Array.isArray(raw)) return new Set();
  return new Set(
    raw
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean),
  );
}

export function appendDesignPlan(
  projectId: unknown,
  payload: unknown = {},
  arg1: string | Record<string, unknown> = {},
  arg2: Record<string, unknown> = {},
): Record<string, unknown> {
  const id = normalizeProjectId(projectId);
  const body = isPlainRecord(payload) ? payload : {};
  const scope = resolveLifecycleScope(arg1, arg2);
  const idemKey = cleanStr(
    body.idempotency_key ?? body.idempotencyKey ?? body.request_id ?? scope.idempotencyKey ?? scope.requestId,
  );

  return withNamedLock(
    'lifecycles',
    safeLockToken(id, scope.scopeKey),
    () => {
      const payloadHash = sha256Hex(body);
      const cached = readIdempotentAppendReceipt(id, scope.scopeKey, idemKey, payloadHash, scope.root);
      if (cached) return { ...cached, idempotent_replay: true };

      const current = getLifecycle(id, scope);
      assertLifecycleMutable(current, 'design.append');
      const prevVersion = toNumericVersion(current.design_version);
      const candidateVersion = prevVersion + 1;

      const isReplace = body.replace === true || cleanStr(body.mode).toLowerCase() === 'replace';
      const replaceFeatures = isReplace && Array.isArray(body.features);
      const replaceScenarios = isReplace && Array.isArray(body.scenarios);
      const replaceCases = isReplace && Array.isArray(body.cases);
      const replaceOos = isReplace && Array.isArray(body.out_of_scope);
      const removeCaseIds = toStringIdSet(body.remove_case_ids);
      const removeScenarioIds = toStringIdSet(body.remove_scenario_ids);

      const baseForFs: DesignPlan = {
        ...current.design,
        ...(replaceFeatures ? { features: [] } : {}),
        ...(replaceScenarios ? { scenarios: [] } : {}),
      };
      const fsMerged = mergeFeaturesAndScenarios(baseForFs, body);
      const scenariosAfterRemove = removeScenarioIds.size > 0
        ? fsMerged.scenarios.filter((s) => !removeScenarioIds.has(cleanStr(s.scenario_id ?? s.id)))
        : fsMerged.scenarios;
      const removedScenarios = fsMerged.scenarios.length - scenariosAfterRemove.length;

      const incomingCases = replaceCases
        ? (body.cases as unknown[]).filter(isPlainRecord)
        : extractIncomingCases(body);
      const baseCases = replaceCases ? [] : current.design.cases;
      const baseLineage = replaceCases ? {} : current.design.case_lineage;
      const casesMerged = mergeCasesWithLineage(
        baseCases,
        baseLineage,
        incomingCases,
        candidateVersion,
      );
      const casesAfterRemove = removeCaseIds.size > 0
        ? casesMerged.cases.filter((c) => !removeCaseIds.has(cleanStr(c.case_id ?? c.id)))
        : casesMerged.cases;
      const removedCases = casesMerged.cases.length - casesAfterRemove.length;
      const activeCaseIds = new Set(
        casesAfterRemove.map((c) => cleanStr(c.case_id ?? c.id)).filter(Boolean),
      );
      const nextLineage: Record<string, unknown> = {};
      for (const [cid, entry] of Object.entries(casesMerged.lineage)) {
        if (activeCaseIds.has(cid)) nextLineage[cid] = entry;
      }

      const outOfScope = Array.isArray(body.out_of_scope)
        ? (replaceOos ? [...body.out_of_scope] : [...current.design.out_of_scope, ...body.out_of_scope])
        : current.design.out_of_scope;

      const nextDesign: DesignPlan = {
        features: fsMerged.features,
        scenarios: scenariosAfterRemove,
        cases: casesAfterRemove,
        out_of_scope: outOfScope,
        case_lineage: nextLineage,
      };
      const nextHash = computeCanonicalDesignHash(id, nextDesign);
      const outOfScopeChanged =
        Array.isArray(body.out_of_scope)
        && stableJson(outOfScope) !== stableJson(current.design.out_of_scope);
      const netChanged =
        casesMerged.appended > 0
        || casesMerged.updated > 0
        || fsMerged.addedFeatures > 0
        || fsMerged.addedScenarios > 0
        || removedCases > 0
        || removedScenarios > 0
        || outOfScopeChanged
        || isReplace;
      const hashChanged = nextHash !== current.design_hash;

      if (!netChanged || !hashChanged) {
        const unchangedResp: Record<string, unknown> = {
          project_id: id,
          task_id: scope.taskId,
          appended: 0,
          updated: 0,
          removed_cases: 0,
          removed_scenarios: 0,
          deduplicated: casesMerged.deduplicated,
          duplicates: casesMerged.deduplicated,
          total_cases: current.design.cases.length,
          lifecycle_phase: current.phase,
          design_version: current.design_version,
          design_hash: current.design_hash,
          idempotent_replay: false,
        };
        writeIdempotentAppendReceipt(id, scope.scopeKey, idemKey, sha256Hex(body), unchangedResp, scope.root);
        return unchangedResp;
      }

      const stamp = now();
      const phaseMove = nextPhaseForDesignMutation(current, stamp);
      const shouldFreeze = body.freeze === true;
      let finalPhase: LifecyclePhase = phaseMove.phase;
      const finalHistory = [...phaseMove.history];
      if (shouldFreeze && finalPhase === PHASES.DESIGNING) {
        finalHistory.push({ from: PHASES.DESIGNING, to: PHASES.REVIEWING, at: stamp, reason: 'design.freeze' });
        finalHistory.push({ from: PHASES.REVIEWING, to: PHASES.READY, at: stamp, reason: 'design.freeze' });
        finalPhase = PHASES.READY;
      }

      const nextRecord: LifecycleRecord = {
        ...current,
        task_id: scope.taskId,
        session: scope.session,
        phase: finalPhase,
        discovery_round: phaseMove.round,
        incremental_discovery: phaseMove.incremental,
        design_version: candidateVersion,
        design_hash: nextHash,
        frozen_at: shouldFreeze ? stamp : null,
        design: nextDesign,
        history: finalHistory,
        created_at: current.created_at || stamp,
        updated_at: stamp,
      };
      writeLifecycleRow(nextRecord, scope.scopeKey, scope.root);

      const response: Record<string, unknown> = {
        project_id: id,
        task_id: scope.taskId,
        appended: casesMerged.appended,
        updated: casesMerged.updated,
        removed_cases: removedCases,
        removed_scenarios: removedScenarios,
        deduplicated: casesMerged.deduplicated,
        duplicates: casesMerged.deduplicated,
        total_cases: nextDesign.cases.length,
        lifecycle_phase: nextRecord.phase,
        design_version: candidateVersion,
        design_hash: nextHash,
        idempotent_replay: false,
        ...(isReplace ? { replaced: true } : {}),
        ...(shouldFreeze ? { frozen_at: stamp } : {}),
      };
      writeIdempotentAppendReceipt(id, scope.scopeKey, idemKey, sha256Hex(body), response, scope.root);
      return response;
    },
    scope.root,
  ) as Record<string, unknown>;
}

export function freezeDesignPlan(
  projectId: unknown,
  payload: unknown = {},
  arg1: string | Record<string, unknown> = {},
  arg2: Record<string, unknown> = {},
): LifecycleRecord {
  const id = normalizeProjectId(projectId);
  const body = isPlainRecord(payload) ? payload : {};
  const scope = resolveLifecycleScope(arg1, arg2);
  const hasIncoming =
    (Array.isArray(body.cases) && body.cases.length > 0)
    || (Array.isArray(body.scenarios) && body.scenarios.length > 0)
    || (Array.isArray(body.features) && body.features.length > 0)
    || (Array.isArray(body.remove_case_ids) && body.remove_case_ids.length > 0)
    || (Array.isArray(body.remove_scenario_ids) && body.remove_scenario_ids.length > 0)
    || body.replace === true;
  if (hasIncoming) {
    appendDesignPlan(id, { ...body, freeze: false }, scope);
  }

  return withNamedLock(
    'lifecycles',
    safeLockToken(id, scope.scopeKey),
    () => {
      const current = getLifecycle(id, scope);
      assertLifecycleMutable(current, 'design.freeze');
      const hasAnyPlanItem =
        current.design.cases.length > 0
        || current.design.scenarios.length > 0
        || current.design.features.length > 0;
      const explicitHash = cleanStr(body.designHash ?? body.design_hash);
      if (!hasAnyPlanItem && !explicitHash && !current.design_hash) {
        const err: CodedError = new Error(
          '禁止冻结空测试设计（features、scenarios、cases 全为空）。',
        );
        err.code = 'EMPTY_DESIGN_PLAN';
        throw err;
      }
      const stamp = now();
      const detectedMode =
        isCoverageMode(body.coverage_mode ?? body.coverageMode)
          ? (body.coverage_mode ?? body.coverageMode) as CoverageMode
          : (typeof (body.prompt ?? body.requirement ?? body.intent) === 'string'
            ? detectCoverageMode(String(body.prompt ?? body.requirement ?? body.intent))
            : current.coverage_mode);
      const designHash =
        cleanStr(body.designHash ?? body.design_hash)
        || current.design_hash
        || computeCanonicalDesignHash(id, current.design);
      const rawVersion =
        body.designVersion ?? body.design_version ?? (toNumericVersion(current.design_version) || 1);
      const designVersion =
        typeof rawVersion === 'number' || typeof rawVersion === 'string'
          ? rawVersion
          : String(rawVersion);
      const history = [...current.history];
      let phase: LifecyclePhase = current.phase;
      if (phase === PHASES.INITIALIZED) {
        history.push({ from: PHASES.INITIALIZED, to: PHASES.DISCOVERING, at: stamp, reason: 'design.freeze' });
        phase = PHASES.DISCOVERING;
      }
      if (phase === PHASES.DISCOVERING) {
        history.push({ from: PHASES.DISCOVERING, to: PHASES.DESIGNING, at: stamp, reason: 'design.freeze' });
        phase = PHASES.DESIGNING;
      }
      if (phase === PHASES.DESIGNING) {
        history.push({ from: PHASES.DESIGNING, to: PHASES.REVIEWING, at: stamp, reason: 'design.freeze' });
        phase = PHASES.REVIEWING;
      }
      if (phase === PHASES.REVIEWING) {
        history.push({ from: PHASES.REVIEWING, to: PHASES.READY, at: stamp, reason: 'design.freeze' });
        phase = PHASES.READY;
      }
      const next: LifecycleRecord = {
        ...current,
        task_id: scope.taskId,
        session: scope.session,
        phase,
        design_id: cleanStr(body.designId ?? body.design_id) || current.design_id,
        active_case_id: cleanStr(body.activeCaseId ?? body.active_case_id) || current.active_case_id,
        design_version: designVersion,
        design_hash: designHash,
        frozen_at: stamp,
        ...(detectedMode ? { coverage_mode: detectedMode } : {}),
        history,
        created_at: current.created_at || stamp,
        updated_at: stamp,
      };
      writeLifecycleRow(next, scope.scopeKey, scope.root);
      return next;
    },
    scope.root,
  ) as LifecycleRecord;
}

export function recordCaseVerification(
  projectId: unknown,
  caseId: unknown,
  evidence: unknown = {},
  arg1: string | Record<string, unknown> = {},
  arg2: Record<string, unknown> = {},
): VerificationEvidence {
  const id = normalizeProjectId(projectId);
  const cid = cleanStr(caseId);
  if (!cid) throw new Error('recordCaseVerification requires a non-empty caseId');
  const ev = isPlainRecord(evidence) ? evidence : {};
  const scope = resolveLifecycleScope(arg1, arg2);

  return withNamedLock(
    'lifecycles',
    safeLockToken(id, scope.scopeKey),
    () => {
      const current = getLifecycle(id, scope);
      const rawLineage = current.design.case_lineage?.[cid];
      const lineage = isPlainRecord(rawLineage) ? rawLineage : null;
      const stamp = now();
      const rawVer = ev.design_version ?? ev.designVersion ?? current.design_version;
      const designVersion =
        rawVer === null || rawVer === undefined
          ? null
          : typeof rawVer === 'number' || typeof rawVer === 'string'
            ? rawVer
            : String(rawVer);
      const status = cleanStr(ev.status) || 'Pass';
      const isPassing = PASS_STATUSES.has(status.toLowerCase());
      const rawAssertionVerified = ev.assertion_verified ?? ev.assertionVerified;
      const rawColdReplay = ev.cold_replay ?? ev.coldReplay;
      const entry: VerificationEvidence = {
        case_id: cid,
        status,
        design_version: designVersion,
        design_hash: cleanStr(ev.design_hash ?? ev.designHash) || current.design_hash,
        case_hash: cleanStr(ev.case_hash ?? ev.caseHash) || cleanStr(lineage?.case_hash) || null,
        assertion_verified: rawAssertionVerified === undefined ? isPassing : rawAssertionVerified === true,
        cold_replay: rawColdReplay === undefined ? isPassing : rawColdReplay === true,
        verified_at: stamp,
      };
      const verifications: Record<string, unknown> = {
        ...current.verifications,
        [cid]: entry,
      };
      const next: LifecycleRecord = {
        ...current,
        verifications,
        created_at: current.created_at || stamp,
        updated_at: stamp,
      };
      writeLifecycleRow(next, scope.scopeKey, scope.root);
      return entry;
    },
    scope.root,
  ) as VerificationEvidence;
}

export function isCaseEvidenceValid(
  projectId: unknown,
  caseId: unknown,
  evidence: unknown = null,
  arg1: string | Record<string, unknown> = {},
  arg2: Record<string, unknown> = {},
): boolean {
  const lc = getLifecycle(projectId, arg1, arg2);
  const cid = cleanStr(caseId);
  if (!cid || !lc.design_version || !lc.design_hash) return false;
  const storedEv = isPlainRecord(lc.verifications?.[cid]) ? lc.verifications[cid] : null;
  const ev = isPlainRecord(evidence) ? evidence : storedEv;
  if (!isPlainRecord(ev)) return false;
  const rawStatus = cleanStr(ev.status);
  if (rawStatus) {
    if (!PASS_STATUSES.has(rawStatus.toLowerCase())) return false;
  } else if (!storedEv || !PASS_STATUSES.has(cleanStr(storedEv.status).toLowerCase())) {
    return false;
  }
  if ((ev.assertion_verified ?? ev.assertionVerified ?? storedEv?.assertion_verified ?? storedEv?.assertionVerified) === false) return false;
  if ((ev.cold_replay ?? ev.coldReplay ?? storedEv?.cold_replay ?? storedEv?.coldReplay) === false) return false;

  const rawLineage = lc.design.case_lineage?.[cid];
  const lineage = isPlainRecord(rawLineage) ? rawLineage : null;
  const rawEvVer = ev.design_version ?? ev.designVersion;
  const evVer = toNumericVersion(rawEvVer);
  const curVer = toNumericVersion(lc.design_version);
  const evCaseHash = cleanStr(ev.case_hash ?? ev.caseHash);
  const evDesignHash = cleanStr(ev.design_hash ?? ev.designHash);

  if (lineage) {
    const requiredMinVer = toNumericVersion(lineage.design_version);
    if (evVer < requiredMinVer) return false;
    const lineageHash = cleanStr(lineage.case_hash);
    if (evCaseHash && lineageHash && evCaseHash !== lineageHash) return false;
    return evVer <= curVer && evVer >= 1;
  }

  return (
    textOrEmpty(rawEvVer) === String(lc.design_version)
    && (!evDesignHash || evDesignHash === cleanStr(lc.design_hash))
  );
}
