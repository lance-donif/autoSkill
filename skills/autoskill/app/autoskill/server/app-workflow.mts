import { randomUUID } from 'node:crypto';
import * as database from '../database.mts';
import { isFile, isRecord } from '../files.mts';
import * as requestReceipts from '../request-receipts.mts';
import { JSONResponse } from './http.mts';

export interface SqlConnectionLike {
  exec(sql: string): unknown;
  prepare(sql: string): { run(...params: unknown[]): unknown };
}

export interface WorkflowReceiptTrack {
  scope: string;
  key: string;
  attemptToken: string;
}

export interface WorkflowReceiptResult {
  track: WorkflowReceiptTrack | null;
  earlyResponse: JSONResponse | null;
  errorCode?: string;
  errorMsg?: string;
}

export interface HttpRequestBodyLike {
  body(): Promise<Buffer | Uint8Array | null | undefined>;
}

export interface HttpResponseContentLike {
  status_code?: number;
  content?: Buffer | Uint8Array | null;
}

export const _workflowTableReady = new Set<string>();

export function ensureWorkflowRequestsTable(): void {
  const dbFile = database.databasePath();
  if (_workflowTableReady.has(dbFile) && isFile(dbFile)) return;
  const exists = database.withConnection((conn) => database.hasTable(conn, 'workflow_requests'));
  if (!exists) {
    database.withConnection((conn) => {
      conn.exec(requestReceipts.SCHEMA);
    });
    database.init();
  }
  _workflowTableReady.add(dbFile);
}

export const WORKFLOW_DIRECT_ACTIONS: Readonly<Record<string, string>> = Object.freeze({
  '/api/plans/write': 'plan.write',
  '/api/plans/append': 'plan.append',
  '/api/scope/set': 'scope.set',
  '/api/cases/submit': 'case.submit',
  '/api/reports/build': 'report.build',
});

export function matchWorkflowReceiptAction(method: string, trimmedPath: string): string | null {
  if (method !== 'POST') return null;
  if (Object.hasOwn(WORKFLOW_DIRECT_ACTIONS, trimmedPath)) return WORKFLOW_DIRECT_ACTIONS[trimmedPath] ?? null;
  const projMatch = /^\/api\/projects\/[^/]+\/(cases\/submit|inventory\/scan|design\/generate|design\/review|design\/append|regression\/prepare)$/.exec(trimmedPath);
  if (projMatch && projMatch[1]) {
    return projMatch[1] === 'cases/submit' ? 'case.submit' : projMatch[1].replace('/', '.');
  }
  if (/^\/api\/runs\/[^/]+\/cancel$/.test(trimmedPath)) return 'run.cancel';
  if (/^\/api\/task-reports\/[^/]+\/retry$/.test(trimmedPath)) return 'report.retry';
  return null;
}

export async function beginWorkflowReceipt(
  request: HttpRequestBodyLike,
  trimmedPath: string,
  wfAction: string,
  hostSessionId: string,
  agentId: string,
): Promise<WorkflowReceiptResult> {
  let rawBuf: Buffer | Uint8Array | null | undefined = null;
  try {
    rawBuf = await request.body();
  } catch {
    return { track: null, earlyResponse: null };
  }
  if (!rawBuf?.length) return { track: null, earlyResponse: null };
  let parsedBody: unknown = null;
  try {
    parsedBody = JSON.parse(rawBuf.toString('utf8'));
  } catch {
    return { track: null, earlyResponse: null };
  }
function isObj(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}

  const rawKey = isObj(parsedBody) && typeof parsedBody.idempotency_key === 'string'
    ? parsedBody.idempotency_key.trim()
    : '';
  if (!rawKey || !isObj(parsedBody)) return { track: null, earlyResponse: null };

  const effectiveAgent = agentId && agentId !== 'main' ? agentId : '';
  const receiptScope = effectiveAgent
    ? JSON.stringify(['dsh', hostSessionId, effectiveAgent])
    : JSON.stringify(['dsh', hostSessionId]);
  const { idempotency_key: _dropKey, ...hashPayload } = parsedBody;
  const payloadForHash = { path: trimmedPath, body: hashPayload };
  ensureWorkflowRequestsTable();

  const attemptToken = randomUUID();
  try {
    const existing = database.withConnection((conn) =>
      database.transaction(conn, () => {
        if (wfAction === 'report.build') {
          const current = conn.prepare(
            'SELECT state, payload_hash, response FROM workflow_requests WHERE scope = ? AND request_key = ?',
          ).get(receiptScope, rawKey) as { state?: string; payload_hash?: string; response?: string | null } | undefined;
          if (current && current.state === 'pending') {
            return { state: 'pending' };
          }
          const fp = requestReceipts.digest({ action: wfAction, payload: payloadForHash });
          const journal = JSON.stringify({ attempt_token: attemptToken });
          conn.prepare(
            'INSERT INTO workflow_requests(scope,request_key,payload_hash,action,state,journal,created_at) VALUES(?,?,?,?,?,?,?) '
            + "ON CONFLICT(scope,request_key) DO UPDATE SET payload_hash=excluded.payload_hash,action=excluded.action,state='pending',journal=excluded.journal",
          ).run(receiptScope, rawKey, fp, wfAction, 'pending', journal, database.now());
          return null;
        }
        return requestReceipts.request(conn, receiptScope, rawKey, wfAction, payloadForHash, attemptToken);
      }),
    ) as { state?: string } | null;
    if (existing && existing.state === 'completed') {
      return {
        track: null,
        earlyResponse: new JSONResponse(requestReceipts.replay(existing), {
          status_code: 200,
          headers: { 'Cache-Control': 'no-store' },
        }),
      };
    }
    if (existing && existing.state === 'pending') {
      const msg = '相同幂等键的请求正在处理中，请稍后重试或查询回执';
      return {
        track: null,
        errorCode: 'idempotency_in_progress',
        errorMsg: msg,
        earlyResponse: new JSONResponse(
          { detail: msg, error: msg, code: 'idempotency_in_progress', details: { key: rawKey } },
          { status_code: 409, headers: { 'Cache-Control': 'no-store' } },
        ),
      };
    }
    return { track: { scope: receiptScope, key: rawKey, attemptToken }, earlyResponse: null };
  } catch (error: unknown) {
    if (isObj(error) && error.code === 'idempotency_conflict') {
      const msg = String(error.message ?? error);
      return {
        track: null,
        errorCode: 'idempotency_conflict',
        errorMsg: msg,
        earlyResponse: new JSONResponse(
          { detail: msg, error: msg, code: 'idempotency_conflict', details: error.details ?? {} },
          { status_code: 409, headers: { 'Cache-Control': 'no-store' } },
        ),
      };
    }
    throw error;
  }
}

export function clearPendingWorkflowReceipt(track: WorkflowReceiptTrack | null): void {
  if (!track) return;
  try {
    database.withConnection((conn) =>
      database.transaction(conn, () => {
        requestReceipts.clearPending(conn, track.scope, track.key, track.attemptToken);
      }),
    );
  } catch {
    // Ignore cleanup errors on degraded handles.
  }
}

export function finalizeWorkflowReceipt(
  track: WorkflowReceiptTrack | null,
  response: HttpResponseContentLike | null | undefined,
): void {
  if (!track) return;
  const status = response?.status_code ?? 200;
  if (status >= 200 && status < 300 && response?.content?.length) {
    try {
      const parsedOut: unknown = JSON.parse(response.content.toString('utf8'));
      database.withConnection((conn) =>
        database.transaction(conn, () => requestReceipts.receipt(conn, track.scope, track.key, parsedOut)),
      );
      return;
    } catch {
      // Fall through if response payload is non-JSON.
    }
  }
  if (status >= 400) {
    clearPendingWorkflowReceipt(track);
  }
}
