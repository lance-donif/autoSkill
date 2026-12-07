// Explicit host/task references and versioned selection, independent of business state.
import { DatabaseSync } from 'node:sqlite';
import { databasePath, init as initDb, newId, now, transaction, withConnection } from './database.mjs';
import { isFile, isRecord, stableJson } from './files.mjs';
import * as maintenance from './maintenance.mjs';
import * as paging from './paging.mjs';
import { workspace } from './paths.mjs';

export const FIELDS = Object.freeze(['task_session_id', 'project_id', 'workflow_id', 'cycle_id', 'run_id', 'label']);

export class BindingError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export function identity(host, hostSessionId) {
  if (typeof host !== 'string' || !host || typeof hostSessionId !== 'string') {
    throw new BindingError('validation_error', '宿主名称和宿主会话标识需要是文字');
  }
  return [host, hostSessionId];
}

export function withSnapshot(callback, root = workspace()) {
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
  });
}

export function hasTable(connection, name) {
  return connection !== null && Boolean(connection.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

export function selection(connection, host, hostSessionId) {
  const row = hasTable(connection, 'host_task_selections')
    ? connection.prepare('SELECT selected_binding_id,revision FROM host_task_selections WHERE host = ? AND host_session_id = ?').get(host, hostSessionId)
    : null;
  return row ? { binding_id: row.selected_binding_id, revision: row.revision } : { binding_id: null, revision: 0 };
}

export function binding(connection, host, hostSessionId, bindingId) {
  if (typeof bindingId !== 'string') {
    throw new BindingError('validation_error', '任务绑定标识需要是文字');
  }
  const row = hasTable(connection, 'host_task_bindings')
    ? connection.prepare('SELECT * FROM host_task_bindings WHERE id = ? AND host = ? AND host_session_id = ?').get(bindingId, host, hostSessionId)
    : null;
  if (!row) {
    throw new BindingError('not_found', '当前宿主会话没有这条任务绑定', { binding_id: bindingId });
  }
  return { ...row };
}

export function pageInfo(total, returned, limit, offset, revision, query) {
  const end = offset + returned;
  const token = { version: 1, offset: end, revision, query: paging.revision(query) };
  const cursor = end < total ? Buffer.from(JSON.stringify(token)).toString('base64url') : null;
  return { total, returned, limit, has_more: end < total, next_cursor: cursor, content_revision: revision };
}

export function bindingPage(connection, host, hostSessionId, { limit = 20, cursor = null } = {}) {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new BindingError('validation_error', '每页数量需要是正整数');
  }
  const query = { host, host_session_id: hostSessionId };
  const exists = hasTable(connection, 'host_task_bindings');
  const counts = exists
    ? connection.prepare('SELECT COUNT(*) n,COALESCE(SUM(revision),0) versions FROM host_task_bindings WHERE host = ? AND host_session_id = ?').get(host, hostSessionId)
    : { n: 0, versions: 0 };
  const rev = paging.revision([query, counts.n, counts.versions]);
  const offset = paging.position(cursor, rev, query);
  const rows = exists
    ? connection.prepare('SELECT * FROM host_task_bindings WHERE host = ? AND host_session_id = ? ORDER BY created_at,id LIMIT ? OFFSET ?')
      .all(host, hostSessionId, limit, offset).map((r) => ({ ...r }))
    : [];
  return { items: rows, page: pageInfo(counts.n, rows.length, limit, offset, rev, query) };
}

export function listBindings(host, hostSessionId, { limit = 20, cursor = null, root = workspace() } = {}) {
  identity(host, hostSessionId);
  return withSnapshot((connection) => ({
    bindings: bindingPage(connection, host, hostSessionId, { limit, cursor }),
    selection: selection(connection, host, hostSessionId),
  }), root);
}

function checkRequest(connection, body, action) {
  const key = body.idempotency_key;
  if (typeof key !== 'string' || !key.trim()) {
    throw new BindingError('validation_error', '请提供稳定的 idempotency_key，重试时使用同一值');
  }
  const digest = paging.revision({ action, body });
  const row = connection.prepare(
    'SELECT payload_hash,response FROM host_task_requests WHERE host = ? AND host_session_id = ? AND request_key = ?',
  ).get(body.host, body.host_session_id, key);
  if (row && row.payload_hash !== digest) {
    throw new BindingError('idempotency_conflict', '同一幂等键已经用于不同请求');
  }
  return [digest, row ? JSON.parse(row.response) : null];
}

function writeReceipt(connection, body, digest, result) {
  connection.prepare(
    'INSERT INTO host_task_requests(host,host_session_id,request_key,payload_hash,response,created_at) VALUES(?,?,?,?,?,?)',
  ).run(body.host, body.host_session_id, body.idempotency_key, digest, stableJson(result), now());
  return result;
}

function withBindingRequest(body, action, root, mutate) {
  if (!isRecord(body)) throw new BindingError('validation_error', '请求体必须是对象');
  const [host, hostSessionId] = identity(body.host, body.host_session_id);
  initDb(root);
  return withConnection((connection) => transaction(connection, () => {
    const [digest, previousResult] = checkRequest(connection, body, action);
    if (previousResult !== null) return previousResult;
    return writeReceipt(connection, body, digest, mutate(connection, host, hostSessionId));
  }), { root });
}

function checkExpectedRevision(value, actual) {
  if (!Number.isInteger(value) || value !== actual) {
    throw new BindingError('revision_conflict', '任务绑定或选择已变化，请读取最新版本后重试', {
      expected_revision: value,
      revision: actual,
    });
  }
}

function getReference(connection, table, rowId) {
  const row = hasTable(connection, table) ? connection.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(rowId) : null;
  if (!row) throw new BindingError('not_found', '绑定引用的记录不存在', { id: rowId });
  return { ...row };
}

function checkProjectMatch(value, projectId) {
  if (value.project_id && value.project_id !== projectId) {
    throw new BindingError('reference_conflict', '绑定中的项目与工作流或运行不一致');
  }
  value.project_id = projectId;
}

function checkReferences(connection, value) {
  if (value.workflow_id) {
    const flow = getReference(connection, 'workflow_runtime', value.workflow_id);
    checkProjectMatch(value, flow.project_id);
    value.cycle_id = value.cycle_id || flow.cycle_id;
    if (
      value.cycle_id !== flow.cycle_id
      && !connection.prepare('SELECT 1 FROM workflow_items WHERE workflow_id = ? AND cycle_id = ? LIMIT 1').get(value.workflow_id, value.cycle_id)
    ) {
      throw new BindingError('reference_conflict', '周期不属于这条工作流');
    }
  } else if (value.cycle_id) {
    throw new BindingError('reference_conflict', '绑定周期时需要对应的工作流');
  }
  if (value.run_id) {
    const run = getReference(connection, 'runs', value.run_id);
    checkProjectMatch(value, run.project_id);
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

function extractValues(body, previous) {
  const value = {};
  for (const key of FIELDS) {
    const isText = key === 'task_session_id' || key === 'label';
    let item = Object.hasOwn(body, key) ? body[key] : (previous ? previous[key] : (isText ? '' : null));
    if (typeof item !== 'string' && (isText || item !== null)) {
      throw new BindingError('validation_error', '任务会话、标签和关联标识需要是文字', { field: key });
    }
    if (!isText && item === '') item = null;
    value[key] = item;
  }
  return value;
}

export function upsert(body, root = workspace()) {
  return withBindingRequest(body, 'bind', root, (connection, host, hostSessionId) => {
    const previous = body.binding_id ? binding(connection, host, hostSessionId, body.binding_id) : null;
    checkExpectedRevision(Object.hasOwn(body, 'expected_revision') ? body.expected_revision : 0, previous ? previous.revision : 0);
    const value = extractValues(body, previous);
    checkReferences(connection, value);
    let bindingId = previous?.id;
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

export function select(body, root = workspace()) {
  return withBindingRequest(body, 'select', root, (connection, host, hostSessionId) => {
    const current = selection(connection, host, hostSessionId);
    checkExpectedRevision(body.expected_revision, current.revision);
    const bindingId = body.binding_id ?? null;
    if (bindingId !== null) binding(connection, host, hostSessionId, bindingId);
    connection.prepare(
      'INSERT INTO host_task_selections(host,host_session_id,selected_binding_id,revision,updated_at) VALUES(?,?,?,?,?) '
      + 'ON CONFLICT(host,host_session_id) DO UPDATE SET selected_binding_id=excluded.selected_binding_id,revision=excluded.revision,updated_at=excluded.updated_at',
    ).run(host, hostSessionId, bindingId, current.revision + 1, now());
    return { selection: selection(connection, host, hostSessionId) };
  });
}

export function requestReceipt(host, hostSessionId, { kind, key, scope = '', root = workspace() } = {}) {
  identity(host, hostSessionId);
  if (!['binding', 'workflow'].includes(kind) || typeof key !== 'string' || !key || typeof scope !== 'string') {
    throw new BindingError('validation_error', '需要 binding/workflow 类型、原请求 key 和 scope');
  }
  const result = { kind, key, scope, state: 'missing', response: null };
  return withSnapshot((connection) => {
    const row = kind === 'binding'
      ? (hasTable(connection, 'host_task_requests')
        ? connection.prepare("SELECT response,'completed' state FROM host_task_requests WHERE host=? AND host_session_id=? AND request_key=?").get(host, hostSessionId, key)
        : null)
      : (hasTable(connection, 'workflow_requests')
        ? connection.prepare('SELECT response,state FROM workflow_requests WHERE scope=? AND request_key=?').get(scope, key)
        : null);
    if (row) {
      result.state = row.state;
      result.response = row.response ? JSON.parse(row.response) : null;
    }
    return result;
  }, root);
}
