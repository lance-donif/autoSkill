// Keep the published SQLite format and its schema fingerprints across runtime changes.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrateAccounts, migrateCases, migrateProjects } from './catalog.mjs';
import { isFile, sha256 } from './files.mjs';
import { assertSynchronous, withMaintenance, withNamedLock } from './locking.mjs';
import { localPath, workspace } from './paths.mjs';
import { current, noteNewDatabase } from './runtime-identity.mjs';
import { warn as logWarn } from './runtime-log.mjs';

export const SCHEMA_VERSION = 3;
export const FINISHED = Object.freeze(['Pass', 'Fail', 'Blocked', 'Cancelled']);
const SCHEMA = readFileSync(new URL('./database-schema.sql', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const WORKFLOW_RUN_INDEX = 'CREATE INDEX IF NOT EXISTS workflow_items_by_run ON workflow_items(run_id, sequence DESC) WHERE run_id IS NOT NULL';
export const SCHEMA_FINGERPRINT = sha256(`${SCHEMA_VERSION}\n${SCHEMA}\n${WORKFLOW_RUN_INDEX}`).slice(0, 24);
const DATABASE_TIMEOUT = 30_000;
const SQLITE_RETRY_DELAYS_MS = Object.freeze([50, 100, 200, 350, 500]);
const RETRY_PAUSE = new Int32Array(new SharedArrayBuffer(4));

export function isRetryableSqliteError(error) {
  if (error?.code !== 'ERR_SQLITE_ERROR') return false;
  const code = Number(error?.errcode);
  // Retry SQLITE_READONLY family (primary code 8) and SQLITE_BUSY_SNAPSHOT (517) only;
  // generic SQLITE_BUSY (5) is already handled by the 30s busy timeout.
  return Number.isInteger(code) && ((code & 0xff) === 8 || code === 517);
}

function hasNoConnectionChanges(connection) {
  try {
    return Number(connection.prepare('SELECT total_changes() AS n').get()?.n ?? 1) === 0;
  } catch {
    return false;
  }
}

const RUN_COLUMNS = {
  headed: 'INTEGER NOT NULL DEFAULT 0', claim_token: "TEXT NOT NULL DEFAULT ''",
  force_login: 'INTEGER NOT NULL DEFAULT 0', session_id: "TEXT NOT NULL DEFAULT ''",
  family: "TEXT NOT NULL DEFAULT 'replay'", load_mode: "TEXT NOT NULL DEFAULT 'performance'",
  input_manifest: "TEXT NOT NULL DEFAULT ''", input_hash: "TEXT NOT NULL DEFAULT ''", plan_path: "TEXT NOT NULL DEFAULT ''",
  delete_requested: 'INTEGER NOT NULL DEFAULT 0', deletion_error: "TEXT NOT NULL DEFAULT ''",
  deletion_manifest: "TEXT NOT NULL DEFAULT ''", owner_identity: "TEXT NOT NULL DEFAULT '{}'",
  environment_id: "TEXT NOT NULL DEFAULT ''", environment_name: "TEXT NOT NULL DEFAULT ''",
  account_id: "TEXT NOT NULL DEFAULT ''", account_label: "TEXT NOT NULL DEFAULT ''", account_lock_key: "TEXT NOT NULL DEFAULT ''",
};
const TASK_COLUMNS = {
  kind: "TEXT NOT NULL DEFAULT 'replay'", asset_id: "TEXT NOT NULL DEFAULT ''", parameters: "TEXT NOT NULL DEFAULT '{}'",
  workflow_id: "TEXT NOT NULL DEFAULT ''", host: "TEXT NOT NULL DEFAULT 'generic'", revision: 'INTEGER NOT NULL DEFAULT 1',
  overlap: "TEXT NOT NULL DEFAULT 'skip'", session_id: "TEXT NOT NULL DEFAULT ''", plan_path: "TEXT NOT NULL DEFAULT ''",
  host_session_id: "TEXT NOT NULL DEFAULT ''", headed: 'INTEGER', environment_id: "TEXT NOT NULL DEFAULT ''",
  account_id: "TEXT NOT NULL DEFAULT ''",
};
const RESULT_COLUMNS = { case_content_hash: "TEXT NOT NULL DEFAULT ''", input_hash: "TEXT NOT NULL DEFAULT ''" };
const INDICES = [
  'DROP INDEX IF EXISTS results_by_time',
  'DROP INDEX IF EXISTS results_by_case',
  'DROP INDEX IF EXISTS results_by_project_case_id',
  'DROP INDEX IF EXISTS results_by_project_status',
  'DROP INDEX IF EXISTS runs_by_project',
  'CREATE INDEX IF NOT EXISTS runs_by_project ON runs(project_id,created_at DESC,id DESC)',
  'CREATE INDEX IF NOT EXISTS tasks_by_project ON tasks(project_id,enabled DESC,next_due,created_at DESC)',
  'CREATE INDEX IF NOT EXISTS cases_by_project_lifecycle ON cases(project_id,lifecycle,kind)',
  'CREATE INDEX IF NOT EXISTS runs_by_session ON runs(session_id,created_at,id)',
  "CREATE INDEX IF NOT EXISTS runs_by_task_status ON runs(task_id,status) WHERE task_id != ''",
  'CREATE INDEX IF NOT EXISTS runs_by_family_created ON runs(family,created_at DESC,id DESC)',
  "CREATE INDEX IF NOT EXISTS runs_planned_replay ON runs(family,trigger,total,status,done,id) WHERE family = 'replay' AND total > 0 AND trigger NOT IN ('login', 'candidate')",
  "CREATE INDEX IF NOT EXISTS runs_load_by_mode ON runs(family,load_mode,created_at DESC) WHERE family = 'load'",
  "CREATE INDEX IF NOT EXISTS runs_active_status ON runs(status,created_at) WHERE status = 'Queued' OR status = 'Running'",
  'CREATE INDEX IF NOT EXISTS runs_pending_delete ON runs(delete_requested) WHERE delete_requested = 1',
  'CREATE INDEX IF NOT EXISTS tasks_enabled_due ON tasks(next_due) WHERE enabled = 1 AND next_due IS NOT NULL',
  "CREATE INDEX IF NOT EXISTS host_outbox_due ON host_outbox(lease_until) WHERE state = 'dispatching'",
  "CREATE INDEX IF NOT EXISTS host_outbox_live ON host_outbox(host,created_at,id) WHERE state != 'delivered'",
].join(';\n');

export function now() {
  return new Date().toISOString().replace(/Z$/, '+00:00');
}

export function newId(prefix) {
  return `${prefix}-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

export function databasePath(root = workspace()) {
  return join(localPath(root), 'autoskill.db');
}

export function changeStamp(root = workspace()) {
  const file = databasePath(root);
  return [file, `${file}-wal`].map((path) => {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : null;
  });
}

function quote(name) {
  return `"${name.replaceAll('"', '""')}"`;
}

export function schemaVersion(connection) {
  const version = connection.prepare('PRAGMA user_version').get().user_version;
  if (version > SCHEMA_VERSION) throw new Error('数据目录使用更新的数据库版本，请先升级 autoSkill');
  return version;
}

function configure(connection, readOnly = false) {
  connection.exec('PRAGMA temp_store=MEMORY; PRAGMA cache_size=-65536; PRAGMA mmap_size=268435456');
  if (!readOnly) {
    if (connection.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal') connection.exec('PRAGMA journal_mode=WAL');
    connection.exec('PRAGMA synchronous=NORMAL');
  }
}

export function withConnection(callback, { root = workspace(), readOnly = false } = {}) {
  return withMaintenance(root, () => {
    const file = databasePath(root);
    if (!readOnly) mkdirSync(dirname(file), { recursive: true });
    for (let attempt = 0; ; attempt += 1) {
      let connection = null;
      let stage = 'open';
      let canRetry = false;
      try {
        connection = new DatabaseSync(file, { readOnly, timeout: DATABASE_TIMEOUT, enableForeignKeyConstraints: true });
        stage = 'configure';
        schemaVersion(connection);
        configure(connection, readOnly);
        stage = 'callback';
        return assertSynchronous(callback(connection));
      } catch (error) {
        if (attempt < SQLITE_RETRY_DELAYS_MS.length && isRetryableSqliteError(error)) {
          canRetry = stage !== 'callback' || (connection !== null && hasNoConnectionChanges(connection));
        }
        if (!canRetry) throw error;
        logWarn('database', 'sqlite.retry', {
          code: error.code,
          err: error.message,
          meta: {
            errcode: error.errcode,
            errstr: error.errstr ?? '',
            stage,
            attempt: attempt + 1,
            wal: existsSync(`${file}-wal`),
            shm: existsSync(`${file}-shm`),
          },
        });
      } finally {
        if (connection) {
          try {
            connection.close();
          } catch {
            // Ignore close failure after an error on a degraded handle.
          }
        }
      }
      const jitter = Math.floor(Math.random() * 25);
      Atomics.wait(RETRY_PAUSE, 0, 0, SQLITE_RETRY_DELAYS_MS[attempt] + jitter);
    }
  });
}

export function withTransaction(conn, fn, { immediate = false } = {}) {
  if (conn.isTransaction) throw new Error('A SQLite transaction is already active');
  conn.exec(immediate ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const result = assertSynchronous(fn(conn));
    conn.exec('COMMIT');
    return result;
  } catch (error) {
    if (conn.isTransaction) conn.exec('ROLLBACK');
    throw error;
  }
}

export function transaction(connection, callback, { immediate = true } = {}) {
  return withTransaction(connection, callback, { immediate });
}

function businessTables(connection) {
  return connection.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'
    AND name NOT IN ('state_revision','schema_meta','kb_files','kb_fts') AND name NOT GLOB 'kb_fts_*'`).all()
    .map(({ name }) => name);
}

function fingerprint(connection) {
  return `${SCHEMA_FINGERPRINT}:${connection.prepare('PRAGMA schema_version').get().schema_version}`;
}

function schemaReady(root) {
  if (!isFile(databasePath(root))) return false;
  return withConnection((connection) => {
    if (schemaVersion(connection) < SCHEMA_VERSION || !hasTable(connection, 'schema_meta')) return false;
    const row = connection.prepare('SELECT fingerprint,table_count FROM schema_meta WHERE id=1').get();
    return row?.fingerprint === fingerprint(connection) && row.table_count === businessTables(connection).length;
  }, { root, readOnly: true });
}

export function hasTable(connection, table) {
  return connection !== null && Boolean(connection.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

function tableColumns(connection, table) {
  return connection.prepare(`PRAGMA table_info(${quote(table)})`).all().map(({ name }) => name);
}

export function installStateTriggers(connection) {
  const checkTrigger = connection.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?");
  for (const table of businessTables(connection)) {
    const target = quote(table);
    const changed = tableColumns(connection, table).map((name) => `OLD.${quote(name)} IS NOT NEW.${quote(name)}`).join(' OR ');
    for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
      const identity = `state_revision_${table}_${event.toLowerCase()}`;
      const name = quote(identity);
      const condition = event === 'UPDATE' ? ` WHEN ${changed}` : '';
      const statement = `CREATE TRIGGER ${name} AFTER ${event} ON ${target}${condition} BEGIN UPDATE state_revision SET revision = revision + 1 WHERE id=1; END`;
      const existing = checkTrigger.get(identity);
      if (existing?.sql === statement) continue;
      if (existing) connection.exec(`DROP TRIGGER ${name}`);
      connection.exec(statement);
    }
  }
}

function addColumns(connection, table, definitions) {
  const columns = new Set(tableColumns(connection, table));
  for (const [name, definition] of Object.entries(definitions)) {
    if (!columns.has(name)) connection.exec(`ALTER TABLE ${quote(table)} ADD COLUMN ${quote(name)} ${definition}`);
  }
}

function migrate(connection, root) {
  const version = schemaVersion(connection);
  const stamp = now();
  connection.exec(SCHEMA);
  addColumns(connection, 'runs', RUN_COLUMNS);
  addColumns(connection, 'tasks', TASK_COLUMNS);
  addColumns(connection, 'results', RESULT_COLUMNS);
  if (hasTable(connection, 'workflow_items')) connection.exec(WORKFLOW_RUN_INDEX);
  connection.exec(INDICES);
  installStateTriggers(connection);
  if (version < 1) migrateAccounts(connection, root);
  if (version < 2) migrateProjects(connection, root, stamp);
  if (version < 3) migrateCases(connection, root, stamp);
  connection.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
  connection.prepare(`INSERT INTO schema_meta(id,fingerprint,table_count) VALUES(1,?,?) ON CONFLICT(id)
    DO UPDATE SET fingerprint=excluded.fingerprint,table_count=excluded.table_count`)
    .run(fingerprint(connection), businessTables(connection).length);
}

export function init(root = workspace()) {
  if (schemaReady(root)) return;
  withNamedLock('database', 'schema', () => {
    if (schemaReady(root)) return;
    const fresh = !isFile(databasePath(root));
    withConnection((connection) => transaction(connection, () => migrate(connection, root)), { root });
    if (fresh) noteNewDatabase(root);
  }, root);
}

export function storage(minimum, callback, { root = workspace() } = {}) {
  const compatible = isFile(databasePath(root))
    && withConnection((connection) => schemaVersion(connection) >= minimum, { root, readOnly: true });
  if (!compatible) init(root);
  return withConnection(callback, { root });
}

function getPacked(value) {
  if (typeof value === 'boolean') return Number(value);
  return value !== null && typeof value === 'object' && !(value instanceof Uint8Array) ? JSON.stringify(value) : value;
}

export function rows(sql, args = [], root = workspace()) {
  return withConnection((connection) => connection.prepare(sql).all(...args.map(getPacked)).map((row) => ({ ...row })), { root });
}

export function one(sql, args = [], root = workspace()) {
  const value = withConnection((connection) => connection.prepare(sql).get(...args.map(getPacked)), { root });
  return value ? { ...value } : null;
}

export function execute(sql, args = [], root = workspace()) {
  return withConnection((connection) => connection.prepare(sql).run(...args.map(getPacked)), { root });
}

export function insert(table, values, root = workspace()) {
  const keys = Object.keys(values);
  return execute(`INSERT INTO ${quote(table)} (${keys.map(quote).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((key) => values[key]), root);
}

export function update(table, id, values, root = workspace()) {
  const keys = Object.keys(values);
  if (!keys.length) return;
  const assignments = keys.map((key) => `${quote(key)} = ?`).join(', ');
  execute(`UPDATE ${quote(table)} SET ${assignments} WHERE id = ?`, [...keys.map((key) => values[key]), id], root);
}

export function markChanged(root = workspace()) {
  if (!isFile(databasePath(root))) return;
  withConnection((connection) => {
    if (hasTable(connection, 'state_revision')) connection.exec('UPDATE state_revision SET revision=revision+1 WHERE id=1');
  }, { root });
}

function ownerIdentity(pid, root) {
  // Preserve the existing JSON spelling because finalization compares the stored identity by bytes.
  const owner = current(pid, root);
  return `{${Object.entries(owner).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(', ')}}`;
}

export function claimRun(runId, pid, maximum, token = '', root = workspace()) {
  return Boolean(execute(`UPDATE runs
    SET status = 'Running', started_at = ?, pid = ?, claim_token = ?, owner_identity = ?
    WHERE id = ? AND status = 'Queued' AND cancel = 0 AND delete_requested = 0
    AND (SELECT COUNT(*) FROM runs
    WHERE status = 'Running') < ?
    AND NOT EXISTS (SELECT 1 FROM runs active
    WHERE active.status = 'Running'
    AND active.family = 'replay' AND runs.family = 'replay'
    AND ((active.project_id = runs.project_id AND NOT (
      runs.batch_id IS NOT NULL AND runs.batch_id GLOB 'flow-????????????'
      AND active.batch_id IS runs.batch_id AND active.account_id != '' AND runs.account_id != ''
      AND active.account_id != runs.account_id))
    OR (runs.account_lock_key != '' AND active.account_lock_key = runs.account_lock_key)))`, [now(), pid, token, ownerIdentity(pid, root), runId, maximum], root).changes);
}

export function activateRun(runId, pid, token, root = workspace()) {
  return Boolean(token && execute(`UPDATE runs SET pid = ?, claim_token = '', owner_identity = ? WHERE id = ? AND status = 'Running' AND claim_token = ?`, [pid, ownerIdentity(pid, root), runId, token], root).changes);
}

export function finishRun(runId, pid, counts, status, reason, root = workspace()) {
  const { done, passed, failed, blocked } = counts;
  execute(`UPDATE runs
    SET done = ?, passed = ?, failed = ?, blocked = ?,
    status = CASE WHEN cancel = 1 THEN 'Cancelled' ELSE ? END,
    reason = CASE WHEN cancel = 1 THEN '' ELSE ? END, current = '', finished_at = ?
    WHERE id = ? AND status = 'Running' AND pid = ? AND claim_token = '' AND owner_identity = ?`, [done, passed, failed, blocked, status, reason, now(), runId, pid, ownerIdentity(pid, root)], root);
}
