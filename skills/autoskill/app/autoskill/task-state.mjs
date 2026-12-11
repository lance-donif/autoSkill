// One read-only projection of execution, checks, evidence and delivery state.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as caseCatalog from './case-catalog.mjs';
import { resolve as resolveDataRef, resolvePlanPath } from './data-refs.mjs';
import { FINISHED, one, withConnection } from './database.mjs';
import * as executionInputs from './execution-inputs.mjs';
import * as fileChanges from './file-changes.mjs';
import { isDirectory, isFile, isInside, isRecord } from './files.mjs';
import * as hostBindings from './host-bindings.mjs';
import * as paging from './paging.mjs';
import { localPath, projectsDir, workspace, workspaceSnapshot } from './paths.mjs';
import * as projectCatalog from './project-catalog.mjs';
import * as reportLocations from './report-locations.mjs';
import * as taskReports from './task-reports.mjs';

export const CASE_STATUS = Object.freeze({ pass: 'Pass', fail: 'Fail', not_run: 'NotRun' });

const WATCHED_ROOTS = 8;
const WATCHED_FILES = 4096;
const CHECK_LIMIT = 100_000;
const REPORT_CHECK_LIMIT = 1024;

const watched = new Map();
const checks = new Map();
const loadedChecks = new Set();
const pendingChecks = new Map();
const outcomes = new Map();
const pendingOutcomes = new Map();
const reportChecks = new Map();

const projectionScope = new AsyncLocalStorage();

function setBounded(map, limit, key, value) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) map.delete(map.keys().next().value);
  map.set(key, value);
}

function queuePending(map, rootKey, key, value) {
  let bucket = map.get(rootKey);
  if (!bucket) {
    bucket = new Map();
    map.set(rootKey, bucket);
  }
  bucket.set(key, value);
}

function currentRoot() {
  return projectionScope.getStore()?.root ?? workspace();
}

function currentLocal() {
  return join(currentRoot(), '.local');
}

function checksFile(root) {
  return join(root, '.local', 'evidence-checks.sqlite');
}

function loadChecks(root) {
  const key = String(root);
  if (loadedChecks.has(key)) return;
  loadedChecks.add(key);
  const file = checksFile(root);
  if (!isFile(file)) return;
  let rows = [];
  let outcomeRows = [];
  try {
    const conn = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
    try {
      rows = conn.prepare('SELECT key, signature FROM checks ORDER BY rowid DESC LIMIT ?').all(CHECK_LIMIT);
      outcomeRows = conn.prepare('SELECT key, outcome FROM outcomes ORDER BY rowid DESC LIMIT ?').all(CHECK_LIMIT);
    } finally {
      conn.close();
    }
  } catch {
    return;
  }
  for (const row of outcomeRows) {
    if (!outcomes.has(row.key)) outcomes.set(row.key, row.outcome);
  }
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.signature);
      if (Array.isArray(parsed) && !checks.has(row.key)) checks.set(row.key, [parsed, true]);
    } catch { /* ignore malformed cached signature row */ }
  }
}

function flushChecks() {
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
        for (const [k, sig] of (checkBatch.get(root) ?? new Map()).entries()) {
          insCheck.run(k, JSON.stringify(sig));
        }
        const insOutcome = conn.prepare('INSERT OR REPLACE INTO outcomes(key, outcome) VALUES(?, ?)');
        for (const [k, out] of (outcomeBatch.get(root) ?? new Map()).entries()) {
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

export function projection(callback) {
  if (projectionScope.getStore()) return callback();
  const stamps = new Map();
  const ctx = {
    root: workspace(),
    paths: new Map(),
    json: new Map(),
    reports: new Map(),
    sourceChecks: new Map(),
    currentProjects: new Set(),
    tables: new WeakMap(),
    stamps,
  };
  try {
    return workspaceSnapshot(() => executionInputs.stampScope(stamps, () => projectionScope.run(ctx, callback)));
  } finally {
    flushChecks();
  }
}

function withProjectedConnection(connection, callback) {
  return projection(() => (
    connection ? callback(connection) : withConnection(callback, { root: currentRoot() })
  ));
}

function resolveRef(value) {
  const cur = projectionScope.getStore();
  if (!cur) return resolveDataRef(value, currentRoot());
  const key = String(value);
  if (!cur.paths.has(key)) cur.paths.set(key, resolveDataRef(value, cur.root));
  return cur.paths.get(key);
}

export function _watch(file) {
  const rootKey = String(currentRoot());
  const files = watched.has(rootKey) ? watched.get(rootKey) : new Set();
  setBounded(watched, WATCHED_ROOTS, rootKey, files);
  if (files !== null && files !== undefined) {
    files.add(String(file));
    while (files.size > WATCHED_FILES) {
      const oldest = files.values().next().value;
      if (oldest === undefined) break;
      files.delete(oldest);
    }
  }
  return file;
}

function projectedStamp(file) {
  return executionInputs.cachedFileStamp(file);
}

export function observeStamp(stamps, file) {
  const name = String(file);
  if (stamps instanceof Map) {
    if (!stamps.has(name)) stamps.set(name, projectedStamp(file));
    return stamps.get(name);
  }
  if (!Object.hasOwn(stamps, name)) stamps[name] = projectedStamp(file);
  return stamps[name];
}

function stampEqual(left, right) {
  return Array.isArray(left)
    && Array.isArray(right)
    && left.length === right.length
    && left.every((val, idx) => val === right[idx]);
}

export function stampsUnchanged(stamps, { fresh = false } = {}) {
  const reader = fresh ? fileChanges.fileStamp : projectedStamp;
  return stamps.every((stamp) => stampEqual(reader(stamp[0]), stamp));
}

export function watchJson(file) {
  _watch(file);
  const cur = projectionScope.getStore();
  const key = JSON.stringify(projectedStamp(file));
  if (cur?.json.has(key)) return cur.json.get(key);
  const parsed = JSON.parse(readFileSync(String(file), 'utf8'));
  const resultObj = isRecord(parsed) ? parsed : {};
  if (cur) cur.json.set(key, resultObj);
  return resultObj;
}

function parseJsonObject(value) {
  if (isRecord(value)) return value;
  try {
    const decoded = JSON.parse(value || '{}');
    return isRecord(decoded) ? decoded : {};
  } catch {
    return {};
  }
}

function queryRows(connection, sql, args = []) {
  if (!connection) {
    return withConnection((current) => queryRows(current, sql, args), { root: currentRoot() });
  }
  return connection.prepare(sql).all(...args).map((row) => ({ ...row }));
}

function hasTable(connection, name) {
  if (!connection) return false;
  const cur = projectionScope.getStore();
  if (!cur) {
    return Boolean(connection.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  }
  let tableSet = cur.tables.get(connection);
  if (!tableSet) {
    tableSet = new Set(connection.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    cur.tables.set(connection, tableSet);
  }
  return tableSet.has(name);
}

function buildScope(row, connection = null) {
  const scope = {};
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
    if (found.length) {
      for (const [k, v] of Object.entries(found[0])) {
        if (k !== 'attempt_id') scope[k] = v;
      }
      scope.workflow_attempt_id = found[0].attempt_id;
      scope.historical = scope.cycle_id !== scope.current_cycle_id;
    }
  }
  return scope;
}

function buildState(lifecycle, phase, outcome, { scope, reason = '', ...values }) {
  const state = {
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
  state.revision = paging.revision(state);
  return state;
}

function walkTree(dir, onFile) {
  if (!isDirectory(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    onFile(full);
    if (entry.isDirectory()) walkTree(full, onFile);
  }
}

export function watchCurrent(projectId) {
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
      if (entry.isFile() && entry.name.endsWith('.json') && !projectCatalog.FILES.includes(entry.name) && entry.name !== caseCatalog.RESERVED) {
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
        if (!caseCatalog.EXPORTS.includes(rel)) _watch(full);
      }
    }
  }
  for (const sub of ['analysis', 'sources', 'inputs']) {
    const directory = join(folder, sub);
    _watch(directory);
    walkTree(directory, _watch);
  }
}

export function currentResult(projectId, caseObj, row, { connection = null, currentCapture = null, runRow = null } = {}) {
  return projection(() => {
    const historical = result(row, null, { connection });
    watchCurrent(projectId);
    const current = Boolean(caseObj) && executionInputs.resultScopeCurrent(projectId, caseObj, row, {
      current: currentCapture,
      run: runRow,
      root: currentRoot(),
    });
    const value = { ...historical, current, historical_outcome: historical.outcome };
    if (!current) {
      value.outcome = 'not_run';
      value.reason = '当前用例、依赖或执行配置已变化；历史执行事实保留';
    }
    const withoutRev = Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'revision'));
    value.revision = paging.revision(withoutRev);
    return value;
  });
}

function mapAxis(value, defaultValue = 'unverified') {
  if (typeof value !== 'string') return defaultValue;
  return { Pass: 'pass', Fail: 'fail', Unverified: 'unverified', pass: 'pass', fail: 'fail' }[value] ?? defaultValue;
}

function objectRows(value) {
  return Array.isArray(value) ? value.filter((row) => isRecord(row)) : [];
}

function aggregateAxis(values, defaultValue = 'unverified') {
  if (values.includes('fail')) return 'fail';
  const applicable = values.filter((v) => v !== 'not_applicable');
  if (!applicable.length) return defaultValue;
  return applicable.every((v) => v === 'pass') ? 'pass' : 'unverified';
}

function saveReportCheck(key, signature, validated) {
  if (signature.length <= 32) setBounded(reportChecks, REPORT_CHECK_LIMIT, key, [signature, { ...validated }]);
}

function workflowRunsIntact(validated, root) {
  return (validated.run_ids || []).every((runId) => {
    const row = one('SELECT delete_requested FROM runs WHERE id = ?', [runId], root);
    return Boolean(row && !row.delete_requested);
  });
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function report(reportId, options = {}) {
  const runRowInput = options.runRow ?? options.run_row ?? null;
  const processAlive = options.processAlive ?? isProcessAlive;
  return projection(() => {
    const root = currentRoot();
    let runRow = runRowInput;
    try {
      const locationIndex = join(currentLocal(), 'task-report-locations', `${reportId}.json`);
      const receiptFile = join(reportLocations.folder(reportId), 'receipt.json');
      _watch(locationIndex);
      _watch(receiptFile);
      if (reportId.startsWith('run_')) {
        runRow = runRow !== null && runRow !== undefined
          ? runRow
          : one('SELECT status,delete_requested FROM runs WHERE id=?', [reportId.slice(4)], root);
        if (!runRow || runRow.delete_requested) {
          return { report_id: reportId, status: 'skipped', retryable: false, reason: '运行已删除或正在删除' };
        }
        if (!FINISHED.includes(runRow.status)) {
          return { report_id: reportId, status: 'pending', retryable: false, reason: '运行尚未结束' };
        }
      }
      const cacheId = `${String(root)}\0${reportId}`;
      const cached = reportChecks.get(cacheId);
      if (cached && stampsUnchanged(cached[0])) {
        const validated = cached[1];
        if (validated.kind !== 'workflow' || workflowRunsIntact(validated, root)) {
          for (const stamp of cached[0]) _watch(stamp[0]);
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
      const files = [join(root, 'data-root.json'), locationIndex, receiptFile];
      for (const key of ['excel', 'markdown', 'bugs']) {
        if (saved[key]) files.push(_watch(resolveRef(saved[key])));
      }
      if (saved.kind === 'design') {
        for (const key of ['delivery_excel', 'initial_excel']) {
          if (saved[key]) files.push(_watch(resolvePlanPath(saved[key], root)));
        }
      }
      const signature = files.map((file) => projectedStamp(file));
      const cur = projectionScope.getStore();
      const cacheKey = `${reportId}\0${JSON.stringify(signature)}`;
      if (!cur.reports.has(cacheKey)) {
        const validated = taskReports._validate(saved, { processAlive });
        cur.reports.set(cacheKey, validated);
        if (
          validated.status === 'ready'
          && signature.every((s) => s.length === 2 || fileChanges.reusable(s))
          && stampsUnchanged(signature, { fresh: true })
        ) {
          saveReportCheck(cacheId, signature, validated);
        }
      }
      return { ...cur.reports.get(cacheKey) };
    } catch {
      return { report_id: reportId, status: 'failed', retryable: true, error: '报告文件或收据无法核验' };
    }
  });
}

function saveCheck(key, signature, valid) {
  if (signature.length > 128) return;
  setBounded(checks, CHECK_LIMIT, key, [signature, valid]);
  if (valid) queuePending(pendingChecks, String(currentRoot()), key, signature);
}

function replayEvidence(runRow, row, detail) {
  const resultObj = { ...row, detail };
  const scope = ['id', 'project_id', 'input_manifest', 'input_hash', 'case_ids'].map((f) => runRow[f]);
  const keyRow = Object.fromEntries(['id', 'run_id', 'case_id', 'status', 'case_content_hash', 'input_hash'].map((f) => [f, row[f]]));
  keyRow.detail = detail;
  const root = currentRoot();
  const key = paging.revision([String(root), scope, keyRow]);
  loadChecks(root);
  const cached = checks.get(key);
  if (cached && stampsUnchanged(cached[0])) return cached[1];

  const mapping = join(root, 'data-root.json');
  const stamps = new Map([[mapping, projectedStamp(mapping)]]);
  const cur = projectionScope.getStore();
  const valid = executionInputs.resultEvidence(runRow, resultObj, null, {
    observe: (file) => observeStamp(stamps, file),
    sourceChecks: cur ? cur.sourceChecks : null,
    root,
  });
  for (const file of stamps.keys()) _watch(file);
  const signature = [...stamps.values()];
  if (!stampsUnchanged(signature, { fresh: true })) return false;
  if (valid && signature.every((s) => s.length === 2 || fileChanges.reusable(s))) {
    saveCheck(key, signature, valid);
  }
  return valid;
}

function checkEvidence(runRow, row, detail) {
  try {
    return replayEvidence(runRow, row, detail);
  } catch {
    return false;
  }
}

export function caseOutcome(row, detail, options = {}) {
  const evidenceValid = typeof options === 'boolean'
    ? options
    : Boolean(options.evidenceValid ?? options.evidence_valid ?? false);
  const status = String(row?.status || '').toLowerCase();
  const d = detail || {};
  const assertions = [...objectRows(d.assertions), ...objectRows(d.performance_assertions)];
  for (const turn of objectRows(d.turns)) assertions.push(...objectRows(turn.performance_assertions));
  const attempts = objectRows(d.attempts);
  if (
    assertions.some((item) => item.passed === false)
    || attempts.some((item) => item.business_status === 'Fail' || item.performance_status === 'Fail')
    || ['business_status', 'performance_status', 'quality_status'].some((k) => d[k] === 'Fail')
  ) {
    return 'fail';
  }
  if (['notrun', 'not_run', 'queued', 'pending'].includes(status)) return 'not_run';
  if (['blocked', 'cancelled', 'canceled', 'skipped'].includes(status)) {
    let started = d.target_started;
    if (started === null || started === undefined) {
      const steps = objectRows(d.steps);
      const setup = objectRows(d.setup_cases);
      started = Boolean(
        steps.length > setup.length
        || d.request
        || d.response
        || d.turns
        || d.assertions
        || (!setup.length && (d.duration_ms || row?.duration_ms)),
      );
    }
    return started ? 'fail' : 'not_run';
  }
  // A login case that reused a still-valid saved session passed its probe; it is not a failure.
  if (status === 'pass' && evidenceValid && d.reused === true) return 'pass';
  if (status !== 'pass' || !evidenceValid || (d.business_status !== 'Pass' && d.execution_only_pass !== true)) {
    return 'fail';
  }
  return 'pass';
}

export function pinnedOutcome(reference) {
  const root = currentRoot();
  loadChecks(root);
  const key = paging.revision([String(root), reference?.path, reference?.sha256]);
  let outcome = outcomes.get(key);
  if (outcome === undefined) {
    outcome = attemptOutcome(reference, { evidenceValid: true });
    setBounded(outcomes, CHECK_LIMIT, key, outcome);
    queuePending(pendingOutcomes, String(root), key, outcome);
  }
  return outcome;
}

export function attemptRecord(reference, { result: res = null } = {}) {
  try {
    const path = resolveRef(reference.path);
    if (res !== null && res !== undefined) {
      const attemptsRoot = resolve(join(currentLocal(), 'runs', res.run_id, 'attempts'));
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
    return isRecord(receipt.outcome) ? receipt.outcome : null;
  } catch {
    return null;
  }
}

export function attemptOutcome(reference, options = {}) {
  const evidenceValid = typeof options === 'boolean'
    ? options
    : Boolean(options.evidenceValid ?? options.evidence_valid ?? true);
  const record = attemptRecord(reference);
  return record !== null ? caseOutcome(record, record, { evidenceValid }) : 'fail';
}

export function resultVerdict(row, runRow, detail = null) {
  const details = parseJsonObject(detail === null ? row?.detail : detail);
  const attempts = objectRows(details.attempts);
  let business = mapAxis(details.business_status);
  if (attempts.some((attempt) => mapAxis(attempt.business_status) === 'fail')) business = 'fail';
  const performanceRows = [
    ...objectRows(details.performance_assertions),
    ...objectRows(details.assertions).filter((item) => item.scope === 'performance' || item.source === 'performance_target'),
  ];
  for (const turn of objectRows(details.turns)) performanceRows.push(...objectRows(turn.performance_assertions));
  if (details.verdict_scope === 'performance') performanceRows.push(...objectRows(details.assertions));
  let performance = details.performance_status !== 'Unverified'
    ? mapAxis(details.performance_status, 'not_applicable')
    : 'not_applicable';
  if (!performanceRows.length && details.performance_status === 'Unverified' && runRow?.family === 'replay') {
    try {
      const manifest = watchJson(resolveRef(runRow.input_manifest));
      const frozen = manifest.cases?.[row?.case_id] ?? {};
      if ('max_ms' in (frozen.assertions ?? {})) performance = 'unverified';
    } catch {
      performance = 'unverified';
    }
  }
  if (performanceRows.length) {
    if (performanceRows.some((item) => item.passed === false)) performance = 'fail';
    else if (performanceRows.every((item) => item.passed === true)) performance = 'pass';
    else performance = 'unverified';
  }
  let quality = mapAxis(details.quality_status, 'not_applicable');
  if (details.turns || details.verdict_scope === 'quality_and_performance') quality = business;
  const status = String(row?.status ?? 'Unverified').toLowerCase();
  const blocked = status === 'blocked' || Boolean(details.execution_blocker);
  const lifecycle = status === 'cancelled' ? 'cancelled' : 'completed';
  const phase = blocked ? 'blocked' : status === 'cancelled' ? 'cancelled' : 'settled';
  const evidence = runRow?.input_manifest && checkEvidence(runRow, row, details) ? 'valid' : 'invalid';
  const checksMap = { business, performance, quality };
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

export function result(row, detail = null, options = {}) {
  const { connection = null, verdict = null, runRow = null, run_row = null } = options;
  return withProjectedConnection(connection, (conn) => {
    const rowCopy = { ...row };
    const details = parseJsonObject(detail === null ? rowCopy.detail : detail);
    const rRow = (runRow ?? run_row) ?? (queryRows(conn, 'SELECT * FROM runs WHERE id = ?', [rowCopy.run_id])[0] ?? null);
    const facts = verdict !== null ? verdict : resultVerdict(rowCopy, rRow, details);
    const attempts = details.attempts;
    if (Array.isArray(attempts) && attempts.length && isRecord(attempts[attempts.length - 1])) {
      rowCopy.attempt_id = attempts[attempts.length - 1].id;
    }
    const receipt = rowCopy.run_id ? report(`run_${rowCopy.run_id}`, { runRow: rRow }) : {};
    return buildState(facts.lifecycle, facts.phase, facts.outcome, {
      checks: facts.checks,
      evidence: facts.evidence,
      last_attempt_outcome: facts.last_attempt_outcome,
      scope: buildScope(rowCopy, conn),
      reason: rowCopy.reason || '',
      report: receipt.status ?? 'not_generated',
    });
  });
}

export function runVerdict(row, states) {
  const stored = String(row?.status ?? 'Unknown').toLowerCase();
  const phases = {
    queued: ['pending', 'queued'],
    running: ['active', 'running'],
    cancelled: ['cancelled', 'cancelled'],
    blocked: ['completed', 'blocked'],
  };
  const [lifecycle, phase] = phases[stored] ?? (['pass', 'fail'].includes(stored) ? ['completed', 'settled'] : ['unknown', 'unknown']);
  let checksMap = {
    business: aggregateAxis(states.map((v) => v.checks.business), 'unverified'),
    performance: aggregateAxis(states.map((v) => v.checks.performance), 'not_applicable'),
    quality: aggregateAxis(states.map((v) => v.checks.quality), 'not_applicable'),
  };
  const unfinished = states.length < Math.max(row?.total || 0, row?.done || 0) || !states.length;
  if (unfinished) {
    checksMap = Object.fromEntries(Object.entries(checksMap).map(([k, v]) => [k, v === 'pass' ? 'unverified' : v]));
  }
  const evidence = states.some((v) => v.evidence === 'invalid')
    ? 'invalid'
    : (states.length && !unfinished ? 'valid' : 'unverified');
  const outcomeSet = new Set(states.map((v) => v.outcome));
  let outcome;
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

function targetVerdicts(row, results, connection) {
  const rows = results ?? queryRows(connection, 'SELECT * FROM results WHERE run_id=? AND prerequisite=0 ORDER BY id', [row.id]);
  return rows.filter((v) => !v.prerequisite).map((v) => resultVerdict(v, row));
}

export function run(row, options = {}) {
  const { results = null, resultStates = null, result_states = null, connection = null } = options;
  return withProjectedConnection(connection, (conn) => {
    const rowCopy = { ...row };
    const identity = rowCopy.id;
    const states = (resultStates ?? result_states) ?? targetVerdicts(rowCopy, results, conn);
    let delivery = 'not_applicable';
    if (rowCopy.task_id && hasTable(conn, 'host_outbox')) {
      const delivered = queryRows(
        conn,
        'SELECT o.state FROM host_outbox o JOIN schedule_occurrences s ON s.id=o.occurrence_id WHERE s.run_id=? ORDER BY o.updated_at DESC LIMIT 1',
        [identity],
      );
      if (delivered.length) delivery = delivered[0].state;
    }
    const receipt = report(`run_${identity}`, { runRow: rowCopy });
    const verdict = runVerdict(rowCopy, states);
    return buildState(verdict.lifecycle, verdict.phase, verdict.outcome, {
      checks: verdict.checks,
      evidence: verdict.evidence,
      scope: buildScope({ ...rowCopy, run_id: identity }, conn),
      report: receipt.status,
      delivery,
      reason: rowCopy.reason || '',
    });
  });
}

export function counts(states) {
  const tally = { pass: 0, fail: 0, blocked: 0, unverified: 0, cancelled: 0, pending: 0, not_run: 0 };
  for (const state of states) tally[state.outcome] = (tally[state.outcome] ?? 0) + 1;
  const judged = tally.pass + tally.fail;
  return {
    passed: tally.pass,
    failed: tally.fail,
    blocked: tally.blocked,
    unverified: tally.unverified,
    cancelled: tally.cancelled,
    pending: tally.pending,
    not_run: tally.not_run,
    judged,
    pass_rate: judged ? Math.round((tally.pass / judged) * 10000) / 10000 : null,
    state_counts: { pass: tally.pass, fail: tally.fail, not_run: tally.not_run },
  };
}

export function runValues(row, options = {}) {
  const { results = null, resultStates = null, result_states = null, connection = null } = options;
  return withProjectedConnection(connection, (conn) => {
    const rowCopy = { ...row };
    const states = (resultStates ?? result_states) ?? targetVerdicts(rowCopy, results, conn);
    const state = run(rowCopy, { resultStates: states, connection: conn });
    const totals = counts(states);
    const missing = Math.max(0, Math.max(rowCopy.total || 0, rowCopy.done || 0) - states.length);
    totals.not_run += missing;
    totals.state_counts.not_run += missing;
    const recordedCounts = rowCopy.recorded_counts
      ? { ...rowCopy.recorded_counts }
      : { passed: rowCopy.passed ?? 0, failed: rowCopy.failed ?? 0, blocked: rowCopy.blocked ?? 0 };
    return { ...rowCopy, ...totals, state, recorded_counts: recordedCounts };
  });
}

function projectWorkflowInternal(summary, connection) {
  let phase = summary.cycle_state || summary.current_phase || 'awaiting_host';
  let lifecycle = summary.lifecycle ?? 'unknown';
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
  const checksMap = {
    business: aggregateAxis(states.map((v) => v.checks.business), 'unverified'),
    performance: aggregateAxis(states.map((v) => v.checks.performance), 'not_applicable'),
    quality: aggregateAxis(states.map((v) => v.checks.quality), 'not_applicable'),
  };
  const evidence = states.some((v) => v.evidence === 'invalid')
    ? 'invalid'
    : (states.length && states.every((v) => v.evidence === 'valid') ? 'valid' : 'unverified');
  const failed = states.some((v) => v.outcome === 'fail') || ['violated', 'mixed'].includes(summary.conclusion);
  let outcome;
  if (failed) {
    outcome = 'fail';
  } else if (!states.length || states.every((v) => v.outcome === 'not_run')) {
    outcome = 'not_run';
  } else if (lifecycle === 'completed' && states.every((v) => v.outcome === 'pass') && evidence === 'valid') {
    outcome = 'pass';
  } else {
    outcome = ['completed', 'cancelled'].includes(lifecycle) ? 'fail' : 'not_run';
  }
  const receipt = report(taskReports.workflowReportId(identity, summary.cycle_id, { connection }));
  let delivery = 'not_applicable';
  if (hasTable(connection, 'host_outbox')) {
    const deliveries = queryRows(
      connection,
      "SELECT state,payload FROM host_outbox WHERE json_extract(payload,'$.workflow_id') = ? ORDER BY updated_at DESC",
      [identity],
    );
    const matching = deliveries.filter((v) => parseJsonObject(v.payload).cycle_id === summary.cycle_id);
    if (matching.length) delivery = matching[0].state;
  }
  return buildState(lifecycle, phase, outcome, {
    scope: buildScope({ ...summary, workflow_id: identity }, connection),
    checks: checksMap,
    evidence,
    report: receipt.status,
    delivery,
    reason: summary.reason || '',
  });
}

export function workflow(summary, { connection = null } = {}) {
  return projection(() => (
    connection
      ? projectWorkflowInternal(summary, connection)
      : hostBindings.withSnapshot((current) => projectWorkflowInternal(summary, current), currentRoot())
  ));
}

export function artifactStamps(root = workspace()) {
  const w = watched.get(String(root));
  if (w === null) return Math.floor(Number(process.hrtime.bigint()) / 500_000_000);
  const files = w ? [...w] : [];
  return files.map((file) => fileChanges.fileStamp(file)).sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'en'));
}

export function databaseRevision(root = workspace()) {
  return hostBindings.withSnapshot(
    (connection) => (hasTable(connection, 'state_revision') ? queryRows(connection, 'SELECT revision FROM state_revision WHERE id = 1') : []),
    root,
  );
}

export function revisionFor(version, metadata) {
  return createHash('sha256').update(JSON.stringify([version, metadata])).digest('hex');
}

export function revisionSnapshot(root = workspace()) {
  const version = databaseRevision(root);
  return [revisionFor(version, artifactStamps(root)), version.length ? Number(version[0].revision) : 0];
}

export function revision(root = workspace()) {
  return revisionSnapshot(root)[0];
}

export function clearCaches(root = workspace()) {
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
