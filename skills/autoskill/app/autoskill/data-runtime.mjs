// A relocation journal preserves historical evidence and prevents replaying an in-flight operation.
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, globSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { databasePath, hasTable, now, schemaVersion, transaction } from './database.mjs';
import { resolve as resolveRef } from './data-refs.mjs';
import { canonicalPath, isFile, isRecord, readJson, sha256, writeJson } from './files.mjs';
import { withMaintenance } from './locking.mjs';
import { localPath } from './paths.mjs';
import { legacyMatches, locationId, machineId, owns, readLocation } from './runtime-identity.mjs';
import { nextDue, stamp } from './schedule-rules.mjs';

const RUNTIME_FILES = ['service.json', 'queue-worker.json', 'queue-worker.lock', 'recording.json', 'recordings', 'browser-control', 'host-deliveries'];
const TABLES = new Set(['runs', 'tasks', 'host_outbox', 'workflow_items', 'workflow_attempts', 'workflow_operations', 'workflow_runtime']);
const INTERRUPTED = '数据目录已重新附着；原进程状态未知，保留已有结果，未自动重放';
const UNCERTAIN = '数据目录已重新附着，需要在当前宿主核实原投递；未自动重发';

function openDatabase(root, readOnly, inspect) {
  const db = new DatabaseSync(databasePath(root), { readOnly, timeout: 30_000, enableForeignKeyConstraints: false });
  try {
    schemaVersion(db);
    return inspect(db);
  } finally {
    db.close();
  }
}

function rows(connection, table, filter = '1=1') {
  if (!hasTable(connection, table)) return [];
  return connection.prepare(`SELECT * FROM ${table} WHERE ${filter}`).all().map((row) => ({ ...row }));
}

export function activities(root) {
  const found = [];
  if (isFile(databasePath(root))) {
    const runs = openDatabase(root, true, (connection) => rows(connection, 'runs', "status='Running'"));
    for (const run of runs) {
      if (owns(run.pid, run.owner_identity, root) || legacyMatches(run.pid, root)) {
        found.push({ kind: 'run', id: run.id, project_id: run.project_id, pid: run.pid });
      }
    }
  }
  for (const file of [join(localPath(root), 'recording.json'), ...globSync('.local/recordings/*/recording.json', { cwd: root }).map((name) => join(root, name))]) {
    if (!isFile(file)) continue;
    const recording = readJson(file);
    const owner = recording.network_capture ?? {};
    if (owns(owner.pid, owner.owner, root) || legacyMatches(owner.pid, root)) {
      found.push({ kind: 'recording', id: recording.session_id ?? null, project_id: recording.project_id ?? null, pid: owner.pid });
    }
  }
  for (const relative of globSync('.local/browser-control/*.owner.json', { cwd: root })) {
    const owner = readJson(join(root, relative));
    if (owns(owner.pid, owner, root)) found.push({ kind: 'browser', id: basename(relative, '.json'), pid: owner.pid });
  }
  return found;
}

function change(event, table, original, proposed) {
  const values = Object.fromEntries(Object.entries(proposed).filter(([key]) => Object.hasOwn(original, key)));
  if (!Object.keys(values).length) return;
  if (!event.original_rows[table]) event.original_rows[table] = [];
  event.original_rows[table].push(original);
  event.updates.push({ table, id: original.id, values });
}

function taskChanges(task, at) {
  const values = task.host_session_id ? { host_session_id: '' } : {};
  const nowMs = Date.parse(at);
  const due = Date.parse(task.next_due);
  if (task.enabled && due <= nowMs) {
    const rule = JSON.parse(task.rule);
    if (rule.kind === 'at') Object.assign(values, { enabled: 0, next_due: null });
    else values.next_due = stamp(nextDue(rule, nowMs, due));
  }
  return Object.keys(values).length ? { ...values, revision: (task.revision ?? 0) + 1, updated_at: at } : values;
}

function workflowChanges(connection, event, runs) {
  const items = rows(connection, 'workflow_items').filter((row) => row.state === 'leased'
    || (row.state === 'waiting_execution' && runs.has(row.run_id)));
  const identities = new Set(items.map(({ id }) => id));
  const workflows = new Set(items.map(({ workflow_id }) => workflow_id));
  for (const row of items) change(event, 'workflow_items', row, { state: 'recovering' });
  for (const row of rows(connection, 'workflow_attempts', "state IN ('leased','waiting_execution')")) {
    if (row.state === 'leased' || identities.has(row.item_id)) {
      change(event, 'workflow_attempts', row, { state: 'obsolete', finished_at: event.at });
    }
  }
  for (const row of rows(connection, 'workflow_operations', "side_effect=1 AND state IN ('intended','unknown')")) {
    if (identities.has(row.item_id)) {
      change(event, 'workflow_operations', row, { state: 'unknown', receipt_token: `relocated-${randomUUID().replaceAll('-', '')}` });
    }
  }
  for (const row of rows(connection, 'workflow_runtime')) {
    if (workflows.has(row.id)) change(event, 'workflow_runtime', row, { revision: row.revision + 1, updated_at: event.at,
      conclusion: ['violated', 'mixed'].includes(row.conclusion) ? row.conclusion : 'incomplete' });
  }
}

function databaseChanges(connection, event) {
  const runs = rows(connection, 'runs', "status IN ('Queued','Running')");
  for (const run of runs) {
    change(event, 'runs', run, { status: run.failed ? 'Fail' : 'Blocked', cancel: 1, pid: null, claim_token: '',
      owner_identity: '{}', finished_at: event.at, current: '', reason: (run.reason ? `${run.reason}；` : '') + INTERRUPTED });
  }
  for (const task of rows(connection, 'tasks')) change(event, 'tasks', task, taskChanges(task, event.at));
  for (const row of rows(connection, 'host_outbox', "state IN ('pending','dispatching','unknown')")) {
    const payload = JSON.parse(row.payload);
    if (isRecord(payload.parameters) && Object.hasOwn(payload.parameters, 'host_session_id')) payload.parameters.host_session_id = '';
    change(event, 'host_outbox', row, { state: 'unknown', owner: '', token: '', lease_until: null, reason: UNCERTAIN,
      updated_at: event.at, payload: JSON.stringify(payload) });
  }
  workflowChanges(connection, event, new Set(runs.map(({ id }) => id)));
}

function syncParents(file, root) {
  if (process.platform === 'win32') return;
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const fd = openSync(dir, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    if (dir === root || dir === dirname(dir)) break;
  }
}

function durableJson(file, value, root) {
  writeJson(file, value);
  syncParents(file, root);
}

const pendingPath = (root) => join(localPath(root), 'relocation-pending.json');
const eventPath = (root, id) => join(localPath(root), 'relocations', id, 'event.json');

function prepare(root, previous, current) {
  const id = randomUUID().replaceAll('-', '');
  const event = { schema_version: 1, id, at: now(), previous_location: previous, location: current,
    original_rows: {}, updates: [], runtime_files: [] };
  if (isFile(databasePath(root))) {
    openDatabase(root, true, (connection) => transaction(connection, () => databaseChanges(connection, event), { immediate: false }));
  }
  for (const name of RUNTIME_FILES) {
    if (existsSync(join(localPath(root), name))) {
      event.runtime_files.push({ source: `.local/${name}`, saved: `.local/relocations/${id}/runtime/${name}` });
    }
  }
  event.runs = event.original_rows.runs ?? [];
  event.tasks = event.original_rows.tasks ?? [];
  const file = eventPath(root, id);
  durableJson(file, event, root);
  durableJson(pendingPath(root), { event_id: id, sha256: sha256(readFileSync(file)) }, root);
  return event;
}

function pending(root) {
  const pointer = readJson(pendingPath(root), null);
  if (pointer == null) return null;
  if (!isRecord(pointer) || !/^[a-f0-9]{32}$/.test(pointer.event_id ?? '')) {
    throw new Error('数据重新附着日志标识无效，原状态未覆盖');
  }
  const file = resolveRef(`.local/relocations/${pointer.event_id}/event.json`, root);
  const bytes = readFileSync(file);
  if (sha256(bytes) !== pointer.sha256) throw new Error('数据重新附着日志校验失败，原状态未覆盖');
  const event = JSON.parse(bytes.toString('utf8'));
  if (event.schema_version !== 1 || event.id !== pointer.event_id || !isRecord(event.original_rows)
    || !isRecord(event.location) || !Array.isArray(event.updates) || !Array.isArray(event.runtime_files)) {
    throw new Error('数据重新附着日志格式无效，原状态未覆盖');
  }
  return event;
}

function checkOriginals(connection, event) {
  for (const [table, originals] of Object.entries(event.original_rows)) {
    if (!TABLES.has(table) || !Array.isArray(originals)) throw new Error('数据重新附着日志包含未知运行表');
    const get = connection.prepare(`SELECT * FROM ${table} WHERE id=?`);
    for (const original of originals) {
      const current = get.get(original.id);
      if (!current || Object.entries(original).some(([key, value]) => current[key] !== value)) {
        throw new Error(`重新附着准备后运行态已变化，未覆盖新状态：${table}/${original.id}`);
      }
    }
  }
}

function updateRow(connection, { table, id, values }) {
  if (!TABLES.has(table) || !isRecord(values)) throw new Error('数据重新附着日志包含未知运行字段');
  const columns = new Set(connection.prepare(`PRAGMA table_info(${table})`).all().map(({ name }) => name));
  const keys = Object.keys(values);
  if (!keys.length || keys.some((key) => !/^[a-z_]+$/.test(key) || !columns.has(key))) {
    throw new Error('数据重新附着日志包含未知运行字段');
  }
  const fields = keys.map((key) => `"${key}"=?`).join(',');
  connection.prepare(`UPDATE ${table} SET ${fields} WHERE id=?`).run(...keys.map((key) => values[key]), id);
}

function applyDatabase(root, event) {
  if (!isFile(databasePath(root))) {
    if (event.updates.length) throw new Error('数据重新附着期间运行库丢失，未丢弃原状态日志');
    return;
  }
  openDatabase(root, false, (connection) => transaction(connection, () => {
    connection.exec('CREATE TABLE IF NOT EXISTS data_relocation_receipts (id TEXT PRIMARY KEY,applied_at TEXT NOT NULL)');
    if (connection.prepare('SELECT 1 FROM data_relocation_receipts WHERE id=?').get(event.id)) return;
    checkOriginals(connection, event);
    for (const update of event.updates) updateRow(connection, update);
    connection.prepare('INSERT INTO data_relocation_receipts(id,applied_at) VALUES(?,?)').run(event.id, event.at);
  }));
}

function archiveRuntime(root, event) {
  for (const item of event.runtime_files) {
    const name = RUNTIME_FILES.find((entry) => item.source === `.local/${entry}`);
    if (!name || item.saved !== `.local/relocations/${event.id}/runtime/${name}`) throw new Error('数据重新附着日志路径无效');
    const source = resolveRef(item.source, root);
    const target = resolveRef(item.saved, root);
    if (existsSync(target)) {
      if (existsSync(source)) throw new Error(`重新附着恢复时原运行目录又出现新内容，未覆盖归档：${item.source}`);
      continue;
    }
    if (!existsSync(source)) throw new Error(`重新附着恢复时运行目录缺失，原日志已保留：${item.source}`);
    mkdirSync(dirname(target), { recursive: true });
    renameSync(source, target);
    syncParents(target, root);
    syncParents(source, root);
  }
}

function finish(root, event) {
  applyDatabase(root, event);
  archiveRuntime(root, event);
  durableJson(join(localPath(root), 'runtime-location.json'), { ...event.location, attached_at: event.at, attachment_id: event.id }, root);
  unlinkSync(pendingPath(root));
  syncParents(pendingPath(root), root);
  return { relocated: Boolean(Object.keys(event.previous_location).length || event.updates.length || event.runtime_files.length), event_id: event.id };
}

export function attach(root, { force = false, locationRoot = root } = {}) {
  const selected = canonicalPath(root);
  return withMaintenance(selected, () => {
    const current = { machine_id: machineId(), location_id: locationId(locationRoot) };
    const journal = pending(selected);
    const recovered = journal && finish(selected, journal);
    const previous = readLocation(selected);
    if ((!force || recovered) && current.machine_id === previous.machine_id && current.location_id === previous.location_id) {
      return recovered || { relocated: false };
    }
    return finish(selected, prepare(selected, previous, current));
  }, { exclusive: true });
}
