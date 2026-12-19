// HTTP admission and read-only recovery for idempotent replay and native execution requests.
import { headed as defaultHeaded } from '../browser-config.mts';
import * as dataRefs from '../data-refs.mts';
import * as database from '../database.mts';
import * as executionInputs from '../execution-inputs.mts';
import * as executionRequests from '../execution-requests.mts';
import * as paths from '../paths.mts';
import * as plan from '../plan.mts';
import * as runner from '../runner.mts';
import * as runtimeLog from '../runtime-log.mts';
import * as sessions from '../sessions.mts';
import * as taskContext from '../task-context.mts';
import * as taskState from '../task-state.mts';
import { JSONResponse } from './http.mts';
import * as jobs from './jobs.mts';

interface SqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
}

interface SqliteConnection {
  prepare(sql: string): SqliteStatement;
}

interface ExecutionPrepareOptions {
  candidateCases?: unknown;
  trigger?: string;
  inputs?: unknown;
  environmentId?: string | null;
  accountId?: string | null;
  strictVariables?: boolean;
  useActiveContext?: boolean;
  sessionId?: string | null;
  planPath?: string | null;
  batchId?: string | null;
  taskId?: string | null;
  headed?: boolean | null;
  forceLogin?: boolean;
}

interface ExecutionManifest {
  selected: string[];
  environment?: { id?: string; name?: string; platform_id?: string };
  account?: { account_id?: string; label?: string; platform_id?: string };
}

interface ExecutionRequestErrorLike extends Error {
  code: string;
  details: unknown;
  status_code: number;
}

interface ExecutionRouteApp {
  addExceptionHandler(
    errorClass: new (...args: never[]) => Error,
    handler: (request: unknown, error: ExecutionRequestErrorLike) => unknown,
  ): unknown;
  post(path: string, options: { body?: { required?: boolean } }, handler: (ctx: { body: unknown }) => unknown): unknown;
  get(path: string, options: { query: Record<string, unknown> }, handler: (ctx: { scope: string; idempotency_key: string }) => unknown): unknown;
}

const TypedExecutionRequestError = executionRequests.ExecutionRequestError as unknown as new (
  code: string,
  message: string,
  details?: unknown,
  statusCode?: number,
) => Error;

// Same call shape as runner.prepare: the execution-request kernel passes (projectId, caseIds, engine, options).
// The old (projectId, options) shape read `.engine` off the case list, so run.start without case_ids crashed.
function syncPrepare(
  projectId: string,
  caseIds: string[] | null = null,
  engine = 'playwright',
  options: ExecutionPrepareOptions = {},
): Record<string, unknown> {
  const chosenEngine = runner.replayEngine(engine || 'playwright');
  const [frozen, manifest] = (executionInputs.freeze as unknown as (...args: unknown[]) => [Record<string, unknown>, ExecutionManifest])(projectId, caseIds ?? null, chosenEngine, {
    candidateCases: options.candidateCases ?? null,
    trigger: options.trigger ?? 'manual',
    inputs: options.inputs ?? null,
    environmentId: options.environmentId ?? null,
    accountId: options.accountId ?? null,
    strictVariables: options.strictVariables ?? true,
    useActiveContext: options.useActiveContext ?? false,
  });
  const chosen = manifest.selected;
  const identity = (options.sessionId === null || options.sessionId === undefined ? taskContext.sessionId() : options.sessionId) || '';
  const selectedPlan = taskContext.withSession(identity || null, () => (
    options.planPath ? runner.planFolder(options.planPath) : paths.caseSkill()
  ));
  const env = manifest.environment ?? {};
  const acc = manifest.account ?? {};
  const envId = String(env.id || '');
  const resolvedAccountId = String(acc.account_id || '');
  const platformId = String(acc.platform_id || env.platform_id || '');
  const lockKey = sessions.accountLockKey({ platformId, environmentId: envId, accountId: resolvedAccountId });
  const prepared: Record<string, unknown> = {
    id: database.newId('run'),
    batch_id: options.batchId ?? null,
    project_id: projectId,
    engine: chosenEngine,
    trigger: options.trigger ?? 'manual',
    task_id: options.taskId ?? null,
    status: 'Queued',
    case_ids: chosen,
    total: chosen.length,
    created_at: database.now(),
    headed: Number(options.headed === null || options.headed === undefined ? defaultHeaded() : Boolean(options.headed)),
    force_login: Number(Boolean(options.forceLogin)),
    session_id: identity,
    family: 'replay',
    plan_path: selectedPlan,
    environment_id: envId,
    environment_name: String(env.name || ''),
    account_id: resolvedAccountId,
    account_label: String(acc.label || ''),
    account_lock_key: lockKey,
    ...frozen,
  };
  if (!options.candidateCases) plan.captureLinkedExecution(prepared as unknown as Parameters<typeof plan.captureLinkedExecution>[0], manifest);
  return prepared;
}

function syncEnqueue(
  prepared: Record<string, unknown>,
  { connection = null }: { connection?: SqliteConnection | null } = {},
) {
  const runInsert = (conn: SqliteConnection): Record<string, unknown> => {
    const deleted = conn.prepare('SELECT 1 FROM deleted_runs WHERE id = ?').get(prepared.id);
    if (deleted) throw new Error('此执行记录已删除，请新建运行');
    const pragmaRows = conn.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
    const cols = new Set(pragmaRows.map((row) => row.name));
    const stored: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(prepared)) {
      if (cols.has(k)) stored[k] = v;
    }
    if (stored.input_manifest) stored.input_manifest = dataRefs.store(stored.input_manifest);
    if (stored.plan_path) stored.plan_path = runner.planReference(String(stored.plan_path));
    const keys = Object.keys(stored);
    const marks = keys.map(() => '?').join(', ');
    const values = keys.map((k) => {
      const val = stored[k];
      return val !== null && typeof val === 'object' ? JSON.stringify(val) : val;
    });
    conn.prepare(`INSERT INTO runs (${keys.join(', ')}) VALUES (${marks})`).run(...values);
    return stored;
  };
  const stored = connection ? runInsert(connection) : (database.withConnection((conn: unknown) => runInsert(conn as SqliteConnection)) as Record<string, unknown>);
  runtimeLog.info('runner', 'run.queued', {
    run_id: stored.id,
    project_id: stored.project_id,
    task_id: stored.task_id,
    status: stored.status,
    meta: {
      family: stored.family || 'replay',
      engine: stored.engine,
      trigger: stored.trigger,
      total: stored.total ?? 0,
    },
  });
  return (runner.publicRunSync as unknown as (row: Record<string, unknown>, opts: Record<string, unknown>) => unknown)(stored, { taskStateMod: taskState });
}

const syncRunnerAdapter = { prepare: syncPrepare, enqueue: syncEnqueue };

export function register(app: ExecutionRouteApp): void {
  app.addExceptionHandler(executionRequests.ExecutionRequestError as unknown as new (...args: never[]) => Error, (_request, error) => (
    new JSONResponse({
      code: error.code,
      error: error.message,
      detail: error.message,
      details: error.details,
    }, { status_code: error.status_code })
  ));

  app.post('/api/execution-requests', { body: { required: true } }, async ({ body }) => {
    const payload = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    const allowed = new Set(['scope', 'idempotency_key', 'request']);
    if (Object.keys(payload).some((k) => !allowed.has(k))) {
      throw new TypedExecutionRequestError('validation_error', '执行请求只接受 scope、idempotency_key 和 request 字段');
    }
    return await (executionRequests.start as unknown as (...args: unknown[]) => Promise<unknown>)(payload.scope, payload.idempotency_key, payload.request, {
      runner: syncRunnerAdapter,
      jobs,
    });
  });

  app.get('/api/execution-requests', {
    query: {
      scope: { type: 'str' },
      idempotency_key: { type: 'str' },
    },
  }, ({ scope, idempotency_key: idempotencyKey }) => executionRequests.lookup(scope, idempotencyKey));
}
