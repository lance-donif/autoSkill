// Dashboard counts and drill-down lists share scope and the central state projection.
import * as database from '../database.mjs';
import * as executionInputs from '../execution-inputs.mjs';
import * as fileChanges from '../file-changes.mjs';
import * as paths from '../paths.mjs';
import * as projects from '../projects.mjs';
import * as taskState from '../task-state.mjs';
import * as metricsCache from './metrics-cache.mjs';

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

export function normalize(stamp) {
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
    const offMin = Number(clean.slice(1, 3)) * 60 + Number(clean.slice(3, 5));
    if (offMin >= 24 * 60) throw new Error('时间范围格式不正确');
    ms -= (clean[0] === '-' ? -offMin : offMin) * 60_000;
  }
  return new Date(ms).toISOString().replace(/Z$/, '+00:00');
}

export class Scope {
  constructor(projectsList = [], start = null, end = null, cycle = 'current', stateFilters = {}) {
    this.projects = [...projectsList];
    this.start = start;
    this.end = end;
    this.cycle = cycle;
    this.state_filters = { ...stateFilters };
    this._snapshot = null;
  }

  static parse(projectsStr = null, start = null, end = null, { cycle = 'current', ...filters } = {}) {
    const ids = String(projectsStr || '').split(',').filter(Boolean);
    if (cycle !== 'current' && cycle !== 'all') {
      throw new Error('周期范围必须为 current 或 all');
    }
    const cleanFilters = {};
    for (const [key, val] of Object.entries(filters)) {
      if (val) cleanFilters[key] = val;
    }
    return new Scope(ids, normalize(start), normalize(end), cycle, cleanFilters);
  }

  where(timeColumn, projectColumn) {
    const clauses = [];
    const args = [];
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

  asOf() {
    return this.end || (this._snapshot ? this._snapshot.as_of : database.now());
  }

  as_of() {
    return this.asOf();
  }
}

export function snapshot(scope, callback) {
  if (scope._snapshot !== null) return callback(scope._snapshot);
  return paths.workspaceSnapshot(() => database.withConnection((connection) => taskState.projection(() => {
    connection.exec('BEGIN');
    const current = {
      connection,
      as_of: database.now(),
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
      if (connection.isTransaction) {
        try {
          connection.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure on read transaction.
        }
      }
    }
  })));
}

function withConn(scope, fn) {
  if (scope._snapshot) return fn(scope._snapshot.connection);
  return database.withConnection(fn);
}

function queryRows(scope, sql, args = []) {
  return withConn(scope, (connection) => connection.prepare(sql).all(...args).map((r) => ({ ...r })));
}

function queryOne(scope, sql, args = []) {
  return withConn(scope, (connection) => {
    const r = connection.prepare(sql).get(...args);
    return r ? { ...r } : null;
  });
}

function batched(items, size) {
  const groups = [];
  for (let i = 0; i < items.length; i += size) {
    groups.push(items.slice(i, i + size));
  }
  return groups;
}

function cached(name, operation) {
  return (scope, ...args) => metricsCache.reading((cache) => snapshot(scope, (snap) => {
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

export function _cycle(scope, alias) {
  const row = queryOne(scope, "SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN ('workflow_runtime','workflow_items')");
  if (scope.cycle === 'all' || (row?.n ?? 0) !== 2) return '1 = 1';
  return `(NOT EXISTS (SELECT 1 FROM workflow_items wi JOIN workflow_runtime wf ON wf.id=wi.workflow_id WHERE wi.run_id=${alias}.id) `
    + `OR EXISTS (SELECT 1 FROM workflow_items wi JOIN workflow_runtime wf ON wf.id=wi.workflow_id WHERE wi.run_id=${alias}.id AND wi.cycle_id=wf.cycle_id))`;
}

function matches(state, filters) {
  for (const [key, value] of Object.entries(filters)) {
    const actual = (key === 'business' || key === 'performance' || key === 'quality')
      ? state.checks?.[key]
      : state[key];
    if (actual !== value) return false;
  }
  return true;
}

function stateIds(scope, entity) {
  return selected(scope, entity).map((row) => row.id);
}

function whereClause(scope, timeColumn, projectColumn, entity) {
  let [where, args] = scope.where(timeColumn, projectColumn);
  where += ` AND ${_cycle(scope, 'u')}`;
  if (Object.keys(scope.state_filters).length) {
    const alias = entity === 'result' ? 'r' : 'u';
    where += ` AND ${alias}.id IN (SELECT value FROM json_each(?))`;
    args = [...args, JSON.stringify(stateIds(scope, entity))];
  }
  return [where, args];
}

export function caseCounts(scope) {
  if (Object.keys(scope.state_filters).length) {
    const items = cases(scope).items;
    return {
      total: items.length,
      ui: items.filter((r) => r.kind === 'ui').length,
      api: items.filter((r) => r.kind === 'api').length,
      replayable: items.filter((r) => Boolean(r.replayable)).length,
      added: items.filter((r) => !scope.start || r.created_at >= scope.start).length,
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
  if (!scope.start) row.added = row.total;
  return row;
}

function latestSql(scope) {
  const projFilter = scope.projects.length
    ? ` AND x.project_id IN (${scope.projects.map(() => '?').join(',')})`
    : '';
  return [
    'r.id IN (SELECT MAX(x.id) FROM results x JOIN runs xu ON xu.id=x.run_id WHERE x.prerequisite=0 '
    + `AND xu.trigger!='login' AND xu.family!='load'${projFilter} AND ${_cycle(scope, 'xu')} GROUP BY x.project_id, x.case_id)`,
    [...scope.projects],
  ];
}

function resultVerdict(scope, row, parent = null) {
  const cache = scope._snapshot.verdicts;
  if (!cache.has(row.id)) {
    if (row.status === 'NotRun' && (row.started_at === null || row.started_at === undefined)) {
      const v = taskState.resultVerdict(row, null);
      cache.set(row.id, v);
      return v;
    }
    let ownerRow = parent;
    if (ownerRow === null) {
      const parents = scope._snapshot.parents;
      const identity = row.run_id;
      if (!parents.has(identity)) {
        parents.set(identity, queryOne(scope, 'SELECT * FROM runs WHERE id=?', [identity]));
      }
      ownerRow = parents.get(identity);
    }
    const values = ['id', 'run_id', 'project_id', 'case_id', 'status', 'case_content_hash', 'input_hash', 'started_at', 'duration_ms']
      .map((k) => row[k] ?? null);
    const detail = row.detail;
    const signature = typeof detail === 'string' ? detail : JSON.stringify(detail ?? {});
    const owner = ['id', 'project_id', 'input_manifest', 'input_hash', 'case_ids', 'family']
      .map((k) => ownerRow?.[k] ?? null);
    cache.set(row.id, metricsCache.verdict([values, signature, owner], () => taskState.resultVerdict(row, ownerRow)));
  }
  return cache.get(row.id);
}

function prefetchParents(scope, rowsList) {
  const parents = scope._snapshot.parents;
  const missing = [...new Set(rowsList.map((r) => r.run_id).filter((id) => id && !parents.has(id)))];
  if (!missing.length) return;
  const connection = scope._snapshot.connection;
  for (const group of batched(missing, 200)) {
    const marks = group.map(() => '?').join(',');
    const found = new Map(
      connection.prepare(`SELECT * FROM runs WHERE id IN (${marks})`).all(...group).map((r) => [r.id, { ...r }]),
    );
    for (const id of group) parents.set(id, found.get(id) ?? null);
  }
}

function prefetchChildren(scope, rowsList, connection) {
  const cache = scope._snapshot.children;
  const missing = rowsList.filter((r) => !cache.has(r.id));
  if (!missing.length) return;
  const byRun = new Map(missing.map((r) => [r.id, r]));
  const grouped = new Map(missing.map((r) => [r.id, []]));
  for (const group of batched([...byRun.keys()], 200)) {
    const marks = group.map(() => '?').join(',');
    for (const child of connection.prepare(`SELECT * FROM results WHERE run_id IN (${marks}) AND prerequisite=0 ORDER BY id`).all(...group)) {
      grouped.get(child.run_id)?.push({ ...child });
    }
  }
  for (const [id, parent] of byRun.entries()) {
    cache.set(id, grouped.get(id).map((child) => resultVerdict(scope, child, parent)));
  }
}

function childrenOf(scope, row, connection) {
  const cache = scope._snapshot.children;
  if (!cache.has(row.id)) {
    const rowsList = connection.prepare('SELECT * FROM results WHERE run_id=? AND prerequisite=0 ORDER BY id').all(row.id);
    cache.set(row.id, rowsList.map((child) => resultVerdict(scope, { ...child }, row)));
  }
  return cache.get(row.id);
}

function verdictOf(scope, entity, row) {
  const connection = scope._snapshot.connection;
  if (entity === 'result') return resultVerdict(scope, row);
  return taskState.runVerdict(row, childrenOf(scope, row, connection));
}

export function historyStatus(state) {
  return { pass: 'Pass', fail: 'Fail', not_run: 'NotRun' }[state.outcome];
}

function historyItem(scope, entity, row) {
  const connection = scope._snapshot.connection;
  if (entity === 'run') {
    return runValues(row, { resultStates: childrenOf(scope, row, connection), connection });
  }
  const v = resultVerdict(scope, row);
  const parent = scope._snapshot.parents.get(row.run_id) ?? null;
  const state = taskState.result(row, null, { connection, verdict: v, runRow: parent });
  const copy = {};
  for (const [k, val] of Object.entries(row)) {
    if (k !== 'detail') copy[k] = val;
  }
  copy.state = state;
  return copy;
}

function prefilter(scope, entity, status, where, args) {
  if (entity !== 'run') return [where, args];
  let outWhere = where;
  const outArgs = [...args];
  if (status === 'active') {
    outWhere += " AND u.status IN ('Queued','Running')";
  } else if (status === 'Running') {
    outWhere += " AND u.status = 'Running'";
  }
  const phases = {
    queued: ['Queued'],
    running: ['Running'],
    blocked: ['Blocked'],
    cancelled: ['Cancelled'],
    settled: ['Pass', 'Fail'],
  };
  const phase = phases[scope.state_filters.phase];
  if (phase) {
    outWhere += ` AND u.status IN (${phase.map(() => '?').join(',')})`;
    outArgs.push(...phase);
  }
  return [outWhere, outArgs];
}

function candidates(scope, entity, status, trigger, currentOnly, runTime, excludeLoad) {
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

function selected(scope, entity, { status = null, trigger = null, currentOnly = false, runTime = false, excludeLoad = false } = {}) {
  if (scope._snapshot === null) {
    return snapshot(scope, () => selected(scope, entity, { status, trigger, currentOnly, runTime, excludeLoad }));
  }
  const cache = scope._snapshot.selected;
  const key = JSON.stringify([entity, status, trigger, currentOnly, runTime, excludeLoad]);
  if (cache.has(key)) return cache.get(key);
  const [alias, source, args, order] = candidates(scope, entity, status, trigger, currentOnly, runTime, excludeLoad);
  const timeline = entity === 'result' ? ',u.created_at planned_at' : '';
  const rawRows = scope._snapshot.connection
    .prepare(`SELECT ${alias}.*${timeline},COALESCE(p.name,${alias}.project_id) project_name ${source} ORDER BY ${order}`)
    .all(...args)
    .map((r) => ({ ...r }));
  if (entity === 'run') prefetchChildren(scope, rawRows, scope._snapshot.connection);
  else prefetchParents(scope, rawRows);

  const items = [];
  const needsDelivery = Object.hasOwn(scope.state_filters, 'report') || Object.hasOwn(scope.state_filters, 'delivery');
  for (const row of rawRows) {
    const state = needsDelivery ? historyItem(scope, entity, row).state : verdictOf(scope, entity, row);
    let matched;
    if (status === 'active') {
      matched = state.lifecycle === 'pending' || state.lifecycle === 'active';
    } else if (status === 'Running' && entity === 'run') {
      matched = state.phase === 'running';
    } else {
      const expected = { NotPassed: 'fail', NotRun: 'not_run' }[status] ?? String(status || '').toLowerCase();
      matched = !status || state.outcome === expected;
    }
    if (matched && matches(state, scope.state_filters)) {
      items.push({ ...row, state });
    }
  }
  cache.set(key, items);
  return items;
}

function stateCounts(items) {
  return taskState.counts(items.map((item) => item.state));
}

export function runValues(row, { results = null, resultStates = null, result_states = null, connection = null } = {}) {
  const states = resultStates ?? result_states;
  const values = taskState.runValues(row, { results, resultStates: states, connection });
  const recorded = values.recorded_counts || {};
  let blocked;
  let blockedUnstarted;
  if (states !== null && states !== undefined) {
    blocked = states.filter((item) => item.phase === 'blocked').length;
    blockedUnstarted = states.filter((item) => item.phase === 'blocked' && item.outcome === 'not_run').length;
  } else if (results !== null && results !== undefined) {
    const targetRows = results.filter((item) => !item.prerequisite);
    blocked = targetRows.filter((item) => item.status === 'Blocked').length;
    blockedUnstarted = targetRows.filter((item) => {
      if (item.status !== 'Blocked') return false;
      const detail = typeof item.detail === 'string' ? JSON.parse(item.detail) : (item.detail || {});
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

export function resultCounts(scope) {
  const rowsList = selected(scope, 'result');
  return {
    executions: rowsList.length,
    ...stateCounts(rowsList),
    still_failing: selected(scope, 'result', { currentOnly: true }).filter((r) => r.state.outcome === 'fail').length,
    reliability: reliability(scope),
  };
}

function attemptOutcomes(row) {
  const v = row.state.outcome;
  if (row.state.evidence !== 'valid') return [v, v];
  const detail = typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail;
  const attempts = detail && typeof detail === 'object' ? detail.attempts : null;
  if (!Array.isArray(attempts) || !attempts.length) return [v, v];
  return [taskState.pinnedOutcome(attempts[0]), taskState.pinnedOutcome(attempts[attempts.length - 1])];
}

export function reliability(scope) {
  return snapshot(scope, () => {
    const runsList = selected(scope, 'run', { excludeLoad: true });
    const rowsList = selected(scope, 'result', { runTime: true });
    const unknown = runsList.filter((run) => run.family === 'native' && run.total === 0).length;
    const planned = runsList.reduce((acc, run) => acc + Math.max(run.total, run.done), 0);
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

export function runCounts(scope) {
  return snapshot(scope, (snap) => {
    const rowsList = selected(scope, 'run', { excludeLoad: true });
    let latest = rowsList.slice(0, 1);
    if (latest.length && latest[0].batch_id) {
      const bid = latest[0].batch_id;
      latest = rowsList.filter((row) => row.batch_id === bid);
    }
    let passed = 0;
    let failed = 0;
    let total = 0;
    for (const row of latest) {
      const targets = childrenOf(scope, row, snap.connection);
      const counts = taskState.counts(targets);
      passed += counts.passed;
      failed += counts.failed;
      total += Math.max(row.total, row.done, targets.length);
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

function formatBucket(isoText, tzMinutes, hourly) {
  const ms = Date.parse(isoText) + Number(tzMinutes) * 60_000;
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  const day = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return hourly ? `${day} ${pad(d.getUTCHours())}:00` : day;
}

export function trend(scope, tzMinutes = 480) {
  const hourly = Boolean(scope.start && Date.parse(scope.asOf()) - Date.parse(scope.start) <= 36 * 3600 * 1000);
  const groups = new Map();
  for (const row of selected(scope, 'result')) {
    const timestamp = row.started_at || row.planned_at;
    const key = formatBucket(timestamp, tzMinutes, hourly);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const points = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([bucket, items]) => ({ bucket, ...stateCounts(items) }));
  return { unit: hourly ? 'hour' : 'day', points };
}

export function taskStatus(scope) {
  return snapshot(scope, () => {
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
    const fired = queryOne(scope, `SELECT COUNT(*) n FROM runs u WHERE trigger = 'schedule' AND ${runWhere}`, runArgs)?.n ?? 0;
    const enabled = tasks.filter((t) => Boolean(t.enabled)).length;
    const topTasks = tasks.slice(0, 5);
    const runIds = [...new Set(topTasks.map((t) => t.last_run_id).filter(Boolean))];
    const topRuns = new Map();
    if (runIds.length) {
      const marks = runIds.map(() => '?').join(',');
      const fetched = queryRows(scope, `SELECT * FROM runs WHERE id IN (${marks})`, runIds);
      prefetchChildren(scope, fetched, scope._snapshot.connection);
      for (const r of fetched) topRuns.set(r.id, r);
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

export const summary = cached('summary', (scope, tzMinutes = 480) => snapshot(scope, () => ({
  scope: { projects: scope.projects, start: scope.start, end: scope.end, cycle: scope.cycle, filters: scope.state_filters },
  cases: caseCounts(scope),
  runs: runCounts(scope),
  results: resultCounts(scope),
  trend: trend(scope, tzMinutes),
  tasks: taskStatus(scope),
})));

export const dashboard = cached('dashboard', (scope, tzMinutes = 480, { currentOnly = false, limit = 6 } = {}) => snapshot(scope, () => {
  const totals = summary(scope, tzMinutes);
  const recent = runs(scope, { limit, excludeLoad: true });
  const failRows = selected(scope, 'result', { currentOnly }).filter((r) => r.state.outcome === 'fail');
  const items = failRows.slice(0, limit).map((row) => historyItem(scope, 'result', row));
  return { summary: totals, recent, failures: { total: failRows.length, items } };
}));

function historyPage(scope, entity, status, limit, offset, { trigger = null, currentOnly = false, excludeLoad = false } = {}) {
  return snapshot(scope, (snap) => {
    const key = JSON.stringify([entity, status, trigger, currentOnly, false, excludeLoad]);
    const sqlStatus = !status || (entity === 'run' && (status === 'active' || status === 'Running'));
    let rowsList;
    let total;
    let counts;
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
      else prefetchParents(scope, allCandidates);
      counts = taskState.counts([]).state_counts;
      for (const row of allCandidates) {
        counts[verdictOf(scope, entity, row).outcome] += 1;
      }
    }
    const items = rowsList.map((row) => historyItem(scope, entity, row));
    for (const item of items) item.history_status = historyStatus(item.state);
    return { items, total, state_counts: counts };
  });
}

export const runs = cached('runs', (scope, { trigger = null, status = null, limit = 50, offset = 0, excludeLoad = false } = {}) => (
  historyPage(scope, 'run', status, Number(limit), Number(offset), { trigger, excludeLoad })
));

export const results = cached('results', (scope, { status = null, currentOnly = false, limit = 50, offset = 0 } = {}) => (
  historyPage(scope, 'result', status, Number(limit), Number(offset), { currentOnly })
));

function latestCases(connection, group, cycleWhere) {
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

export const cases = cached('cases', (scope, kind = null, addedOnly = false) => snapshot(scope, (snap) => {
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
    let loaded = null;
    let definitions = {};
    const captureByProjEngine = new Map();
    const runById = new Map();
    for (const group of batched(items, 64)) {
      const latestMap = latestCases(connection, group, cycleWhere);
      const missingRunIds = [...new Set(
        [...latestMap.values()].map((r) => r.run_id).filter((id) => id && !runById.has(id)),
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
        const pid = item.project_id;
        const cid = item.case_id;
        const latest = latestMap.get(`${pid}\0${cid}`) ?? null;
        let state = null;
        if (latest) {
          if (loaded !== pid) {
            try {
              definitions = Object.fromEntries(projects.cases(pid, { activeOnly: false }).map((c) => [c.id, c]));
            } catch {
              definitions = {};
            }
            loaded = pid;
          }
          const runRow = runById.get(latest.run_id) ?? null;
          const caseDef = definitions[cid] ?? null;
          let currentCapture = null;
          if (caseDef && runRow) {
            const capKey = `${pid}\0${runRow.engine || 'playwright'}`;
            if (!captureByProjEngine.has(capKey)) {
              try {
                const activeIds = Object.values(definitions)
                  .filter((c) => c && c.lifecycle !== 'archived')
                  .map((c) => c.id);
                captureByProjEngine.set(
                  capKey,
                  activeIds.length ? executionInputs.capture(pid, activeIds, runRow.engine, { persist: false }) : null,
                );
              } catch {
                captureByProjEngine.set(capKey, null);
              }
            }
            currentCapture = captureByProjEngine.get(capKey);
          }
          state = taskState.currentResult(pid, caseDef, latest, { connection, currentCapture, runRow });
        }
        const current = Boolean(state?.current);
        item.state = state;
        item.last_state = state;
        item.last_status = latest ? latest.status : null;
        item.last_run_at = latest ? latest.started_at : null;
        item.current = current;
        item.current_status = current ? historyStatus(state) : null;
      }
    }
    if (Object.keys(scope.state_filters).length) {
      items = items.filter((item) => matches(item.state || { outcome: 'not_run' }, scope.state_filters));
    }
    return { total: items.length, items };
  }));

export const case_counts = caseCounts;
export const run_values = runValues;
export const result_counts = resultCounts;
export const run_counts = runCounts;
export const task_status = taskStatus;
export const history_status = historyStatus;
