// Durable idempotency receipts and structured errors for host operations.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { now } from './database.mts';
import { hexId, sha256, stableJson } from './files.mts';

type Rec = Record<string, unknown>;

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS workflow_requests (
  scope TEXT NOT NULL, request_key TEXT NOT NULL, payload_hash TEXT NOT NULL,
  action TEXT NOT NULL, state TEXT NOT NULL, response TEXT, journal TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL, PRIMARY KEY(scope, request_key));
`;

export class WorkflowError extends Error {
  code: string;
  details: Rec;

  constructor(code: string, message: string, details: Rec = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export function packed(value: unknown): string {
  return stableJson(value);
}

export function digest(value: unknown): string {
  return sha256(packed(value));
}

export function identifier(prefix: string): string {
  return hexId(`${prefix}-`);
}

export function deadline(seconds: number): string {
  if (!Number.isInteger(seconds) || seconds <= 0) {
    throw new WorkflowError('validation_error', '租约秒数必须是正整数');
  }
  return new Date(Date.now() + seconds * 1000).toISOString().replace(/Z$/, '+00:00');
}

export function row(connection: DatabaseSync, table: string, identity: SQLInputValue): Rec {
  const found = connection.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(identity) as Rec | undefined;
  if (!found) throw new WorkflowError('not_found', '工作流记录不存在', { id: identity });
  return { ...found };
}

function readAttemptToken(journalRaw: unknown): string | null {
  if (typeof journalRaw !== 'string' || !journalRaw) return null;
  try {
    const parsed: unknown = JSON.parse(journalRaw);
    if (parsed && typeof parsed === 'object' && 'attempt_token' in parsed) {
      const token = (parsed as { attempt_token?: unknown }).attempt_token;
      return typeof token === 'string' && token ? token : null;
    }
  } catch {
    return null;
  }
  return null;
}

export function request(
  connection: DatabaseSync,
  scope: string,
  key: unknown,
  action: string,
  payload: unknown,
  attemptToken: string | null = null,
): Rec | null {
  if (typeof key !== 'string' || !key.trim()) {
    throw new WorkflowError('validation_error', '请提供稳定的 idempotency_key，重试时使用同一值');
  }
  const fingerprint = digest({ action, payload });
  const found = connection.prepare('SELECT * FROM workflow_requests WHERE scope = ? AND request_key = ?').get(scope, key) as Rec | undefined;
  if (found) {
    if (found.payload_hash !== fingerprint) {
      throw new WorkflowError('idempotency_conflict', '同一幂等键已经用于不同请求', { key });
    }
    return { ...found };
  }
  const journal = attemptToken ? JSON.stringify({ attempt_token: attemptToken }) : '{}';
  connection.prepare(
    'INSERT INTO workflow_requests(scope,request_key,payload_hash,action,state,journal,created_at) VALUES(?,?,?,?,?,?,?)',
  ).run(scope, key, fingerprint, action, 'pending', journal, now());
  return null;
}

export function clearPending(
  connection: DatabaseSync,
  scope: string,
  key: string,
  attemptToken: string | null = null,
): boolean {
  if (attemptToken) {
    const found = connection.prepare(
      'SELECT state, journal FROM workflow_requests WHERE scope = ? AND request_key = ?',
    ).get(scope, key) as { state?: unknown; journal?: unknown } | undefined;
    if (!found || found.state !== 'pending') return false;
    if (readAttemptToken(found.journal) !== attemptToken) return false;
  }
  const info = connection.prepare(
    "DELETE FROM workflow_requests WHERE scope = ? AND request_key = ? AND state = 'pending'",
  ).run(scope, key);
  return Number(info?.changes ?? 0) > 0;
}

export function receipt<T>(connection: DatabaseSync, scope: string, key: string, response: T): T {
  connection.prepare("UPDATE workflow_requests SET state = 'completed', response = ? WHERE scope = ? AND request_key = ?")
    .run(packed(response), scope, key);
  return response;
}

export function replay(found: Rec | null | undefined): unknown {
  return found && found.state === 'completed' ? JSON.parse(String(found.response)) : null;
}
