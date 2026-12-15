// 9-state task lifecycle state machine, SQLite-backed design persistence, idempotency, and per-task isolation.
import { createHash } from 'node:crypto';
import {
  databasePath,
  hasTable,
  init as initDatabase,
  now,
  transaction,
  withConnection,
} from '../database.mjs';
import { isFile, isRecord, stableJson } from '../files.mjs';
import { withNamedLock } from '../locking.mjs';
import { workspace } from '../paths.mjs';
import * as taskContext from '../task-context.mjs';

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
});

export const PHASE_ORDER = Object.freeze([
  PHASES.INITIALIZED,
  PHASES.DISCOVERING,
  PHASES.DESIGNING,
  PHASES.REVIEWING,
  PHASES.READY,
  PHASES.EXECUTING,
  PHASES.VERIFYING,
  PHASES.AUDITING,
  PHASES.COMPLETED,
]);

export const VALID_TRANSITIONS = Object.freeze({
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

const INCREMENTAL_ROLLBACK_ORIGINS = new Set([
  PHASES.EXECUTING,
  PHASES.VERIFYING,
  PHASES.AUDITING,
]);

const INCREMENTAL_ROLLBACK_TARGETS = new Set([PHASES.DISCOVERING, PHASES.DESIGNING]);

const FROZEN_REQUIRED_PHASES = new Set([
  PHASES.READY,
  PHASES.EXECUTING,
  PHASES.VERIFYING,
  PHASES.AUDITING,
  PHASES.COMPLETED,
]);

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

function cleanStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function sha256Hex(value) {
  const text = typeof value === 'string' ? value : stableJson(value);
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeProjectId(projectId) {
  const id = cleanStr(projectId);
  if (!id) throw new Error('projectId must be a non-empty string');
  return id;
}

function safeLockToken(projectId, scopeKey) {
  const p = normalizeProjectId(projectId).replace(SAFE_KEY_RE, '_');
  const s = String(scopeKey || 'default').replace(SAFE_KEY_RE, '_');
  return `${p}__${s}`;
}

export function resolveLifecycleScope(arg1 = {}, arg2 = {}) {
  const base =
    typeof arg1 === 'string'
      ? { ...(isRecord(arg2) ? arg2 : {}), taskId: arg1, session: arg1 }
      : isRecord(arg1)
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
  return {
    ...base,
    scopeKey,
    taskId: explicitTask || scopeKey,
    session: explicitSess || ambientSess || scopeKey,
    root: base.root ?? workspace(),
  };
}

function emptyDesignPlan() {
  return {
    features: [],
    scenarios: [],
    cases: [],
    out_of_scope: [],
    case_lineage: {},
  };
}

function hydrateDesignPlan(raw) {
  if (!isRecord(raw)) return emptyDesignPlan();
  return {
    features: Array.isArray(raw.features) ? raw.features.filter(isRecord) : [],
    scenarios: Array.isArray(raw.scenarios) ? raw.scenarios.filter(isRecord) : [],
    cases: Array.isArray(raw.cases) ? raw.cases.filter(isRecord) : [],
    out_of_scope: Array.isArray(raw.out_of_scope) ? raw.out_of_scope : [],
    case_lineage: isRecord(raw.case_lineage) ? { ...raw.case_lineage } : {},
  };
}

function defaultLifecycle(projectId, { taskId = 'default', session = 'default' } = {}) {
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

function resolveHydratedVersion(raw, base) {
  if (raw.design_version !== null && raw.design_version !== undefined && raw.design_version !== '') {
    const asNum = Number(raw.design_version);
    if (Number.isInteger(asNum) && asNum > 0) return asNum;
    if (typeof raw.design_version === 'string' && raw.design_version.trim() !== '0') {
      return raw.design_version.trim();
    }
  }
  return base.design_version;
}

function hydrateLifecycle(projectId, raw, scope) {
  const base = defaultLifecycle(projectId, scope);
  if (!isRecord(raw)) return base;
  const phase =
    typeof raw.phase === 'string' && Object.hasOwn(PHASES, raw.phase) ? raw.phase : base.phase;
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
    discovery_round:
      Number.isInteger(raw.discovery_round) && raw.discovery_round >= 0 ? raw.discovery_round : 0,
    incremental_discovery: Boolean(raw.incremental_discovery),
    verifications: isRecord(raw.verifications) ? structuredClone(raw.verifications) : {},
    design: hydrateDesignPlan(raw.design),
    history: Array.isArray(raw.history) ? raw.history.filter(isRecord) : [],
    created_at: cleanStr(raw.created_at) || null,
    updated_at: cleanStr(raw.updated_at) || null,
  };
}

function parseSqliteLifecycleRow(row) {
  if (!row) return null;
  let stateObj = {};
  if (typeof row.state_json === 'string' && row.state_json.trim()) {
    try {
      const parsed = JSON.parse(row.state_json);
      if (isRecord(parsed)) stateObj = parsed;
    } catch {
      stateObj = {};
    }
  }
  return {
    ...stateObj,
    project_id: row.project_id,
    phase: Object.hasOwn(PHASES, row.phase) ? row.phase : stateObj.phase,
    design_version:
      stateObj.design_version !== undefined && stateObj.design_version !== null
        ? stateObj.design_version
        : row.design_version > 0
          ? row.design_version
          : null,
    design_hash: cleanStr(row.design_hash) || cleanStr(stateObj.design_hash) || null,
    active_case_id: cleanStr(row.active_case_id) || cleanStr(stateObj.active_case_id) || null,
    updated_at: cleanStr(row.updated_at) || cleanStr(stateObj.updated_at) || null,
  };
}

function readLifecycleRow(projectId, scopeKey, root) {
  if (!isFile(databasePath(root))) return null;
  return withConnection(
    (connection) => {
      if (!hasTable(connection, 'task_lifecycles')) return null;
      const row = connection
        .prepare('SELECT * FROM task_lifecycles WHERE project_id = ? AND session_id = ? LIMIT 1')
        .get(projectId, scopeKey);
      return parseSqliteLifecycleRow(row);
    },
    { root, readOnly: true },
  );
}

function toNumericVersion(version) {
  const num = Number(version);
  return Number.isInteger(num) && num >= 0 ? num : 0;
}

function writeLifecycleRow(record, scopeKey, root) {
  initDatabase(root);
  const stamp = record.updated_at || now();
  const payload = JSON.stringify({ ...record, updated_at: stamp });
  const versionCol = toNumericVersion(record.design_version);
  withConnection(
    (connection) =>
      transaction(connection, () => {
        connection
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

export function canTransition(fromPhase, toPhase) {
  if (typeof fromPhase !== 'string' || typeof toPhase !== 'string') return false;
  const allowed = VALID_TRANSITIONS[fromPhase];
  return Array.isArray(allowed) && allowed.includes(toPhase);
}

export function getLifecycle(projectId, arg1 = {}, arg2 = {}) {
  const id = normalizeProjectId(projectId);
  const scope = resolveLifecycleScope(arg1, arg2);
  const raw = readLifecycleRow(id, scope.scopeKey, scope.root);
  return hydrateLifecycle(id, raw, scope);
}

function assertFrozenBeforePhase(current, toPhase) {
  if (!FROZEN_REQUIRED_PHASES.has(toPhase)) return;
  const hasHash = Boolean(cleanStr(current.design_hash));
  const hasVer =
    current.design_version !== null
    && current.design_version !== undefined
    && current.design_version !== ''
    && String(current.design_version) !== '0';
  if (!hasHash || !hasVer) {
    const error = new Error(
      `Lifecycle transition ${current.phase} -> ${toPhase} requires a frozen design (design_version & design_hash).`,
    );
    error.code = 'DESIGN_NOT_FROZEN';
    throw error;
  }
}

export function transitionPhase(projectId, toPhase, arg1 = {}, arg2 = {}) {
  const id = normalizeProjectId(projectId);
  if (typeof toPhase !== 'string' || !Object.hasOwn(PHASES, toPhase)) {
    throw new Error(`Invalid lifecycle phase: ${String(toPhase)}`);
  }
  const scope = resolveLifecycleScope(arg1, arg2);
  const reason = cleanStr(scope.reason);
  const metadata = isRecord(scope.metadata) ? structuredClone(scope.metadata) : null;

  return withNamedLock(
    'lifecycles',
    safeLockToken(id, scope.scopeKey),
    () => {
      const current = getLifecycle(id, scope);
      if (!canTransition(current.phase, toPhase)) {
        const err = new Error(
          `Invalid lifecycle transition for ${id} (${scope.taskId}): ${current.phase} -> ${toPhase}`,
        );
        err.code = 'INVALID_LIFECYCLE_TRANSITION';
        throw err;
      }
      assertFrozenBeforePhase(current, toPhase);

      const isRollback =
        INCREMENTAL_ROLLBACK_ORIGINS.has(current.phase)
        && INCREMENTAL_ROLLBACK_TARGETS.has(toPhase);
      const nextRound = isRollback ? current.discovery_round + 1 : current.discovery_round;
      const stamp = now();
      const entry = {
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
      const next = {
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
  );
}

export const transitionLifecycle = transitionPhase;

export function bindDesignFreeze(projectId, arg1 = {}, arg2 = {}) {
  const id = normalizeProjectId(projectId);
  const scope = resolveLifecycleScope(arg1, arg2);
  const designHash = cleanStr(scope.designHash ?? scope.design_hash);
  if (!designHash) throw new Error('bindDesignFreeze requires a non-empty designHash');
  const designVersion = scope.designVersion ?? scope.design_version;
  const validVersion =
    (Number.isInteger(designVersion) && designVersion >= 1)
    || (typeof designVersion === 'string' && designVersion.trim().length > 0);
  if (!validVersion) throw new Error('bindDesignFreeze requires a valid designVersion');

  return withNamedLock(
    'lifecycles',
    safeLockToken(id, scope.scopeKey),
    () => {
      const current = getLifecycle(id, scope);
      const stamp = now();
      const designPatch = isRecord(scope.design) ? hydrateDesignPlan(scope.design) : current.design;
      const next = {
        ...current,
        task_id: scope.taskId,
        session: scope.session,
        design_id: cleanStr(scope.designId ?? scope.design_id) || current.design_id,
        active_case_id: cleanStr(scope.activeCaseId ?? scope.active_case_id) || current.active_case_id,
        design_version: designVersion,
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
  );
}

export function setActiveCase(projectId, caseId, arg1 = {}, arg2 = {}) {
  const id = normalizeProjectId(projectId);
  const scope = resolveLifecycleScope(arg1, arg2);
  const cleanCaseId = cleanStr(caseId) || null;
  return withNamedLock(
    'lifecycles',
    safeLockToken(id, scope.scopeKey),
    () => {
      const current = getLifecycle(id, scope);
      const stamp = now();
      const next = {
        ...current,
        task_id: scope.taskId,
        session: scope.session,
        active_case_id: cleanCaseId,
        created_at: current.created_at || stamp,
        updated_at: stamp,
      };
      writeLifecycleRow(next, scope.scopeKey, scope.root);
      return next;
    },
    scope.root,
  );
}

export function enterIncrementalDiscovery(projectId, arg1 = {}, arg2 = {}) {
  const id = normalizeProjectId(projectId);
  const scope = resolveLifecycleScope(arg1, arg2);
  const targetPhase = cleanStr(scope.toPhase ?? scope.targetPhase) || PHASES.DISCOVERING;
  if (!INCREMENTAL_ROLLBACK_TARGETS.has(targetPhase)) {
    throw new Error(`Incremental rollback target must be DISCOVERING or DESIGNING (got: ${targetPhase})`);
  }
  return withNamedLock(
    'lifecycles',
    safeLockToken(id, scope.scopeKey),
    () => {
      const current = getLifecycle(id, scope);
      if (!INCREMENTAL_ROLLBACK_ORIGINS.has(current.phase)) {
        throw new Error(
          `Incremental discovery can only be entered from EXECUTING, VERIFYING, or AUDITING phase (current: ${current.phase})`,
        );
      }
      const stamp = now();
      const round = current.discovery_round + 1;
      const entry = {
        from: current.phase,
        to: targetPhase,
        at: stamp,
        reason: cleanStr(scope.reason) || 'incremental_discovery',
        metadata: {
          discovery_round: round,
          previous_design_version: current.design_version,
          previous_design_hash: current.design_hash,
        },
      };
      const next = {
        ...current,
        task_id: scope.taskId,
        session: scope.session,
        phase: targetPhase,
        discovery_round: round,
        incremental_discovery: true,
        history: [...current.history, entry],
        created_at: current.created_at || stamp,
        updated_at: stamp,
      };
      writeLifecycleRow(next, scope.scopeKey, scope.root);
      return next;
    },
    scope.root,
  );
}

function normalizeStepsList(steps, fallbackTitle = '') {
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

function normalizeExpectedText(expected) {
  if (Array.isArray(expected)) {
    return expected
      .map((line) => cleanStr(String(line ?? '')))
      .filter(Boolean)
      .join('\n');
  }
  return cleanStr(String(expected ?? ''));
}

function stripVolatileCaseFields(item) {
  const out = {};
  for (const [k, v] of Object.entries(item)) {
    if (!VOLATILE_CASE_KEYS.has(k) && v !== undefined) out[k] = v;
  }
  return out;
}

export function canonicalCaseSemanticHash(caseItem) {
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

export function computeCanonicalDesignHash(projectId, design) {
  const hydrated = hydrateDesignPlan(design);
  return sha256Hex({
    project_id: normalizeProjectId(projectId),
    features: hydrated.features,
    scenarios: hydrated.scenarios,
    cases: hydrated.cases.map(stripVolatileCaseFields),
    out_of_scope: hydrated.out_of_scope,
  });
}

function normalizeIncomingFeature(raw, index) {
  const id = cleanStr(raw.feature_id ?? raw.id) || `F-${String(index + 1).padStart(3, '0')}`;
  return {
    ...structuredClone(raw),
    id,
    feature_id: id,
    name: cleanStr(raw.name ?? raw.title) || id,
    module: cleanStr(raw.module) || '默认模块',
  };
}

function normalizeIncomingScenario(raw, index) {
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

function allocateNextCaseId(usedIds, startAt) {
  let num = Math.max(1, startAt);
  while (usedIds.has(`TC-${String(num).padStart(3, '0')}`)) num += 1;
  return `TC-${String(num).padStart(3, '0')}`;
}

function normalizeIncomingCase(raw, usedIds, startIndex) {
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

function mergeFeaturesAndScenarios(existing, payload) {
  const features = [...existing.features.map((f) => structuredClone(f))];
  const featById = new Map(features.map((f, idx) => [cleanStr(f.feature_id ?? f.id), idx]));
  let addedFeatures = 0;

  const rawFeatures = Array.isArray(payload.features) ? payload.features.filter(isRecord) : [];
  const nestedScenarios = [];
  for (let i = 0; i < rawFeatures.length; i += 1) {
    const norm = normalizeIncomingFeature(rawFeatures[i], features.length + i);
    if (Array.isArray(norm.scenarios)) {
      for (const sc of norm.scenarios.filter(isRecord)) {
        nestedScenarios.push({ ...sc, feature_id: sc.feature_id ?? norm.feature_id });
      }
    }
    if (!featById.has(norm.feature_id)) {
      featById.set(norm.feature_id, features.length);
      features.push(norm);
      addedFeatures += 1;
    } else {
      const idx = featById.get(norm.feature_id);
      if (stableJson(features[idx]) !== stableJson({ ...features[idx], ...norm })) {
        features[idx] = { ...features[idx], ...norm };
        addedFeatures += 1;
      }
    }
  }

  const scenarios = [...existing.scenarios.map((s) => structuredClone(s))];
  const scById = new Map(scenarios.map((s, idx) => [cleanStr(s.scenario_id ?? s.id), idx]));
  const scHashes = new Set(scenarios.map((s) => sha256Hex(s)));
  let addedScenarios = 0;

  const rawScenarios = [
    ...nestedScenarios,
    ...(Array.isArray(payload.scenarios) ? payload.scenarios.filter(isRecord) : []),
  ];
  for (let i = 0; i < rawScenarios.length; i += 1) {
    const norm = normalizeIncomingScenario(rawScenarios[i], scenarios.length + i);
    const sig = sha256Hex(norm);
    if (scHashes.has(sig)) continue;
    if (!scById.has(norm.scenario_id)) {
      scById.set(norm.scenario_id, scenarios.length);
      scenarios.push(norm);
      scHashes.add(sig);
      addedScenarios += 1;
    } else {
      const idx = scById.get(norm.scenario_id);
      if (sha256Hex(scenarios[idx]) !== sig) {
        scenarios[idx] = { ...scenarios[idx], ...norm };
        scHashes.add(sig);
        addedScenarios += 1;
      }
    }
  }
  return { features, scenarios, addedFeatures, addedScenarios };
}

function extractIncomingCases(payload) {
  if (Array.isArray(payload.cases) && payload.cases.length > 0) {
    return payload.cases.filter(isRecord);
  }
  if (Array.isArray(payload.scenarios) && payload.scenarios.length > 0) {
    return payload.scenarios.filter(isRecord);
  }
  return [];
}

function mergeCasesWithLineage(existingCases, existingLineage, incomingRawCases, candidateVersion) {
  const cases = existingCases.map((c) => structuredClone(c));
  const lineage = { ...existingLineage };
  const byId = new Map();
  const bySemantic = new Map();
  const usedIds = new Set();

  for (let i = 0; i < cases.length; i += 1) {
    const cid = cleanStr(cases[i].case_id ?? cases[i].id);
    const sem = canonicalCaseSemanticHash(cases[i]);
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
    const explicitId = cleanStr(raw.case_id ?? raw.id);
    const candidate = normalizeIncomingCase(raw, usedIds, cases.length + 1);
    const sem = canonicalCaseSemanticHash(candidate);

    if (bySemantic.has(sem) && (!explicitId || bySemantic.get(sem) === explicitId)) {
      deduplicated += 1;
      continue;
    }
    if (explicitId && byId.has(explicitId)) {
      const idx = byId.get(explicitId);
      const prevSem = canonicalCaseSemanticHash(cases[idx]);
      if (prevSem === sem) {
        deduplicated += 1;
        continue;
      }
      bySemantic.delete(prevSem);
      cases[idx] = candidate;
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

function readIdempotentAppendReceipt(projectId, scopeKey, idempotencyKey, root) {
  if (!idempotencyKey || !isFile(databasePath(root))) return null;
  const sessionScope = `${projectId}::${scopeKey}`;
  return withConnection(
    (connection) => {
      if (!hasTable(connection, 'host_task_requests')) return null;
      const row = connection
        .prepare(
          'SELECT response FROM host_task_requests WHERE host = ? AND host_session_id = ? AND request_key = ? LIMIT 1',
        )
        .get(DESIGN_APPEND_HOST, sessionScope, idempotencyKey);
      if (!row?.response) return null;
      try {
        return JSON.parse(row.response);
      } catch {
        return null;
      }
    },
    { root, readOnly: true },
  );
}

function writeIdempotentAppendReceipt(projectId, scopeKey, idempotencyKey, payloadHash, response, root) {
  if (!idempotencyKey) return;
  initDatabase(root);
  const sessionScope = `${projectId}::${scopeKey}`;
  withConnection(
    (connection) =>
      transaction(connection, () => {
        connection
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

function nextPhaseForDesignMutation(current, stamp) {
  const history = [...current.history];
  let phase = current.phase;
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

export function getDesignPlan(projectId, arg1 = {}, arg2 = {}) {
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

export function appendDesignPlan(projectId, payload = {}, arg1 = {}, arg2 = {}) {
  const id = normalizeProjectId(projectId);
  const body = isRecord(payload) ? payload : {};
  const scope = resolveLifecycleScope(arg1, arg2);
  const idemKey = cleanStr(
    body.idempotency_key ?? body.idempotencyKey ?? body.request_id ?? scope.idempotencyKey ?? scope.requestId,
  );

  return withNamedLock(
    'lifecycles',
    safeLockToken(id, scope.scopeKey),
    () => {
      const cached = readIdempotentAppendReceipt(id, scope.scopeKey, idemKey, scope.root);
      if (cached) return { ...cached, idempotent_replay: true };

      const current = getLifecycle(id, scope);
      const prevVersion = toNumericVersion(current.design_version);
      const candidateVersion = prevVersion + 1;

      const fsMerged = mergeFeaturesAndScenarios(current.design, body);
      const incomingCases = extractIncomingCases(body);
      const casesMerged = mergeCasesWithLineage(
        current.design.cases,
        current.design.case_lineage,
        incomingCases,
        candidateVersion,
      );
      const outOfScope = Array.isArray(body.out_of_scope)
        ? [...current.design.out_of_scope, ...body.out_of_scope]
        : current.design.out_of_scope;

      const nextDesign = {
        features: fsMerged.features,
        scenarios: fsMerged.scenarios,
        cases: casesMerged.cases,
        out_of_scope: outOfScope,
        case_lineage: casesMerged.lineage,
      };
      const nextHash = computeCanonicalDesignHash(id, nextDesign);
      const netChanged =
        casesMerged.appended > 0
        || casesMerged.updated > 0
        || fsMerged.addedFeatures > 0
        || fsMerged.addedScenarios > 0;
      const hashChanged = nextHash !== current.design_hash;

      if (!netChanged || !hashChanged) {
        const unchangedResp = {
          project_id: id,
          task_id: scope.taskId,
          appended: 0,
          updated: 0,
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
      let finalPhase = phaseMove.phase;
      const finalHistory = [...phaseMove.history];
      if (shouldFreeze && finalPhase === PHASES.DESIGNING) {
        finalHistory.push({ from: PHASES.DESIGNING, to: PHASES.REVIEWING, at: stamp, reason: 'design.freeze' });
        finalHistory.push({ from: PHASES.REVIEWING, to: PHASES.READY, at: stamp, reason: 'design.freeze' });
        finalPhase = PHASES.READY;
      }

      const nextRecord = {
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

      const response = {
        project_id: id,
        task_id: scope.taskId,
        appended: casesMerged.appended,
        updated: casesMerged.updated,
        deduplicated: casesMerged.deduplicated,
        duplicates: casesMerged.deduplicated,
        total_cases: nextDesign.cases.length,
        lifecycle_phase: nextRecord.phase,
        design_version: candidateVersion,
        design_hash: nextHash,
        idempotent_replay: false,
        ...(shouldFreeze ? { frozen_at: stamp } : {}),
      };
      writeIdempotentAppendReceipt(id, scope.scopeKey, idemKey, sha256Hex(body), response, scope.root);
      return response;
    },
    scope.root,
  );
}

export function freezeDesignPlan(projectId, payload = {}, arg1 = {}, arg2 = {}) {
  const id = normalizeProjectId(projectId);
  const body = isRecord(payload) ? payload : {};
  const scope = resolveLifecycleScope(arg1, arg2);
  const hasIncoming =
    (Array.isArray(body.cases) && body.cases.length > 0)
    || (Array.isArray(body.scenarios) && body.scenarios.length > 0)
    || (Array.isArray(body.features) && body.features.length > 0);
  if (hasIncoming) {
    appendDesignPlan(id, { ...body, freeze: false }, scope);
  }

  return withNamedLock(
    'lifecycles',
    safeLockToken(id, scope.scopeKey),
    () => {
      const current = getLifecycle(id, scope);
      const stamp = now();
      const designHash =
        cleanStr(body.designHash ?? body.design_hash)
        || current.design_hash
        || computeCanonicalDesignHash(id, current.design);
      const designVersion =
        body.designVersion ?? body.design_version ?? (toNumericVersion(current.design_version) || 1);
      const history = [...current.history];
      let phase = current.phase;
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
      const next = {
        ...current,
        task_id: scope.taskId,
        session: scope.session,
        phase,
        design_id: cleanStr(body.designId ?? body.design_id) || current.design_id,
        active_case_id: cleanStr(body.activeCaseId ?? body.active_case_id) || current.active_case_id,
        design_version: designVersion,
        design_hash: designHash,
        frozen_at: stamp,
        history,
        created_at: current.created_at || stamp,
        updated_at: stamp,
      };
      writeLifecycleRow(next, scope.scopeKey, scope.root);
      return next;
    },
    scope.root,
  );
}

export function recordCaseVerification(projectId, caseId, evidence = {}, arg1 = {}, arg2 = {}) {
  const id = normalizeProjectId(projectId);
  const cid = cleanStr(caseId);
  if (!cid) throw new Error('recordCaseVerification requires a non-empty caseId');
  const scope = resolveLifecycleScope(arg1, arg2);

  return withNamedLock(
    'lifecycles',
    safeLockToken(id, scope.scopeKey),
    () => {
      const current = getLifecycle(id, scope);
      const lineage = current.design.case_lineage?.[cid] ?? null;
      const stamp = now();
      const verifications = {
        ...current.verifications,
        [cid]: {
          case_id: cid,
          status: cleanStr(evidence.status) || 'Pass',
          design_version: evidence.design_version ?? evidence.designVersion ?? current.design_version,
          design_hash: cleanStr(evidence.design_hash ?? evidence.designHash) || current.design_hash,
          case_hash: cleanStr(evidence.case_hash ?? evidence.caseHash) || lineage?.case_hash || null,
          assertion_verified: (evidence.assertion_verified ?? evidence.assertionVerified) !== false,
          cold_replay: (evidence.cold_replay ?? evidence.coldReplay) !== false,
          verified_at: stamp,
        },
      };
      const next = {
        ...current,
        verifications,
        created_at: current.created_at || stamp,
        updated_at: stamp,
      };
      writeLifecycleRow(next, scope.scopeKey, scope.root);
      return verifications[cid];
    },
    scope.root,
  );
}

export function isCaseEvidenceValid(projectId, caseId, evidence = null, arg1 = {}, arg2 = {}) {
  const lc = getLifecycle(projectId, arg1, arg2);
  const cid = cleanStr(caseId);
  if (!cid || !lc.design_version || !lc.design_hash) return false;
  const ev = isRecord(evidence) ? evidence : lc.verifications?.[cid];
  if (!isRecord(ev)) return false;
  if ((ev.assertion_verified ?? ev.assertionVerified) === false) return false;
  if ((ev.cold_replay ?? ev.coldReplay) === false) return false;

  const lineage = lc.design.case_lineage?.[cid];
  const rawEvVer = ev.design_version ?? ev.designVersion;
  const evVer = toNumericVersion(rawEvVer);
  const curVer = toNumericVersion(lc.design_version);
  const evCaseHash = cleanStr(ev.case_hash ?? ev.caseHash);
  const evDesignHash = cleanStr(ev.design_hash ?? ev.designHash);

  if (lineage) {
    const requiredMinVer = toNumericVersion(lineage.design_version);
    if (evVer < requiredMinVer) return false;
    if (evCaseHash && lineage.case_hash && evCaseHash !== lineage.case_hash) return false;
    return evVer <= curVer && evVer >= 1;
  }

  return (
    String(rawEvVer ?? '') === String(lc.design_version)
    && (!evDesignHash || evDesignHash === cleanStr(lc.design_hash))
  );
}
