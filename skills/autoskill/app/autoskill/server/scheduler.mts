// Scheduled runs. Rules: every N minutes, daily, weekly on chosen days, or once.
import { textOrEmpty } from '../core/text.mts';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import * as browserConfig from '../browser-config.mts';
import * as dataRefs from '../data-refs.mts';
import * as database from '../database.mts';
import { withTransaction } from '../database.mts';
import { lockTimeoutMs, maintenancePath, namedLockPath, withNamedLock } from '../locking.mts';
import { tryLock } from '../native-locks.mts';
import * as paths from '../paths.mts';
import * as platformAccounts from '../platform-accounts.mts';
import * as projects from '../projects.mts';
import * as runner from '../runner.mts';
import * as runtimeLog from '../runtime-log.mts';
import * as scheduleRules from '../schedule-rules.mts';
import * as taskContext from '../task-context.mts';
import * as taskState from '../task-state.mts';
import * as workspaceSettings from '../workspace-settings.mts';
import { pageResult } from './http.mts';

export {
  ackDelivery,
  claimDelivery,
  pendingDeliveries,
  releaseDelivery,
  resolveDelivery,
} from './deliveries.mts';

const DAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

interface SqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { changes?: number };
}

interface SqliteConnection {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  close(): void;
  isTransaction?: boolean;
}

interface ScheduleRule {
  kind?: string;
  minutes?: number;
  time?: string;
  days?: number[];
  [key: string]: unknown;
}

interface TaskSpec extends Record<string, unknown> {
  id?: string;
  title?: string;
  kind?: string;
  engine?: string;
  project_id?: string;
  case_ids?: string[];
  rule?: ScheduleRule;
  asset_id?: string;
  parameters?: Record<string, unknown>;
  overlap?: string;
  host?: string;
  host_session_id?: string;
  session_id?: string | null;
  plan_path?: string | null;
  headed?: boolean | number | null;
  environment_id?: string | null;
  account_id?: string | null;
  enabled?: boolean | number;
  expected_revision?: number | null;
  idempotency_key?: string | null;
}

interface TaskRow extends Record<string, unknown> {
  id: string;
  rule: string;
  case_ids: string;
  parameters?: string;
  enabled?: number | boolean;
  headed?: number | boolean | null;
  last_run_id?: string | null;
  project_id: string;
  environment_id?: string;
  account_id?: string;
}

interface TaskView extends Record<string, unknown> {
  id: string;
  kind?: string;
  project_id: string;
  engine?: string;
  case_ids: string[];
  rule: ScheduleRule;
  enabled: boolean;
  revision: number;
  overlap?: string;
  next_due: string;
  session_id?: string;
  plan_path?: string | null;
  headed?: boolean | null;
  environment_id: string;
  account_id: string;
}

export function nextDue(rule: ScheduleRule | null | undefined, now: Date | number = new Date(), previous: Date | number | null = null): Date {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const prevMs = previous === null || previous === undefined
    ? null
    : (previous instanceof Date ? previous.getTime() : Number(previous));
  const dueMs = (scheduleRules.nextDue as unknown as (r: unknown, n: number, p: number | null) => number)(rule, nowMs, prevMs);
  return new Date(dueMs);
}

export function describe(rule: ScheduleRule | null | undefined): string {
  const kind = rule?.kind;
  if (kind === 'interval') {
    const minutes = Number(rule?.minutes ?? 0);
    return minutes % 60 === 0 ? `每 ${minutes / 60} 小时` : `每 ${minutes} 分钟`;
  }
  if (kind === 'daily') return `每天 ${rule?.time}`;
  if (kind === 'weekly') {
    const days = [...(rule?.days ?? [])].sort((a, b) => a - b);
    const label = days.join(',') === '0,1,2,3,4' ? '工作日' : days.map((d) => DAY_NAMES[d]).join('、');
    return `每周${label === '工作日' ? '' : ' '}${label} ${rule?.time}`;
  }
  return '仅一次';
}

function stamp(value: Date | number): string {
  return String(scheduleRules.stamp(value instanceof Date ? value.getTime() : value));
}

function planPathFor(spec: TaskSpec): string {
  if (spec.plan_path) {
    return String(runner.planReference(runner.planFolder(spec.plan_path)));
  }
  const sess = Object.hasOwn(spec, 'session_id') ? (spec.session_id || null) : (taskContext.sessionId() || null);
  return String(taskContext.withSession(sess, () => runner.planReference(paths.caseSkill())));
}

function headedFor(spec: { headed?: boolean | number | null }): boolean {
  if (spec.headed !== null && spec.headed !== undefined) {
    return Boolean(spec.headed);
  }
  const value = (workspaceSettings.settings() as { dashboard?: { headed?: unknown } } | null | undefined)?.dashboard?.headed;
  return typeof value === 'boolean' ? value : Boolean(browserConfig.headed());
}

function resolveTaskContext(
  projectId: string,
  spec: TaskSpec,
  { previous = null }: { previous?: { environment_id?: string; account_id?: string } | null } = {},
): [string, string] {
  const cfg = projects.config(projectId);
  let envId: string;
  if (!Object.hasOwn(spec, 'environment_id') || spec.environment_id === null || spec.environment_id === undefined) {
    if (previous !== null) {
      envId = String(previous.environment_id || '');
    } else {
      const defaultEnv = (projects.environment_of as unknown as (c: unknown, id: unknown, opts: unknown) => { id?: string } | null)(cfg, null, false);
      envId = String(defaultEnv?.id || '');
    }
  } else {
    if (typeof spec.environment_id !== 'string') throw new Error('environment_id 必须是文本');
    envId = spec.environment_id.trim();
  }
  const env = envId ? (projects.environment_of as unknown as (c: unknown, id: unknown, opts: unknown) => { login_required?: boolean; default_account_id?: string; account_ids?: string[] } | null)(cfg, envId, false) : null;
  const envChanged = previous !== null && envId !== String(previous.environment_id || '');
  let accId: string;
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

function clean(spec: TaskSpec, { previous = null }: { previous?: { environment_id?: string; account_id?: string } | null } = {}): Record<string, unknown> {
  const title = String(spec.title ?? '').trim();
  if (!title) throw new Error('任务名称不能为空');
  const kind = spec.kind ?? 'replay';
  if (kind !== 'replay') throw new Error('任务类型需要是 replay');
  const engine = runner.replayEngine(spec.engine || 'playwright');
  const projectId = String(spec.project_id ?? '');
  projects.path(projectId);
  const caseIds = [...(spec.case_ids || [])];
  const known = new Set((projects.cases(projectId) as Array<{ id: string }>).map((c) => c.id));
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
  const [environmentId, accountId] = resolveTaskContext(projectId, spec, { previous });
  return {
    title,
    engine,
    project_id: projectId,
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

function taskContextLabels(projectId: string, environmentId: string, accountId: string): [string, string] {
  let envName = '';
  if (environmentId) {
    try {
      const env = (projects.environment_of as unknown as (c: unknown, id: unknown, opts: unknown) => { name?: string } | null)(projects.config(projectId), environmentId, false);
      envName = String(env?.name || '');
    } catch {
      envName = '';
    }
  }
  let accLabel = '';
  if (accountId) {
    const acc = platformAccounts.getAccount(accountId, { includePassword: false }) as { label?: string; username?: string } | null;
    if (acc) accLabel = String(acc.label || acc.username || accountId);
  }
  return [envName, accLabel];
}

export function view(
  row: TaskRow,
  {
    connection = null,
    includeState = true,
    runs = null,
    results = null,
  }: {
    connection?: SqliteConnection | null;
    includeState?: boolean;
    runs?: Map<string, Record<string, unknown>> | null;
    results?: Map<string, unknown[]> | null;
  } = {},
): TaskView {
  const rule = JSON.parse(row.rule) as ScheduleRule;
  const pub = runner.publicRunSync(row as unknown as Parameters<typeof runner.publicRunSync>[0]) as Record<string, unknown>;
  let lastState: unknown = null;
  if (includeState && pub.last_run_id) {
    const lastRunId = String(pub.last_run_id);
    let run: Record<string, unknown> | null = null;
    if (runs !== null) {
      run = runs.get(lastRunId) ?? null;
    } else if (connection === null) {
      run = (database.one('SELECT * FROM runs WHERE id=?', [lastRunId] as never[]) as Record<string, unknown> | null | undefined) ?? null;
    } else {
      const saved = connection.prepare('SELECT * FROM runs WHERE id=?').get(lastRunId) as Record<string, unknown> | undefined;
      run = saved ? { ...saved } : null;
    }
    if (run) {
      const runId = textOrEmpty(run.id);
      lastState = taskState.run(run, {
        connection,
        results: (results !== null ? (results.get(runId) ?? []) : null) as NonNullable<Parameters<typeof taskState.run>[1]>['results'],
      });
    }
  }
  const envId = String(pub.environment_id || '');
  const accId = String(pub.account_id || '');
  const [envName, accLabel] = taskContextLabels(textOrEmpty(pub.project_id), envId, accId);
  return {
    ...pub,
    rule,
    case_ids: JSON.parse(String(pub.case_ids ?? '[]')) as string[],
    enabled: Boolean(pub.enabled),
    headed: pub.headed !== null && pub.headed !== undefined ? Boolean(pub.headed) : null,
    effective_headed: headedFor(pub as { headed?: boolean | number | null }),
    parameters: JSON.parse(String(pub.parameters || '{}')),
    rule_text: describe(rule),
    last_run_state: lastState,
    environment_id: envId,
    environment_name: envName,
    account_id: accId,
    account_label: accLabel,
  } as unknown as TaskView;
}

function packed(value: unknown): unknown {
  return value !== null && typeof value === 'object' ? JSON.stringify(value) : value;
}

function insertRow(conn: SqliteConnection, table: string, values: Record<string, unknown>): void {
  const keys = Object.keys(values);
  conn.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(',')})`)
    .run(...keys.map((k) => packed(values[k])));
}

function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${sortedJson(rec[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function payloadHash(payload: Record<string, unknown>): string {
  const filtered: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k !== 'idempotency_key') filtered[k] = v;
  }
  return createHash('sha256').update(sortedJson(filtered), 'utf8').digest('hex');
}

function receiptFor(conn: SqliteConnection, scope: string, key: string, digest: string): Record<string, unknown> | null {
  if (!key) return null;
  const row = conn.prepare('SELECT * FROM schedule_requests WHERE scope = ? AND request_key = ?').get(scope, key) as { payload_hash: string; response: string } | undefined;
  if (row && row.payload_hash !== digest) {
    throw new Error('相同幂等键已用于不同的任务请求');
  }
  return row ? (runner.publicRunSync(JSON.parse(row.response)) as Record<string, unknown>) : null;
}

function remember(conn: SqliteConnection, scope: string, key: string, digest: string, response: Record<string, unknown>): void {
  if (!key) return;
  const copy: Record<string, unknown> = { ...response };
  if (copy.plan_path) copy.plan_path = runner.planReference(String(copy.plan_path));
  if (copy.input_manifest) copy.input_manifest = dataRefs.store(copy.input_manifest);
  insertRow(conn, 'schedule_requests', {
    scope,
    request_key: key,
    payload_hash: digest,
    response: copy,
    created_at: database.now(),
  });
}

export function create(spec: TaskSpec): TaskView {
  database.init();
  const key = String(spec.idempotency_key || '');
  const digest = payloadHash(spec);
  const existing = database.withConnection((conn) => receiptFor(conn as unknown as SqliteConnection, 'create', key, digest)) as TaskView | null;
  if (existing) return existing;
  const task = clean(spec) as Record<string, unknown>;
  const nowStamp = database.now();
  task.id = database.newId('task');
  task.enabled = spec.enabled === false ? 0 : 1;
  task.revision = 1;
  task.created_at = nowStamp;
  task.updated_at = nowStamp;
  const due = stamp(nextDue(task.rule as ScheduleRule, new Date()));
  task.next_due = task.enabled ? due : null;
  return database.withConnection((conn) => database.transaction(conn, () => {
    const sConn = conn as unknown as SqliteConnection;
    const dup = receiptFor(sConn, 'create', key, digest);
    if (dup) return dup as TaskView;
    insertRow(sConn, 'tasks', task);
    const saved = sConn.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id) as Record<string, unknown>;
    const result = view({ ...saved } as unknown as TaskRow, { connection: sConn });
    remember(sConn, 'create', key, digest, result);
    return result;
  })) as TaskView;
}

export function get(taskId: string): TaskView {
  const row = database.one(
    'SELECT t.*, COALESCE(p.name, t.project_id) project_name, u.status last_status, u.finished_at last_finished '
    + 'FROM tasks t LEFT JOIN projects p ON p.id = t.project_id LEFT JOIN runs u ON u.id = t.last_run_id '
    + 'WHERE t.id = ?',
    [taskId] as never[],
  ) as Record<string, unknown> | null | undefined;
  if (!row) throw new Error('定时任务不存在');
  return view(row as unknown as TaskRow);
}

export function listAll(projectIds: string[] | null = null): TaskView[] {
  return page(projectIds, { allItems: true }).items;
}

function pageViews(connection: SqliteConnection, rowsList: TaskRow[]): TaskView[] {
  const out: TaskView[] = [];
  for (let i = 0; i < rowsList.length; i += 64) {
    const group = rowsList.slice(i, i + 64);
    const ids = [...new Set(group.map((r) => r.last_run_id).filter((id): id is string => Boolean(id)))].sort();
    let runsMap = new Map<string, Record<string, unknown>>();
    const resultsMap = new Map<string, Record<string, unknown>[]>();
    if (ids.length) {
      const marks = ids.map(() => '?').join(',');
      const runRows = connection.prepare(`SELECT * FROM runs WHERE id IN (${marks})`).all(...ids) as Record<string, unknown>[];
      runsMap = new Map(runRows.map((r) => [String(r.id), { ...r }]));
      const resultRows = connection.prepare(`SELECT * FROM results WHERE run_id IN (${marks}) AND prerequisite=0 ORDER BY id`).all(...ids) as Record<string, unknown>[];
      for (const res of resultRows) {
        const rid = String(res.run_id);
        if (!resultsMap.has(rid)) resultsMap.set(rid, []);
        resultsMap.get(rid)?.push({ ...res });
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

export function page(
  projectIds: string[] | null = null,
  { offset = 0, limit = 50, allItems = false, all_items = false }: {
    offset?: number;
    limit?: number;
    allItems?: boolean;
    all_items?: boolean;
  } = {},
): { items: TaskView[]; total: number; offset: number; next_offset: number | null; has_more: boolean } {
  const readAll = Boolean(allItems || all_items);
  if (offset < 0 || limit < 1) throw new Error('分页起点不能为负数，每页数量需要大于零');
  let where = '1 = 1';
  let args: string[] = [];
  if (projectIds?.length) {
    where = `t.project_id IN (${projectIds.map(() => '?').join(',')})`;
    args = [...projectIds];
  }
  const query = `FROM tasks t LEFT JOIN projects p ON p.id = t.project_id LEFT JOIN runs u ON u.id = t.last_run_id WHERE ${where}`;
  return database.withConnection((conn) => withTransaction(conn, () => {
    const sConn = conn as unknown as SqliteConnection;
    const countRow = sConn.prepare(`SELECT COUNT(*) AS n FROM tasks t WHERE ${where}`).get(...args) as { n: number };
    const total = countRow.n;
    const pagingSql = readAll ? ' LIMIT -1 OFFSET ?' : ' LIMIT ? OFFSET ?';
    const bindings = readAll ? [...args, offset] : [...args, limit, offset];
    const rowsList = sConn.prepare(
      'SELECT t.*, COALESCE(p.name, t.project_id) project_name, u.status last_status, u.finished_at last_finished '
      + query + ' ORDER BY t.enabled DESC, t.next_due IS NULL, t.next_due, t.created_at DESC' + pagingSql,
    ).all(...bindings) as TaskRow[];
    const items = pageViews(sConn, rowsList);
    return pageResult(items, total, offset);
  }, { immediate: false })) as { items: TaskView[]; total: number; offset: number; next_offset: number | null; has_more: boolean };
}

function updateDefinition(
  taskId: string,
  spec: TaskSpec,
  values: Record<string, unknown>,
  expected: number,
): TaskView {
  const key = String(spec.idempotency_key || '');
  const digest = payloadHash(spec);
  const scope = `update:${taskId}`;
  return database.withConnection((conn) => database.transaction(conn, () => {
    const sConn = conn as unknown as SqliteConnection;
    const dup = receiptFor(sConn, scope, key, digest);
    if (dup) return dup as TaskView;
    const keys = Object.keys(values);
    const res = sConn.prepare(
      `UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(', ')}, revision = revision + 1 WHERE id = ? AND revision = ?`,
    ).run(...keys.map((k) => packed(values[k])), taskId, expected);
    if (!res.changes) {
      throw new Error('定时任务已被其他会话修改，请读取最新版本后重试');
    }
    const saved = sConn.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as Record<string, unknown>;
    const result = view({ ...saved } as unknown as TaskRow, { connection: sConn });
    remember(sConn, scope, key, digest, result);
    return result;
  })) as TaskView;
}

export function update(taskId: string, spec: TaskSpec): TaskView {
  return withNamedLock('schedule-occurrence', taskId, () => {
    const current = get(taskId);
    const expected = Number(spec.expected_revision ?? current.revision);
    const allowedPauseKeys = new Set(['enabled', 'expected_revision', 'idempotency_key']);
    if (spec.enabled === false && Object.keys(spec).every((k) => allowedPauseKeys.has(k))) {
      return updateDefinition(taskId, spec, { enabled: 0, next_due: null, updated_at: database.now() }, expected);
    }
    const candidate: Record<string, unknown> = { ...current, ...spec };
    if (!Object.hasOwn(spec, 'environment_id')) Reflect.deleteProperty(candidate, 'environment_id');
    if (!Object.hasOwn(spec, 'account_id')) Reflect.deleteProperty(candidate, 'account_id');
    const merged = clean(candidate, { previous: current }) as Record<string, unknown>;
    const values: Record<string, unknown> = { ...merged, updated_at: database.now() };
    const enabled = Boolean(Object.hasOwn(spec, 'enabled') ? spec.enabled : current.enabled);
    values.enabled = Number(enabled);
    const ruleChanged = sortedJson(merged.rule) !== sortedJson(current.rule);
    const now = new Date();
    const validatedDue = ruleChanged ? nextDue(merged.rule as ScheduleRule, now) : null;
    if (ruleChanged || enabled !== current.enabled) {
      values.next_due = enabled ? stamp(validatedDue ?? nextDue(merged.rule as ScheduleRule, now)) : null;
    }
    return updateDefinition(taskId, spec, values, expected);
  }) as TaskView;
}

export function setEnabled(
  taskId: string,
  enabled: boolean,
  { expectedRevision = null, expected_revision = null }: {
    expectedRevision?: number | null;
    expected_revision?: number | null;
  } = {},
): TaskView {
  const spec: TaskSpec = { enabled: Boolean(enabled) };
  const rev = expectedRevision ?? expected_revision;
  if (rev !== null && rev !== undefined) spec.expected_revision = rev;
  return update(taskId, spec);
}

export function deleteTask(taskId: string): void {
  withNamedLock('schedule-occurrence', taskId, () => {
    get(taskId);
    database.execute('DELETE FROM tasks WHERE id = ?', [taskId] as never[]);
  });
}

async function prepareOccurrence(task: TaskView, trigger: string): Promise<Record<string, unknown>> {
  try {
    if (task.kind !== 'replay') throw new Error('该任务类型已移除');
    return await (runner.prepare as unknown as (...args: unknown[]) => Promise<Record<string, unknown>>)(task.project_id, task.case_ids?.length ? task.case_ids : null, task.engine, {
      trigger,
      taskId: task.id,
      sessionId: task.session_id,
      planPath: task.plan_path || null,
      headed: headedFor(task),
      environmentId: task.environment_id || null,
      accountId: task.account_id || null,
      strictVariables: true,
      useActiveContext: false,
    }) as Record<string, unknown>;
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    runtimeLog.warn('scheduler', 'schedule.blocked', { task_id: task.id, project_id: task.project_id, err: msg });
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
      reason: msg,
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

function checkRevision(conn: SqliteConnection, task: TaskView): void {
  if (!conn.prepare('SELECT 1 FROM tasks WHERE id = ? AND revision = ?').get(task.id, task.revision)) {
    throw new Error('定时任务已被其他会话修改，请读取最新版本后重试');
  }
}

async function withAsyncScheduleLock<T>(taskId: string, callback: (conn: SqliteConnection) => Promise<T> | T): Promise<T> {
  const root = paths.workspace();
  const maintFile = maintenancePath(root);
  const lockFile = namedLockPath('schedule-occurrence', taskId, root);
  mkdirSync(dirname(maintFile), { recursive: true });
  mkdirSync(dirname(lockFile), { recursive: true });
  const deadline = Date.now() + lockTimeoutMs();
  let maintRelease = tryLock(maintFile, false) as (() => void) | null;
  while (!maintRelease) {
    if (Date.now() >= deadline) {
      throw new Error('数据目录锁等待超时，请待活动任务完成后重试');
    }
    await delay(50);
    maintRelease = tryLock(maintFile, false) as (() => void) | null;
  }
  let occRelease: (() => void) | null = null;
  try {
    occRelease = tryLock(lockFile, true) as (() => void) | null;
    while (!occRelease) {
      if (Date.now() >= deadline) {
        throw new Error('数据目录锁等待超时，请待活动任务完成后重试');
      }
      await delay(50);
      occRelease = tryLock(lockFile, true) as (() => void) | null;
    }
    const conn = new DatabaseSync(database.databasePath(root), { timeout: 30_000, enableForeignKeyConstraints: true }) as unknown as SqliteConnection;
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

export function fire(
  task: TaskView,
  { trigger = 'schedule', idempotencyKey = null, idempotency_key = null }: {
    trigger?: string;
    idempotencyKey?: string | null;
    idempotency_key?: string | null;
  } = {},
): Promise<Record<string, unknown>> {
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
      const result = await (runner.enqueue as unknown as (p: unknown, opts: Record<string, unknown>) => Promise<Record<string, unknown>>)(prepared, { connection: conn, taskStateMod: taskState });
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
    } catch (error: unknown) {
      if (conn.isTransaction) conn.exec('ROLLBACK');
      throw error;
    }
  });
}

export function runNow(
  taskId: string,
  { idempotencyKey = null, idempotency_key = null }: {
    idempotencyKey?: string | null;
    idempotency_key?: string | null;
  } = {},
): Promise<Record<string, unknown>> {
  return fire(get(taskId), { trigger: 'manual', idempotencyKey: idempotencyKey ?? idempotency_key });
}

function isBusy(conn: SqliteConnection, task: TaskView): boolean {
  if (task.overlap !== 'skip') return false;
  return Boolean(conn.prepare("SELECT 1 FROM runs WHERE task_id = ? AND status IN ('Queued', 'Running')").get(task.id));
}

function claimOccurrence(task: TaskView, now: Date): Promise<Record<string, unknown> | null> {
  const due = new Date(String(task.next_due));
  const once = task.rule?.kind === 'at';
  const following = once ? null : stamp(nextDue(task.rule, now, due));
  return withAsyncScheduleLock(task.id, async (conn) => {
    let prepared: Record<string, unknown> | null = null;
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
      const result = await (runner.enqueue as unknown as (p: unknown, opts: Record<string, unknown>) => Promise<Record<string, unknown>>)(prepared, { connection: conn, taskStateMod: taskState });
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
    } catch (error: unknown) {
      if (conn.isTransaction) conn.exec('ROLLBACK');
      throw error;
    }
  });
}

export async function tick(now: Date | null = null): Promise<Record<string, unknown>[]> {
  const current = now ?? new Date();
  const started: Record<string, unknown>[] = [];
  const rows = database.rows("SELECT * FROM tasks WHERE enabled = 1 AND kind != 'maintenance' AND next_due <= ?", [stamp(current)] as never[]) as Record<string, unknown>[];
  for (const row of rows) {
    const task = view(row as unknown as TaskRow, { includeState: false });
    const result = await claimOccurrence(task, current);
    if (result && result.status === 'Queued') started.push(result);
  }
  return started;
}

export { deleteTask as delete };
