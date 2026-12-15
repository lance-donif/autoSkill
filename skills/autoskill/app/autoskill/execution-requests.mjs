// Idempotent execution intents sharing the existing immutable-input and run queue services.
import { isFile, isRecord } from './files.mjs';
import { withNamedLock } from './locking.mjs';
import { databasePath, FINISHED, init as initDb, newId, now, withConnection } from './database.mjs';
import * as candidatePublication from './candidate-publication.mjs';
import * as executionInputs from './execution-inputs.mjs';
import * as maintenance from './maintenance.mjs';
import { withWorkspace, workspace } from './paths.mjs';

const COMMON_FIELDS = new Set(['family', 'project_id', 'session_id', 'trigger', 'task_id']);
const REPLAY_FIELDS = new Set([
  'case_ids', 'engine', 'headed', 'force_login', 'batch_id', 'candidate_cases', 'plan_path',
  'environment_id', 'account_id', 'inputs',
]);
const RUN_FIELDS = [
  'id', 'family', 'project_id', 'engine', 'session_id', 'trigger', 'task_id', 'batch_id', 'status',
  'total', 'done', 'passed', 'failed', 'blocked', 'current', 'reason', 'cancel', 'created_at',
  'started_at', 'finished_at', 'input_hash', 'environment_id', 'environment_name', 'account_id', 'account_label',
];

export class ExecutionRequestError extends Error {
  constructor(code, message, statusCode = 400, details = {}) {
    super(message);
    this.code = code;
    this.status_code = statusCode;
    this.details = details;
  }
}

function checkText(value, field, { optional = false, empty = false } = {}) {
  if (optional && (value === null || value === undefined)) return value ?? null;
  if (typeof value !== 'string' || (!empty && !value.trim())) {
    throw new ExecutionRequestError('validation_error', `${field} 必须是${empty ? '文本' : '非空文本'}`);
  }
  return value;
}

function replayOptions(request) {
  const chosen = request.case_ids ?? null;
  if (chosen !== null && (!Array.isArray(chosen) || chosen.some((item) => typeof item !== 'string' || !item.trim()))) {
    throw new ExecutionRequestError('validation_error', 'case_ids 必须是用例标识数组或 null');
  }
  const candidates = request.candidate_cases ?? null;
  if (candidates !== null && (!Array.isArray(candidates) || candidates.some((item) => !isRecord(item)))) {
    throw new ExecutionRequestError('validation_error', 'candidate_cases 必须是完整候选用例数组或 null');
  }
  const headed = request.headed ?? null;
  const force = Object.hasOwn(request, 'force_login') ? request.force_login : false;
  if ((headed !== null && typeof headed !== 'boolean') || typeof force !== 'boolean') {
    throw new ExecutionRequestError('validation_error', 'headed 和 force_login 必须是布尔值；headed 可为 null');
  }
  const options = {
    case_ids: chosen,
    candidate_cases: candidates,
    engine: checkText(request.engine ?? 'playwright', 'engine'),
    headed,
    force_login: force,
    batch_id: checkText(request.batch_id ?? null, 'batch_id', { optional: true, empty: true }),
    plan_path: checkText(request.plan_path ?? null, 'plan_path', { optional: true }),
  };
  if (Object.hasOwn(request, 'environment_id')) {
    options.environment_id = checkText(request.environment_id, 'environment_id', { optional: true, empty: true });
  }
  if (Object.hasOwn(request, 'account_id')) {
    options.account_id = checkText(request.account_id, 'account_id', { optional: true, empty: true });
  }
  if (Object.hasOwn(request, 'inputs')) {
    const inputs = request.inputs;
    if (inputs !== null && inputs !== undefined && !isRecord(inputs)) {
      throw new ExecutionRequestError('validation_error', 'inputs 必须是对象或 null');
    }
    options.inputs = inputs ?? null;
  }
  return options;
}

function normalize(request) {
  if (!isRecord(request)) throw new ExecutionRequestError('validation_error', 'request 必须是执行请求对象');
  const family = request.family;
  if (family !== 'replay') throw new ExecutionRequestError('validation_error', 'family 必须是 replay');
  const unknown = Object.keys(request).filter((k) => !COMMON_FIELDS.has(k) && !REPLAY_FIELDS.has(k));
  if (unknown.length) {
    throw new ExecutionRequestError('validation_error', `执行请求包含未知字段：${unknown.sort().join('、')}`);
  }
  const base = {
    family,
    project_id: checkText(request.project_id, 'project_id'),
    session_id: checkText(request.session_id ?? null, 'session_id', { optional: true, empty: true }),
    trigger: checkText(request.trigger ?? 'manual', 'trigger'),
    task_id: checkText(request.task_id ?? null, 'task_id', { optional: true, empty: true }),
  };
  const value = { ...base, ...replayOptions(request) };
  try {
    return JSON.parse(executionInputs.canonical(value).toString('utf8'));
  } catch (error) {
    throw new ExecutionRequestError('validation_error', '执行请求必须是有效 JSON，数值不能是 NaN 或 Infinity', 400, { cause: error.message });
  }
}

function findReceipt(connection, scope, key) {
  const row = connection.prepare('SELECT * FROM execution_requests WHERE scope = ? AND idempotency_key = ?').get(scope, key);
  return row ? { ...row } : null;
}

function view(connection, receipt) {
  const row = connection.prepare('SELECT * FROM runs WHERE id = ?').get(receipt.run_id);
  const deleted = connection.prepare('SELECT 1 FROM deleted_runs WHERE id = ?').get(receipt.run_id);
  const removed = Boolean(deleted || (row?.delete_requested));
  let run = null;
  if (row && !removed) {
    run = Object.fromEntries(RUN_FIELDS.map((k) => [k, row[k]]));
    run.case_ids = JSON.parse(row.case_ids);
  }
  return {
    request_id: receipt.id,
    scope: receipt.scope,
    idempotency_key: receipt.idempotency_key,
    payload_hash: receipt.payload_hash,
    run_id: receipt.run_id,
    created_at: receipt.created_at,
    state: removed ? 'deleted' : row ? 'accepted' : 'missing',
    run,
  };
}

function matchReceipt(receipt, payloadHash) {
  if (receipt.payload_hash !== payloadHash) {
    throw new ExecutionRequestError(
      'idempotency_conflict',
      '此请求标识已用于不同的执行参数；请查询原请求，新的执行意图使用新标识',
      409,
      { request_id: receipt.id, run_id: receipt.run_id },
    );
  }
}

export function lookup(scope, idempotencyKey, root = workspace()) {
  checkText(scope, 'scope');
  checkText(idempotencyKey, 'idempotency_key');
  const file = databasePath(root);
  const missing = () => new ExecutionRequestError('request_not_found', '尚未找到此执行请求的提交收据', 404);
  return maintenance.access(root, () => {
    if (!isFile(file)) throw missing();
    return withConnection((connection) => {
      const hasTable = connection.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'execution_requests'").get();
      if (!hasTable) throw missing();
      const receipt = findReceipt(connection, scope, idempotencyKey);
      if (!receipt) throw missing();
      return view(connection, receipt);
    }, { root, readOnly: true });
  });
}

export async function start(scope, idempotencyKey, request, { runner = null, jobs = null, root = workspace() } = {}) {
  checkText(scope, 'scope');
  checkText(idempotencyKey, 'idempotency_key');
  const normalized = normalize(request);
  const digest = executionInputs.contentHash(normalized);
  initDb(root);
  const runnerMod = runner ?? await import('./runner.mjs');

  const existingInitial = withNamedLock('execution-request', executionInputs.canonical([scope, idempotencyKey]).toString('utf8'), () => (
    withConnection((connection) => {
      const prev = findReceipt(connection, scope, idempotencyKey);
      if (prev) {
        matchReceipt(prev, digest);
        return view(connection, prev);
      }
      return null;
    }, { root })
  ), root);
  if (existingInitial) return existingInitial;

  const options = Object.fromEntries(Object.entries(normalized).filter(([k]) => k !== 'family'));
  const effectiveTrigger = normalized.trigger ?? 'manual';
  const autoRetestCandidates =
    options.candidate_cases == null && effectiveTrigger !== 'candidate'
      ? candidatePublication.retestableDefectCandidates(options.project_id, {
          caseIds: options.case_ids ?? null,
          root,
        })
      : [];
  const effectiveCandidateCases =
    options.candidate_cases ?? (autoRetestCandidates.length > 0 ? autoRetestCandidates : null);
  let prepared;
  try {
    prepared = await withWorkspace(root, () => runnerMod.prepare(
      options.project_id,
      options.case_ids ?? null,
      options.engine ?? 'playwright',
      {
        trigger: effectiveTrigger,
        taskId: normalized.task_id ?? null,
        batchId: options.batch_id ?? null,
        headed: options.headed ?? null,
        forceLogin: Boolean(options.force_login),
        sessionId: normalized.session_id ?? null,
        candidateCases: effectiveCandidateCases,
        planPath: options.plan_path ?? null,
        environmentId: options.environment_id ?? null,
        accountId: options.account_id ?? null,
        inputs: options.inputs ?? null,
      },
    ));
  } catch (error) {
    throw new ExecutionRequestError('validation_error', error.message);
  }

  await withWorkspace(root, () => runnerMod.enqueue(prepared));

  const result = withNamedLock('execution-request', executionInputs.canonical([scope, idempotencyKey]).toString('utf8'), () => (
    withConnection((connection) => {
      connection.exec('BEGIN IMMEDIATE');
      try {
        const prev = findReceipt(connection, scope, idempotencyKey);
        if (prev) {
          connection.prepare('DELETE FROM runs WHERE id = ?').run(prepared.id);
          matchReceipt(prev, digest);
          const v = view(connection, prev);
          connection.exec('COMMIT');
          return v;
        }
        const receipt = {
          id: newId('execution-request'),
          scope,
          idempotency_key: idempotencyKey,
          payload_hash: digest,
          payload: executionInputs.canonical(normalized).toString('utf8'),
          run_id: prepared.id,
          created_at: now(),
        };
        connection.prepare(
          'INSERT INTO execution_requests (id,scope,idempotency_key,payload_hash,payload,run_id,created_at) VALUES (?,?,?,?,?,?,?)',
        ).run(receipt.id, receipt.scope, receipt.idempotency_key, receipt.payload_hash, receipt.payload, receipt.run_id, receipt.created_at);
        const v = view(connection, receipt);
        connection.exec('COMMIT');
        return v;
      } catch (error) {
        if (connection.isTransaction) connection.exec('ROLLBACK');
        throw error;
      }
    }, { root })
  ), root);

  if (result.state === 'accepted' && result.run && !FINISHED.includes(result.run.status)) {
    let dispatcher;
    try {
      const jobsMod = jobs ?? await import('./server/jobs.mjs');
      dispatcher = jobsMod.ensureWorker();
    } catch (error) {
      dispatcher = { status: 'unavailable', pid: null, reason: `执行请求已保存，后台队列启动失败：${error.name || 'Error'}` };
    }
    result.queue_dispatcher = dispatcher;
  }
  return result;
}
