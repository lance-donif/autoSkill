// Append compact JSONL runtime logs from the DSH plugin into the shared workspace log.
// Delegates to the app runtime-log module once loaded so rotation, .write.lock, and
// savedSecretLiterals() scrubbing stay centralized; keeps a minimal sync fallback during startup.
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { skillAppModuleUrl } from './data-root.mjs';

const LEVELS = { info: 10, warn: 20, error: 30, off: 99 };
const SENSITIVE_KEYS = new Set([
  'password', 'passwd', 'secret', 'token', 'authorization',
  'cookie', 'set-cookie', 'api_key', 'apikey', 'credential', 'credentials',
]);

let appRuntimeLog = null;
let appRuntimeLogPromise = null;

function ensureAppRuntimeLog() {
  if (appRuntimeLog || appRuntimeLogPromise) return;
  try {
    appRuntimeLogPromise = import(skillAppModuleUrl('runtime-log.mjs'))
      .then((mod) => {
        if (typeof mod?.emit === 'function') appRuntimeLog = mod;
      })
      .catch(() => {
        appRuntimeLog = null;
      });
  } catch {
    appRuntimeLogPromise = Promise.resolve();
  }
}

ensureAppRuntimeLog();

function scrubText(value, limit) {
  let cleaned = String(value)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/((?:password|passwd|token|secret|api_key|apikey)=)([^\s&'"]+)/gi, '$1[REDACTED]');
  if (limit && cleaned.length > limit) cleaned = cleaned.slice(0, limit - 3) + '...';
  return cleaned;
}

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SENSITIVE_KEYS.has(key.toLowerCase()) ? '[REDACTED]' : redact(item);
    }
    return out;
  }
  return typeof value === 'string' ? scrubText(value) : value;
}

function emitFallback(workspace, level, event, fields) {
  const configured = (process.env.AUTOSKILL_LOG_LEVEL || 'info').trim().toLowerCase();
  const minRank = LEVELS[configured] ?? LEVELS.info;
  const rank = LEVELS[level] ?? LEVELS.info;
  if (minRank >= LEVELS.off || rank < minRank) return;
  if (!workspace || !existsSync(join(workspace, '.local'))) return;
  try {
    const folder = join(workspace, '.local', 'logs');
    mkdirSync(folder, { recursive: true });
    const record = { ts: new Date().toISOString(), lvl: level, cat: 'plugin', ev: event, pid: process.pid };
    for (const key of ['session_id', 'project_id', 'run_id', 'task_id', 'status', 'ms', 'code']) {
      const value = fields[key];
      if (value !== undefined && value !== null && value !== '') {
        record[key] = typeof value === 'string' ? scrubText(value) : value;
      }
    }
    if (fields.err) record.err = scrubText(fields.err, 300);
    if (fields.meta && typeof fields.meta === 'object' && Object.keys(fields.meta).length > 0) {
      record.meta = redact(fields.meta);
    }
    appendFileSync(join(folder, 'runtime.jsonl'), JSON.stringify(record) + '\n', 'utf8');
  } catch { /* fail-open: runtime logging must never break host plugin operations */ }
}

export function emitRuntimeLog(workspace, level, event, fields = {}) {
  ensureAppRuntimeLog();
  if (appRuntimeLog) {
    try {
      appRuntimeLog.emit(level, 'plugin', event, {
        ...fields,
        root: workspace,
        ...(fields.session_id !== undefined ? {} : { session_id: null }),
      });
      return;
    } catch { /* fall through to minimal sync fallback */ }
  }
  emitFallback(workspace, level, event, fields);
}
