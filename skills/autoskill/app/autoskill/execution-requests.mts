// Idempotent execution intents sharing the existing immutable-input and run queue services.
import { textOrEmpty } from './core/text.mts';
import type { DatabaseSync } from 'node:sqlite';
import { isFile, isRecord } from './files.mts';
import { withNamedLock } from './locking.mts';
import { databasePath, FINISHED, init as initDb, newId, now, withConnection } from './database.mts';
import * as candidatePublication from './candidate-publication.mts';
import * as executionInputs from './execution-inputs.mts';
import * as maintenance from './maintenance.mts';
import { withWorkspace, workspace } from './paths.mts';

type Rec = Record<string, unknown>;
interface RunnerLike {
  prepare(projectId: string, caseIds: string[] | null, engine: string, options: Rec): Promise<Rec & { id: string }>;
  enqueue(prepared: Rec & { id: string }): unknown;
}
interface JobsLike {
  ensureWorker(): unknown;
}
interface ReceiptRow extends Rec {
  id: string;
  scope: string;
  idempotency_key: string;
  payload_hash: string;
  run_id: string;
  created_at: string;
}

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
  code: string;
  status_code: number;
  details: Rec;

  constructor(code: string, message: string, statusCode = 400, details: Rec = {}) {
    super(message);
    this.code = code;
    this.status_code = statusCode;
    this.details = details;
  }
}

function checkText(value: unknown, field: string, { optional = false, empty = false }: { optional?: boolean; empty?: boolean } = {}): string | null {
  if (optional && (value === null || value === undefined)) return null;
  if (typeof value !== 'string' || (!empty && !value.trim())) {
    throw new ExecutionRequestError('validation_error', `${field} 必须是${empty ? '文本' : '非空文本'}`);
  }
  return value;
}

function replayOptions(request: Rec): Rec {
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
  const options: Rec = {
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

function normalize(request: unknown): Rec {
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
    return JSON.parse(executionInputs.canonical(value).toString('utf8')) as Rec;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new ExecutionRequestError('validation_error', '执行请求必须是有效 JSON，数值不能是 NaN 或 Infinity', 400, { cause: msg });
  }
}

function findReceipt(connection: DatabaseSync, scope: string, key: string): ReceiptRow | null {
  const row = connection.prepare('SELECT * FROM execution_requests WHERE scope = ? AND idempotency_key = ?').get(scope, key) as ReceiptRow | undefined;
  return row ? { ...row } : null;
}

function view(connection: DatabaseSync, receipt: ReceiptRow): Rec {
  const row = connection.prepare('SELECT * FROM runs WHERE id = ?').get(receipt.run_id) as Rec | undefined;
  const deleted = connection.prepare('SELECT 1 FROM deleted_runs WHERE id = ?').get(receipt.run_id);
  const removed = Boolean(deleted || (row?.delete_requested));
  let run: Rec | null = null;
  if (row && !removed) {
    run = Object.fromEntries(RUN_FIELDS.map((k) => [k, row[k]]));
    run.case_ids = JSON.parse(String(row.case_ids));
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

function matchReceipt(receipt: ReceiptRow, payloadHash: string): void {
  if (receipt.payload_hash !== payloadHash) {
    throw new ExecutionRequestError(
      'idempotency_conflict',
      '此请求标识已用于不同的执行参数；请查询原请求，新的执行意图使用新标识',
      409,
      { request_id: receipt.id, run_id: receipt.run_id },
    );
  }
}

export function lookup(scope: string, idempotencyKey: string, root = workspace()): Rec {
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

export async function start(
  scope: string,
  idempotencyKey: string,
  request: unknown,
  { runner = null, jobs = null, root = workspace() }: { runner?: RunnerLike | null; jobs?: JobsLike | null; root?: string } = {},
): Promise<Rec> {
  checkText(scope, 'scope');
  checkText(idempotencyKey, 'idempotency_key');
  const normalized = normalize(request);
  const digest = executionInputs.contentHash(normalized);
  initDb(root);
  const runnerMod = (runner ?? await import('./runner.mts')) as unknown as RunnerLike;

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
  const effectiveTrigger = typeof normalized.trigger === 'string' ? normalized.trigger : 'manual';
  const projectId = textOrEmpty(options.project_id);
  const caseIds = (options.case_ids ?? null) as string[] | null;
  const autoRetestCandidates =
    options.candidate_cases == null && effectiveTrigger !== 'candidate'
      ? candidatePublication.retestableDefectCandidates(projectId, {
          caseIds,
          root,
        })
      : [];
  const effectiveCandidateCases =
    options.candidate_cases ?? (autoRetestCandidates.length > 0 ? autoRetestCandidates : null);
  let prepared: Rec & { id: string };
  try {
    prepared = await withWorkspace(root, () => runnerMod.prepare(
      projectId,
      caseIds,
      typeof options.engine === 'string' ? options.engine : 'playwright',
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
    throw new ExecutionRequestError('validation_error', error instanceof Error ? error.message : String(error));
  }

  await withWorkspace(root, () => runnerMod.enqueue(prepared));

  let result: Rec;
  try {
    result = withNamedLock('execution-request', executionInputs.canonical([scope, idempotencyKey]).toString('utf8'), () => (
      withConnection((connection) => {
        connection.exec('BEGIN IMMEDIATE');
        try {
          const prev = findReceipt(connection, scope, idempotencyKey);
          if (prev) {
            matchReceipt(prev, digest);
            if (prepared.id !== prev.run_id) {
              const del = connection.prepare("DELETE FROM runs WHERE id = ? AND status = 'Queued' AND claim_token = ''").run(prepared.id);
              if (Number(del.changes) === 0) {
                connection.prepare('UPDATE runs SET cancel = 1, delete_requested = 1 WHERE id = ?').run(prepared.id);
              }
            }
            const v = view(connection, prev);
            connection.exec('COMMIT');
            return v;
          }
          const receipt: ReceiptRow = {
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
          ).run(receipt.id, receipt.scope, receipt.idempotency_key, receipt.payload_hash, String(receipt.payload), receipt.run_id, receipt.created_at);
          const v = view(connection, receipt);
          connection.exec('COMMIT');
          return v;
        } catch (error) {
          if (connection.isTransaction) connection.exec('ROLLBACK');
          throw error;
        }
      }, { root })
    ), root);
  } catch (error) {
    // Ensure the orphaned queued run row is removed outside the rolled-back transaction.
    try {
      withConnection((connection) => {
        const del = connection.prepare(
          "DELETE FROM runs WHERE id = ? AND status = 'Queued' AND claim_token = '' AND NOT EXISTS (SELECT 1 FROM execution_requests WHERE run_id = ?)",
        ).run(prepared.id, prepared.id);
        if (Number(del.changes) === 0) {
          connection.prepare(
            'UPDATE runs SET cancel = 1, delete_requested = 1 WHERE id = ? AND NOT EXISTS (SELECT 1 FROM execution_requests WHERE run_id = ?)',
          ).run(prepared.id, prepared.id);
        }
      }, { root });
    } catch {
      // Preserve the original conflict/transaction error.
    }
    throw error;
  }

  const runObj = isRecord(result.run) ? result.run : null;
  if (result.state === 'accepted' && runObj && !FINISHED.includes(textOrEmpty(runObj.status))) {
    let dispatcher: unknown;
    try {
      const jobsMod = (jobs ?? await import('./server/jobs.mts')) as unknown as JobsLike;
      dispatcher = jobsMod.ensureWorker();
    } catch (error) {
      const errName = error instanceof Error ? error.name : 'Error';
      dispatcher = { status: 'unavailable', pid: null, reason: `执行请求已保存，后台队列启动失败：${errName || 'Error'}` };
    }
    result.queue_dispatcher = dispatcher;
  }
  return result;
}
