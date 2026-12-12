// Task lifecycle state machine enforcing design-before-execution and incremental discovery loops.
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { databasePath, hasTable, now, withConnection } from '../database.mjs';
import * as executionInputs from '../execution-inputs.mjs';
import { isFile, isRecord } from '../files.mjs';
import { withNamedLock } from '../locking.mjs';
import { localPath, workspace } from '../paths.mjs';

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
  [PHASES.READY]: Object.freeze([PHASES.EXECUTING]),
  [PHASES.EXECUTING]: Object.freeze([PHASES.VERIFYING, PHASES.DISCOVERING]),
  [PHASES.VERIFYING]: Object.freeze([PHASES.AUDITING, PHASES.EXECUTING]),
  [PHASES.AUDITING]: Object.freeze([PHASES.COMPLETED, PHASES.EXECUTING]),
  [PHASES.COMPLETED]: Object.freeze([]),
});

const SAFE_PROJECT_RE = /[^A-Za-z0-9._-]/g;

function normalizeProjectId(projectId) {
  const id = String(projectId ?? '').trim();
  if (!id) throw new Error('projectId must be a non-empty string');
  return id;
}

function safeProjectKey(projectId) {
  return normalizeProjectId(projectId).replace(SAFE_PROJECT_RE, '_');
}

function lifecycleFilePath(projectId, root = workspace()) {
  return join(localPath(root), 'lifecycles', `${safeProjectKey(projectId)}.json`);
}

function defaultLifecycle(projectId, { taskId = null, session = '' } = {}) {
  return {
    schema: 1,
    project_id: projectId,
    task_id: taskId ?? null,
    session: typeof session === 'string' ? session : '',
    phase: PHASES.INITIALIZED,
    design_id: null,
    design_version: null,
    design_hash: null,
    frozen_at: null,
    discovery_round: 0,
    incremental_discovery: false,
    history: [],
    created_at: null,
    updated_at: null,
  };
}

function hydrateLifecycle(projectId, raw, defaults = {}) {
  const base = defaultLifecycle(projectId, defaults);
  if (!isRecord(raw)) return base;
  const phase = typeof raw.phase === 'string' && Object.hasOwn(PHASES, raw.phase)
    ? raw.phase
    : base.phase;
  return {
    ...base,
    task_id: raw.task_id ?? base.task_id,
    session: typeof raw.session === 'string' ? raw.session : base.session,
    phase,
    design_id: typeof raw.design_id === 'string' && raw.design_id ? raw.design_id : null,
    design_version: raw.design_version ?? null,
    design_hash: typeof raw.design_hash === 'string' && raw.design_hash ? raw.design_hash : null,
    frozen_at: typeof raw.frozen_at === 'string' && raw.frozen_at ? raw.frozen_at : null,
    discovery_round: Number.isInteger(raw.discovery_round) && raw.discovery_round >= 0 ? raw.discovery_round : 0,
    incremental_discovery: Boolean(raw.incremental_discovery),
    history: Array.isArray(raw.history) ? raw.history.filter(isRecord) : [],
    created_at: typeof raw.created_at === 'string' ? raw.created_at : null,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : null,
  };
}

function inspectSqliteTable(root) {
  if (!isFile(databasePath(root))) return null;
  try {
    return withConnection((connection) => {
      if (!hasTable(connection, 'task_lifecycles')) return null;
      const cols = connection.prepare('PRAGMA table_info("task_lifecycles")').all().map((row) => row.name);
      return cols.length ? new Set(cols) : null;
    }, { root, readOnly: true });
  } catch {
    return null;
  }
}

function parseRowPayload(row) {
  if (!row) return null;
  if (typeof row.payload === 'string' && row.payload.trim()) {
    try {
      const parsed = JSON.parse(row.payload);
      if (isRecord(parsed)) return { ...row, ...parsed };
    } catch {
      // Fall back to flat columns below.
    }
  }
  const out = { ...row };
  if (typeof row.history === 'string') {
    try {
      out.history = JSON.parse(row.history);
    } catch {
      out.history = [];
    }
  }
  return out;
}

function readFromSqlite(projectId, cols, root) {
  const keyCol = cols.has('project_id') ? 'project_id' : (cols.has('id') ? 'id' : null);
  if (!keyCol) return null;
  const orderCol = cols.has('updated_at') ? ' ORDER BY updated_at DESC' : '';
  const row = withConnection(
    (connection) => connection.prepare(`SELECT * FROM task_lifecycles WHERE "${keyCol}" = ?${orderCol} LIMIT 1`).get(projectId),
    { root, readOnly: true },
  );
  return row ? parseRowPayload(row) : null;
}

function writeToSqlite(record, cols, root) {
  const values = {};
  const candidates = {
    id: record.project_id,
    project_id: record.project_id,
    task_id: record.task_id ?? '',
    session: record.session ?? '',
    session_id: record.session ?? '',
    phase: record.phase,
    design_id: record.design_id ?? '',
    design_version: record.design_version !== null && record.design_version !== undefined ? String(record.design_version) : '',
    design_hash: record.design_hash ?? '',
    frozen_at: record.frozen_at ?? '',
    discovery_round: record.discovery_round,
    incremental_discovery: Number(record.incremental_discovery),
    history: JSON.stringify(record.history),
    payload: JSON.stringify(record),
    created_at: record.created_at ?? now(),
    updated_at: record.updated_at ?? now(),
  };
  for (const [col, val] of Object.entries(candidates)) {
    if (cols.has(col)) values[col] = val;
  }
  const keys = Object.keys(values);
  if (!keys.length) return false;
  const conflictCol = cols.has('id') ? 'id' : (cols.has('project_id') ? 'project_id' : null);
  const quotedCols = keys.map((k) => `"${k}"`).join(', ');
  const placeholders = keys.map(() => '?').join(', ');
  const args = keys.map((k) => values[k]);
  withConnection((connection) => {
    if (conflictCol) {
      const updates = keys.filter((k) => k !== conflictCol).map((k) => `"${k}" = excluded."${k}"`).join(', ');
      const sql = updates
        ? `INSERT INTO task_lifecycles (${quotedCols}) VALUES (${placeholders}) ON CONFLICT("${conflictCol}") DO UPDATE SET ${updates}`
        : `INSERT OR REPLACE INTO task_lifecycles (${quotedCols}) VALUES (${placeholders})`;
      connection.prepare(sql).run(...args);
    } else {
      connection.prepare(`INSERT OR REPLACE INTO task_lifecycles (${quotedCols}) VALUES (${placeholders})`).run(...args);
    }
  }, { root });
  return true;
}

function readRecord(projectId, root) {
  const cols = inspectSqliteTable(root);
  if (cols) {
    try {
      const sqlRow = readFromSqlite(projectId, cols, root);
      if (sqlRow) return sqlRow;
    } catch {
      // Fall back to JSON file when SQLite table cannot be queried.
    }
  }
  const file = lifecycleFilePath(projectId, root);
  if (!isFile(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeRecord(record, root) {
  const cols = inspectSqliteTable(root);
  if (cols) {
    try {
      if (writeToSqlite(record, cols, root)) return;
    } catch {
      // Fall back to JSON file when SQLite write fails.
    }
  }
  const file = lifecycleFilePath(record.project_id, root);
  mkdirSync(dirname(file), { recursive: true });
  executionInputs.writeJson(file, record);
}

export function canTransition(fromPhase, toPhase) {
  if (typeof fromPhase !== 'string' || typeof toPhase !== 'string') return false;
  const allowed = VALID_TRANSITIONS[fromPhase];
  return Array.isArray(allowed) && allowed.includes(toPhase);
}

export function getLifecycle(projectId, { taskId = null, session = '', root = workspace() } = {}) {
  const id = normalizeProjectId(projectId);
  const raw = readRecord(id, root);
  return hydrateLifecycle(id, raw, { taskId, session });
}

export function transitionPhase(projectId, toPhase, {
  taskId = null, session = null, reason = '', metadata = null, root = workspace(),
} = {}) {
  const id = normalizeProjectId(projectId);
  if (typeof toPhase !== 'string' || !Object.hasOwn(PHASES, toPhase)) {
    throw new Error(`Invalid lifecycle phase: ${String(toPhase)}`);
  }
  return withNamedLock('lifecycles', safeProjectKey(id), () => {
    const current = getLifecycle(id, { taskId, session: session ?? '', root });
    if (!canTransition(current.phase, toPhase)) {
      throw new Error(`Invalid lifecycle transition for ${id}: ${current.phase} -> ${toPhase}`);
    }
    const stamp = now();
    const entry = {
      from: current.phase,
      to: toPhase,
      at: stamp,
      ...(reason ? { reason: String(reason).trim() } : {}),
      ...(isRecord(metadata) ? { metadata: structuredClone(metadata) } : {}),
    };
    const next = {
      ...current,
      task_id: taskId ?? current.task_id,
      session: session !== null ? String(session) : current.session,
      phase: toPhase,
      incremental_discovery: toPhase === PHASES.EXECUTING ? false : current.incremental_discovery,
      history: [...current.history, entry],
      created_at: current.created_at || stamp,
      updated_at: stamp,
    };
    writeRecord(next, root);
    return next;
  }, root);
}

export function bindDesignFreeze(projectId, {
  designVersion, designHash, designId = null, taskId = null, session = null, root = workspace(),
} = {}) {
  const id = normalizeProjectId(projectId);
  const cleanHash = typeof designHash === 'string' ? designHash.trim() : '';
  if (!cleanHash) throw new Error('bindDesignFreeze requires a non-empty designHash');
  const validVersion = (Number.isInteger(designVersion) && designVersion >= 1)
    || (typeof designVersion === 'string' && designVersion.trim().length > 0);
  if (!validVersion) throw new Error('bindDesignFreeze requires a valid designVersion');
  return withNamedLock('lifecycles', safeProjectKey(id), () => {
    const current = getLifecycle(id, { taskId, session: session ?? '', root });
    const stamp = now();
    const next = {
      ...current,
      task_id: taskId ?? current.task_id,
      session: session !== null ? String(session) : current.session,
      design_id: typeof designId === 'string' && designId.trim() ? designId.trim() : current.design_id,
      design_version: designVersion,
      design_hash: cleanHash,
      frozen_at: stamp,
      created_at: current.created_at || stamp,
      updated_at: stamp,
    };
    writeRecord(next, root);
    return next;
  }, root);
}

export function enterIncrementalDiscovery(projectId, {
  reason = '', taskId = null, session = null, root = workspace(),
} = {}) {
  const id = normalizeProjectId(projectId);
  return withNamedLock('lifecycles', safeProjectKey(id), () => {
    const current = getLifecycle(id, { taskId, session: session ?? '', root });
    if (current.phase !== PHASES.EXECUTING) {
      throw new Error(`Incremental discovery can only be entered from EXECUTING phase (current: ${current.phase})`);
    }
    const stamp = now();
    const round = current.discovery_round + 1;
    const entry = {
      from: PHASES.EXECUTING,
      to: PHASES.DISCOVERING,
      at: stamp,
      reason: String(reason || '').trim() || 'incremental_discovery',
      metadata: { discovery_round: round },
    };
    const next = {
      ...current,
      task_id: taskId ?? current.task_id,
      session: session !== null ? String(session) : current.session,
      phase: PHASES.DISCOVERING,
      discovery_round: round,
      incremental_discovery: true,
      history: [...current.history, entry],
      created_at: current.created_at || stamp,
      updated_at: stamp,
    };
    writeRecord(next, root);
    return next;
  }, root);
}
