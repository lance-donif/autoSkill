// Append compact JSONL runtime logs from the DSH plugin into the shared workspace log.
// Delegates to the app runtime-log module once loaded so rotation, .write.lock, and
// savedSecretLiterals() scrubbing stay centralized; keeps a minimal sync fallback during startup.
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { skillAppModuleUrl } from './data-root.mts';

export type RuntimeLogLevel = 'info' | 'warn' | 'error' | 'off';

export interface RuntimeLogFields {
  session_id?: string | null;
  project_id?: string | null;
  run_id?: string | null;
  task_id?: string | null;
  status?: string | number | null;
  ms?: number | null;
  code?: string | number | null;
  err?: unknown;
  meta?: Record<string, unknown> | null;
  [key: string]: unknown;
}

interface AppRuntimeLogModule {
  emit: (level: RuntimeLogLevel, category: string, event: string, fields: Record<string, unknown>) => void;
}

const LEVELS: Readonly<Record<string, number>> = { info: 10, warn: 20, error: 30, off: 99 };
const SENSITIVE_KEYS = new Set<string>([
  'password', 'passwd', 'passwords', 'secret', 'secrets', 'token',
  'access_token', 'refresh_token', 'authorization', 'cookie', 'cookies',
  'set-cookie', 'api_key', 'apikey', 'x-api-key', 'x-auth-token',
  'x-access-token', 'session', 'sessionid', 'sid', 'credential', 'credentials',
]);

let appRuntimeLog: AppRuntimeLogModule | null = null;
let appRuntimeLogPromise: Promise<void> | null = null;

function ensureAppRuntimeLog(): void {
  if (appRuntimeLog || appRuntimeLogPromise) return;
  try {
    appRuntimeLogPromise = import(skillAppModuleUrl('runtime-log.mts'))
      .then((mod: unknown) => {
        if (
          typeof mod === 'object'
          && mod !== null
          && 'emit' in mod
          && typeof (mod as { emit?: unknown }).emit === 'function'
        ) {
          appRuntimeLog = mod as AppRuntimeLogModule;
        }
      })
      .catch(() => {
        appRuntimeLog = null;
      });
  } catch {
    appRuntimeLogPromise = Promise.resolve();
  }
}

ensureAppRuntimeLog();

const MAX_FALLBACK_BYTES = 2 * 1024 * 1024;
const MAX_FALLBACK_FILES = 3;
const FALLBACK_LOCK_TIMEOUT_MS = 2000;
const FALLBACK_LOCK_STALE_MS = 10_000;
const MAX_SECRET_CACHE_PATHS = 32;
const lockPause = new Int32Array(new SharedArrayBuffer(4));
const secretLiteralCache = new Map<string, { stamp: string; values: string[] }>();
const AUTH_HEADER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const JSON_SECRET_RE = /((["'])(?:password|passwd|passwords|token|access_token|refresh_token|secret|secrets|api_key|apikey|cookie|cookies|set-cookie|authorization|credential|credentials|x-api-key|x-auth-token|x-access-token|session|sessionid|sid)\2\s*:\s*(["']))((?:\\.|(?!\3)[^\\])*)\3/gi;
const HEADER_SECRET_RE = /\b(Cookie|Set-Cookie|X-Api-Key|X-Auth-Token|X-Access-Token|Authorization)\s*:\s*([^\r\n]+)/gi;
const KV_SECRET_RE = /((?:["']?(?:password|passwd|passwords|token|access_token|refresh_token|secret|secrets|api_key|apikey|credential|credentials|authorization|x-api-key|x-auth-token|x-access-token|cookie|cookies|set-cookie|session|sessionid|sid)["']?\s*[:=]\s*["']?))((?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+|[^\s&'",};]+(?:=[^\s&'",};]+)?)/gi;

function fileStamp(file: string): string {
  try {
    const st = statSync(file);
    return `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
  } catch {
    return '';
  }
}

function collectAccountPasswords(value: unknown, out: Set<string>): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const accounts = (value as Record<string, unknown>).accounts;
  if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) return;
  for (const item of Object.values(accounts as Record<string, unknown>)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const pwd = (item as Record<string, unknown>).password;
    if (typeof pwd === 'string' && pwd.length >= 4) out.add(pwd);
  }
}

function loadSavedSecretLiterals(root?: string): string[] {
  if (!root) return [];
  try {
    const credFile = join(root, '.local', 'credentials.json');
    const accountsFile = join(root, '.local', 'platform-accounts.json');
    const dbFile = join(root, '.local', 'autoskill.db');
    const stamp = `${fileStamp(credFile)}|${fileStamp(accountsFile)}|${fileStamp(dbFile)}|${fileStamp(`${dbFile}-wal`)}`;
    if (stamp === '|||') return [];
    const cached = secretLiteralCache.get(root);
    if (cached && cached.stamp === stamp) {
      secretLiteralCache.delete(root);
      secretLiteralCache.set(root, cached);
      return cached.values;
    }
    const collected = new Set<string>();
    if (existsSync(credFile)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(credFile, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const v of Object.values(parsed as Record<string, unknown>)) {
            if (typeof v === 'string' && v.length >= 4) collected.add(v);
          }
        }
      } catch {
        // Ignore malformed credentials file while still scrubbing other sources.
      }
    }
    if (existsSync(accountsFile)) {
      try {
        collectAccountPasswords(JSON.parse(readFileSync(accountsFile, 'utf8')), collected);
      } catch {
        // Ignore malformed platform-accounts.json.
      }
    }
    if (existsSync(dbFile)) {
      let conn: DatabaseSync | null = null;
      try {
        conn = new DatabaseSync(dbFile, { readOnly: true, timeout: 1000 });
        const row = conn.prepare('SELECT payload FROM platform_account_catalog WHERE id=1').get() as { payload?: unknown } | undefined;
        if (typeof row?.payload === 'string' && row.payload) {
          collectAccountPasswords(JSON.parse(row.payload), collected);
        }
      } catch {
        // Ignore missing table or transient SQLite lock while logging.
      } finally {
        try { conn?.close(); } catch { /* ignore close error */ }
      }
    }
    const values = Array.from(collected).sort((a, b) => b.length - a.length);
    if (secretLiteralCache.has(root)) secretLiteralCache.delete(root);
    secretLiteralCache.set(root, { stamp, values });
    while (secretLiteralCache.size > MAX_SECRET_CACHE_PATHS) {
      const oldest = secretLiteralCache.keys().next().value;
      if (oldest === undefined) break;
      secretLiteralCache.delete(oldest);
    }
    return values;
  } catch {
    return [];
  }
}

export function scrubText(value: unknown, limit?: number, root?: string): string {
  let cleaned = String(value)
    .replace(AUTH_HEADER_RE, '$1 [REDACTED]')
    .replace(JSON_SECRET_RE, '$1[REDACTED]$3')
    .replace(HEADER_SECRET_RE, '$1: [REDACTED]')
    .replace(KV_SECRET_RE, '$1[REDACTED]');
  for (const secretVal of loadSavedSecretLiterals(root)) {
    if (cleaned.includes(secretVal)) cleaned = cleaned.replaceAll(secretVal, '[REDACTED]');
  }
  if (limit !== undefined && cleaned.length > limit) {
    cleaned = cleaned.slice(0, Math.max(0, limit - 3)) + '...';
  }
  return cleaned;
}

export function redact(value: unknown, root?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => redact(item, root));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SENSITIVE_KEYS.has(key.toLowerCase()) ? '[REDACTED]' : redact(item, root);
    }
    return out;
  }
  return typeof value === 'string' ? scrubText(value, undefined, root) : value;
}

interface LockPayload {
  pid?: unknown;
  token?: unknown;
  ts?: unknown;
}

function readLockPayload(lockFile: string): LockPayload | null {
  try {
    const text = readFileSync(lockFile, 'utf8').trim();
    if (!text) return null;
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as LockPayload) : null;
  } catch {
    return null;
  }
}

/** Cross-process exclusive lockfile helper (Win32 + Linux safe, owner-token verified, atomic stale eviction, bounded wait). */
export function withFallbackLock<T>(lockFile: string, fn: () => T, timeoutMs = FALLBACK_LOCK_TIMEOUT_MS): T {
  mkdirSync(dirname(lockFile), { recursive: true });
  const deadline = Date.now() + Math.max(50, timeoutMs);
  const token = randomUUID();
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lockFile, 'wx');
      const payload = JSON.stringify({ pid: process.pid, token, ts: Date.now() });
      writeSync(fd, payload, null, 'utf8');
    } catch (err: unknown) {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* ignore */ }
        fd = null;
      }
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EBUSY') throw err;
      try {
        const holder = readLockPayload(lockFile);
        const holderTs = typeof holder?.ts === 'number' ? holder.ts : null;
        // Only evict stale fallback locks carrying our JSON owner payload (never unlink 0-byte native OS lockfiles).
        if (holder && typeof holder.token === 'string' && holderTs !== null && Date.now() - holderTs > FALLBACK_LOCK_STALE_MS) {
          const tombstone = `${lockFile}.stale-${process.pid}-${randomUUID()}`;
          try {
            renameSync(lockFile, tombstone);
            const moved = readLockPayload(tombstone);
            if (moved?.token === holder.token) {
              try { unlinkSync(tombstone); } catch { /* ignore */ }
            } else if (!existsSync(lockFile)) {
              // Raced with a newer holder: restore tombstone so we never destroy a live lock.
              try {
                renameSync(tombstone, lockFile);
              } catch {
                try { unlinkSync(tombstone); } catch { /* ignore */ }
              }
            } else {
              try { unlinkSync(tombstone); } catch { /* ignore */ }
            }
          } catch {
            // Another contender won the eviction race or OS handle is active.
          }
        }
      } catch {
        // Ignore transient stat/read race; still fall through to deadline check + wait.
      }
      if (Date.now() >= deadline) {
        throw new Error(`fallback lock timeout: ${lockFile}`);
      }
      Atomics.wait(lockPause, 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } catch { /* ignore */ }
    try {
      const holder = readLockPayload(lockFile);
      if (holder?.token === token) {
        unlinkSync(lockFile);
      }
    } catch { /* ignore */ }
  }
}

function rotateFallbackIfNeeded(target: string): void {
  try {
    if (!existsSync(target) || statSync(target).size < MAX_FALLBACK_BYTES) return;
    const folder = dirname(target);
    for (let index = MAX_FALLBACK_FILES - 1; index > 0; index -= 1) {
      const src = index > 1 ? join(folder, `runtime.${index - 1}.jsonl`) : target;
      const dst = join(folder, `runtime.${index}.jsonl`);
      if (existsSync(src)) renameSync(src, dst);
    }
  } catch {
    // Keep appending if another reader holds a rotated handle on Windows.
  }
}

function emitFallback(workspace: string | undefined, level: RuntimeLogLevel, event: string, fields: RuntimeLogFields): void {
  const configured = (process.env.AUTOSKILL_LOG_LEVEL || 'info').trim().toLowerCase();
  const infoRank = LEVELS.info ?? 10;
  const offRank = LEVELS.off ?? 99;
  const minRank = LEVELS[configured] ?? infoRank;
  const rank = LEVELS[level] ?? infoRank;
  if (minRank >= offRank || rank < minRank) return;
  if (!workspace || !existsSync(join(workspace, '.local'))) return;
  try {
    const folder = join(workspace, '.local', 'logs');
    mkdirSync(folder, { recursive: true });
    const record: Record<string, unknown> = {
      ts: new Date().toISOString(),
      lvl: level,
      cat: 'plugin',
      ev: event,
      pid: process.pid,
    };
    for (const key of ['session_id', 'project_id', 'run_id', 'task_id', 'status', 'ms', 'code']) {
      const value = fields[key];
      if (value !== undefined && value !== null && value !== '') {
        record[key] = typeof value === 'string' ? scrubText(value, undefined, workspace) : value;
      }
    }
    if (fields.err) record.err = scrubText(fields.err, 300, workspace);
    if (fields.meta && typeof fields.meta === 'object' && Object.keys(fields.meta).length > 0) {
      record.meta = redact(fields.meta, workspace);
    }
    const line = JSON.stringify(record) + '\n';
    const target = join(folder, 'runtime.jsonl');
    withFallbackLock(join(folder, '.write.lock'), () => {
      rotateFallbackIfNeeded(target);
      appendFileSync(target, line, 'utf8');
    });
  } catch { /* fail-open: runtime logging must never break host plugin operations */ }
}

export function emitRuntimeLog(
  workspace: string | undefined,
  level: RuntimeLogLevel,
  event: string,
  fields: RuntimeLogFields = {},
): void {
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
