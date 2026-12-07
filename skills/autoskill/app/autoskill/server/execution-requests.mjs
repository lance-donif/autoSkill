// HTTP admission and read-only recovery for idempotent replay and native execution requests.
import { headed as defaultHeaded } from '../browser-config.mjs';
import * as dataRefs from '../data-refs.mjs';
import * as database from '../database.mjs';
import * as executionInputs from '../execution-inputs.mjs';
import * as executionRequests from '../execution-requests.mjs';
import * as paths from '../paths.mjs';
import * as plan from '../plan.mjs';
import * as runner from '../runner.mjs';
import * as runtimeLog from '../runtime-log.mjs';
import * as sessions from '../sessions.mjs';
import * as taskContext from '../task-context.mjs';
import * as taskState from '../task-state.mjs';
import { JSONResponse } from './http.mjs';
import * as jobs from './jobs.mjs';

function syncPrepare(projectId, options = {}) {
  const chosenEngine = runner.replayEngine(options.engine || 'playwright');
  const [frozen, manifest] = executionInputs.freeze(projectId, options.case_ids ?? null, chosenEngine, {
    inputs: options.inputs ?? null,
    environmentId: options.environment_id ?? null,
    accountId: options.account_id ?? null,
    strictVariables: options.strict_variables ?? true,
    useActiveContext: options.use_active_context ?? false,
  });
  const chosen = manifest.selected;
  const identity = (options.session_id === null || options.session_id === undefined ? taskContext.sessionId() : options.session_id) || '';
  const selectedPlan = taskContext.withSession(identity || null, () => (
    options.plan_path ? runner.planFolder(options.plan_path) : paths.caseSkill()
  ));
  const env = manifest.environment ?? {};
  const acc = manifest.account ?? {};
  const envId = String(env.id || '');
  const resolvedAccountId = String(acc.account_id || '');
  const platformId = String(acc.platform_id || env.platform_id || '');
  const lockKey = sessions.accountLockKey({ platformId, environmentId: envId, accountId: resolvedAccountId });
  const prepared = {
    id: database.newId('run'),
    batch_id: options.batch_id ?? null,
    project_id: projectId,
    engine: chosenEngine,
    trigger: options.trigger ?? 'manual',
    task_id: options.task_id ?? null,
    status: 'Queued',
    case_ids: chosen,
    total: chosen.length,
    created_at: database.now(),
    headed: Number(options.headed === null || options.headed === undefined ? defaultHeaded() : Boolean(options.headed)),
    force_login: Number(Boolean(options.force_login)),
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
  plan.captureLinkedExecution(prepared, manifest);
  return prepared;
}

function syncEnqueue(prepared, { connection = null } = {}) {
  const runInsert = (conn) => {
    const deleted = conn.prepare('SELECT 1 FROM deleted_runs WHERE id = ?').get(prepared.id);
    if (deleted) throw new Error('此执行记录已删除，请新建运行');
    const cols = new Set(conn.prepare('PRAGMA table_info(runs)').all().map((row) => row.name));
    const stored = {};
    for (const [k, v] of Object.entries(prepared)) {
      if (cols.has(k)) stored[k] = v;
    }
    if (stored.input_manifest) stored.input_manifest = dataRefs.store(stored.input_manifest);
    if (stored.plan_path) stored.plan_path = runner.planReference(stored.plan_path);
    const keys = Object.keys(stored);
    const marks = keys.map(() => '?').join(', ');
    const values = keys.map((k) => {
      const val = stored[k];
      return val !== null && typeof val === 'object' ? JSON.stringify(val) : val;
    });
    conn.prepare(`INSERT INTO runs (${keys.join(', ')}) VALUES (${marks})`).run(...values);
    return stored;
  };
  const stored = connection ? runInsert(connection) : database.withConnection((conn) => runInsert(conn));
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
  return runner.publicRunSync(stored, { taskStateMod: taskState });
}

const syncRunnerAdapter = { prepare: syncPrepare, enqueue: syncEnqueue };

export function register(app) {
  app.addExceptionHandler(executionRequests.ExecutionRequestError, (_request, error) => (
    new JSONResponse({
      code: error.code,
      error: error.message,
      detail: error.message,
      details: error.details,
    }, { status_code: error.status_code })
  ));

  app.post('/api/execution-requests', { body: { required: true } }, async ({ body }) => {
    const allowed = new Set(['scope', 'idempotency_key', 'request']);
    if (Object.keys(body).some((k) => !allowed.has(k))) {
      throw new executionRequests.ExecutionRequestError('validation_error', '执行请求只接受 scope、idempotency_key 和 request 字段');
    }
    return await executionRequests.start(body.scope, body.idempotency_key, body.request, {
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
