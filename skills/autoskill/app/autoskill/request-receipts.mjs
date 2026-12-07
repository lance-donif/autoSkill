// Durable idempotency receipts and structured errors for host operations.
import { createHash, randomUUID } from 'node:crypto';
import { now } from './database.mjs';
import { stableJson } from './files.mjs';

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS workflow_requests (
  scope TEXT NOT NULL, request_key TEXT NOT NULL, payload_hash TEXT NOT NULL,
  action TEXT NOT NULL, state TEXT NOT NULL, response TEXT, journal TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL, PRIMARY KEY(scope, request_key));
`;

export class WorkflowError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export function packed(value) {
  return stableJson(value);
}

export function digest(value) {
  return createHash('sha256').update(packed(value), 'utf8').digest('hex');
}

export function identifier(prefix) {
  return `${prefix}-${randomUUID().replaceAll('-', '')}`;
}

export function deadline(seconds) {
  if (!Number.isInteger(seconds) || seconds <= 0) {
    throw new WorkflowError('validation_error', '租约秒数必须是正整数');
  }
  return new Date(Date.now() + seconds * 1000).toISOString().replace(/Z$/, '+00:00');
}

export function row(connection, table, identity) {
  const found = connection.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(identity);
  if (!found) throw new WorkflowError('not_found', '工作流记录不存在', { id: identity });
  return { ...found };
}

export function request(connection, scope, key, action, payload) {
  if (typeof key !== 'string' || !key.trim()) {
    throw new WorkflowError('validation_error', '请提供稳定的 idempotency_key，重试时使用同一值');
  }
  const fingerprint = digest({ action, payload });
  const found = connection.prepare('SELECT * FROM workflow_requests WHERE scope = ? AND request_key = ?').get(scope, key);
  if (found) {
    if (found.payload_hash !== fingerprint) {
      throw new WorkflowError('idempotency_conflict', '同一幂等键已经用于不同请求', { key });
    }
    return { ...found };
  }
  connection.prepare(
    'INSERT INTO workflow_requests(scope,request_key,payload_hash,action,state,created_at) VALUES(?,?,?,?,?,?)',
  ).run(scope, key, fingerprint, action, 'pending', now());
  return null;
}

export function receipt(connection, scope, key, response) {
  connection.prepare("UPDATE workflow_requests SET state = 'completed', response = ? WHERE scope = ? AND request_key = ?")
    .run(packed(response), scope, key);
  return response;
}

export function replay(found) {
  return found && found.state === 'completed' ? JSON.parse(found.response) : null;
}
