// Keep the published SQLite format and its schema fingerprints across runtime changes.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementResultingChanges } from 'node:sqlite';
import { migrateAccounts, migrateCases, migrateProjects } from './catalog.mts';
import { isFile, sha256 } from './files.mts';
import { assertSynchronous, withMaintenance, withNamedLock } from './locking.mts';
import { localPath, workspace } from './paths.mts';
import { current, noteNewDatabase } from './runtime-identity.mts';
import { warn as logWarn } from './runtime-log.mts';

export type SqlRow = Record<string, SQLOutputValue>;
export interface ConnectionOptions {
  root?: string;
  readOnly?: boolean;
}
export interface TransactionOptions {
  immediate?: boolean;
}
export interface StorageOptions {
  root?: string;
}
export interface RunCounts {
  done: number;
  passed: number;
  failed: number;
  blocked: number;
}
interface SqliteErrorLike {
  code?: unknown;
  errcode?: unknown;
  errstr?: unknown;
  message?: unknown;
}

export const SCHEMA_VERSION = 3;
export const FINISHED = Object.freeze(['Pass', 'Fail', 'Blocked', 'Cancelled']);
const SCHEMA = readFileSync(new URL('./database-schema.sql', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const WORKFLOW_RUN_INDEX = 'CREATE INDEX IF NOT EXISTS workflow_items_by_run ON workflow_items(run_id, sequence DESC) WHERE run_id IS NOT NULL';
export const SCHEMA_FINGERPRINT = sha256(`${SCHEMA_VERSION}\n${SCHEMA}\n${WORKFLOW_RUN_INDEX}`).slice(0, 24);
const DATABASE_TIMEOUT = 30_000;
const SQLITE_RETRY_DELAYS_MS = Object.freeze([50, 100, 200, 350, 500]);
const RETRY_PAUSE = new Int32Array(new SharedArrayBuffer(4));

function asSqliteError(error: unknown): SqliteErrorLike {
  return error !== null && typeof error === 'object' ? (error as SqliteErrorLike) : {};
}

export function isRetryableSqliteError(error: unknown): boolean {
  const err = asSqliteError(error);
  if (err.code !== 'ERR_SQLITE_ERROR') return false;
  const code = Number(err.errcode);
  // Retry SQLITE_READONLY family (primary code 8) and SQLITE_BUSY_SNAPSHOT (517) only;
  // generic SQLITE_BUSY (5) is already handled by the 30s busy timeout.
  return Number.isInteger(code) && ((code & 0xff) === 8 || code === 517);
}

function hasNoConnectionChanges(connection: DatabaseSync): boolean {
  try {
    const row = connection.prepare('SELECT total_changes() AS n').get() as { n?: SQLOutputValue } | undefined;
    return Number(row?.n ?? 1) === 0;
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
const CASE_COLUMNS = { anchor_node_id: "TEXT NOT NULL DEFAULT ''", case_key: 'TEXT' };
const INVENTORY_PAGE_COLUMNS = {
  node_kind: "TEXT NOT NULL DEFAULT 'page'",
  parent_page_id: "TEXT NOT NULL DEFAULT ''",
  entry_actions_json: "TEXT NOT NULL DEFAULT '[]'",
};
const INDICES = [
  'DROP INDEX IF EXISTS results_by_time',
  'DROP INDEX IF EXISTS results_by_case',
  'DROP INDEX IF EXISTS results_by_project_case_id',
  'DROP INDEX IF EXISTS results_by_project_status',
  'DROP INDEX IF EXISTS runs_by_project',
  'CREATE INDEX IF NOT EXISTS runs_by_project ON runs(project_id,created_at DESC,id DESC)',
  'CREATE INDEX IF NOT EXISTS tasks_by_project ON tasks(project_id,enabled DESC,next_due,created_at DESC)',
  'CREATE INDEX IF NOT EXISTS cases_by_project_lifecycle ON cases(project_id,lifecycle,kind)',
  "CREATE UNIQUE INDEX IF NOT EXISTS cases_unique_key ON cases(project_id,case_key) WHERE case_key IS NOT NULL AND case_key != '' AND archived_at IS NULL",
  "CREATE INDEX IF NOT EXISTS cases_by_anchor_node ON cases(project_id,anchor_node_id) WHERE anchor_node_id != ''",
  "CREATE INDEX IF NOT EXISTS inventory_pages_by_node_state ON inventory_pages(project_id,route_pattern,node_kind,state_hash) WHERE state_hash != ''",
  "CREATE INDEX IF NOT EXISTS inventory_pages_by_parent ON inventory_pages(project_id,parent_page_id) WHERE parent_page_id != ''",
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

export function now(): string {
  return new Date().toISOString().replace(/Z$/, '+00:00');
}

export function newId(prefix: string): string {
  return `${prefix}-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

export function databasePath(root: string = workspace()): string {
  return join(localPath(root), 'autoskill.db');
}

export function changeStamp(root: string = workspace()): Array<string | null> {
  const file = databasePath(root);
  return [file, `${file}-wal`].map((path) => {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : null;
  });
}

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function schemaVersion(connection: DatabaseSync): number {
  const row = connection.prepare('PRAGMA user_version').get() as { user_version?: SQLOutputValue } | undefined;
  const version = Number(row?.user_version ?? 0);
  if (version > SCHEMA_VERSION) throw new Error('数据目录使用更新的数据库版本，请先升级 autoSkill');
  return version;
}

function configure(connection: DatabaseSync, readOnly = false): void {
  connection.exec('PRAGMA temp_store=MEMORY; PRAGMA cache_size=-65536; PRAGMA mmap_size=268435456');
  if (!readOnly) {
    const modeRow = connection.prepare('PRAGMA journal_mode').get() as { journal_mode?: SQLOutputValue } | undefined;
    if (modeRow?.journal_mode !== 'wal') connection.exec('PRAGMA journal_mode=WAL');
    connection.exec('PRAGMA synchronous=NORMAL');
  }
}

export function withConnection<T>(
  callback: (connection: DatabaseSync) => T,
  { root = workspace(), readOnly = false }: ConnectionOptions = {},
): T {
  return withMaintenance(root, () => {
    const file = databasePath(root);
    if (!readOnly) mkdirSync(dirname(file), { recursive: true });
    for (let attempt = 0; ; attempt += 1) {
      let connection: DatabaseSync | null = null;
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
        const err = asSqliteError(error);
        logWarn('database', 'sqlite.retry', {
          code: err.code,
          err: err.message,
          meta: {
            errcode: err.errcode,
            errstr: err.errstr ?? '',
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
      Atomics.wait(RETRY_PAUSE, 0, 0, (SQLITE_RETRY_DELAYS_MS[attempt] ?? 0) + jitter);
    }
  });
}

export function withTransaction<T>(
  conn: DatabaseSync,
  fn: (conn: DatabaseSync) => T,
  { immediate = false }: TransactionOptions = {},
): T {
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

export function transaction<T>(
  connection: DatabaseSync,
  callback: (connection: DatabaseSync) => T,
  { immediate = true }: TransactionOptions = {},
): T {
  return withTransaction(connection, callback, { immediate });
}

function businessTables(connection: DatabaseSync): string[] {
  const rowsList = connection.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'
    AND name NOT IN ('state_revision','schema_meta','kb_files','kb_fts') AND name NOT GLOB 'kb_fts_*'`).all() as Array<{ name: string }>;
  return rowsList.map(({ name }) => name);
}

function fingerprint(connection: DatabaseSync): string {
  const row = connection.prepare('PRAGMA schema_version').get() as { schema_version?: SQLOutputValue } | undefined;
  return `${SCHEMA_FINGERPRINT}:${String(row?.schema_version ?? '')}`;
}

function schemaReady(root: string): boolean {
  if (!isFile(databasePath(root))) return false;
  return withConnection((connection) => {
    if (schemaVersion(connection) < SCHEMA_VERSION || !hasTable(connection, 'schema_meta')) return false;
    const row = connection.prepare('SELECT fingerprint,table_count FROM schema_meta WHERE id=1').get() as { fingerprint?: SQLOutputValue; table_count?: SQLOutputValue } | undefined;
    return row?.fingerprint === fingerprint(connection) && row.table_count === businessTables(connection).length;
  }, { root, readOnly: true });
}

export function hasTable(connection: DatabaseSync | null, table: string): boolean {
  return connection !== null && Boolean(connection.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

function tableColumns(connection: DatabaseSync, table: string): string[] {
  const rowsList = connection.prepare(`PRAGMA table_info(${quote(table)})`).all() as Array<{ name: string }>;
  return rowsList.map(({ name }) => name);
}

export function installStateTriggers(connection: DatabaseSync): void {
  const checkTrigger = connection.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?");
  for (const table of businessTables(connection)) {
    const target = quote(table);
    const changed = tableColumns(connection, table).map((name) => `OLD.${quote(name)} IS NOT NEW.${quote(name)}`).join(' OR ');
    for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
      const identity = `state_revision_${table}_${event.toLowerCase()}`;
      const name = quote(identity);
      const condition = event === 'UPDATE' ? ` WHEN ${changed}` : '';
      const statement = `CREATE TRIGGER ${name} AFTER ${event} ON ${target}${condition} BEGIN UPDATE state_revision SET revision = revision + 1 WHERE id=1; END`;
      const existing = checkTrigger.get(identity) as { sql?: SQLOutputValue } | undefined;
      if (existing?.sql === statement) continue;
      if (existing) connection.exec(`DROP TRIGGER ${name}`);
      connection.exec(statement);
    }
  }
}

function addColumns(connection: DatabaseSync, table: string, definitions: Record<string, string>): void {
  const columns = new Set(tableColumns(connection, table));
  for (const [name, definition] of Object.entries(definitions)) {
    if (!columns.has(name)) connection.exec(`ALTER TABLE ${quote(table)} ADD COLUMN ${quote(name)} ${definition}`);
  }
}

function migrate(connection: DatabaseSync, root: string): void {
  const version = schemaVersion(connection);
  const stamp = now();
  connection.exec(SCHEMA);
  addColumns(connection, 'runs', RUN_COLUMNS);
  addColumns(connection, 'tasks', TASK_COLUMNS);
  addColumns(connection, 'results', RESULT_COLUMNS);
  addColumns(connection, 'cases', CASE_COLUMNS);
  addColumns(connection, 'inventory_pages', INVENTORY_PAGE_COLUMNS);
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

export function init(root: string = workspace()): void {
  if (schemaReady(root)) return;
  withNamedLock('database', 'schema', () => {
    if (schemaReady(root)) return;
    const fresh = !isFile(databasePath(root));
    withConnection((connection) => transaction(connection, () => migrate(connection, root)), { root });
    if (fresh) noteNewDatabase(root);
  }, root);
}

export function storage<T>(
  minimum: number,
  callback: (connection: DatabaseSync) => T,
  { root = workspace() }: StorageOptions = {},
): T {
  const compatible = isFile(databasePath(root))
    && withConnection((connection) => schemaVersion(connection) >= minimum, { root, readOnly: true });
  if (!compatible) init(root);
  return withConnection(callback, { root });
}

function getPacked(value: unknown): SQLInputValue {
  if (typeof value === 'boolean') return Number(value);
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || value instanceof Uint8Array) {
    return value;
  }
  return JSON.stringify(value);
}

export function rows(sql: string, args: readonly unknown[] = [], root: string = workspace()): SqlRow[] {
  return withConnection((connection) => connection.prepare(sql).all(...args.map(getPacked)).map((row) => ({ ...row })), { root });
}

export function one(sql: string, args: readonly unknown[] = [], root: string = workspace()): SqlRow | null {
  const value = withConnection((connection) => connection.prepare(sql).get(...args.map(getPacked)), { root });
  return value ? { ...value } : null;
}

export function execute(sql: string, args: readonly unknown[] = [], root: string = workspace()): StatementResultingChanges {
  return withConnection((connection) => connection.prepare(sql).run(...args.map(getPacked)), { root });
}

export function insert(table: string, values: Record<string, unknown>, root: string = workspace()): StatementResultingChanges {
  const keys = Object.keys(values);
  return execute(`INSERT INTO ${quote(table)} (${keys.map(quote).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((key) => values[key]), root);
}

export function update(table: string, id: unknown, values: Record<string, unknown>, root: string = workspace()): void {
  const keys = Object.keys(values);
  if (!keys.length) return;
  const assignments = keys.map((key) => `${quote(key)} = ?`).join(', ');
  execute(`UPDATE ${quote(table)} SET ${assignments} WHERE id = ?`, [...keys.map((key) => values[key]), id], root);
}

export function markChanged(root: string = workspace()): void {
  if (!isFile(databasePath(root))) return;
  withConnection((connection) => {
    if (hasTable(connection, 'state_revision')) connection.exec('UPDATE state_revision SET revision=revision+1 WHERE id=1');
  }, { root });
}

function ownerIdentity(pid: number, root: string): string {
  // Preserve the existing JSON spelling because finalization compares the stored identity by bytes.
  const owner = current(pid, root) as Record<string, unknown>;
  return `{${Object.entries(owner).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(', ')}}`;
}

export function claimRun(runId: string, pid: number, maximum: number, token = '', root: string = workspace()): boolean {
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

export function activateRun(runId: string, pid: number, token: string, root: string = workspace()): boolean {
  return Boolean(token && execute(`UPDATE runs SET pid = ?, claim_token = '', owner_identity = ? WHERE id = ? AND status = 'Running' AND claim_token = ?`, [pid, ownerIdentity(pid, root), runId, token], root).changes);
}

export function finishRun(runId: string, pid: number, counts: RunCounts, status: string, reason: string, root: string = workspace()): void {
  const { done, passed, failed, blocked } = counts;
  execute(`UPDATE runs
    SET done = ?, passed = ?, failed = ?, blocked = ?,
    status = CASE WHEN cancel = 1 THEN 'Cancelled' ELSE ? END,
    reason = CASE WHEN cancel = 1 THEN '' ELSE ? END, current = '', finished_at = ?
    WHERE id = ? AND status = 'Running' AND pid = ? AND claim_token = '' AND owner_identity = ?`, [done, passed, failed, blocked, status, reason, now(), runId, pid, ownerIdentity(pid, root)], root);
}
