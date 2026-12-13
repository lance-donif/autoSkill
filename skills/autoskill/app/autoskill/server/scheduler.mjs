// Scheduled runs. Rules: every N minutes, daily, weekly on chosen days, or once.
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import * as browserConfig from '../browser-config.mjs';
import * as dataRefs from '../data-refs.mjs';
import * as database from '../database.mjs';
import { maintenancePath, namedLockPath, withNamedLock } from '../locking.mjs';
import { tryLock } from '../native-locks.mjs';
import * as paths from '../paths.mjs';
import * as platformAccounts from '../platform-accounts.mjs';
import * as projects from '../projects.mjs';
import * as runner from '../runner.mjs';
import * as runtimeLog from '../runtime-log.mjs';
import * as scheduleRules from '../schedule-rules.mjs';
import * as taskContext from '../task-context.mjs';
import * as taskState from '../task-state.mjs';
import * as workspaceSettings from '../workspace-settings.mjs';

export {
  ackDelivery, ack_delivery,
  claimDelivery, claim_delivery,
  pendingDeliveries, pending_deliveries,
  releaseDelivery, release_delivery,
  resolveDelivery, resolve_delivery,
} from './deliveries.mjs';

const DAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

export function nextDue(rule, now = new Date(), previous = null) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const prevMs = previous === null || previous === undefined
    ? null
    : (previous instanceof Date ? previous.getTime() : Number(previous));
  const dueMs = scheduleRules.nextDue(rule, nowMs, prevMs);
  return new Date(dueMs);
}

export function describe(rule) {
  const kind = rule?.kind;
  if (kind === 'interval') {
    const minutes = rule.minutes;
    return minutes % 60 === 0 ? `每 ${minutes / 60} 小时` : `每 ${minutes} 分钟`;
  }
  if (kind === 'daily') return `每天 ${rule.time}`;
  if (kind === 'weekly') {
    const days = [...rule.days].sort((a, b) => a - b);
    const label = days.join(',') === '0,1,2,3,4' ? '工作日' : days.map((d) => DAY_NAMES[d]).join('、');
    return `每周${label === '工作日' ? '' : ' '}${label} ${rule.time}`;
  }
  return '仅一次';
}

function stamp(value) {
  return scheduleRules.stamp(value instanceof Date ? value.getTime() : value);
}

function planPathFor(spec) {
  if (spec.plan_path) {
    return runner.planReference(runner.planFolder(spec.plan_path));
  }
  const sess = Object.hasOwn(spec, 'session_id') ? (spec.session_id || null) : (taskContext.sessionId() || null);
  return taskContext.withSession(sess, () => runner.planReference(paths.caseSkill()));
}

function headedFor(spec) {
  if (spec.headed !== null && spec.headed !== undefined) {
    return Boolean(spec.headed);
  }
  const value = workspaceSettings.settings().dashboard?.headed;
  return typeof value === 'boolean' ? value : browserConfig.headed();
}

function resolveTaskContext(projectId, spec, { previous = null } = {}) {
  const cfg = projects.config(projectId);
  let envId;
  if (!Object.hasOwn(spec, 'environment_id') || spec.environment_id === null || spec.environment_id === undefined) {
    if (previous !== null) {
      envId = String(previous.environment_id || '');
    } else {
      const defaultEnv = projects.environment_of(cfg, null, false);
      envId = String(defaultEnv?.id || '');
    }
  } else {
    if (typeof spec.environment_id !== 'string') throw new Error('environment_id 必须是文本');
    envId = spec.environment_id.trim();
  }
  const env = envId ? projects.environment_of(cfg, envId, false) : null;
  const envChanged = previous !== null && envId !== String(previous.environment_id || '');
  let accId;
  if (!Object.hasOwn(spec, 'account_id') || spec.account_id === null || spec.account_id === undefined) {
    if (previous !== null && !envChanged) {
      accId = String(previous.account_id || '');
    } else if (env?.login_required) {
      accId = String(env.default_account_id || env.account_ids?.[0] || '');
    } else {
      accId = '';
    }
  } else {
    if (typeof spec.account_id !== 'string') throw new Error('account_id 必须是文本');
    accId = spec.account_id.trim();
  }
  if (accId && platformAccounts.getAccount(accId, { includePassword: false }) === null) {
    throw new Error(`账号 ${accId} 不存在`);
  }
  return [envId, accId];
}

function clean(spec, { previous = null } = {}) {
  const title = String(spec.title ?? '').trim();
  if (!title) throw new Error('任务名称不能为空');
  const kind = spec.kind ?? 'replay';
  if (kind !== 'replay') throw new Error('任务类型需要是 replay');
  const engine = runner.replayEngine(spec.engine || 'playwright');
  projects.path(spec.project_id);
  const caseIds = [...(spec.case_ids || [])];
  const known = new Set(projects.cases(spec.project_id).map((c) => c.id));
  const missing = caseIds.filter((c) => !known.has(c));
  if (missing.length) throw new Error(`这些用例不存在或已归档：${missing.join('、')}`);
  const rule = spec.rule;
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new Error('缺少执行规则');
  const parameters = spec.parameters ?? {};
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) throw new Error('任务参数需要是对象');
  const overlap = spec.overlap ?? 'skip';
  if (overlap !== 'skip' && overlap !== 'queue') throw new Error('重叠执行策略需要是 skip 或 queue');
  const headed = spec.headed;
  if (headed !== undefined && headed !== null && typeof headed !== 'boolean') {
    throw new Error('显示浏览器窗口必须是布尔值');
  }
  const [environmentId, accountId] = resolveTaskContext(spec.project_id, spec, { previous });
  return {
    title,
    engine,
    project_id: spec.project_id,
    case_ids: caseIds,
    rule,
    kind,
    asset_id: spec.asset_id ?? '',
    parameters,
    workflow_id: '',
    host: spec.host || 'generic',
    host_session_id: spec.host_session_id || '',
    overlap,
    session_id: (Object.hasOwn(spec, 'session_id') ? spec.session_id : taskContext.sessionId()) || '',
    plan_path: planPathFor(spec),
    headed: headed === undefined || headed === null ? null : Number(headed),
    environment_id: environmentId,
    account_id: accountId,
  };
}

function taskContextLabels(projectId, environmentId, accountId) {
  let envName = '';
  if (environmentId) {
    try {
      const env = projects.environment_of(projects.config(projectId), environmentId, false);
      envName = String(env?.name || '');
    } catch {
      envName = '';
    }
  }
  let accLabel = '';
  if (accountId) {
    const acc = platformAccounts.getAccount(accountId, { includePassword: false });
    if (acc) accLabel = String(acc.label || acc.username || accountId);
  }
  return [envName, accLabel];
}

export function view(row, { connection = null, includeState = true, runs = null, results = null } = {}) {
  const rule = JSON.parse(row.rule);
  const pub = runner.publicRunSync(row);
  let lastState = null;
  if (includeState && pub.last_run_id) {
    let run = null;
    if (runs !== null) {
      run = runs.get(pub.last_run_id) ?? null;
    } else if (connection === null) {
      run = database.one('SELECT * FROM runs WHERE id=?', [pub.last_run_id]);
    } else {
      const saved = connection.prepare('SELECT * FROM runs WHERE id=?').get(pub.last_run_id);
      run = saved ? { ...saved } : null;
    }
    if (run) {
      lastState = taskState.run(run, {
        connection,
        results: results !== null ? (results.get(run.id) ?? []) : null,
      });
    }
  }
  const envId = String(pub.environment_id || '');
  const accId = String(pub.account_id || '');
  const [envName, accLabel] = taskContextLabels(pub.project_id, envId, accId);
  return {
    ...pub,
    rule,
    case_ids: JSON.parse(pub.case_ids),
    enabled: Boolean(pub.enabled),
    headed: pub.headed !== null && pub.headed !== undefined ? Boolean(pub.headed) : null,
    effective_headed: headedFor(pub),
    parameters: JSON.parse(pub.parameters || '{}'),
    rule_text: describe(rule),
    last_run_state: lastState,
    environment_id: envId,
    environment_name: envName,
    account_id: accId,
    account_label: accLabel,
  };
}

function packed(value) {
  return value !== null && typeof value === 'object' ? JSON.stringify(value) : value;
}

function insertRow(conn, table, values) {
  const keys = Object.keys(values);
  conn.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(',')})`)
    .run(...keys.map((k) => packed(values[k])));
}

function sortedJson(value) {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${sortedJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function payloadHash(payload) {
  const filtered = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k !== 'idempotency_key') filtered[k] = v;
  }
  return createHash('sha256').update(sortedJson(filtered), 'utf8').digest('hex');
}

function receiptFor(conn, scope, key, digest) {
  if (!key) return null;
  const row = conn.prepare('SELECT * FROM schedule_requests WHERE scope = ? AND request_key = ?').get(scope, key);
  if (row && row.payload_hash !== digest) {
    throw new Error('相同幂等键已用于不同的任务请求');
  }
  return row ? runner.publicRunSync(JSON.parse(row.response)) : null;
}

function remember(conn, scope, key, digest, response) {
  if (!key) return;
  const copy = { ...response };
  if (copy.plan_path) copy.plan_path = runner.planReference(copy.plan_path);
  if (copy.input_manifest) copy.input_manifest = dataRefs.store(copy.input_manifest);
  insertRow(conn, 'schedule_requests', {
    scope,
    request_key: key,
    payload_hash: digest,
    response: copy,
    created_at: database.now(),
  });
}

export function create(spec) {
  database.init();
  const key = String(spec.idempotency_key || '');
  const digest = payloadHash(spec);
  const existing = database.withConnection((conn) => receiptFor(conn, 'create', key, digest));
  if (existing) return existing;
  const task = clean(spec);
  const nowStamp = database.now();
  task.id = database.newId('task');
  task.enabled = spec.enabled === false ? 0 : 1;
  task.revision = 1;
  task.created_at = nowStamp;
  task.updated_at = nowStamp;
  const due = stamp(nextDue(task.rule, new Date()));
  task.next_due = task.enabled ? due : null;
  return database.withConnection((conn) => database.transaction(conn, () => {
    const dup = receiptFor(conn, 'create', key, digest);
    if (dup) return dup;
    insertRow(conn, 'tasks', task);
    const saved = conn.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
    const result = view({ ...saved }, { connection: conn });
    remember(conn, 'create', key, digest, result);
    return result;
  }));
}

export function get(taskId) {
  const row = database.one(
    'SELECT t.*, COALESCE(p.name, t.project_id) project_name, u.status last_status, u.finished_at last_finished '
    + 'FROM tasks t LEFT JOIN projects p ON p.id = t.project_id LEFT JOIN runs u ON u.id = t.last_run_id '
    + 'WHERE t.id = ?',
    [taskId],
  );
  if (!row) throw new Error('定时任务不存在');
  return view(row);
}

export function listAll(projectIds = null) {
  return page(projectIds, { allItems: true }).items;
}

function pageViews(connection, rowsList) {
  const out = [];
  for (let i = 0; i < rowsList.length; i += 64) {
    const group = rowsList.slice(i, i + 64);
    const ids = [...new Set(group.map((r) => r.last_run_id).filter(Boolean))].sort();
    let runsMap = new Map();
    const resultsMap = new Map();
    if (ids.length) {
      const marks = ids.map(() => '?').join(',');
      runsMap = new Map(connection.prepare(`SELECT * FROM runs WHERE id IN (${marks})`).all(...ids).map((r) => [r.id, { ...r }]));
      for (const res of connection.prepare(`SELECT * FROM results WHERE run_id IN (${marks}) AND prerequisite=0 ORDER BY id`).all(...ids)) {
        if (!resultsMap.has(res.run_id)) resultsMap.set(res.run_id, []);
        resultsMap.get(res.run_id).push({ ...res });
      }
    }
    taskState.projection(() => {
      for (const row of group) {
        out.push(view({ ...row }, { connection, runs: runsMap, results: resultsMap }));
      }
    });
  }
  return out;
}

export function page(projectIds = null, { offset = 0, limit = 50, allItems = false, all_items = false } = {}) {
  const readAll = Boolean(allItems || all_items);
  if (offset < 0 || limit < 1) throw new Error('分页起点不能为负数，每页数量需要大于零');
  let where = '1 = 1';
  let args = [];
  if (projectIds?.length) {
    where = `t.project_id IN (${projectIds.map(() => '?').join(',')})`;
    args = [...projectIds];
  }
  const query = `FROM tasks t LEFT JOIN projects p ON p.id = t.project_id LEFT JOIN runs u ON u.id = t.last_run_id WHERE ${where}`;
  return database.withConnection((conn) => {
    conn.exec('BEGIN');
    try {
      const total = conn.prepare(`SELECT COUNT(*) AS n FROM tasks t WHERE ${where}`).get(...args).n;
      const pagingSql = readAll ? ' LIMIT -1 OFFSET ?' : ' LIMIT ? OFFSET ?';
      const bindings = readAll ? [...args, offset] : [...args, limit, offset];
      const rowsList = conn.prepare(
        'SELECT t.*, COALESCE(p.name, t.project_id) project_name, u.status last_status, u.finished_at last_finished '
        + query + ' ORDER BY t.enabled DESC, t.next_due IS NULL, t.next_due, t.created_at DESC' + pagingSql,
      ).all(...bindings);
      const items = pageViews(conn, rowsList);
      conn.exec('COMMIT');
      const more = offset + items.length < total;
      return { items, total, has_more: more, next_offset: more ? offset + items.length : null };
    } catch (error) {
      if (conn.isTransaction) conn.exec('ROLLBACK');
      throw error;
    }
  });
}

function updateDefinition(taskId, spec, values, expected) {
  const key = String(spec.idempotency_key || '');
  const digest = payloadHash(spec);
  const scope = `update:${taskId}`;
  return database.withConnection((conn) => database.transaction(conn, () => {
    const dup = receiptFor(conn, scope, key, digest);
    if (dup) return dup;
    const keys = Object.keys(values);
    const res = conn.prepare(
      `UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(', ')}, revision = revision + 1 WHERE id = ? AND revision = ?`,
    ).run(...keys.map((k) => packed(values[k])), taskId, expected);
    if (!res.changes) {
      throw new Error('定时任务已被其他会话修改，请读取最新版本后重试');
    }
    const saved = conn.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    const result = view({ ...saved }, { connection: conn });
    remember(conn, scope, key, digest, result);
    return result;
  }));
}

export function update(taskId, spec) {
  return withNamedLock('schedule-occurrence', taskId, () => {
    const current = get(taskId);
    const expected = spec.expected_revision ?? current.revision;
    const allowedPauseKeys = new Set(['enabled', 'expected_revision', 'idempotency_key']);
    if (spec.enabled === false && Object.keys(spec).every((k) => allowedPauseKeys.has(k))) {
      return updateDefinition(taskId, spec, { enabled: 0, next_due: null, updated_at: database.now() }, expected);
    }
    const candidate = { ...current, ...spec };
    if (!Object.hasOwn(spec, 'environment_id')) Reflect.deleteProperty(candidate, 'environment_id');
    if (!Object.hasOwn(spec, 'account_id')) Reflect.deleteProperty(candidate, 'account_id');
    const merged = clean(candidate, { previous: current });
    const values = { ...merged, updated_at: database.now() };
    const enabled = Boolean(Object.hasOwn(spec, 'enabled') ? spec.enabled : current.enabled);
    values.enabled = Number(enabled);
    const ruleChanged = sortedJson(merged.rule) !== sortedJson(current.rule);
    const now = new Date();
    const validatedDue = ruleChanged ? nextDue(merged.rule, now) : null;
    if (ruleChanged || enabled !== current.enabled) {
      values.next_due = enabled ? stamp(validatedDue ?? nextDue(merged.rule, now)) : null;
    }
    return updateDefinition(taskId, spec, values, expected);
  });
}

export function setEnabled(taskId, enabled, { expectedRevision = null, expected_revision = null } = {}) {
  const spec = { enabled: Boolean(enabled) };
  const rev = expectedRevision ?? expected_revision;
  if (rev !== null && rev !== undefined) spec.expected_revision = rev;
  return update(taskId, spec);
}

export function deleteTask(taskId) {
  return withNamedLock('schedule-occurrence', taskId, () => {
    get(taskId);
    database.execute('DELETE FROM tasks WHERE id = ?', [taskId]);
  });
}

async function prepareOccurrence(task, trigger) {
  try {
    if (task.kind !== 'replay') throw new Error('该任务类型已移除');
    return await runner.prepare(task.project_id, task.case_ids?.length ? task.case_ids : null, task.engine, {
      trigger,
      taskId: task.id,
      sessionId: task.session_id,
      planPath: task.plan_path || null,
      headed: headedFor(task),
      environmentId: task.environment_id || null,
      accountId: task.account_id || null,
      strictVariables: true,
      useActiveContext: false,
    });
  } catch (error) {
    runtimeLog.warn('scheduler', 'schedule.blocked', { task_id: task.id, project_id: task.project_id, err: error.message });
    const nowStamp = database.now();
    const envId = String(task.environment_id || '');
    const accId = String(task.account_id || '');
    const [envName, accLabel] = taskContextLabels(task.project_id, envId, accId);
    return {
      id: database.newId('run'),
      project_id: task.project_id,
      engine: task.engine,
      trigger,
      task_id: task.id,
      status: 'Blocked',
      reason: error.message,
      case_ids: task.case_ids,
      total: task.kind === 'replay' ? task.case_ids.length : 0,
      environment_id: envId,
      environment_name: envName,
      account_id: accId,
      account_label: accLabel,
      created_at: nowStamp,
      finished_at: nowStamp,
    };
  }
}

function checkRevision(conn, task) {
  if (!conn.prepare('SELECT 1 FROM tasks WHERE id = ? AND revision = ?').get(task.id, task.revision)) {
    throw new Error('定时任务已被其他会话修改，请读取最新版本后重试');
  }
}

async function withAsyncScheduleLock(taskId, callback) {
  const root = paths.workspace();
  const maintFile = maintenancePath(root);
  const lockFile = namedLockPath('schedule-occurrence', taskId, root);
  mkdirSync(dirname(maintFile), { recursive: true });
  mkdirSync(dirname(lockFile), { recursive: true });
  let maintRelease = tryLock(maintFile, false);
  while (!maintRelease) {
    await delay(50);
    maintRelease = tryLock(maintFile, false);
  }
  let occRelease = null;
  try {
    occRelease = tryLock(lockFile, true);
    while (!occRelease) {
      await delay(50);
      occRelease = tryLock(lockFile, true);
    }
    const conn = new DatabaseSync(database.databasePath(root), { timeout: 30_000, enableForeignKeyConstraints: true });
    try {
      return await callback(conn);
    } finally {
      conn.close();
    }
  } finally {
    try {
      occRelease?.();
    } finally {
      maintRelease();
    }
  }
}

export function fire(task, { trigger = 'schedule', idempotencyKey = null, idempotency_key = null } = {}) {
  if (task.kind === 'maintenance') throw new Error('工作流定时任务已停用');
  const key = idempotencyKey ?? idempotency_key ?? '';
  const scope = `fire:${task.id}`;
  const digest = payloadHash({ trigger });
  return withAsyncScheduleLock(task.id, async (conn) => {
    const dup1 = receiptFor(conn, scope, key, digest);
    if (dup1) return dup1;
    checkRevision(conn, task);
    const prepared = await prepareOccurrence(task, trigger);
    conn.exec('BEGIN IMMEDIATE');
    try {
      const dup2 = receiptFor(conn, scope, key, digest);
      if (dup2) {
        conn.exec('COMMIT');
        return dup2;
      }
      checkRevision(conn, task);
      const occurrenceId = database.newId('occurrence');
      const result = await runner.enqueue(prepared, { connection: conn, taskStateMod: taskState });
      insertRow(conn, 'schedule_occurrences', {
        id: occurrenceId,
        task_id: task.id,
        revision: task.revision,
        due_at: `manual:${occurrenceId}`,
        status: result.status,
        run_id: result.id,
        created_at: database.now(),
      });
      conn.prepare('UPDATE tasks SET last_run_id = ? WHERE id = ?').run(result.id, task.id);
      remember(conn, scope, key, digest, result);
      conn.exec('COMMIT');
      return result;
    } catch (error) {
      if (conn.isTransaction) conn.exec('ROLLBACK');
      throw error;
    }
  });
}

export function runNow(taskId, { idempotencyKey = null, idempotency_key = null } = {}) {
  return fire(get(taskId), { trigger: 'manual', idempotencyKey: idempotencyKey ?? idempotency_key });
}

function isBusy(conn, task) {
  if (task.overlap !== 'skip') return false;
  return Boolean(conn.prepare("SELECT 1 FROM runs WHERE task_id = ? AND status IN ('Queued', 'Running')").get(task.id));
}

function claimOccurrence(task, now) {
  const due = new Date(task.next_due);
  const once = task.rule?.kind === 'at';
  const following = once ? null : stamp(nextDue(task.rule, now, due));
  return withAsyncScheduleLock(task.id, async (conn) => {
    let prepared = null;
    conn.exec('BEGIN IMMEDIATE');
    try {
      if (!isBusy(conn, task)) {
        if (!conn.prepare('SELECT 1 FROM tasks WHERE id = ? AND next_due = ? AND revision = ? AND enabled = 1').get(task.id, task.next_due, task.revision)) {
          conn.exec('COMMIT');
          return null;
        }
        conn.exec('COMMIT');
        prepared = await prepareOccurrence(task, 'schedule');
        conn.exec('BEGIN IMMEDIATE');
      }
      const claimed = conn.prepare('UPDATE tasks SET next_due = ?, enabled = ? WHERE id = ? AND next_due = ? AND revision = ? AND enabled = 1')
        .run(following, Number(!once), task.id, task.next_due, task.revision).changes;
      if (!claimed) {
        conn.exec('COMMIT');
        return null;
      }
      const occurrence = {
        id: database.newId('occurrence'),
        task_id: task.id,
        revision: task.revision,
        due_at: task.next_due,
        created_at: database.now(),
      };
      if (isBusy(conn, task)) {
        insertRow(conn, 'schedule_occurrences', { ...occurrence, status: 'skipped', reason: '前次执行仍未结束，按重叠策略跳过' });
        conn.exec('COMMIT');
        runtimeLog.info('scheduler', 'schedule.skipped', { task_id: task.id, project_id: task.project_id });
        return null;
      }
      const result = await runner.enqueue(prepared, { connection: conn, taskStateMod: taskState });
      insertRow(conn, 'schedule_occurrences', { ...occurrence, status: result.status, run_id: result.id });
      conn.prepare('UPDATE tasks SET last_run_id = ? WHERE id = ?').run(result.id, task.id);
      conn.exec('COMMIT');
      runtimeLog.info('scheduler', 'schedule.fired', {
        task_id: task.id,
        project_id: task.project_id,
        run_id: result.id,
        status: result.status,
      });
      return result;
    } catch (error) {
      if (conn.isTransaction) conn.exec('ROLLBACK');
      throw error;
    }
  });
}

export async function tick(now = null) {
  const current = now ?? new Date();
  const started = [];
  const rows = database.rows("SELECT * FROM tasks WHERE enabled = 1 AND kind != 'maintenance' AND next_due <= ?", [stamp(current)]);
  for (const row of rows) {
    const task = view(row, { includeState: false });
    const result = await claimOccurrence(task, current);
    if (result && result.status === 'Queued') started.push(result);
  }
  return started;
}

export { deleteTask as delete };
export const next_due = nextDue;
export const list_all = listAll;
export const set_enabled = setEnabled;
export const run_now = runNow;
