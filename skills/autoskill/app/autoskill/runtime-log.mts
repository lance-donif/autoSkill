// Compact, cross-process JSONL runtime log for root-cause diagnostics and task timelines.
import { textOrEmpty } from './core/text.mts';
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDirectory, isFile, isRecord, readJsonStrict } from './files.mts';
import { withFileLock } from './locking.mts';
import { workspace } from './paths.mts';
import { sessionId } from './task-context.mts';

export const MAX_BYTES = 2 * 1024 * 1024;
export const MAX_FILES = 3;
export const DEDUP_WINDOW_SECONDS = 60.0;
export const MAX_ERR_CHARS = 300;
export const MAX_TB_CHARS = 600;
export const LEVELS = Object.freeze({ info: 10, warn: 20, error: 30, off: 99 });
export const SENSITIVE_KEYS = new Set([
  'password', 'passwd', 'passwords', 'secret', 'secrets', 'token',
  'access_token', 'refresh_token', 'authorization', 'cookie', 'cookies',
  'set-cookie', 'api_key', 'apikey', 'x-api-key', 'x-auth-token',
  'x-access-token', 'session', 'sessionid', 'sid', 'credential', 'credentials',
]);

const AUTH_TEXT = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const JSON_SECRET_RE = /((["'])(?:password|passwd|passwords|token|access_token|refresh_token|secret|secrets|api_key|apikey|cookie|cookies|set-cookie|authorization|credential|credentials|x-api-key|x-auth-token|x-access-token|session|sessionid|sid)\2\s*:\s*(["']))((?:\\.|(?!\3)[^\\])*)\3/gi;
const HEADER_SECRET_RE = /\b(Cookie|Set-Cookie|X-Api-Key|X-Auth-Token|X-Access-Token|Authorization)\s*:\s*([^\r\n]+)/gi;
const KV_TEXT = /((?:["']?(?:password|passwd|passwords|token|access_token|refresh_token|secret|secrets|api_key|apikey|credential|credentials|authorization|x-api-key|x-auth-token|x-access-token|cookie|cookies|set-cookie|session|sessionid|sid)["']?\s*[:=]\s*["']?))((?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+|[^\s&'",};]+(?:=[^\s&'",};]+)?)/gi;
const WRAPPER_FLAGS = new Set(['--input-base', '--runtime-context', '--session', '--host-session']);
const GLOBAL_VALUED_FLAGS = new Set(['--root', '--workspace', '--format', '--output', '--project', '--env', '--account', '--profile', '--config']);
export type LogLevel = keyof typeof LEVELS;
type LogFields = Record<string, unknown>;
interface ErrorLike {
  name?: unknown;
  message?: unknown;
  stack?: unknown;
}
interface SecretCache {
  stamp: string;
  values: string[];
}
interface SanitizeOptions {
  mode?: string;
  keys?: Set<string>;
  root?: string;
}
interface BuildRecordOptions extends LogFields {
  exc?: ErrorLike | null;
}

const dedupState = new Map<string, [number, number]>();
const MAX_DEDUP_ENTRIES = 1024;
const MAX_SECRET_CACHE_PATHS = 32;
const secretCacheByFile = new Map<string, SecretCache>();

function fileStamp(file: string): string {
  try {
    if (!isFile(file)) return '';
    const st = statSync(file);
    return `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
  } catch {
    return '';
  }
}

function collectAccountPasswords(catalog: unknown, out: Set<string>): void {
  if (!isRecord(catalog) || !isRecord(catalog.accounts)) return;
  for (const account of Object.values(catalog.accounts)) {
    if (!isRecord(account)) continue;
    const pwd = account.password;
    if (typeof pwd === 'string' && pwd.length >= 4) out.add(pwd);
  }
}

function savedSecretLiterals(root = workspace()): string[] {
  try {
    const credFile = join(root, '.local', 'credentials.json');
    const accountsFile = join(root, '.local', 'platform-accounts.json');
    const dbFile = join(root, '.local', 'autoskill.db');
    const stamp = `${fileStamp(credFile)}|${fileStamp(accountsFile)}|${fileStamp(dbFile)}|${fileStamp(`${dbFile}-wal`)}`;
    if (stamp === '|||') return [];
    const cached = secretCacheByFile.get(root);
    if (cached && cached.stamp === stamp) {
      secretCacheByFile.delete(root);
      secretCacheByFile.set(root, cached);
      return cached.values;
    }
    const collected = new Set<string>();
    if (isFile(credFile)) {
      try {
        const parsed = readJsonStrict(credFile);
        if (isRecord(parsed)) {
          for (const val of Object.values(parsed)) {
            if (typeof val === 'string' && val.length >= 4) collected.add(val);
          }
        }
      } catch {
        // Ignore malformed credentials file while still scrubbing other sources.
      }
    }
    if (isFile(accountsFile)) {
      try {
        collectAccountPasswords(readJsonStrict(accountsFile), collected);
      } catch {
        // Ignore malformed platform-accounts.json.
      }
    }
    if (isFile(dbFile)) {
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
    if (secretCacheByFile.has(root)) secretCacheByFile.delete(root);
    secretCacheByFile.set(root, { stamp, values });
    while (secretCacheByFile.size > MAX_SECRET_CACHE_PATHS) {
      const oldest = secretCacheByFile.keys().next().value;
      if (oldest === undefined) break;
      secretCacheByFile.delete(oldest);
    }
    return values;
  } catch {
    return [];
  }
}

export function currentLevel(): LogLevel {
  const raw = String(process.env.AUTOSKILL_LOG_LEVEL ?? 'info').trim().toLowerCase();
  return Object.hasOwn(LEVELS, raw) ? (raw as LogLevel) : 'info';
}

export function logDir(root = workspace()): string {
  return join(root, '.local', 'logs');
}

export function logPath(root = workspace()): string {
  return join(logDir(root), 'runtime.jsonl');
}

export function iterFilesChronological(root = workspace()): string[] {
  const folder = logDir(root);
  const candidates: string[] = [];
  for (let index = MAX_FILES - 1; index > 0; index -= 1) {
    candidates.push(join(folder, `runtime.${index}.jsonl`));
  }
  candidates.push(join(folder, 'runtime.jsonl'));
  return candidates.filter((file) => isFile(file));
}

function shouldLog(level: string): boolean {
  const configured = LEVELS[currentLevel()];
  const target = (LEVELS as Record<string, number>)[level] ?? 10;
  return configured < LEVELS.off && target >= configured;
}

export function scrubText(value: unknown, limit: number | null = null, root = workspace()): string {
  let cleaned = String(value)
    .replace(AUTH_TEXT, '$1 [REDACTED]')
    .replace(JSON_SECRET_RE, '$1[REDACTED]$3')
    .replace(HEADER_SECRET_RE, '$1: [REDACTED]')
    .replace(KV_TEXT, '$1[REDACTED]');
  for (const secretVal of savedSecretLiterals(root)) {
    if (cleaned.includes(secretVal)) cleaned = cleaned.replaceAll(secretVal, '[REDACTED]');
  }
  if (limit !== null && cleaned.length > limit) {
    cleaned = `${cleaned.slice(0, Math.max(0, limit - 3))}...`;
  }
  return cleaned;
}

export function sanitizeSecrets(value: unknown, { mode = 'redact', keys = SENSITIVE_KEYS, root = workspace() }: SanitizeOptions = {}): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizeSecrets(item, { mode, keys, root }));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as LogFields)) {
      const sensitive = keys.has(String(key).toLowerCase());
      if (sensitive) {
        if (mode === 'strip') continue;
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeSecrets(item, { mode, keys, root });
      }
    }
    return out;
  }
  if (mode !== 'strip' && typeof value === 'string') return scrubText(value, null, root);
  return value;
}

export function redact(value: unknown, root = workspace()): unknown {
  return sanitizeSecrets(value, { mode: 'redact', root });
}

function stripWrapperFlags(argv: ArrayLike<unknown>): string[] {
  const tokens = Array.from(argv, (item) => String(item));
  const stripped: string[] = [];
  let skipNext = false;
  for (const token of tokens) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (WRAPPER_FLAGS.has(token)) {
      skipNext = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const flag = eq === -1 ? token : token.slice(0, eq);
      if (WRAPPER_FLAGS.has(flag)) continue;
    }
    stripped.push(token);
  }
  return stripped.length ? stripped : tokens;
}

function findCommandIndex(tokens: string[]): number {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i] ?? '';
    if (!tok.startsWith('-')) return i;
    if (tok.includes('=')) {
      i += 1;
      continue;
    }
    if (GLOBAL_VALUED_FLAGS.has(tok.toLowerCase())) {
      i += 2;
      continue;
    }
    i += 1;
  }
  return -1;
}

function isSensitiveFlagName(flagToken: string): boolean {
  if (flagToken === '-p') return true;
  const lower = flagToken.replace(/^-+/, '').toLowerCase();
  return lower === 'value' || SENSITIVE_KEYS.has(lower) || SENSITIVE_KEYS.has(lower.replaceAll('-', '_'));
}

export function safeArgv(argv: ArrayLike<unknown>, root = workspace()): string {
  const tokens = stripWrapperFlags(argv);
  const sanitized: string[] = [];
  let redactNext = false;
  const cmdIdx = findCommandIndex(tokens);
  const isSecretSet = cmdIdx >= 0 && tokens[cmdIdx] === 'secret' && tokens[cmdIdx + 1] === 'set';
  const browserActionIdx = cmdIdx >= 0 && tokens[cmdIdx] === 'browser'
    ? tokens.findIndex((token, idx) => idx > cmdIdx && !token.startsWith('-'))
    : -1;
  const isBrowserInput = browserActionIdx > 0
    && (tokens[browserActionIdx] === 'fill' || tokens[browserActionIdx] === 'type');
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? '';
    if (redactNext) {
      sanitized.push('[REDACTED]');
      redactNext = false;
      continue;
    }
    if (isSecretSet && index >= cmdIdx + 3) {
      sanitized.push('[REDACTED]');
      continue;
    }
    if (isBrowserInput && index >= browserActionIdx + 1 && !token.startsWith('-')) {
      const safeTarget = index === browserActionIdx + 1
        && (/^@e\d+$/.test(token) || /^(css|xpath|testid|text|label|placeholder|role)=/.test(token) || token.startsWith('#') || token.startsWith('.'));
      sanitized.push(safeTarget ? scrubText(token, null, root) : '[REDACTED]');
      continue;
    }
    if (token.startsWith('-') && token.includes('=')) {
      const eq = token.indexOf('=');
      const key = token.slice(0, eq);
      const val = token.slice(eq + 1);
      sanitized.push(isSensitiveFlagName(key) ? `${key}=[REDACTED]` : `${key}=${scrubText(val, null, root)}`);
      continue;
    }
    if (token.startsWith('-') && isSensitiveFlagName(token)) {
      sanitized.push(token);
      redactNext = true;
      continue;
    }
    sanitized.push(scrubText(token, null, root));
  }
  const text = sanitized.join(' ');
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

export function compactTb(exc: unknown): string {
  const errObj = isRecord(exc) ? (exc as ErrorLike) : null;
  if (!errObj?.stack) return '';
  const lines = String(errObj.stack).split('\n').slice(1).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return '';
  const autoskillLines = lines.filter((line) => line.replaceAll('\\', '/').includes('autoskill'));
  const chosen = (autoskillLines.length ? autoskillLines : lines).slice(-5);
  const chain = chosen.map((line) => {
    const match = /at\s+(?:(\S+)\s+\()?(.+?):(\d+):(\d+)\)?$/.exec(line);
    if (!match) return line;
    const fn = match[1] || '<anon>';
    const file = basename((match[2] ?? '').replace(/^file:\/\/\/?/, ''));
    return `${file}:${match[3]}:${fn}`;
  }).join(' -> ');
  return chain.length > MAX_TB_CHARS ? `${chain.slice(0, MAX_TB_CHARS - 3)}...` : chain;
}

export function elapsedMs(startedMs: number): number {
  return Math.max(0, Math.round(performance.now() - startedMs));
}

export function sinceIsoMs(isoStamp: unknown): number | null {
  if (!isoStamp) return null;
  const ms = Date.parse(String(isoStamp));
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.round(Date.now() - ms));
}

function rotateIfNeeded(target: string): void {
  if (!isFile(target)) return;
  try {
    if (statSync(target).size < MAX_BYTES) return;
    const folder = dirname(target);
    for (let index = MAX_FILES - 1; index > 0; index -= 1) {
      const src = index > 1 ? join(folder, `runtime.${index - 1}.jsonl`) : target;
      const dst = join(folder, `runtime.${index}.jsonl`);
      if (isFile(src)) renameSync(src, dst);
    }
  } catch {
    // Keep appending if another reader holds a rotated handle on Windows.
  }
}

function buildRecord(level: string, category: string, event: string, { exc = null, root = workspace(), ...fields }: BuildRecordOptions = {}): LogFields {
  const effectiveRoot = root ? String(root) : workspace();
  const record: LogFields = { ts: new Date().toISOString(), lvl: level, cat: category, ev: event, pid: process.pid };
  const sid = fields.session_id !== undefined ? fields.session_id : sessionId();
  if (sid) record.session_id = String(sid);
  for (const key of ['project_id', 'run_id', 'task_id', 'case_id', 'req', 'status', 'ms', 'code']) {
    if (Object.hasOwn(fields, key)) {
      const value = fields[key];
      if (value !== null && value !== undefined && value !== '') {
        record[key] = typeof value === 'string' ? scrubText(value, null, effectiveRoot) : value;
      }
      Reflect.deleteProperty(fields, key);
    }
  }
  Reflect.deleteProperty(fields, 'session_id');
  let err = fields.err;
  Reflect.deleteProperty(fields, 'err');
  if (!err && exc) {
    const name = exc.name || 'Error';
    err = exc.message ? `${name}: ${exc.message}` : name;
    if (!Object.hasOwn(record, 'code')) record.code = name;
  }
  if (err) record.err = scrubText(String(err), MAX_ERR_CHARS, effectiveRoot);
  const tb = fields.tb || compactTb(exc);
  Reflect.deleteProperty(fields, 'tb');
  if (tb) record.tb = tb;
  const meta = fields.meta;
  Reflect.deleteProperty(fields, 'meta');
  Reflect.deleteProperty(fields, 'ensure_local');
  const merged: LogFields = { ...(isRecord(meta) ? (meta as LogFields) : {}) };
  for (const [k, v] of Object.entries(fields)) {
    if (v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0) && !(isRecord(v) && Object.keys(v as LogFields).length === 0)) {
      merged[k] = v;
    }
  }
  if (Object.keys(merged).length) {
    const cleaned = redact(merged, effectiveRoot);
    const nonEmpty: LogFields = {};
    if (isRecord(cleaned)) {
      for (const [k, v] of Object.entries(cleaned as LogFields)) {
        if (v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0) && !(isRecord(v) && Object.keys(v as LogFields).length === 0)) {
          nonEmpty[k] = v;
        }
      }
    }
    if (Object.keys(nonEmpty).length) record.meta = nonEmpty;
  }
  return record;
}

export function emit(level: string, category: string, event: string, options: BuildRecordOptions = {}): void {
  if (!shouldLog(level)) return;
  try {
    const root = options.root ? String(options.root) : workspace();
    const localRoot = join(root, '.local');
    if (!options.ensure_local && !isDirectory(localRoot)) return;
    const folder = logDir(root);
    mkdirSync(folder, { recursive: true });
    const cleanedOptions: BuildRecordOptions = { ...options, root };
    const record = buildRecord(level, category, event, cleanedOptions);
    const line = JSON.stringify(record) + '\n';
    const target = join(folder, 'runtime.jsonl');
    withFileLock(join(folder, '.write.lock'), () => {
      rotateIfNeeded(target);
      appendFileSync(target, line, 'utf8');
    }, root);
  } catch {
    // Fail open on logging errors.
  }
}

export function emitDedup(level: string, category: string, event: string, options: BuildRecordOptions = {}): void {
  if (!shouldLog(level)) return;
  const { exc = null, key = null, ...rest } = options;
  const rawKey = String(key || (exc ? (exc.name || 'Error') : textOrEmpty(rest.err))).slice(0, 80);
  const dedupKey = `${category}\0${event}\0${rawKey}`;
  const nowSec = performance.now() / 1000;
  let suppressed = 0;
  const prev = dedupState.get(dedupKey);
  if (prev) {
    const [lastAt, count] = prev;
    if (nowSec - lastAt < DEDUP_WINDOW_SECONDS) {
      dedupState.set(dedupKey, [lastAt, count + 1]);
      return;
    }
    suppressed = count;
  }
  if (dedupState.size >= MAX_DEDUP_ENTRIES && !dedupState.has(dedupKey)) {
    for (const [k, [ts]] of dedupState.entries()) {
      if (nowSec - ts >= DEDUP_WINDOW_SECONDS) dedupState.delete(k);
    }
    while (dedupState.size >= MAX_DEDUP_ENTRIES) {
      const oldest = dedupState.keys().next().value;
      if (oldest === undefined) break;
      dedupState.delete(oldest);
    }
  }
  dedupState.set(dedupKey, [nowSec, 0]);
  if (suppressed) {
    rest.meta = { ...(isRecord(rest.meta) ? (rest.meta as LogFields) : {}), suppressed };
  }
  emit(level, category, event, { exc, ...rest });
}

export function info(category: string, event: string, fields: BuildRecordOptions = {}): void {
  emit('info', category, event, fields);
}

export function warn(category: string, event: string, fields: BuildRecordOptions = {}): void {
  emit('warn', category, event, fields);
}

export function error(category: string, event: string, fields: BuildRecordOptions = {}): void {
  emit('error', category, event, fields);
}

export function exportBytes(root = workspace()): Buffer {
  const chunks: Buffer[] = [];
  for (const file of iterFilesChronological(root)) {
    try {
      let data: Buffer = readFileSync(file);
      if (data.length) {
        if (data[data.length - 1] !== 0x0a) data = Buffer.concat([data, Buffer.from('\n')]);
        chunks.push(data);
      }
    } catch {
      // Ignore transient rotation races.
    }
  }
  return Buffer.concat(chunks);
}

interface MatchFilters {
  minRank: number;
  category: string | null;
  runId: string | null;
  projectId: string | null;
  sessionIdFilter: string | null;
  since: string | null;
}

function matchesEntry(entry: LogFields, { minRank, category, runId, projectId, sessionIdFilter, since }: MatchFilters): boolean {
  const lvl = String(entry.lvl ?? 'info');
  if (((LEVELS as Record<string, number>)[lvl] ?? 10) < minRank) return false;
  if (category && entry.cat !== category) return false;
  if (runId && entry.run_id !== runId) return false;
  if (projectId && entry.project_id !== projectId) return false;
  if (sessionIdFilter && entry.session_id !== sessionIdFilter) return false;
  if (since) {
    const entryTs = textOrEmpty(entry.ts);
    const entryMs = Date.parse(entryTs);
    const sinceMs = Date.parse(since);
    if (Number.isFinite(entryMs) && Number.isFinite(sinceMs)) {
      if (entryMs < sinceMs) return false;
    } else if (entryTs < since) {
      return false;
    }
  }
  return true;
}

interface ReadEntriesOptions {
  tail?: number | null;
  level?: string | null;
  category?: string | null;
  runId?: string | null;
  projectId?: string | null;
  sessionId?: string | null;
  since?: string | null;
  root?: string;
}

export function readEntries({
  tail = 100, level = null, category = null, runId = null, projectId = null, sessionId: sessionIdFilter = null, since = null, root = workspace(),
}: ReadEntriesOptions = {}) {
  const files = iterFilesChronological(root);
  const minRank = (LEVELS as Record<string, number>)[(level || '').toLowerCase()] ?? 0;
  const matched: LogFields[] = [];
  let totalBytes = 0;
  for (const file of files) {
    try {
      totalBytes += statSync(file).size;
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      for (const raw of lines) {
        if (!raw.trim()) continue;
        let entry: unknown;
        try { entry = JSON.parse(raw); } catch { continue; }
        if (isRecord(entry)) {
          const rec = entry as LogFields;
          if (matchesEntry(rec, { minRank, category, runId, projectId, sessionIdFilter, since })) {
            matched.push(rec);
          }
        }
      }
    } catch {
      // Ignore unreadable rotated log.
    }
  }
  const count = tail ? Math.max(1, tail) : 100;
  return {
    path: logPath(root),
    size_bytes: totalBytes,
    files: files.length,
    level: currentLevel(),
    total_matched: matched.length,
    entries: matched.slice(-count),
  };
}

interface SliceOptions {
  startedAt?: unknown;
  finishedAt?: unknown;
  limit?: number;
  root?: string;
}

export function sliceForRun(
  runId: string,
  startedAt: unknown = null,
  finishedAt: unknown = null,
  options: SliceOptions = {},
): LogFields[] {
  let startVal: unknown = startedAt;
  let endVal: unknown = finishedAt;
  let opts: SliceOptions = options;
  if (isRecord(startedAt)) {
    opts = startedAt as SliceOptions;
    startVal = opts.startedAt ?? null;
    endVal = opts.finishedAt ?? null;
  }
  const limit = opts.limit ?? 200;
  const root = opts.root ?? workspace();
  const startMs = startVal ? Date.parse(String(startVal)) : NaN;
  const endMs = endVal ? Date.parse(String(endVal)) : Date.now();
  const windowStart = Number.isFinite(startMs) ? startMs - 30_000 : null;
  const windowEnd = (Number.isFinite(endMs) ? endMs : Date.now()) + 10_000;
  const selected: LogFields[] = [];
  for (const file of iterFilesChronological(root)) {
    try {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      for (const raw of lines) {
        if (!raw.trim()) continue;
        let entry: unknown;
        try { entry = JSON.parse(raw); } catch { continue; }
        if (!isRecord(entry)) continue;
        const rec = entry as LogFields;
        if (rec.run_id === runId) {
          selected.push(rec);
          continue;
        }
        if ((rec.lvl === 'warn' || rec.lvl === 'error') && windowStart !== null) {
          const tsMs = rec.ts ? Date.parse(String(rec.ts)) : NaN;
          if (Number.isFinite(tsMs) && tsMs >= windowStart && tsMs <= windowEnd) {
            selected.push(rec);
          }
        }
      }
    } catch {
      // Ignore transient errors.
    }
  }
  return selected.slice(-limit);
}

export const elapsed_ms = elapsedMs;
