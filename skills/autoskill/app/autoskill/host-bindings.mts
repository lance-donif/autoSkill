// Explicit host/task references and versioned selection, independent of business state.
import { DatabaseSync } from 'node:sqlite';
import { databasePath, init as initDb, newId, now, transaction, withConnection } from './database.mts';
import { isFile, isRecord, stableJson } from './files.mts';
import * as maintenance from './maintenance.mts';
import * as paging from './paging.mts';
import { workspace } from './paths.mts';

export const FIELDS = Object.freeze(['task_session_id', 'project_id', 'workflow_id', 'cycle_id', 'run_id', 'label'] as const);
type BindingField = typeof FIELDS[number];
type BindingValues = Record<BindingField, string | null>;

interface BindingRow extends Record<string, unknown> {
  id: string;
  revision: number;
  task_session_id: string | null;
  project_id: string | null;
  workflow_id: string | null;
  cycle_id: string | null;
  run_id: string | null;
  label: string | null;
}

interface SelectionState {
  binding_id: string | null;
  revision: number;
}

interface RequestReceiptResult {
  kind: string;
  key: string;
  scope: string;
  state: string;
  response: unknown;
}

export class BindingError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export function identity(host: unknown, hostSessionId: unknown): [string, string] {
  if (typeof host !== 'string' || !host || typeof hostSessionId !== 'string') {
    throw new BindingError('validation_error', '宿主名称和宿主会话标识需要是文字');
  }
  return [host, hostSessionId];
}

export function withSnapshot<T>(callback: (connection: DatabaseSync | null) => T, root = workspace()): T {
  const file = databasePath(root);
  if (!isFile(file)) return callback(null);
  return maintenance.access(root, () => {
    const connection = new DatabaseSync(file, { readOnly: true, timeout: 30_000 });
    try {
      connection.exec('PRAGMA query_only=ON; BEGIN');
      return callback(connection);
    } finally {
      connection.close();
    }
  }) as T;
}

export function hasTable(connection: DatabaseSync | null, name: string): connection is DatabaseSync {
  return connection !== null && Boolean(connection.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

export function selection(connection: DatabaseSync | null, host: string, hostSessionId: string): SelectionState {
  const row = hasTable(connection, 'host_task_selections')
    ? connection.prepare('SELECT selected_binding_id,revision FROM host_task_selections WHERE host = ? AND host_session_id = ?').get(host, hostSessionId) as { selected_binding_id: string | null; revision: number } | undefined
    : undefined;
  return row ? { binding_id: row.selected_binding_id, revision: Number(row.revision) } : { binding_id: null, revision: 0 };
}

export function binding(connection: DatabaseSync | null, host: string, hostSessionId: string, bindingId: unknown): BindingRow {
  if (typeof bindingId !== 'string') {
    throw new BindingError('validation_error', '任务绑定标识需要是文字');
  }
  const row = hasTable(connection, 'host_task_bindings')
    ? connection.prepare('SELECT * FROM host_task_bindings WHERE id = ? AND host = ? AND host_session_id = ?').get(bindingId, host, hostSessionId) as Record<string, unknown> | undefined
    : undefined;
  if (!row) {
    throw new BindingError('not_found', '当前宿主会话没有这条任务绑定', { binding_id: bindingId });
  }
  return { ...row } as BindingRow;
}

export function pageInfo(total: number, returned: number, limit: number, offset: number, revision: string, query: Record<string, unknown>) {
  const end = offset + returned;
  const token = { version: 1, offset: end, revision, query: paging.revision(query) };
  const cursor = end < total ? Buffer.from(JSON.stringify(token)).toString('base64url') : null;
  return { total, returned, limit, has_more: end < total, next_cursor: cursor, content_revision: revision };
}

export function bindingPage(
  connection: DatabaseSync | null,
  host: string,
  hostSessionId: string,
  { limit = 20, cursor = null }: { limit?: number; cursor?: string | null } = {},
) {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new BindingError('validation_error', '每页数量需要是正整数');
  }
  const query = { host, host_session_id: hostSessionId };
  const exists = hasTable(connection, 'host_task_bindings');
  const counts = exists
    ? (connection.prepare('SELECT COUNT(*) n,COALESCE(SUM(revision),0) versions FROM host_task_bindings WHERE host = ? AND host_session_id = ?').get(host, hostSessionId) as { n: number; versions: number })
    : { n: 0, versions: 0 };
  const rev = paging.revision([query, counts.n, counts.versions]);
  const offset = paging.position(cursor, rev, query);
  const rows = exists
    ? connection.prepare('SELECT * FROM host_task_bindings WHERE host = ? AND host_session_id = ? ORDER BY created_at,id LIMIT ? OFFSET ?')
      .all(host, hostSessionId, limit, offset).map((r) => ({ ...(r as Record<string, unknown>) }))
    : [];
  return { items: rows, page: pageInfo(Number(counts.n), rows.length, limit, offset, rev, query) };
}

export function listBindings(
  host: string,
  hostSessionId: string,
  { limit = 20, cursor = null, root = workspace() }: { limit?: number; cursor?: string | null; root?: string } = {},
) {
  identity(host, hostSessionId);
  return withSnapshot((connection) => ({
    bindings: bindingPage(connection, host, hostSessionId, { limit, cursor }),
    selection: selection(connection, host, hostSessionId),
  }), root);
}

function checkRequest(connection: DatabaseSync, body: Record<string, unknown>, action: string): [string, unknown] {
  const key = body.idempotency_key;
  if (typeof key !== 'string' || !key.trim()) {
    throw new BindingError('validation_error', '请提供稳定的 idempotency_key，重试时使用同一值');
  }
  const digest = paging.revision({ action, body });
  const row = connection.prepare(
    'SELECT payload_hash,response FROM host_task_requests WHERE host = ? AND host_session_id = ? AND request_key = ?',
  ).get(String(body.host), String(body.host_session_id), key) as { payload_hash: string; response: string } | undefined;
  if (row && row.payload_hash !== digest) {
    throw new BindingError('idempotency_conflict', '同一幂等键已经用于不同请求');
  }
  return [digest, row ? JSON.parse(row.response) : null];
}

function writeReceipt<T>(connection: DatabaseSync, body: Record<string, unknown>, digest: string, result: T): T {
  connection.prepare(
    'INSERT INTO host_task_requests(host,host_session_id,request_key,payload_hash,response,created_at) VALUES(?,?,?,?,?,?)',
  ).run(String(body.host), String(body.host_session_id), String(body.idempotency_key), digest, stableJson(result), now());
  return result;
}

function withBindingRequest<T>(
  body: unknown,
  action: string,
  root: string,
  mutate: (connection: DatabaseSync, host: string, hostSessionId: string, bodyRec: Record<string, unknown>) => T,
): T {
  if (!isRecord(body)) throw new BindingError('validation_error', '请求体必须是对象');
  const [host, hostSessionId] = identity(body.host, body.host_session_id);
  initDb(root);
  return withConnection((connection: DatabaseSync) => transaction(connection, () => {
    const [digest, previousResult] = checkRequest(connection, body, action);
    if (previousResult !== null) return previousResult as T;
    return writeReceipt(connection, body, digest, mutate(connection, host, hostSessionId, body));
  }), { root }) as T;
}

function checkExpectedRevision(value: unknown, actual: number): void {
  if (!Number.isInteger(value) || value !== actual) {
    throw new BindingError('revision_conflict', '任务绑定或选择已变化，请读取最新版本后重试', {
      expected_revision: value,
      revision: actual,
    });
  }
}

function getReference(connection: DatabaseSync, table: string, rowId: string): Record<string, unknown> {
  const row = hasTable(connection, table)
    ? connection.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(rowId) as Record<string, unknown> | undefined
    : undefined;
  if (!row) throw new BindingError('not_found', '绑定引用的记录不存在', { id: rowId });
  return { ...row };
}

function checkProjectMatch(value: BindingValues, projectId: string | null): void {
  if (value.project_id && value.project_id !== projectId) {
    throw new BindingError('reference_conflict', '绑定中的项目与工作流或运行不一致');
  }
  value.project_id = projectId;
}

function checkReferences(connection: DatabaseSync, value: BindingValues): void {
  if (value.workflow_id) {
    const flow = getReference(connection, 'workflow_runtime', value.workflow_id);
    const flowProjectId = flow.project_id === null || flow.project_id === undefined ? null : String(flow.project_id);
    const flowCycleId = flow.cycle_id === null || flow.cycle_id === undefined ? null : String(flow.cycle_id);
    checkProjectMatch(value, flowProjectId);
    value.cycle_id = value.cycle_id || flowCycleId;
    if (
      value.cycle_id !== flowCycleId
      && !connection.prepare('SELECT 1 FROM workflow_items WHERE workflow_id = ? AND cycle_id = ? LIMIT 1').get(value.workflow_id, value.cycle_id)
    ) {
      throw new BindingError('reference_conflict', '周期不属于这条工作流');
    }
  } else if (value.cycle_id) {
    throw new BindingError('reference_conflict', '绑定周期时需要对应的工作流');
  }
  if (value.run_id) {
    const run = getReference(connection, 'runs', value.run_id);
    const runProjectId = run.project_id === null || run.project_id === undefined ? null : String(run.project_id);
    checkProjectMatch(value, runProjectId);
    if (
      value.workflow_id
      && !connection.prepare('SELECT 1 FROM workflow_items WHERE workflow_id = ? AND cycle_id = ? AND run_id = ?')
        .get(value.workflow_id, value.cycle_id, value.run_id)
    ) {
      throw new BindingError('reference_conflict', '运行不属于绑定的工作流周期');
    }
  }
  if (value.project_id) getReference(connection, 'projects', value.project_id);
}

function extractValues(body: Record<string, unknown>, previous: BindingRow | null): BindingValues {
  const value = {} as BindingValues;
  for (const key of FIELDS) {
    const isText = key === 'task_session_id' || key === 'label';
    let item: unknown = Object.hasOwn(body, key) ? body[key] : (previous ? previous[key] : (isText ? '' : null));
    if (typeof item !== 'string' && (isText || item !== null)) {
      throw new BindingError('validation_error', '任务会话、标签和关联标识需要是文字', { field: key });
    }
    if (!isText && item === '') item = null;
    value[key] = item as string | null;
  }
  return value;
}

export function upsert(body: unknown, root = workspace()) {
  return withBindingRequest(body, 'bind', root, (connection, host, hostSessionId, bodyRec) => {
    const previous = bodyRec.binding_id ? binding(connection, host, hostSessionId, bodyRec.binding_id) : null;
    checkExpectedRevision(Object.hasOwn(bodyRec, 'expected_revision') ? bodyRec.expected_revision : 0, previous ? previous.revision : 0);
    const value = extractValues(bodyRec, previous);
    checkReferences(connection, value);
    let bindingId: string = previous?.id ?? '';
    if (previous) {
      if (FIELDS.some((k) => value[k] !== previous[k])) {
        connection.prepare(
          'UPDATE host_task_bindings SET task_session_id=?,project_id=?,workflow_id=?,cycle_id=?,run_id=?,label=?,revision=revision+1,updated_at=? WHERE id=?',
        ).run(...FIELDS.map((k) => value[k]), now(), previous.id);
      }
    } else {
      bindingId = newId('binding');
      const stamp = now();
      connection.prepare(
        'INSERT INTO host_task_bindings(id,host,host_session_id,task_session_id,project_id,workflow_id,cycle_id,run_id,label,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      ).run(bindingId, host, hostSessionId, ...FIELDS.map((k) => value[k]), stamp, stamp);
    }
    return {
      binding: binding(connection, host, hostSessionId, bindingId),
      selection: selection(connection, host, hostSessionId),
    };
  });
}

export function select(body: unknown, root = workspace()) {
  return withBindingRequest(body, 'select', root, (connection, host, hostSessionId, bodyRec) => {
    const current = selection(connection, host, hostSessionId);
    checkExpectedRevision(bodyRec.expected_revision, current.revision);
    const bindingId = bodyRec.binding_id ?? null;
    if (bindingId !== null) binding(connection, host, hostSessionId, bindingId);
    connection.prepare(
      'INSERT INTO host_task_selections(host,host_session_id,selected_binding_id,revision,updated_at) VALUES(?,?,?,?,?) '
      + 'ON CONFLICT(host,host_session_id) DO UPDATE SET selected_binding_id=excluded.selected_binding_id,revision=excluded.revision,updated_at=excluded.updated_at',
    ).run(host, hostSessionId, bindingId === null ? null : String(bindingId), current.revision + 1, now());
    return { selection: selection(connection, host, hostSessionId) };
  });
}

export function requestReceipt(
  host: string,
  hostSessionId: string,
  { kind, key, scope = '', root = workspace() }: { kind?: string; key?: string; scope?: string; root?: string } = {},
): RequestReceiptResult {
  identity(host, hostSessionId);
  if (!kind || !['binding', 'workflow'].includes(kind) || typeof key !== 'string' || !key || typeof scope !== 'string') {
    throw new BindingError('validation_error', '需要 binding/workflow 类型、原请求 key 和 scope');
  }
  const result: RequestReceiptResult = { kind, key, scope, state: 'missing', response: null };
  return withSnapshot((connection) => {
    const row = kind === 'binding'
      ? (hasTable(connection, 'host_task_requests')
        ? connection.prepare("SELECT response,'completed' state FROM host_task_requests WHERE host=? AND host_session_id=? AND request_key=?").get(host, hostSessionId, key) as { response: string | null; state: string } | undefined
        : undefined)
      : (hasTable(connection, 'workflow_requests')
        ? connection.prepare('SELECT response,state FROM workflow_requests WHERE scope=? AND request_key=?').get(scope, key) as { response: string | null; state: string } | undefined
        : undefined);
    if (row) {
      result.state = row.state;
      result.response = row.response ? JSON.parse(row.response) : null;
    }
    return result;
  }, root);
}
