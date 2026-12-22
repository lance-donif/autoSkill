// One read-only projection of execution, checks, evidence and delivery state.
import { textOrEmpty } from './core/text.mts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { caseOutcome } from './case-outcome.mts';
import * as caseCatalog from './case-catalog.mts';
import { resolve as resolveDataRef, resolvePlanPath } from './data-refs.mts';
import { FINISHED, one, withConnection } from './database.mts';
import * as executionInputs from './execution-inputs.mts';
import * as fileChanges from './file-changes.mts';
import { isDirectory, isFile, isInside, isRecord, readJsonStrict, sha256 } from './files.mts';
import * as hostBindings from './host-bindings.mts';
import * as paging from './paging.mts';
import { localPath, projectsDir, workspace, workspaceSnapshot } from './paths.mts';
import * as projectCatalog from './project-catalog.mts';
import * as reportLocations from './report-locations.mts';
import * as taskReports from './task-reports.mts';
import { isProcessAlive } from './win32.mts';

export { caseOutcome };

export const CASE_STATUS = Object.freeze({ pass: 'Pass', fail: 'Fail', not_run: 'NotRun' });

type JsonRecord = Record<string, unknown>;
type FileStamp = readonly (string | number | null)[];
type StampMapOrObj = Map<string, FileStamp> | Record<string, FileStamp>;
type SourceCheckCache = Map<string, [unknown, Map<string, FileStamp>] | [string, boolean]>;

interface PreparedStmtLike {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SqliteConnLike {
  prepare(sql: string): PreparedStmtLike;
}

interface ProjectionContext {
  root: string;
  paths: Map<string, string>;
  json: Map<string, JsonRecord>;
  reports: Map<string, JsonRecord>;
  sourceChecks: SourceCheckCache;
  currentProjects: Set<string>;
  tables: WeakMap<object, Set<string>>;
  stamps: Map<string, FileStamp>;
}

interface ChecksMap {
  business: string;
  performance: string;
  quality: string;
}

interface StateObject extends JsonRecord {
  lifecycle: string;
  phase: string;
  outcome: string;
  checks: ChecksMap;
  evidence: string;
  report: string;
  delivery: string;
  scope: JsonRecord;
  reason: string;
  revision?: string;
}

function asRecord(value: unknown): value is JsonRecord {
  return isRecord(value);
}

const WATCHED_ROOTS = 8;
const WATCHED_FILES = 4096;
const CHECK_LIMIT = 100_000;
const REPORT_CHECK_LIMIT = 1024;

const watched = new Map<string, Set<string>>();
const checks = new Map<string, [FileStamp[], boolean]>();
const loadedChecks = new Set<string>();
const pendingChecks = new Map<string, Map<string, FileStamp[]>>();
const outcomes = new Map<string, string>();
const pendingOutcomes = new Map<string, Map<string, string>>();
const reportChecks = new Map<string, [FileStamp[], JsonRecord]>();

const projectionScope = new AsyncLocalStorage<ProjectionContext>();

function setBounded<K, V>(map: Map<K, V>, limit: number, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function queuePending<V>(map: Map<string, Map<string, V>>, rootKey: string, key: string, value: V): void {
  let bucket = map.get(rootKey);
  if (!bucket) {
    bucket = new Map<string, V>();
    map.set(rootKey, bucket);
  }
  bucket.set(key, value);
}

function currentRoot(): string {
  return projectionScope.getStore()?.root ?? workspace();
}

function currentLocal(): string {
  return join(currentRoot(), '.local');
}

function checksFile(root: string): string {
  return join(root, '.local', 'evidence-checks.sqlite');
}

function loadChecks(root: string): void {
  const key = String(root);
  if (loadedChecks.has(key)) return;
  loadedChecks.add(key);
  const file = checksFile(root);
  if (!isFile(file)) return;
  let rows: Array<Record<string, unknown>> = [];
  let outcomeRows: Array<Record<string, unknown>> = [];
  try {
    const conn = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
    try {
      rows = conn.prepare('SELECT key, signature FROM checks ORDER BY rowid DESC LIMIT ?').all(CHECK_LIMIT) as Array<Record<string, unknown>>;
      outcomeRows = conn.prepare('SELECT key, outcome FROM outcomes ORDER BY rowid DESC LIMIT ?').all(CHECK_LIMIT) as Array<Record<string, unknown>>;
    } finally {
      conn.close();
    }
  } catch {
    return;
  }
  for (const row of outcomeRows) {
    const rk = textOrEmpty(row.key);
    if (!outcomes.has(rk)) outcomes.set(rk, String(row.outcome ?? 'fail'));
  }
  for (const row of rows) {
    try {
      const parsed = JSON.parse(textOrEmpty(row.signature));
      const rk = textOrEmpty(row.key);
      if (Array.isArray(parsed) && !checks.has(rk)) checks.set(rk, [parsed as FileStamp[], true]);
    } catch { /* ignore malformed cached signature row */ }
  }
}

function flushChecks(): void {
  const roots = new Set([...pendingChecks.keys(), ...pendingOutcomes.keys()]);
  if (!roots.size) return;
  const checkBatch = new Map(pendingChecks);
  const outcomeBatch = new Map(pendingOutcomes);
  pendingChecks.clear();
  pendingOutcomes.clear();

  for (const root of roots) {
    const file = checksFile(root);
    try {
      mkdirSync(dirname(file), { recursive: true });
      const conn = new DatabaseSync(file, { timeout: 5000 });
      try {
        conn.exec('BEGIN');
        conn.exec('CREATE TABLE IF NOT EXISTS checks(key TEXT PRIMARY KEY, signature TEXT NOT NULL)');
        conn.exec('CREATE TABLE IF NOT EXISTS outcomes(key TEXT PRIMARY KEY, outcome TEXT NOT NULL)');
        const insCheck = conn.prepare('INSERT OR REPLACE INTO checks(key, signature) VALUES(?, ?)');
        for (const [k, sig] of (checkBatch.get(root) ?? new Map<string, FileStamp[]>()).entries()) {
          insCheck.run(k, JSON.stringify(sig));
        }
        const insOutcome = conn.prepare('INSERT OR REPLACE INTO outcomes(key, outcome) VALUES(?, ?)');
        for (const [k, out] of (outcomeBatch.get(root) ?? new Map<string, string>()).entries()) {
          insOutcome.run(k, out);
        }
        for (const table of ['checks', 'outcomes']) {
          conn.prepare(`DELETE FROM ${table} WHERE rowid <= (SELECT MAX(rowid) FROM ${table}) - ?`).run(CHECK_LIMIT);
        }
        conn.exec('COMMIT');
      } catch (err) {
        try { conn.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      } finally {
        conn.close();
      }
    } catch { /* a lost write only costs a later re-verification */ }
  }
}

export function projection<T>(callback: () => T): T {
  if (projectionScope.getStore()) return callback();
  const stamps = new Map<string, FileStamp>();
  const ctx: ProjectionContext = {
    root: workspace(),
    paths: new Map<string, string>(),
    json: new Map<string, JsonRecord>(),
    reports: new Map<string, JsonRecord>(),
    sourceChecks: new Map(),
    currentProjects: new Set<string>(),
    tables: new WeakMap<object, Set<string>>(),
    stamps,
  };
  try {
    return workspaceSnapshot(() => executionInputs.stampScope(stamps, () => projectionScope.run(ctx, callback))) as T;
  } finally {
    flushChecks();
  }
}

function withProjectedConnection<T>(connection: SqliteConnLike | null, callback: (conn: SqliteConnLike) => T): T {
  return projection(() => (
    connection ? callback(connection) : (withConnection(callback, { root: currentRoot() }) as T)
  ));
}

function resolveRef(value: unknown): string {
  const cur = projectionScope.getStore();
  if (!cur) return String(resolveDataRef(value, currentRoot()));
  const key = String(value);
  if (!cur.paths.has(key)) cur.paths.set(key, String(resolveDataRef(value, cur.root)));
  return cur.paths.get(key) ?? String(value);
}

export function _watch<T>(file: T): T {
  const rootKey = String(currentRoot());
  const files = watched.has(rootKey) ? watched.get(rootKey) : new Set<string>();
  if (files) {
    setBounded(watched, WATCHED_ROOTS, rootKey, files);
    files.add(String(file));
    while (files.size > WATCHED_FILES) {
      const oldest = files.values().next().value;
      if (oldest === undefined) break;
      files.delete(oldest);
    }
  }
  return file;
}

function projectedStamp(file: unknown): FileStamp {
  return executionInputs.cachedFileStamp(String(file));
}

export function observeStamp(stamps: StampMapOrObj, file: unknown): FileStamp {
  const name = String(file);
  if (stamps instanceof Map) {
    if (!stamps.has(name)) stamps.set(name, projectedStamp(file));
    return stamps.get(name) as FileStamp;
  }
  if (!Object.hasOwn(stamps, name)) stamps[name] = projectedStamp(file);
  return stamps[name] as FileStamp;
}

function stampEqual(left: unknown, right: unknown): boolean {
  return Array.isArray(left)
    && Array.isArray(right)
    && left.length === right.length
    && left.every((val, idx) => val === right[idx]);
}

export function stampsUnchanged(stamps: readonly FileStamp[], { fresh = false }: { fresh?: boolean } = {}): boolean {
  const reader = fresh ? fileChanges.fileStamp : projectedStamp;
  return stamps.every((stamp) => stampEqual(reader(String(stamp[0])), stamp));
}

export function watchJson(file: unknown): JsonRecord {
  _watch(file);
  const cur = projectionScope.getStore();
  const key = JSON.stringify(projectedStamp(file));
  if (cur?.json.has(key)) return cur.json.get(key) as JsonRecord;
  const parsed = readJsonStrict(String(file));
  const resultObj: JsonRecord = asRecord(parsed) ? parsed : {};
  if (cur) cur.json.set(key, resultObj);
  return resultObj;
}

function parseJsonObject(value: unknown): JsonRecord {
  if (asRecord(value)) return value;
  try {
    const decoded = JSON.parse(typeof value === 'string' && value ? value : '{}');
    return asRecord(decoded) ? decoded : {};
  } catch {
    return {};
  }
}

function queryRows(connection: SqliteConnLike | null, sql: string, args: unknown[] = []): JsonRecord[] {
  if (!connection) {
    return withConnection((current: SqliteConnLike) => queryRows(current, sql, args), { root: currentRoot() }) as JsonRecord[];
  }
  return connection.prepare(sql).all(...args).map((row) => (asRecord(row) ? { ...row } : {}));
}

function hasTable(connection: SqliteConnLike | null, name: string): boolean {
  if (!connection) return false;
  const cur = projectionScope.getStore();
  if (!cur) {
    return Boolean(connection.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  }
  let tableSet = cur.tables.get(connection);
  if (!tableSet) {
    tableSet = new Set(
      connection.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
        .map((r) => (asRecord(r) ? String(r.name) : '')),
    );
    cur.tables.set(connection, tableSet);
  }
  return tableSet.has(name);
}

function buildScope(row: JsonRecord, connection: SqliteConnLike | null = null): JsonRecord {
  const scope: JsonRecord = {};
  for (const key of ['project_id', 'workflow_id', 'cycle_id', 'run_id', 'case_id', 'attempt_id']) {
    scope[key] = row[key] ?? null;
  }
  const runId = scope.run_id;
  if (runId && connection && hasTable(connection, 'workflow_items')) {
    const found = queryRows(
      connection,
      'SELECT i.workflow_id,i.cycle_id,i.attempt_id,f.cycle_id current_cycle_id FROM workflow_items i '
        + 'JOIN workflow_runtime f ON f.id=i.workflow_id WHERE i.run_id = ? ORDER BY i.sequence DESC LIMIT 1',
      [runId],
    );
    const first = found[0];
    if (first) {
      for (const [k, v] of Object.entries(first)) {
        if (k !== 'attempt_id') scope[k] = v;
      }
      scope.workflow_attempt_id = first.attempt_id;
      scope.historical = scope.cycle_id !== scope.current_cycle_id;
    }
  }
  return scope;
}

function buildState(
  lifecycle: string,
  phase: string,
  outcome: string,
  { scope, reason = '', ...values }: { scope: JsonRecord; reason?: string } & Partial<StateObject>,
): StateObject {
  const state: StateObject = {
    lifecycle,
    phase,
    outcome,
    checks: { business: 'unverified', performance: 'not_applicable', quality: 'not_applicable' },
    evidence: 'unverified',
    report: 'not_generated',
    delivery: 'not_applicable',
    scope,
    reason: reason || '',
    ...values,
  };
  state.revision = String(paging.revision(state));
  return state;
}

function walkTree(dir: string, onFile: (file: string) => unknown): void {
  if (!isDirectory(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    onFile(full);
    if (entry.isDirectory()) walkTree(full, onFile);
  }
}

export function watchCurrent(projectId: string): void {
  const cur = projectionScope.getStore();
  if (cur) {
    if (cur.currentProjects.has(projectId)) return;
    cur.currentProjects.add(projectId);
  }
  const root = currentRoot();
  const folder = join(projectsDir(root), projectId);
  _watch(join(localPath(root), 'credentials.json'));
  for (const file of [folder, join(folder, 'testcases'), join(folder, 'domain', 'HEAD.json')]) {
    _watch(file);
  }
  if (isDirectory(folder)) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.json') && !(projectCatalog.FILES as readonly string[]).includes(entry.name) && entry.name !== caseCatalog.RESERVED) {
        _watch(join(folder, entry.name));
      }
    }
  }
  const tcDir = join(folder, 'testcases');
  if (isDirectory(tcDir)) {
    for (const entry of readdirSync(tcDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.json')) {
        const full = join(tcDir, entry.name);
        const rel = relative(folder, full).replaceAll('\\', '/');
        if (!(caseCatalog.EXPORTS as readonly string[]).includes(rel)) _watch(full);
      }
    }
  }
  for (const sub of ['analysis', 'sources', 'inputs']) {
    const directory = join(folder, sub);
    _watch(directory);
    walkTree(directory, _watch);
  }
}

export function currentResult(
  projectId: string,
  caseObj: JsonRecord | null | undefined,
  row: JsonRecord,
  { connection = null, currentCapture = null, runRow = null }: {
    connection?: SqliteConnLike | null;
    currentCapture?: unknown;
    runRow?: JsonRecord | null;
  } = {},
): StateObject & { current: boolean; historical_outcome: string } {
  return projection(() => {
    const historical = result(row, null, { connection });
    watchCurrent(projectId);
    const current = Boolean(caseObj) && executionInputs.resultScopeCurrent(
      projectId,
      caseObj as unknown as Parameters<typeof executionInputs.resultScopeCurrent>[1],
      row as unknown as Parameters<typeof executionInputs.resultScopeCurrent>[2],
      {
        current: currentCapture as Parameters<typeof executionInputs.resultScopeCurrent>[3] extends infer O ? (O extends { current?: infer C } ? C : never) : never,
        run: runRow as Parameters<typeof executionInputs.resultScopeCurrent>[3] extends infer O ? (O extends { run?: infer R } ? R : never) : never,
        root: currentRoot(),
      },
    );
    const value: StateObject & { current: boolean; historical_outcome: string } = {
      ...historical,
      current,
      historical_outcome: historical.outcome,
    };
    if (!current) {
      value.outcome = 'not_run';
      value.reason = '当前用例、依赖或执行配置已变化；历史执行事实保留';
    }
    const withoutRev = Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'revision'));
    value.revision = String(paging.revision(withoutRev));
    return value;
  });
}

function mapAxis(value: unknown, defaultValue = 'unverified'): string {
  if (typeof value !== 'string') return defaultValue;
  const table: Record<string, string> = { Pass: 'pass', Fail: 'fail', Unverified: 'unverified', pass: 'pass', fail: 'fail' };
  return table[value] ?? defaultValue;
}

function objectRows(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.filter((row): row is JsonRecord => asRecord(row)) : [];
}

function aggregateAxis(values: string[], defaultValue = 'unverified'): string {
  if (values.includes('fail')) return 'fail';
  const applicable = values.filter((v) => v !== 'not_applicable');
  if (!applicable.length) return defaultValue;
  return applicable.every((v) => v === 'pass') ? 'pass' : 'unverified';
}

function saveReportCheck(key: string, signature: FileStamp[], validated: JsonRecord): void {
  if (signature.length <= 32) setBounded(reportChecks, REPORT_CHECK_LIMIT, key, [signature, { ...validated }]);
}

function workflowRunsIntact(validated: JsonRecord, root: string): boolean {
  const runIds = Array.isArray(validated.run_ids) ? validated.run_ids : [];
  return runIds.every((runId) => {
    const row = one('SELECT delete_requested FROM runs WHERE id = ?', [runId] as unknown as Parameters<typeof one>[1], root);
    return Boolean(asRecord(row) && !row.delete_requested);
  });
}

export function report(
  reportId: string,
  options: { runRow?: JsonRecord | null; run_row?: JsonRecord | null; processAlive?: typeof isProcessAlive } = {},
): JsonRecord {
  const runRowInput = options.runRow ?? options.run_row ?? null;
  const processAlive = options.processAlive ?? isProcessAlive;
  return projection(() => {
    const root = currentRoot();
    let runRow = runRowInput;
    try {
      const locationIndex = join(currentLocal(), 'task-report-locations', `${reportId}.json`);
      const receiptFile = join(String(reportLocations.folder(reportId)), 'receipt.json');
      _watch(locationIndex);
      _watch(receiptFile);
      if (reportId.startsWith('run_')) {
        runRow = runRow !== null && runRow !== undefined
          ? runRow
          : (one('SELECT status,delete_requested FROM runs WHERE id=?', [reportId.slice(4)] as unknown as Parameters<typeof one>[1], root) as JsonRecord | null);
        if (!runRow || runRow.delete_requested) {
          return { report_id: reportId, status: 'skipped', retryable: false, reason: '运行已删除或正在删除' };
        }
        if (!(FINISHED as readonly string[]).includes(String(runRow.status))) {
          return { report_id: reportId, status: 'pending', retryable: false, reason: '运行尚未结束' };
        }
      }
      const cacheId = `${String(root)}\0${reportId}`;
      const cached = reportChecks.get(cacheId);
      if (cached && stampsUnchanged(cached[0])) {
        const validated = cached[1];
        if (validated.kind !== 'workflow' || workflowRunsIntact(validated, root)) {
          for (const stamp of cached[0]) {
            _watch(stamp[0]);
          }
          return { ...validated };
        }
      }
      if (!isFile(receiptFile)) {
        return {
          report_id: reportId,
          status: 'not_generated',
          retryable: Boolean(runRow),
          retry_url: `/api/task-reports/${reportId}/retry`,
        };
      }
      const saved = watchJson(receiptFile);
      if (saved.report_id !== reportId) {
        return { report_id: reportId, status: 'failed', retryable: true, error: '报告收据身份不匹配' };
      }
      const files: string[] = [join(root, 'data-root.json'), locationIndex, receiptFile];
      for (const key of ['excel', 'markdown', 'bugs']) {
        if (saved[key]) files.push(_watch(resolveRef(saved[key])));
      }
      if (saved.kind === 'design') {
        for (const key of ['delivery_excel', 'initial_excel']) {
          if (saved[key]) files.push(_watch(String(resolvePlanPath(saved[key], root))));
        }
      }
      const signature = files.map((file) => projectedStamp(file));
      const cur = projectionScope.getStore();
      const cacheKey = `${reportId}\0${JSON.stringify(signature)}`;
      if (cur && !cur.reports.has(cacheKey)) {
        const validated = taskReports._validate(saved as unknown as Parameters<typeof taskReports._validate>[0], { processAlive }) as JsonRecord;
        cur.reports.set(cacheKey, validated);
        if (
          validated.status === 'ready'
          && signature.every((s) => s.length === 2 || Boolean(fileChanges.reusable(s)))
          && stampsUnchanged(signature, { fresh: true })
        ) {
          saveReportCheck(cacheId, signature, validated);
        }
      }
      return { ...cur?.reports.get(cacheKey) };
    } catch {
      return { report_id: reportId, status: 'failed', retryable: true, error: '报告文件或收据无法核验' };
    }
  });
}

function saveCheck(key: string, signature: FileStamp[], valid: boolean): void {
  if (signature.length > 128) return;
  setBounded(checks, CHECK_LIMIT, key, [signature, valid]);
  if (valid) queuePending(pendingChecks, String(currentRoot()), key, signature);
}

function replayEvidence(runRow: JsonRecord, row: JsonRecord, detail: JsonRecord): boolean {
  const resultObj: JsonRecord = { ...row, detail };
  const scope = ['id', 'project_id', 'input_manifest', 'input_hash', 'case_ids'].map((f) => runRow[f]);
  const keyRow: JsonRecord = Object.fromEntries(['id', 'run_id', 'case_id', 'status', 'case_content_hash', 'input_hash'].map((f) => [f, row[f]]));
  keyRow.detail = detail;
  const root = currentRoot();
  const key = String(paging.revision([String(root), scope, keyRow]));
  loadChecks(root);
  const cached = checks.get(key);
  if (cached && stampsUnchanged(cached[0])) return cached[1];

  const mapping = join(root, 'data-root.json');
  const stamps = new Map<string, FileStamp>([[mapping, projectedStamp(mapping)]]);
  const cur = projectionScope.getStore();
  const valid = executionInputs.resultEvidence(
    runRow as unknown as Parameters<typeof executionInputs.resultEvidence>[0],
    resultObj as unknown as Parameters<typeof executionInputs.resultEvidence>[1],
    null,
    {
      observe: (file) => observeStamp(stamps, file),
      sourceChecks: cur ? cur.sourceChecks : null,
      root,
    },
  );
  for (const file of stamps.keys()) {
    _watch(file);
  }
  const signature = [...stamps.values()];
  if (!stampsUnchanged(signature, { fresh: true })) return false;
  if (valid && signature.every((s) => s.length === 2 || Boolean(fileChanges.reusable(s)))) {
    saveCheck(key, signature, valid);
  }
  return valid;
}

function checkEvidence(runRow: JsonRecord, row: JsonRecord, detail: JsonRecord): boolean {
  try {
    return replayEvidence(runRow, row, detail);
  } catch {
    return false;
  }
}

export function pinnedOutcome(reference: JsonRecord | null | undefined): string {
  const root = currentRoot();
  loadChecks(root);
  const key = String(paging.revision([String(root), reference?.path, reference?.sha256]));
  let outcome = outcomes.get(key);
  if (outcome === undefined) {
    outcome = attemptOutcome(reference, { evidenceValid: true });
    setBounded(outcomes, CHECK_LIMIT, key, outcome);
    queuePending(pendingOutcomes, String(root), key, outcome);
  }
  return outcome;
}

export function attemptRecord(
  reference: JsonRecord | null | undefined,
  { result: res = null }: { result?: JsonRecord | null } = {},
): JsonRecord | null {
  try {
    if (!reference) return null;
    const path = resolveRef(reference.path);
    if (res !== null && res !== undefined) {
      const attemptsRoot = resolve(join(currentLocal(), 'runs', textOrEmpty(res.run_id), 'attempts'));
      if (!isInside(attemptsRoot, resolve(path))) return null;
    }
    const receipt = watchJson(path);
    if (executionInputs.contentHash(receipt) !== reference.sha256) return null;
    if (res !== null && res !== undefined && (
      receipt.state !== 'completed'
      || receipt.id !== reference.id
      || receipt.kind !== reference.kind
      || receipt.run_id !== res.run_id
      || receipt.case_id !== res.case_id
      || reference.case_id !== res.case_id
      || ['input_hash', 'case_content_hash'].some((k) => res[k] && res[k] !== receipt[k])
    )) {
      return null;
    }
    return asRecord(receipt.outcome) ? receipt.outcome : null;
  } catch {
    return null;
  }
}

export function attemptOutcome(
  reference: JsonRecord | null | undefined,
  options: boolean | { evidenceValid?: boolean; evidence_valid?: boolean } = {},
): string {
  const evidenceValid = typeof options === 'boolean'
    ? options
    : Boolean(options.evidenceValid ?? options.evidence_valid ?? true);
  const record = attemptRecord(reference);
  return record !== null ? caseOutcome(record, record, { evidenceValid }) : 'fail';
}

interface ResultVerdict {
  lifecycle: string;
  phase: string;
  outcome: string;
  checks: ChecksMap;
  evidence: string;
  last_attempt_outcome: string;
}

interface RunVerdict {
  lifecycle: string;
  phase: string;
  outcome: string;
  checks: ChecksMap;
  evidence: string;
}

export interface ResultOptions {
  connection?: SqliteConnLike | null;
  verdict?: ResultVerdict | null;
  runRow?: JsonRecord | null;
  run_row?: JsonRecord | null;
}

export interface RunOptions {
  results?: JsonRecord[] | null;
  resultStates?: ResultVerdict[] | null;
  result_states?: ResultVerdict[] | null;
  connection?: SqliteConnLike | null;
}

export function resultVerdict(
  row: JsonRecord | null | undefined,
  runRow: JsonRecord | null | undefined,
  detail: unknown = null,
): ResultVerdict {
  const details = parseJsonObject(detail === null ? row?.detail : detail);
  const attempts = objectRows(details.attempts);
  let business = mapAxis(details.business_status);
  if (attempts.some((attempt) => mapAxis(attempt.business_status) === 'fail')) business = 'fail';
  const performanceRows = [
    ...objectRows(details.performance_assertions),
    ...objectRows(details.assertions).filter((item) => item.scope === 'performance' || item.source === 'performance_target'),
  ];
  for (const turn of objectRows(details.turns)) {
    performanceRows.push(...objectRows(turn.performance_assertions));
  }
  if (details.verdict_scope === 'performance') performanceRows.push(...objectRows(details.assertions));
  let performance = details.performance_status !== 'Unverified'
    ? mapAxis(details.performance_status, 'not_applicable')
    : 'not_applicable';
  if (!performanceRows.length && details.performance_status === 'Unverified' && runRow?.family === 'replay') {
    try {
      const manifest = watchJson(resolveRef(runRow.input_manifest));
      const cases = asRecord(manifest.cases) ? manifest.cases : {};
      const caseId = typeof row?.case_id === 'string' ? row.case_id : '';
      const frozen = caseId && asRecord(cases[caseId]) ? cases[caseId] : {};
      const assertions = asRecord(frozen.assertions) ? frozen.assertions : {};
      if ('max_ms' in assertions) performance = 'unverified';
    } catch {
      performance = 'unverified';
    }
  }
  if (performanceRows.length) {
    if (performanceRows.some((item) => item.passed === false)) performance = 'fail';
    else if (performanceRows.every((item) => item.passed === true)) performance = 'pass';
    else {
      performance = 'unverified';
    }
  }
  let quality = mapAxis(details.quality_status, 'not_applicable');
  if (details.turns || details.verdict_scope === 'quality_and_performance') quality = business;
  const status = String(row?.status ?? 'Unverified').toLowerCase();
  const blocked = status === 'blocked' || Boolean(details.execution_blocker);
  const lifecycle = status === 'cancelled' ? 'cancelled' : 'completed';
  const phase = blocked ? 'blocked' : status === 'cancelled' ? 'cancelled' : 'settled';
  const evidence = row && runRow?.input_manifest && checkEvidence(runRow, row, details) ? 'valid' : 'invalid';
  const checksMap: ChecksMap = { business, performance, quality };
  let outcome = caseOutcome(row, details, { evidenceValid: evidence === 'valid' });
  if (Object.values(checksMap).includes('fail')) outcome = 'fail';
  return {
    lifecycle,
    phase,
    outcome,
    checks: checksMap,
    evidence,
    last_attempt_outcome: mapAxis(details.last_attempt_status, status),
  };
}

export function result(row: JsonRecord, detail: unknown = null, options: ResultOptions = {}): StateObject {
  const { connection = null, verdict = null, runRow = null, run_row = null } = options;
  return withProjectedConnection(connection, (conn) => {
    const rowCopy: JsonRecord = { ...row };
    const details = parseJsonObject(detail === null ? rowCopy.detail : detail);
    const rRow = (runRow ?? run_row) ?? (queryRows(conn, 'SELECT * FROM runs WHERE id = ?', [rowCopy.run_id])[0] ?? null);
    const facts = verdict !== null ? verdict : resultVerdict(rowCopy, rRow, details);
    const attempts = details.attempts;
    if (Array.isArray(attempts) && attempts.length && asRecord(attempts[attempts.length - 1])) {
      rowCopy.attempt_id = (attempts[attempts.length - 1] as JsonRecord).id;
    }
    const receipt = rowCopy.run_id ? report(`run_${String(rowCopy.run_id)}`, { runRow: rRow }) : {};
    return buildState(facts.lifecycle, facts.phase, facts.outcome, {
      checks: facts.checks,
      evidence: facts.evidence,
      last_attempt_outcome: facts.last_attempt_outcome,
      scope: buildScope(rowCopy, conn),
      reason: String(rowCopy.reason || ''),
      report: typeof receipt.status === 'string' ? receipt.status : 'not_generated',
    });
  });
}

export function runVerdict(row: JsonRecord | null | undefined, states: ResultVerdict[]): RunVerdict {
  const stored = String(row?.status ?? 'Unknown').toLowerCase();
  const phases: Record<string, [string, string]> = {
    queued: ['pending', 'queued'],
    running: ['active', 'running'],
    cancelled: ['cancelled', 'cancelled'],
    blocked: ['completed', 'blocked'],
  };
  const [lifecycle, phase] = phases[stored] ?? (['pass', 'fail'].includes(stored) ? ['completed', 'settled'] : ['unknown', 'unknown']);
  let checksMap: ChecksMap = {
    business: aggregateAxis(states.map((v) => v.checks.business), 'unverified'),
    performance: aggregateAxis(states.map((v) => v.checks.performance), 'not_applicable'),
    quality: aggregateAxis(states.map((v) => v.checks.quality), 'not_applicable'),
  };
  const totalCount = Number(row?.total) || 0;
  const doneCount = Number(row?.done) || 0;
  const unfinished = states.length < Math.max(totalCount, doneCount) || !states.length;
  if (unfinished) {
    checksMap = {
      business: checksMap.business === 'pass' ? 'unverified' : checksMap.business,
      performance: checksMap.performance === 'pass' ? 'unverified' : checksMap.performance,
      quality: checksMap.quality === 'pass' ? 'unverified' : checksMap.quality,
    };
  }
  const evidence = states.some((v) => v.evidence === 'invalid')
    ? 'invalid'
    : (states.length && !unfinished ? 'valid' : 'unverified');
  const outcomeSet = new Set(states.map((v) => v.outcome));
  let outcome: string;
  if (stored === 'fail' || outcomeSet.has('fail')) {
    outcome = 'fail';
  } else if (['pending', 'active'].includes(lifecycle) || !outcomeSet.size || (outcomeSet.size === 1 && outcomeSet.has('not_run'))) {
    outcome = 'not_run';
  } else if (!unfinished && outcomeSet.size === 1 && outcomeSet.has('pass') && evidence === 'valid') {
    outcome = 'pass';
  } else {
    outcome = 'fail';
  }
  return { lifecycle, phase, outcome, checks: checksMap, evidence };
}

function targetVerdicts(row: JsonRecord, results: JsonRecord[] | null | undefined, connection: SqliteConnLike): ResultVerdict[] {
  const rows = results ?? queryRows(connection, 'SELECT * FROM results WHERE run_id=? AND prerequisite=0 ORDER BY id', [row.id]);
  return rows.filter((v) => !v.prerequisite).map((v) => resultVerdict(v, row));
}

export function run(row: JsonRecord, options: RunOptions = {}): StateObject {
  const { results = null, resultStates = null, result_states = null, connection = null } = options;
  return withProjectedConnection(connection, (conn) => {
    const rowCopy: JsonRecord = { ...row };
    const identity = rowCopy.id;
    const states = (resultStates ?? result_states) ?? targetVerdicts(rowCopy, results, conn);
    let delivery = 'not_applicable';
    if (rowCopy.task_id && hasTable(conn, 'host_outbox')) {
      const delivered = queryRows(
        conn,
        'SELECT o.state FROM host_outbox o JOIN schedule_occurrences s ON s.id=o.occurrence_id WHERE s.run_id=? ORDER BY o.updated_at DESC LIMIT 1',
        [identity],
      );
      if (delivered.length && typeof delivered[0]?.state === 'string') delivery = delivered[0].state;
    }
    const receipt = report(`run_${String(identity)}`, { runRow: rowCopy });
    const verdict = runVerdict(rowCopy, states);
    return buildState(verdict.lifecycle, verdict.phase, verdict.outcome, {
      checks: verdict.checks,
      evidence: verdict.evidence,
      scope: buildScope({ ...rowCopy, run_id: identity }, conn),
      report: typeof receipt.status === 'string' ? receipt.status : 'not_generated',
      delivery,
      reason: String(rowCopy.reason || ''),
    });
  });
}

export interface OutcomeCounts {
  passed: number;
  failed: number;
  blocked: number;
  unverified: number;
  cancelled: number;
  pending: number;
  not_run: number;
  judged: number;
  pass_rate: number | null;
  state_counts: { pass: number; fail: number; not_run: number };
}

export function counts(states: readonly { outcome: string }[]): OutcomeCounts {
  const tally: Record<string, number> = { pass: 0, fail: 0, blocked: 0, unverified: 0, cancelled: 0, pending: 0, not_run: 0 };
  for (const state of states) {
    tally[state.outcome] = (tally[state.outcome] ?? 0) + 1;
  }
  const passCount = tally.pass ?? 0;
  const failCount = tally.fail ?? 0;
  const judged = passCount + failCount;
  return {
    passed: passCount,
    failed: failCount,
    blocked: tally.blocked ?? 0,
    unverified: tally.unverified ?? 0,
    cancelled: tally.cancelled ?? 0,
    pending: tally.pending ?? 0,
    not_run: tally.not_run ?? 0,
    judged,
    pass_rate: judged ? Math.round((passCount / judged) * 10000) / 10000 : null,
    state_counts: { pass: passCount, fail: failCount, not_run: tally.not_run ?? 0 },
  };
}

export function runValues(row: JsonRecord, options: RunOptions = {}): JsonRecord {
  const { results = null, resultStates = null, result_states = null, connection = null } = options;
  return withProjectedConnection(connection, (conn) => {
    const rowCopy: JsonRecord = { ...row };
    const states = (resultStates ?? result_states) ?? targetVerdicts(rowCopy, results, conn);
    const state = run(rowCopy, { resultStates: states, connection: conn });
    const totals = counts(states);
    const missing = Math.max(0, Math.max(Number(rowCopy.total) || 0, Number(rowCopy.done) || 0) - states.length);
    totals.not_run += missing;
    totals.state_counts.not_run += missing;
    const recordedCounts = asRecord(rowCopy.recorded_counts)
      ? { ...rowCopy.recorded_counts }
      : { passed: rowCopy.passed ?? 0, failed: rowCopy.failed ?? 0, blocked: rowCopy.blocked ?? 0 };
    return { ...rowCopy, ...totals, state, recorded_counts: recordedCounts };
  });
}

function projectWorkflowInternal(summary: JsonRecord, connection: SqliteConnLike): StateObject {
  let phase = String(summary.cycle_state || summary.current_phase || 'awaiting_host');
  let lifecycle = String(summary.lifecycle ?? 'unknown');
  if (lifecycle === 'cancelled' || lifecycle === 'paused') {
    phase = lifecycle;
  } else if (summary.complete || phase === 'settled') {
    lifecycle = 'completed';
    phase = 'settled';
  }
  const identity = summary.id ?? summary.workflow_id;
  const runs = hasTable(connection, 'workflow_items')
    ? queryRows(connection, 'SELECT * FROM runs WHERE id IN (SELECT run_id FROM workflow_items WHERE workflow_id=? AND cycle_id=?)', [identity, summary.cycle_id])
    : [];
  const states = runs.map((r) => run(r, { connection }));
  const checksMap: ChecksMap = {
    business: aggregateAxis(states.map((v) => v.checks.business), 'unverified'),
    performance: aggregateAxis(states.map((v) => v.checks.performance), 'not_applicable'),
    quality: aggregateAxis(states.map((v) => v.checks.quality), 'not_applicable'),
  };
  const evidence = states.some((v) => v.evidence === 'invalid')
    ? 'invalid'
    : (states.length && states.every((v) => v.evidence === 'valid') ? 'valid' : 'unverified');
  const failed = states.some((v) => v.outcome === 'fail') || ['violated', 'mixed'].includes(textOrEmpty(summary.conclusion));
  let outcome: string;
  if (failed) {
    outcome = 'fail';
  } else if (!states.length || states.every((v) => v.outcome === 'not_run')) {
    outcome = 'not_run';
  } else if (lifecycle === 'completed' && states.every((v) => v.outcome === 'pass') && evidence === 'valid') {
    outcome = 'pass';
  } else {
    outcome = ['completed', 'cancelled'].includes(lifecycle) ? 'fail' : 'not_run';
  }
  const receipt = report(taskReports.workflowReportId(identity as Parameters<typeof taskReports.workflowReportId>[0], summary.cycle_id as Parameters<typeof taskReports.workflowReportId>[1], { connection } as unknown as Parameters<typeof taskReports.workflowReportId>[2]));
  let delivery = 'not_applicable';
  if (hasTable(connection, 'host_outbox')) {
    const deliveries = queryRows(
      connection,
      "SELECT state,payload FROM host_outbox WHERE json_extract(payload,'$.workflow_id') = ? ORDER BY updated_at DESC",
      [identity],
    );
    const matching = deliveries.filter((v) => parseJsonObject(v.payload).cycle_id === summary.cycle_id);
    if (matching.length && typeof matching[0]?.state === 'string') delivery = matching[0].state;
  }
  return buildState(lifecycle, phase, outcome, {
    scope: buildScope({ ...summary, workflow_id: identity }, connection),
    checks: checksMap,
    evidence,
    report: typeof receipt.status === 'string' ? receipt.status : 'not_generated',
    delivery,
    reason: String(summary.reason || ''),
  });
}

export function workflow(summary: JsonRecord, { connection = null }: { connection?: SqliteConnLike | null } = {}): StateObject {
  return projection(() => (
    connection
      ? projectWorkflowInternal(summary, connection)
      : hostBindings.withSnapshot((current: unknown) => projectWorkflowInternal(summary, current as SqliteConnLike), currentRoot())
  ));
}

export function artifactStamps(root: string = workspace()): number | FileStamp[] {
  const w = watched.get(String(root));
  if (w === null) return Math.floor(Number(process.hrtime.bigint()) / 500_000_000);
  const files = w ? [...w] : [];
  return files.map((file) => fileChanges.fileStamp(file)).sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'en'));
}

export function databaseRevision(root: string = workspace()): JsonRecord[] {
  return hostBindings.withSnapshot(
    (connection: unknown) => {
      const conn = connection as SqliteConnLike;
      return hasTable(conn, 'state_revision') ? queryRows(conn, 'SELECT revision FROM state_revision WHERE id = 1') : [];
    },
    root,
  );
}

export function revisionFor(version: unknown, metadata: unknown): string {
  return sha256(JSON.stringify([version, metadata]));
}

export function revisionSnapshot(root: string = workspace()): [string, number] {
  const version = databaseRevision(root);
  return [revisionFor(version, artifactStamps(root)), version.length ? Number(version[0]?.revision) : 0];
}

export function revision(root: string = workspace()): string {
  return revisionSnapshot(root)[0];
}

export function clearCaches(root: string = workspace()): void {
  const key = String(root);
  watched.delete(key);
  loadedChecks.delete(key);
  pendingChecks.delete(key);
  pendingOutcomes.delete(key);
  checks.clear();
  outcomes.clear();
  reportChecks.clear();
}

export const case_outcome = caseOutcome;
export const attempt_record = attemptRecord;
export const run_values = runValues;

taskReports.registerReportPeeker(report);
