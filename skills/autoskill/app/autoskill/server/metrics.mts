// Dashboard counts and drill-down lists share scope and the central state projection.
import { textOrEmpty } from '../core/text.mts';
import * as database from '../database.mts';
import { withTransaction } from '../database.mts';
import * as executionInputs from '../execution-inputs.mts';
import * as fileChanges from '../file-changes.mts';
import * as paths from '../paths.mts';
import * as projects from '../projects.mts';
import * as taskState from '../task-state.mts';
import * as metricsCache from './metrics-cache.mts';

export type SqlRow = Record<string, unknown>;

export interface SqlStatement {
  get(...args: unknown[]): SqlRow | undefined;
  all(...args: unknown[]): SqlRow[];
}

export interface SqlConnection {
  prepare(sql: string): SqlStatement;
}

export interface MetricState {
  outcome: string;
  lifecycle?: string;
  phase?: string;
  evidence?: string;
  current?: boolean;
  checks?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface StateRow extends SqlRow {
  state: MetricState;
}

export interface StateCountSummary {
  passed: number;
  failed: number;
  not_run: number;
  state_counts: Record<string, number>;
  [key: string]: unknown;
}

export interface SnapshotContext {
  connection: SqlConnection;
  as_of: string;
  selected: Map<string, StateRow[]>;
  verdicts: Map<unknown, MetricState>;
  children: Map<unknown, MetricState[]>;
  parents: Map<unknown, SqlRow | null>;
}

export type EntityKind = 'run' | 'result';
export type StateFilters = Record<string, unknown>;

export interface ScopeParseOptions {
  cycle?: string;
  [key: string]: unknown;
}

export interface SelectedOptions {
  status?: string | null;
  trigger?: string | null;
  currentOnly?: boolean;
  runTime?: boolean;
  excludeLoad?: boolean;
}

export interface RunValuesOptions {
  results?: SqlRow[] | null;
  resultStates?: MetricState[] | null;
  result_states?: MetricState[] | null;
  connection?: SqlConnection | null;
}

export interface CaseDefinition {
  id: string;
  lifecycle?: string;
  [key: string]: unknown;
}

export const COUNTED = "r.prerequisite = 0 AND u.trigger NOT IN ('login', 'candidate') AND u.family != 'load'";
export const RESULT_FIELDS = 'id, run_id, project_id, case_id, case_title, kind, engine, status, category, reason, actual, '
  + 'duration_ms, started_at, prerequisite, case_revision, detail, case_content_hash, input_hash';
export const PLANNED_RESULTS = `
    SELECT 'planned:' || plan.id || ':' || target.key AS id, plan.id AS run_id, plan.project_id, target.value AS case_id,
           COALESCE(c.title, target.value) AS case_title, COALESCE(c.kind, '') AS kind, plan.engine, 'NotRun' AS status,
           '' AS category, '' AS reason, '' AS actual, NULL AS duration_ms, NULL AS started_at, 0 AS prerequisite,
           NULL AS case_revision, '{}' AS detail, '' AS case_content_hash, '' AS input_hash
    FROM runs plan JOIN json_each(CASE WHEN json_valid(plan.case_ids) THEN plan.case_ids ELSE '[]' END) target
    LEFT JOIN cases c ON c.project_id=plan.project_id AND c.case_id=target.value
    WHERE plan.family='replay' AND plan.total > 0 AND plan.trigger NOT IN ('login', 'candidate') AND target.type='text'
      AND (SELECT COUNT(DISTINCT actual.case_id) FROM results actual WHERE actual.run_id=plan.id AND actual.prerequisite=0) < json_array_length(plan.case_ids)
      AND NOT EXISTS (SELECT 1 FROM results actual WHERE actual.run_id=plan.id AND actual.case_id=target.value AND actual.prerequisite=0)
`;
export const RESULTS = `FROM (SELECT ${RESULT_FIELDS} FROM results UNION ALL ${PLANNED_RESULTS}) r `
  + 'JOIN runs u ON u.id = r.run_id LEFT JOIN projects p ON p.id = r.project_id';

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?(Z|[+-]\d{2}:?\d{2})?$/;

const HISTORY_STATUS_MAP: Readonly<Record<string, string>> = {
  pass: 'Pass',
  fail: 'Fail',
  not_run: 'NotRun',
};

const EXPECTED_STATUS_MAP: Readonly<Record<string, string>> = {
  NotPassed: 'fail',
  NotRun: 'not_run',
};

const RUN_PHASES: Readonly<Record<string, readonly string[]>> = {
  queued: ['Queued'],
  running: ['Running'],
  blocked: ['Blocked'],
  cancelled: ['Cancelled'],
  settled: ['Pass', 'Fail'],
};

function requireSnapshot(scope: Scope): SnapshotContext {
  if (scope._snapshot === null) {
    throw new Error('Metrics snapshot is required');
  }
  return scope._snapshot;
}

export function normalize(stamp: unknown): string | null {
  if (!stamp) return null;
  const match = ISO_RE.exec(String(stamp));
  if (!match) throw new Error('时间范围格式不正确');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4] ?? 0);
  const minute = Number(match[5] ?? 0);
  const second = Number(match[6] ?? 0);
  const frac = Number((match[7] ?? '').padEnd(3, '0').slice(0, 3));
  const checkDate = new Date(Date.UTC(year, month - 1, day, hour, minute, second, frac));
  if (
    checkDate.getUTCFullYear() !== year
    || checkDate.getUTCMonth() + 1 !== month
    || checkDate.getUTCDate() !== day
    || hour > 23 || minute > 59 || second > 59
  ) {
    throw new Error('时间范围格式不正确');
  }
  let ms = checkDate.getTime();
  if (match[8] && match[8] !== 'Z') {
    const clean = match[8].replace(':', '');
    const offHours = Number(clean.slice(1, 3));
    const offMins = Number(clean.slice(3, 5));
    if (offHours >= 24 || offMins >= 60) throw new Error('时间范围格式不正确');
    const offMin = offHours * 60 + offMins;
    ms -= (clean[0] === '-' ? -offMin : offMin) * 60_000;
  }
  return new Date(ms).toISOString().replace(/Z$/, '+00:00');
}

export class Scope {
  projects: string[];
  start: string | null;
  end: string | null;
  cycle: string;
  state_filters: StateFilters;
  _snapshot: SnapshotContext | null;

  constructor(
    projectsList: readonly string[] = [],
    start: string | null = null,
    end: string | null = null,
    cycle = 'current',
    stateFilters: StateFilters = {},
  ) {
    this.projects = [...projectsList];
    this.start = start;
    this.end = end;
    this.cycle = cycle;
    this.state_filters = { ...stateFilters };
    this._snapshot = null;
  }

  static parse(
    projectsStr: string | null = null,
    start: string | null = null,
    end: string | null = null,
    { cycle = 'current', ...filters }: ScopeParseOptions = {},
  ): Scope {
    const ids = String(projectsStr || '').split(',').filter(Boolean);
    if (cycle !== 'current' && cycle !== 'all') {
      throw new Error('周期范围必须为 current 或 all');
    }
    const cleanFilters: StateFilters = {};
    for (const [key, val] of Object.entries(filters)) {
      if (val) cleanFilters[key] = val;
    }
    return new Scope(ids, normalize(start), normalize(end), cycle, cleanFilters);
  }

  where(timeColumn: string | null, projectColumn: string): [string, unknown[]] {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (this.projects.length) {
      clauses.push(`${projectColumn} IN (${this.projects.map(() => '?').join(',')})`);
      args.push(...this.projects);
    }
    if (timeColumn && this.start) {
      clauses.push(`${timeColumn} >= ?`);
      args.push(this.start);
    }
    if (timeColumn && this.end) {
      clauses.push(`${timeColumn} < ?`);
      args.push(this.end);
    }
    return [clauses.join(' AND ') || '1 = 1', args];
  }

  asOf(): string {
    return this.end || (this._snapshot ? this._snapshot.as_of : String(database.now()));
  }

  as_of(): string {
    return this.asOf();
  }
}

export function snapshot<T>(scope: Scope, callback: (snap: SnapshotContext) => T): T {
  if (scope._snapshot !== null) return callback(scope._snapshot);
  return paths.workspaceSnapshot(() => database.withConnection((connection) => taskState.projection(() => (
    withTransaction(connection, () => {
      const current: SnapshotContext = {
        connection: connection as unknown as SqlConnection,
        as_of: String(database.now()),
        selected: new Map(),
        verdicts: new Map(),
        children: new Map(),
        parents: new Map(),
      };
      scope._snapshot = current;
      try {
        return callback(current);
      } finally {
        scope._snapshot = null;
      }
    }, { immediate: false })
  )))) as T;
}

function withConn<T>(scope: Scope, fn: (connection: SqlConnection) => T): T {
  if (scope._snapshot) return fn(scope._snapshot.connection);
  return database.withConnection(fn) as T;
}

function queryRows(scope: Scope, sql: string, args: unknown[] = []): SqlRow[] {
  return withConn(scope, (connection) => connection.prepare(sql).all(...args).map((r) => ({ ...r })));
}

function queryOne(scope: Scope, sql: string, args: unknown[] = []): SqlRow | null {
  return withConn(scope, (connection) => {
    const r = connection.prepare(sql).get(...args);
    return r ? { ...r } : null;
  });
}

function batched<T>(items: readonly T[], size: number): T[][] {
  const groups: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    groups.push(items.slice(i, i + size));
  }
  return groups;
}

function cached<A extends unknown[], R>(name: string, operation: (scope: Scope, ...args: A) => R): (scope: Scope, ...args: A) => R {
  return (scope: Scope, ...args: A): R => metricsCache.reading((cache) => snapshot(scope, (snap) => {
    if (!cache) return operation(scope, ...args);
    const revRow = snap.connection.prepare('SELECT revision FROM state_revision WHERE id=1').get();
    const version = [revRow?.revision ?? 0, fileChanges.fileStamp(database.databasePath())];
    const asOf = scope.asOf();
    const transRow = snap.connection.prepare(
      'SELECT MAX(t) AS t FROM (SELECT MAX(created_at) t FROM cases WHERE created_at<=? '
      + 'UNION ALL SELECT MAX(archived_at) t FROM cases WHERE archived_at<=?)',
    ).get(asOf, asOf);
    const transition = transRow?.t ?? null;
    const key = [
      name,
      version,
      transition,
      scope.projects,
      scope.start,
      scope.end,
      scope.cycle,
      Object.entries(scope.state_filters).sort(([a], [b]) => a.localeCompare(b)),
      args,
    ];
    return cache.read(key, () => operation(scope, ...args), { public: true });
  }));
}

export function _cycle(scope: Scope, alias: string): string {
  const row = queryOne(scope, "SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN ('workflow_runtime','workflow_items')");
  if (scope.cycle === 'all' || Number(row?.n ?? 0) !== 2) return '1 = 1';
  return `(NOT EXISTS (SELECT 1 FROM workflow_items wi JOIN workflow_runtime wf ON wf.id=wi.workflow_id WHERE wi.run_id=${alias}.id) `
    + `OR EXISTS (SELECT 1 FROM workflow_items wi JOIN workflow_runtime wf ON wf.id=wi.workflow_id WHERE wi.run_id=${alias}.id AND wi.cycle_id=wf.cycle_id))`;
}

function matches(state: MetricState, filters: StateFilters): boolean {
  for (const [key, value] of Object.entries(filters)) {
    const actual = (key === 'business' || key === 'performance' || key === 'quality')
      ? state.checks?.[key]
      : state[key];
    if (actual !== value) return false;
  }
  return true;
}

function stateIds(scope: Scope, entity: EntityKind): unknown[] {
  return selected(scope, entity).map((row) => row.id);
}

function whereClause(scope: Scope, timeColumn: string | null, projectColumn: string, entity: EntityKind): [string, unknown[]] {
  let [where, args] = scope.where(timeColumn, projectColumn);
  where += ` AND ${_cycle(scope, 'u')}`;
  if (Object.keys(scope.state_filters).length) {
    const alias = entity === 'result' ? 'r' : 'u';
    where += ` AND ${alias}.id IN (SELECT value FROM json_each(?))`;
    args = [...args, JSON.stringify(stateIds(scope, entity))];
  }
  return [where, args];
}

export function caseCounts(scope: Scope): SqlRow {
  if (Object.keys(scope.state_filters).length) {
    const items = cases(scope).items;
    return {
      total: items.length,
      ui: items.filter((r) => r.kind === 'ui').length,
      api: items.filter((r) => r.kind === 'api').length,
      replayable: items.filter((r) => Boolean(r.replayable)).length,
      added: items.filter((r) => !scope.start || textOrEmpty(r.created_at) >= scope.start).length,
    };
  }
  const [where, args] = scope.where(null, 'project_id');
  const moment = scope.asOf();
  const row = queryOne(
    scope,
    'SELECT COUNT(*) total, COALESCE(SUM(kind = \'ui\'), 0) ui, COALESCE(SUM(kind = \'api\'), 0) api, '
    + 'COALESCE(SUM(replayable), 0) replayable, COALESCE(SUM(created_at >= ?), 0) added '
    + `FROM cases WHERE ${where} AND created_at < ? AND (archived_at IS NULL OR archived_at >= ?)`,
    [scope.start || '', ...args, moment, moment],
  );
  const out: SqlRow = row ?? { total: 0, ui: 0, api: 0, replayable: 0, added: 0 };
  if (!scope.start) out.added = out.total;
  return out;
}

function latestSql(scope: Scope): [string, unknown[]] {
  const projFilter = scope.projects.length
    ? ` AND x.project_id IN (${scope.projects.map(() => '?').join(',')})`
    : '';
  return [
    'r.id IN (SELECT MAX(x.id) FROM results x JOIN runs xu ON xu.id=x.run_id WHERE x.prerequisite=0 '
    + `AND xu.trigger!='login' AND xu.family!='load'${projFilter} AND ${_cycle(scope, 'xu')} GROUP BY x.project_id, x.case_id)`,
    [...scope.projects],
  ];
}

function resultVerdict(scope: Scope, row: SqlRow, parent: SqlRow | null = null): MetricState {
  const snap = requireSnapshot(scope);
  const cache = snap.verdicts;
  const cachedVerdict = cache.get(row.id);
  if (cachedVerdict === undefined) {
    if (row.status === 'NotRun' && (row.started_at === null || row.started_at === undefined)) {
      const v = taskState.resultVerdict(row, null) as unknown as MetricState;
      cache.set(row.id, v);
      return v;
    }
    let ownerRow = parent;
    if (ownerRow === null) {
      const parents = snap.parents;
      const identity = row.run_id;
      if (!parents.has(identity)) {
        parents.set(identity, queryOne(scope, 'SELECT * FROM runs WHERE id=?', [identity]));
      }
      ownerRow = parents.get(identity) ?? null;
    }
    const values = ['id', 'run_id', 'project_id', 'case_id', 'status', 'case_content_hash', 'input_hash', 'started_at', 'duration_ms']
      .map((k) => row[k] ?? null);
    const detail = row.detail;
    const signature = typeof detail === 'string' ? detail : JSON.stringify(detail ?? {});
    const owner = ['id', 'project_id', 'input_manifest', 'input_hash', 'case_ids', 'family']
      .map((k) => ownerRow?.[k] ?? null);
    const computed = metricsCache.verdict([values, signature, owner], () => taskState.resultVerdict(row, ownerRow) as unknown as MetricState);
    cache.set(row.id, computed);
    return computed;
  }
  return cachedVerdict;
}

function prefetchParents(scope: Scope, rowsList: readonly SqlRow[]): void {
  const snap = requireSnapshot(scope);
  const parents = snap.parents;
  const missing = [...new Set(rowsList.map((r) => r.run_id).filter((id) => Boolean(id) && !parents.has(id)))];
  if (!missing.length) return;
  const connection = snap.connection;
  for (const group of batched(missing, 200)) {
    const marks = group.map(() => '?').join(',');
    const found = new Map<unknown, SqlRow>(
      connection.prepare(`SELECT * FROM runs WHERE id IN (${marks})`).all(...group).map((r) => [r.id, { ...r }]),
    );
    for (const id of group) {
      parents.set(id, found.get(id) ?? null);
    }
  }
}

function prefetchChildren(scope: Scope, rowsList: readonly SqlRow[], connection: SqlConnection): void {
  const cache = requireSnapshot(scope).children;
  const missing = rowsList.filter((r) => !cache.has(r.id));
  if (!missing.length) return;
  const byRun = new Map<unknown, SqlRow>(missing.map((r) => [r.id, r]));
  const grouped = new Map<unknown, SqlRow[]>(missing.map((r) => [r.id, []]));
  for (const group of batched([...byRun.keys()], 200)) {
    const marks = group.map(() => '?').join(',');
    for (const child of connection.prepare(`SELECT * FROM results WHERE run_id IN (${marks}) AND prerequisite=0 ORDER BY id`).all(...group)) {
      grouped.get(child.run_id)?.push({ ...child });
    }
  }
  for (const [id, parent] of byRun.entries()) {
    const children = grouped.get(id) ?? [];
    cache.set(id, children.map((child) => resultVerdict(scope, child, parent)));
  }
}

function childrenOf(scope: Scope, row: SqlRow, connection: SqlConnection): MetricState[] {
  const cache = requireSnapshot(scope).children;
  const existing = cache.get(row.id);
  if (existing !== undefined) return existing;
  const rowsList = connection.prepare('SELECT * FROM results WHERE run_id=? AND prerequisite=0 ORDER BY id').all(row.id);
  const verdicts = rowsList.map((child) => resultVerdict(scope, { ...child }, row));
  cache.set(row.id, verdicts);
  return verdicts;
}

function verdictOf(scope: Scope, entity: EntityKind, row: SqlRow): MetricState {
  const connection = requireSnapshot(scope).connection;
  if (entity === 'result') return resultVerdict(scope, row);
  return taskState.runVerdict(row, childrenOf(scope, row, connection) as unknown as Parameters<typeof taskState.runVerdict>[1]) as unknown as MetricState;
}

export function historyStatus(state: MetricState): string | undefined {
  return HISTORY_STATUS_MAP[state.outcome];
}

function historyItem(scope: Scope, entity: EntityKind, row: SqlRow): StateRow {
  const snap = requireSnapshot(scope);
  const connection = snap.connection;
  if (entity === 'run') {
    return runValues(row, { resultStates: childrenOf(scope, row, connection), connection }) as StateRow;
  }
  const v = resultVerdict(scope, row);
  const parent = snap.parents.get(row.run_id) ?? null;
  const state = taskState.result(row, null, { connection, verdict: v as unknown as NonNullable<Parameters<typeof taskState.result>[2]>['verdict'], runRow: parent }) as unknown as MetricState;
  const copy: SqlRow = {};
  for (const [k, val] of Object.entries(row)) {
    if (k !== 'detail') copy[k] = val;
  }
  return { ...copy, state };
}

function prefilter(
  scope: Scope,
  entity: EntityKind,
  status: string | null,
  where: string,
  args: readonly unknown[],
): [string, unknown[]] {
  if (entity !== 'run') return [where, [...args]];
  let outWhere = where;
  const outArgs = [...args];
  if (status === 'active') {
    outWhere += " AND u.status IN ('Queued','Running')";
  } else if (status === 'Running') {
    outWhere += " AND u.status = 'Running'";
  }
  const phaseKey = typeof scope.state_filters.phase === 'string' ? scope.state_filters.phase : '';
  const phase = phaseKey ? RUN_PHASES[phaseKey] : undefined;
  if (phase) {
    outWhere += ` AND u.status IN (${phase.map(() => '?').join(',')})`;
    outArgs.push(...phase);
  }
  return [outWhere, outArgs];
}

function candidates(
  scope: Scope,
  entity: EntityKind,
  status: string | null,
  trigger: string | null,
  currentOnly: boolean,
  runTime: boolean,
  excludeLoad: boolean,
): [string, string, unknown[], string] {
  const isResult = entity === 'result';
  const clock = !isResult || runTime ? 'u.created_at' : 'COALESCE(r.started_at,u.created_at)';
  let [where, args] = scope.where(clock, isResult ? 'r.project_id' : 'u.project_id');
  where += ` AND ${_cycle(scope, 'u')} AND ${isResult ? COUNTED : "u.trigger NOT IN ('login', 'candidate')"}`;
  if (excludeLoad && !isResult) where += " AND u.family!='load'";
  if (trigger) {
    where += ' AND u.trigger=?';
    args.push(trigger);
  }
  if (currentOnly) {
    const [latestCond, latestArgs] = latestSql(scope);
    where += ` AND ${latestCond}`;
    args.push(...latestArgs);
  }
  [where, args] = prefilter(scope, entity, status, where, args);
  let source = 'FROM runs u LEFT JOIN projects p ON p.id=u.project_id';
  if (isResult) {
    const hasPlanned = !currentOnly && Boolean(queryOne(
      scope,
      "SELECT 1 AS hit FROM runs plan WHERE plan.family='replay' AND plan.total > 0 AND plan.trigger NOT IN ('login', 'candidate') "
      + "AND (plan.status IN ('Queued','Running') OR plan.done < plan.total) LIMIT 1",
    ));
    source = hasPlanned ? RESULTS : 'FROM results r JOIN runs u ON u.id = r.run_id LEFT JOIN projects p ON p.id = r.project_id';
  }
  const alias = isResult ? 'r' : 'u';
  const order = isResult ? 'COALESCE(r.started_at,u.created_at) DESC,r.id DESC' : 'u.created_at DESC,u.id DESC';
  return [alias, `${source} WHERE ${where}`, args, order];
}

function selected(
  scope: Scope,
  entity: EntityKind,
  { status = null, trigger = null, currentOnly = false, runTime = false, excludeLoad = false }: SelectedOptions = {},
): StateRow[] {
  if (scope._snapshot === null) {
    return snapshot(scope, () => selected(scope, entity, { status, trigger, currentOnly, runTime, excludeLoad }));
  }
  const snap = scope._snapshot;
  const cache = snap.selected;
  const key = JSON.stringify([entity, status, trigger, currentOnly, runTime, excludeLoad]);
  const cachedItems = cache.get(key);
  if (cachedItems !== undefined) return cachedItems;
  const [alias, source, args, order] = candidates(scope, entity, status, trigger, currentOnly, runTime, excludeLoad);
  const timeline = entity === 'result' ? ',u.created_at planned_at' : '';
  const rawRows = snap.connection
    .prepare(`SELECT ${alias}.*${timeline},COALESCE(p.name,${alias}.project_id) project_name ${source} ORDER BY ${order}`)
    .all(...args)
    .map((r) => ({ ...r }));
  if (entity === 'run') prefetchChildren(scope, rawRows, snap.connection);
  else {
    prefetchParents(scope, rawRows);
  }

  const items: StateRow[] = [];
  const needsDelivery = Object.hasOwn(scope.state_filters, 'report') || Object.hasOwn(scope.state_filters, 'delivery');
  for (const row of rawRows) {
    const state = needsDelivery ? historyItem(scope, entity, row).state : verdictOf(scope, entity, row);
    let matched: boolean;
    if (status === 'active') {
      matched = state.lifecycle === 'pending' || state.lifecycle === 'active';
    } else if (status === 'Running' && entity === 'run') {
      matched = state.phase === 'running';
    } else {
      const expected = (status ? EXPECTED_STATUS_MAP[status] : undefined) ?? String(status || '').toLowerCase();
      matched = !status || state.outcome === expected;
    }
    if (matched && matches(state, scope.state_filters)) {
      items.push({ ...row, state });
    }
  }
  cache.set(key, items);
  return items;
}

function stateCounts(items: readonly StateRow[]): StateCountSummary {
  return taskState.counts(items.map((item) => item.state)) as unknown as StateCountSummary;
}

export function runValues(
  row: SqlRow,
  { results = null, resultStates = null, result_states = null, connection = null }: RunValuesOptions = {},
): SqlRow {
  const states = resultStates ?? result_states;
  const values = taskState.runValues(row, { results, resultStates: states as unknown as NonNullable<Parameters<typeof taskState.runValues>[1]>['resultStates'], connection }) as SqlRow;
  const recorded = (values.recorded_counts && typeof values.recorded_counts === 'object'
    ? values.recorded_counts
    : {}) as Record<string, unknown>;
  let blocked: number;
  let blockedUnstarted: number;
  if (states !== null && states !== undefined) {
    blocked = states.filter((item) => item.phase === 'blocked').length;
    blockedUnstarted = states.filter((item) => item.phase === 'blocked' && item.outcome === 'not_run').length;
  } else if (results !== null && results !== undefined) {
    const targetRows = results.filter((item) => !item.prerequisite);
    blocked = targetRows.filter((item) => item.status === 'Blocked').length;
    blockedUnstarted = targetRows.filter((item) => {
      if (item.status !== 'Blocked') return false;
      let parsed: unknown = item.detail || {};
      if (typeof item.detail === 'string') {
        try { parsed = JSON.parse(item.detail) as unknown; } catch { parsed = {}; }
      }
      const detail = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
      return !detail.target_started;
    }).length;
  } else {
    blocked = row.status !== 'Cancelled' ? Number(recorded.blocked || 0) : 0;
    blockedUnstarted = blocked;
  }
  const passed = Number(values.passed || 0);
  const failed = Number(values.failed || 0);
  const notRun = Math.max(0, Number(values.not_run || 0) - blockedUnstarted);
  const total = Number(values.total || 0);
  let executed = passed + failed + blockedUnstarted;
  if (total > 0) executed = Math.min(total, executed);
  values.blocked = blocked;
  values.not_run = notRun;
  values.executed = executed;
  values.environment_id = String(row.environment_id || '');
  values.environment_name = String(row.environment_name || '');
  values.account_id = String(row.account_id || '');
  values.account_label = String(row.account_label || '');
  const family = row.family || 'replay';
  const hasFailedRow = results !== null && results !== undefined
    ? results.some((item) => item.status === 'Fail' || item.status === 'Blocked')
    : (Number(recorded.failed || 0) > 0 || Number(recorded.blocked || 0) > 0);
  values.has_error_pack = Boolean(family === 'replay' && (hasFailedRow || row.status === 'Fail' || row.status === 'Blocked'));
  return values;
}

export function resultCounts(scope: Scope): SqlRow {
  const rowsList = selected(scope, 'result');
  return {
    executions: rowsList.length,
    ...stateCounts(rowsList),
    still_failing: selected(scope, 'result', { currentOnly: true }).filter((r) => r.state.outcome === 'fail').length,
    reliability: reliability(scope),
  };
}

function attemptOutcomes(row: StateRow): [string, string] {
  const v = row.state.outcome;
  if (row.state.evidence !== 'valid') return [v, v];
  let detail: unknown = row.detail;
  if (typeof row.detail === 'string') {
    try { detail = JSON.parse(row.detail) as unknown; } catch { detail = {}; }
  }
  const attempts = detail && typeof detail === 'object' ? (detail as Record<string, unknown>).attempts : null;
  if (!Array.isArray(attempts) || !attempts.length) return [v, v];
  return [
    String(taskState.pinnedOutcome(attempts[0])),
    String(taskState.pinnedOutcome(attempts[attempts.length - 1])),
  ];
}

export function reliability(scope: Scope): SqlRow {
  return snapshot(scope, () => {
    const runsList = selected(scope, 'run', { excludeLoad: true });
    const rowsList = selected(scope, 'result', { runTime: true });
    const unknown = runsList.filter((run) => run.family === 'native' && run.total === 0).length;
    const planned = runsList.reduce((acc, run) => acc + Math.max(Number(run.total ?? 0), Number(run.done ?? 0)), 0);
    const missing = Object.keys(scope.state_filters).length ? 0 : Math.max(0, planned - rowsList.length);
    const denominator = rowsList.length + missing;
    let firstPassed = 0;
    let finalPassed = 0;
    let recovered = 0;
    for (const row of rowsList) {
      const [first, final] = attemptOutcomes(row);
      if (first === 'pass') firstPassed += 1;
      if (final === 'pass') finalPassed += 1;
      if (first === 'fail' && final === 'pass') recovered += 1;
    }
    const notRun = missing + rowsList.filter((r) => r.state.outcome === 'not_run').length;
    return {
      observed: rowsList.filter((r) => r.started_at !== null && r.started_at !== undefined).length,
      denominator,
      unexecuted: notRun,
      not_run: notRun,
      first_passed: firstPassed,
      final_passed: finalPassed,
      recovered_after_failure: recovered,
      unknown_target_runs: unknown,
      first_pass_rate: denominator && !unknown ? Number((firstPassed / denominator).toFixed(4)) : null,
      final_pass_rate: denominator && !unknown ? Number((finalPassed / denominator).toFixed(4)) : null,
      window: 'run_created_at',
      basis: 'verified_attempts',
      denominator_definition: '本范围创建的运行内全部目标用例，含未执行用例',
    };
  });
}

export function runCounts(scope: Scope): SqlRow {
  return snapshot(scope, (snap) => {
    const rowsList = selected(scope, 'run', { excludeLoad: true });
    let latest = rowsList.slice(0, 1);
    const first = latest[0];
    if (first && first.batch_id) {
      const bid = first.batch_id;
      latest = rowsList.filter((row) => row.batch_id === bid);
    }
    let passed = 0;
    let failed = 0;
    let total = 0;
    for (const row of latest) {
      const targets = childrenOf(scope, row, snap.connection);
      const counts = taskState.counts(targets) as unknown as StateCountSummary;
      passed += counts.passed;
      failed += counts.failed;
      total += Math.max(Number(row.total ?? 0), Number(row.done ?? 0), targets.length);
    }
    return {
      total: rowsList.length,
      scheduled: rowsList.filter((r) => r.trigger === 'schedule').length,
      active: rowsList.filter((r) => r.state.lifecycle === 'pending' || r.state.lifecycle === 'active').length,
      ...stateCounts(rowsList),
      latest_batch: {
        passed,
        failed,
        not_run: total - passed - failed,
        total,
        pass_rate: total ? Number((passed / total).toFixed(4)) : null,
      },
    };
  });
}

function formatBucket(isoText: string, tzMinutes: number, hourly: boolean): string {
  const ms = Date.parse(isoText) + Number(tzMinutes) * 60_000;
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  const day = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return hourly ? `${day} ${pad(d.getUTCHours())}:00` : day;
}

export function trend(scope: Scope, tzMinutes = 480): { unit: string; points: SqlRow[] } {
  const hourly = Boolean(scope.start && Date.parse(scope.asOf()) - Date.parse(scope.start) <= 36 * 3600 * 1000);
  const groups = new Map<string, StateRow[]>();
  for (const row of selected(scope, 'result')) {
    const timestamp = String(row.started_at || row.planned_at || '');
    const key = formatBucket(timestamp, tzMinutes, hourly);
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = [];
      groups.set(key, bucket);
    }
    bucket.push(row);
  }
  const points = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([bucket, items]) => ({ bucket, ...stateCounts(items) }));
  return { unit: hourly ? 'hour' : 'day', points };
}

export function taskStatus(scope: Scope): SqlRow {
  return snapshot(scope, (snap) => {
    const [where, args] = scope.where(null, 't.project_id');
    const tasks = queryRows(
      scope,
      'SELECT t.id, t.title, t.project_id, COALESCE(p.name, t.project_id) project_name, t.enabled, t.next_due, '
      + 't.engine, t.last_run_id, u.status last_status, u.finished_at last_finished '
      + `FROM tasks t LEFT JOIN projects p ON p.id = t.project_id LEFT JOIN runs u ON u.id = t.last_run_id WHERE ${where} `
      + 'ORDER BY t.enabled DESC, t.next_due IS NULL, t.next_due',
      args,
    );
    const [runWhere, runArgs] = whereClause(scope, 'u.created_at', 'u.project_id', 'run');
    const fired = Number(queryOne(scope, `SELECT COUNT(*) n FROM runs u WHERE trigger = 'schedule' AND ${runWhere}`, runArgs)?.n ?? 0);
    const enabled = tasks.filter((t) => Boolean(t.enabled)).length;
    const topTasks = tasks.slice(0, 5);
    const runIds = [...new Set(topTasks.map((t) => t.last_run_id).filter(Boolean))];
    const topRuns = new Map<unknown, SqlRow>();
    if (runIds.length) {
      const marks = runIds.map(() => '?').join(',');
      const fetched = queryRows(scope, `SELECT * FROM runs WHERE id IN (${marks})`, runIds);
      prefetchChildren(scope, fetched, snap.connection);
      for (const r of fetched) {
        topRuns.set(r.id, r);
      }
    }
    for (const task of topTasks) {
      const run = task.last_run_id ? (topRuns.get(task.last_run_id) ?? null) : null;
      task.last_run_state = run ? historyItem(scope, 'run', run).state : null;
    }
    const upcoming = tasks.filter((t) => t.enabled && t.next_due);
    return {
      total: tasks.length,
      enabled,
      paused: tasks.length - enabled,
      fired_in_range: fired,
      next: upcoming[0] ?? null,
      tasks: tasks.slice(0, 5),
    };
  });
}

export const summary = cached('summary', (scope: Scope, tzMinutes: number = 480): SqlRow => snapshot(scope, () => ({
  scope: { projects: scope.projects, start: scope.start, end: scope.end, cycle: scope.cycle, filters: scope.state_filters },
  cases: caseCounts(scope),
  runs: runCounts(scope),
  results: resultCounts(scope),
  trend: trend(scope, tzMinutes),
  tasks: taskStatus(scope),
})));

export const dashboard = cached(
  'dashboard',
  (scope: Scope, tzMinutes: number = 480, { currentOnly = false, limit = 6 }: { currentOnly?: boolean; limit?: number } = {}): SqlRow => snapshot(scope, () => {
    const totals = summary(scope, tzMinutes);
    const recent = runs(scope, { limit, excludeLoad: true });
    const failRows = selected(scope, 'result', { currentOnly }).filter((r) => r.state.outcome === 'fail');
    const items = failRows.slice(0, limit).map((row) => historyItem(scope, 'result', row));
    return { summary: totals, recent, failures: { total: failRows.length, items } };
  }),
);

function historyPage(
  scope: Scope,
  entity: EntityKind,
  status: string | null,
  limit: number,
  offset: number,
  { trigger = null, currentOnly = false, excludeLoad = false }: SelectedOptions = {},
): { items: StateRow[]; total: number; state_counts: Record<string, number> } {
  return snapshot(scope, (snap) => {
    const key = JSON.stringify([entity, status, trigger, currentOnly, false, excludeLoad]);
    const sqlStatus = !status || (entity === 'run' && (status === 'active' || status === 'Running'));
    let rowsList: SqlRow[];
    let total: number;
    let counts: Record<string, number>;
    if (Object.keys(scope.state_filters).length || !sqlStatus || snap.selected.has(key)) {
      const sel = selected(scope, entity, { status, trigger, currentOnly, excludeLoad });
      rowsList = sel.slice(offset, offset + limit);
      total = sel.length;
      counts = stateCounts(sel).state_counts;
    } else {
      const [alias, source, args, order] = candidates(scope, entity, status, trigger, currentOnly, false, excludeLoad);
      const timeline = entity === 'result' ? ',u.created_at planned_at' : '';
      const allCandidates = snap.connection.prepare(
        `SELECT ${alias}.*${timeline},COALESCE(p.name,${alias}.project_id) project_name ${source} ORDER BY ${order}`,
      ).all(...args).map((r) => ({ ...r }));
      total = allCandidates.length;
      rowsList = allCandidates.slice(offset, offset + limit);
      if (entity === 'run') prefetchChildren(scope, allCandidates, snap.connection);
      else {
        prefetchParents(scope, allCandidates);
      }
      counts = { ...(taskState.counts([]) as unknown as StateCountSummary).state_counts };
      for (const row of allCandidates) {
        const outcome = verdictOf(scope, entity, row).outcome;
        counts[outcome] = (counts[outcome] ?? 0) + 1;
      }
    }
    const items = rowsList.map((row) => historyItem(scope, entity, row));
    for (const item of items) {
      item.history_status = historyStatus(item.state);
    }
    return { items, total, state_counts: counts };
  });
}

export const runs = cached(
  'runs',
  (
    scope: Scope,
    { trigger = null, status = null, limit = 50, offset = 0, excludeLoad = false }:
      { trigger?: string | null; status?: string | null; limit?: number; offset?: number; excludeLoad?: boolean } = {},
  ) => historyPage(scope, 'run', status, Number(limit), Number(offset), { trigger, excludeLoad }),
);

export const results = cached(
  'results',
  (
    scope: Scope,
    { status = null, currentOnly = false, limit = 50, offset = 0 }:
      { status?: string | null; currentOnly?: boolean; limit?: number; offset?: number } = {},
  ) => historyPage(scope, 'result', status, Number(limit), Number(offset), { currentOnly }),
);

function latestCases(connection: SqlConnection, group: readonly SqlRow[], cycleWhere: string): Map<string, SqlRow> {
  const values = group.map(() => '(?,?)').join(',');
  const bindings = group.flatMap((row) => [row.project_id, row.case_id]);
  const rowsList = connection.prepare(
    `WITH requested(project_id,case_id) AS (VALUES ${values}) `
    + 'SELECT latest.* FROM requested c JOIN results latest ON latest.id=('
    + 'SELECT r.id FROM results r JOIN runs u ON u.id=r.run_id WHERE r.project_id=c.project_id AND r.case_id=c.case_id '
    + `AND r.prerequisite=0 AND u.trigger!='login' AND u.family!='load' AND ${cycleWhere} ORDER BY r.id DESC LIMIT 1)`,
  ).all(...bindings);
  return new Map(rowsList.map((row) => [`${row.project_id}\0${row.case_id}`, { ...row }]));
}

export const cases = cached(
  'cases',
  (scope: Scope, kind: string | null = null, addedOnly = false): { total: number; items: SqlRow[] } => snapshot(scope, (snap) => {
    let [where, args] = scope.where(null, 'c.project_id');
    const moment = scope.asOf();
    where += ' AND c.created_at < ? AND (c.archived_at IS NULL OR c.archived_at >= ?)';
    args = [...args, moment, moment];
    if (kind) {
      where += ' AND c.kind = ?';
      args.push(kind);
    }
    if (addedOnly && scope.start) {
      where += ' AND c.created_at >= ?';
      args.push(scope.start);
    }
    let items = queryRows(
      scope,
      'SELECT c.project_id, COALESCE(p.name, c.project_id) project_name, c.case_id, c.kind, c.title, c.module, c.priority, '
      + `c.category, c.replayable, c.depends_on, c.created_at FROM cases c LEFT JOIN projects p ON p.id = c.project_id WHERE ${where} `
      + 'ORDER BY c.project_id, c.kind DESC, c.case_id',
      args,
    );
    const cycleWhere = _cycle(scope, 'u');
    const connection = snap.connection;
    let loaded: string | null = null;
    let definitions: Record<string, CaseDefinition> = {};
    const captureByProjEngine = new Map<string, unknown>();
    const runById = new Map<unknown, SqlRow | null>();
    for (const group of batched(items, 64)) {
      const latestMap = latestCases(connection, group, cycleWhere);
      const missingRunIds = [...new Set(
        [...latestMap.values()].map((r) => r.run_id).filter((id) => Boolean(id) && !runById.has(id)),
      )];
      if (missingRunIds.length) {
        const marks = missingRunIds.map(() => '?').join(',');
        for (const row of connection.prepare(`SELECT * FROM runs WHERE id IN (${marks})`).all(...missingRunIds)) {
          runById.set(row.id, { ...row });
        }
        for (const id of missingRunIds) {
          if (!runById.has(id)) runById.set(id, null);
        }
      }
      for (const item of group) {
        const pid = textOrEmpty(item.project_id);
        const cid = textOrEmpty(item.case_id);
        const latest = latestMap.get(`${pid}\0${cid}`) ?? null;
        let state: MetricState | null = null;
        if (latest) {
          if (loaded !== pid) {
            try {
              const rawCases = projects.cases(pid, { activeOnly: false }) as CaseDefinition[];
              definitions = Object.fromEntries(rawCases.map((c) => [c.id, c]));
            } catch {
              definitions = {};
            }
            loaded = pid;
          }
          const runRow = runById.get(latest.run_id) ?? null;
          const caseDef = definitions[cid] ?? null;
          let currentCapture: unknown = null;
          if (caseDef && runRow) {
            const capKey = `${pid}\0${runRow.engine || 'playwright'}`;
            if (!captureByProjEngine.has(capKey)) {
              try {
                const activeIds = Object.values(definitions)
                  .filter((c) => c && c.lifecycle !== 'archived')
                  .map((c) => c.id);
                captureByProjEngine.set(
                  capKey,
                  activeIds.length ? executionInputs.capture(pid, activeIds, runRow.engine ? String(runRow.engine) : undefined, { persist: false }) : null,
                );
              } catch {
                captureByProjEngine.set(capKey, null);
              }
            }
            currentCapture = captureByProjEngine.get(capKey);
          }
          const currentResultFn = taskState.currentResult as unknown as (
            projectId: string,
            caseObj: CaseDefinition | null,
            row: SqlRow,
            options: { connection: SqlConnection; currentCapture: unknown; runRow: SqlRow | null },
          ) => MetricState;
          state = currentResultFn(pid, caseDef, latest, { connection, currentCapture, runRow });
        }
        const current = Boolean(state?.current);
        item.state = state;
        item.last_state = state;
        item.last_status = latest ? latest.status : null;
        item.last_run_at = latest ? latest.started_at : null;
        item.current = current;
        item.current_status = current && state ? historyStatus(state) : null;
      }
    }
    if (Object.keys(scope.state_filters).length) {
      items = items.filter((item) => matches((item.state as MetricState | null) || { outcome: 'not_run' }, scope.state_filters));
    }
    return { total: items.length, items };
  }),
);
