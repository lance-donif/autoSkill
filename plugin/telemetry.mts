// Zero-dependency DSH plugin telemetry mirror sharing schema autoskill.tool_telemetry.v1.
// Delegates to app telemetry.mts once loaded; keeps a locked monotonic-segment sync fallback.
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative } from 'node:path';
import { defaultWorkspace, skillAppModuleUrl } from './data-root.mts';
import { redact, scrubText, withFallbackLock } from './runtime-log.mts';

export const TELEMETRY_SCHEMA_ID = 'autoskill.tool_telemetry.v1' as const;
export const TELEMETRY_SCHEMA_V = 1 as const;
export const TOKEN_ESTIMATOR = 'utf8_class_v1' as const;
export const DEFAULT_MAX_SEGMENT_BYTES = 64 * 1024 * 1024;
export const MAX_FAILURE_REASON_CHARS = 300;

export const TELEMETRY_HOPS = ['plugin', 'cli', 'http', 'script', 'substep'] as const;
export type TelemetryHop = (typeof TELEMETRY_HOPS)[number];

export interface PluginTelemetryInput {
  seq?: number;
  ts?: string;
  started_at?: string;
  call_id?: string;
  parent_call_id?: string | null;
  hop?: TelemetryHop;
  run_id?: string | null;
  session_id?: string | null;
  host_session_id?: string | null;
  task_session_id?: string | null;
  agent_id?: string | null;
  project_id?: string | null;
  phase?: string | null;
  round?: number | null;
  tool: string;
  operation?: string | null;
  action?: string | null;
  request_id?: string | null;
  duration_ms?: number;
  backend_ms?: number;
  input_text?: string;
  output_text?: string;
  raw_output_text?: string;
  input_bytes?: number;
  output_bytes?: number;
  raw_output_bytes?: number;
  est_input_tokens?: number;
  est_output_tokens?: number;
  est_raw_output_tokens?: number;
  cum_est_tokens?: number;
  peak_context_est_tokens?: number;
  host_tokens?: number | null;
  context_used_tokens?: number | null;
  context_window_tokens?: number | null;
  budget_strategy?: string | null;
  ok: boolean;
  exit_code?: number | null;
  http_status?: number | null;
  error_code?: string | null;
  failure_reason?: unknown;
  retry_of?: string | null;
  retry_of_seq?: number | null;
  retry_count?: number;
  target_key?: string | null;
  truncated?: boolean;
  artifact_ref?: string;
}

export interface PluginTelemetryOptions {
  root?: string;
  filePath?: string;
  env?: NodeJS.ProcessEnv;
  maxSegmentBytes?: number;
  autoRetry?: boolean;
  runId?: string | null;
  sessionId?: string | null;
}

interface AppTelemetryModule {
  recordToolTelemetry: (entry: PluginTelemetryInput, options?: PluginTelemetryOptions) => Record<string, unknown> | null;
  offloadTelemetryArtifact?: (callId: string, payload: unknown, options?: PluginTelemetryOptions) => string | null;
}

const MAX_RETRY_SCOPES = 128;
const MAX_RETRY_KEYS = 512;
const MAX_TRACKED_PATHS = 64;
const MAX_TRACKED_SESSIONS = 128;

interface RetryRecord {
  firstCallId: string;
  firstSeq: number;
  count: number;
  lastOk: boolean;
  scopeKey: string;
}

interface SessionCounters {
  cumEstTokens: number;
  peakEstTokens: number;
}

let appTelemetry: AppTelemetryModule | null = null;
let appTelemetryPromise: Promise<void> | null = null;
let droppedEvents = 0;

const seqByPath = new Map<string, number>();
const sessionCounters = new Map<string, SessionCounters>();
const retryKeys = new Map<string, RetryRecord>();
const retryScopes = new Set<string>();

function ensureAppTelemetry(): void {
  if (appTelemetry || appTelemetryPromise) return;
  try {
    appTelemetryPromise = import(skillAppModuleUrl('telemetry.mts'))
      .then((mod: unknown) => {
        if (
          typeof mod === 'object'
          && mod !== null
          && 'recordToolTelemetry' in mod
          && typeof (mod as { recordToolTelemetry?: unknown }).recordToolTelemetry === 'function'
        ) {
          appTelemetry = mod as AppTelemetryModule;
        }
      })
      .catch(() => {
        appTelemetry = null;
      });
  } catch {
    appTelemetryPromise = Promise.resolve();
  }
}

ensureAppTelemetry();

function strOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function nonNegInt(value: unknown, fallback = 0): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.round(num);
}

function finiteOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : null;
}

function sanitizeFileStem(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '');
  return cleaned ? cleaned.slice(0, 96) : 'default';
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function touchMap<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x7f) ascii += 1;
    else {
      nonAscii += 1;
    }
  }
  return (ascii > 0 ? Math.ceil(ascii / 4) : 0) + (nonAscii > 0 ? Math.ceil(nonAscii / 1.5) : 0);
}

export function resolvePluginTelemetryPath(options: {
  root?: string;
  runId?: string | null;
  sessionId?: string | null;
  env?: NodeJS.ProcessEnv;
} = {}): string {
  const env = options.env ?? process.env;
  const override = strOrNull(env.AUTOSKILL_TELEMETRY_PATH) ?? strOrNull(env.AUTOSKILL_TELEMETRY_FILE);
  if (override) return override;
  const root = options.root ?? defaultWorkspace(env);
  const id = strOrNull(options.runId) ?? strOrNull(options.sessionId) ?? 'default';
  return join(root, '.local', 'telemetry', `${sanitizeFileStem(id)}.jsonl`);
}

function fileSizeOrZero(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

function resolveWriteSegment(basePath: string, maxSegmentBytes: number): string {
  const limit = Math.max(128, Math.floor(maxSegmentBytes));
  if (!existsSync(basePath) || fileSizeOrZero(basePath) < limit) return basePath;
  const dir = dirname(basePath);
  const ext = extname(basePath) || '.jsonl';
  const fileName = basename(basePath);
  const stem = ext && fileName.endsWith(ext) ? fileName.slice(0, -ext.length) : fileName;
  const pattern = new RegExp(`^${escapeRegExp(stem)}\\.part-(\\d+)${escapeRegExp(ext)}$`);
  let maxPart = 0;
  try {
    for (const name of readdirSync(dir)) {
      const m = pattern.exec(name);
      if (!m?.[1]) continue;
      const n = Number.parseInt(m[1], 10);
      if (Number.isInteger(n) && n > maxPart) maxPart = n;
    }
  } catch {
    return basePath;
  }
  const formatPart = (n: number): string => join(dir, `${stem}.part-${String(n).padStart(4, '0')}${ext}`);
  if (maxPart === 0) return formatPart(1);
  const current = formatPart(maxPart);
  return fileSizeOrZero(current) < limit ? current : formatPart(maxPart + 1);
}

function recordFallback(entry: PluginTelemetryInput, options: PluginTelemetryOptions = {}): Record<string, unknown> | null {
  try {
    const env = options.env ?? process.env;
    const hasExplicitSink = Boolean(
      options.filePath
      || options.root
      || strOrNull(env.AUTOSKILL_TELEMETRY_PATH)
      || strOrNull(env.AUTOSKILL_TELEMETRY_FILE)
      || strOrNull(env.AUTOSKILL_WORKSPACE),
    );
    const root = options.root ?? defaultWorkspace(env);
    if (!hasExplicitSink && !existsSync(join(root, '.local'))) {
      return null;
    }
    const targetPath = options.filePath ?? resolvePluginTelemetryPath({
      root,
      runId: entry.run_id,
      sessionId: entry.session_id ?? entry.host_session_id ?? entry.task_session_id,
      env,
    });
    const nowIso = new Date().toISOString();
    const seq = (seqByPath.get(targetPath) ?? 0) + 1;
    touchMap(seqByPath, targetPath, seq, MAX_TRACKED_PATHS);

    const callId = strOrNull(entry.call_id) ?? randomUUID();
    const hop: TelemetryHop = entry.hop && TELEMETRY_HOPS.includes(entry.hop) ? entry.hop : 'plugin';
    const operation = strOrNull(entry.operation) ?? strOrNull(entry.action) ?? 'default';
    const action = strOrNull(entry.action) ?? operation;
    const hostSessionId = strOrNull(entry.host_session_id);
    const taskSessionId = strOrNull(entry.task_session_id);
    const sessionId = strOrNull(entry.session_id) ?? hostSessionId ?? taskSessionId;
    const requestId = strOrNull(entry.request_id);

    const inputText = typeof entry.input_text === 'string' ? entry.input_text : '';
    const outputText = typeof entry.output_text === 'string' ? entry.output_text : '';
    const rawOutputText = typeof entry.raw_output_text === 'string' ? entry.raw_output_text : outputText;
    const inputBytes = entry.input_bytes !== undefined ? nonNegInt(entry.input_bytes) : Buffer.byteLength(inputText, 'utf8');
    const outputBytes = entry.output_bytes !== undefined ? nonNegInt(entry.output_bytes) : Buffer.byteLength(outputText, 'utf8');
    const rawOutputBytes = entry.raw_output_bytes !== undefined ? nonNegInt(entry.raw_output_bytes) : Math.max(outputBytes, Buffer.byteLength(rawOutputText, 'utf8'));

    const estInputTokens = entry.est_input_tokens !== undefined
      ? nonNegInt(entry.est_input_tokens)
      : (inputText ? estimateTokens(inputText) : (inputBytes > 0 ? Math.ceil(inputBytes / 4) : 0));
    const estOutputTokens = entry.est_output_tokens !== undefined
      ? nonNegInt(entry.est_output_tokens)
      : (outputText ? estimateTokens(outputText) : (outputBytes > 0 ? Math.ceil(outputBytes / 4) : 0));
    const estRawOutputTokens = entry.est_raw_output_tokens !== undefined
      ? nonNegInt(entry.est_raw_output_tokens)
      : (rawOutputText ? estimateTokens(rawOutputText) : (rawOutputBytes > 0 ? Math.ceil(rawOutputBytes / 4) : estOutputTokens));

    const hostTokens = finiteOrNull(entry.host_tokens ?? entry.context_used_tokens);
    const sessionKey = `${targetPath}\0${sessionId ?? 'default'}`;
    const prev = sessionCounters.get(sessionKey) ?? { cumEstTokens: 0, peakEstTokens: 0 };
    const cum = entry.cum_est_tokens !== undefined ? nonNegInt(entry.cum_est_tokens) : prev.cumEstTokens + estInputTokens + estOutputTokens;
    const peak = Math.max(prev.peakEstTokens, cum, hostTokens ?? 0, entry.peak_context_est_tokens !== undefined ? nonNegInt(entry.peak_context_est_tokens) : 0);
    touchMap(sessionCounters, sessionKey, { cumEstTokens: cum, peakEstTokens: peak }, MAX_TRACKED_SESSIONS);

    let retryOf = strOrNull(entry.retry_of);
    let retryOfSeq = finiteOrNull(entry.retry_of_seq);
    let retryCount = nonNegInt(entry.retry_count ?? 0);
    if (options.autoRetry !== false && retryOf === null && retryCount === 0) {
      const scopeKey = `${strOrNull(entry.run_id) ?? ''}|${sessionId ?? 'default'}|${strOrNull(entry.agent_id) ?? 'main'}`;
      if (retryScopes.has(scopeKey)) {
        retryScopes.delete(scopeKey);
      }
      retryScopes.add(scopeKey);
      while (retryScopes.size > MAX_RETRY_SCOPES) {
        const oldest = retryScopes.values().next().value;
        if (oldest === undefined) break;
        retryScopes.delete(oldest);
        for (const [k, rec] of retryKeys.entries()) {
          if (rec.scopeKey === oldest) retryKeys.delete(k);
        }
      }
      const targetKey = strOrNull(entry.target_key);
      const keys: string[] = [];
      if (requestId && entry.tool === 'autoskill_task') {
        keys.push(`${scopeKey}\0req\0${requestId}`);
      }
      if (targetKey) {
        keys.push(`${scopeKey}\0op\0${entry.tool}\0${operation}\0${targetKey}`);
      }
      let matched: RetryRecord | null = null;
      for (const k of keys) {
        const prevRetry = retryKeys.get(k);
        if (prevRetry && (k.includes('\0req\0') || !prevRetry.lastOk)) {
          matched = prevRetry;
          break;
        }
      }
      if (matched) {
        retryOf = matched.firstCallId;
        retryOfSeq = matched.firstSeq;
        retryCount = matched.count + 1;
      }
      for (const k of keys) {
        if (entry.ok && !k.includes('\0req\0')) {
          retryKeys.delete(k);
          continue;
        }
        const prevRetry = retryKeys.get(k);
        touchMap(retryKeys, k, matched && (k.includes('\0req\0') || !entry.ok)
          ? { firstCallId: matched.firstCallId, firstSeq: matched.firstSeq, count: retryCount, lastOk: entry.ok, scopeKey }
          : { firstCallId: prevRetry?.firstCallId ?? callId, firstSeq: prevRetry?.firstSeq ?? seq, count: prevRetry ? prevRetry.count + 1 : 0, lastOk: entry.ok, scopeKey },
        MAX_RETRY_KEYS);
      }
    }

    const rawReason = entry.failure_reason;
    const failureReason = rawReason === null || rawReason === undefined
      ? null
      : scrubText(rawReason instanceof Error ? `${rawReason.name}: ${rawReason.message}` : String(rawReason), MAX_FAILURE_REASON_CHARS, root) || null;
    const targetKeyOut = strOrNull(entry.target_key);

    const record: Record<string, unknown> = {
      schema: TELEMETRY_SCHEMA_ID,
      schema_v: TELEMETRY_SCHEMA_V,
      seq,
      ts: strOrNull(entry.ts) ?? nowIso,
      started_at: strOrNull(entry.started_at) ?? strOrNull(entry.ts) ?? nowIso,
      call_id: callId,
      ...(strOrNull(entry.parent_call_id) ? { parent_call_id: strOrNull(entry.parent_call_id) } : {}),
      hop,
      run_id: strOrNull(entry.run_id),
      session_id: sessionId,
      host_session_id: hostSessionId,
      task_session_id: taskSessionId,
      agent_id: strOrNull(entry.agent_id),
      project_id: strOrNull(entry.project_id),
      phase: strOrNull(entry.phase),
      round: finiteOrNull(entry.round),
      tool: scrubText(entry.tool || 'unknown', 80, root),
      operation: scrubText(operation, 160, root),
      action: scrubText(action, 160, root),
      request_id: requestId,
      ...(targetKeyOut ? { target_key: scrubText(targetKeyOut, 160, root) } : {}),
      duration_ms: Math.max(0, Math.round((Number(entry.duration_ms ?? 0) || 0) * 100) / 100),
      ...(entry.backend_ms !== undefined && Number.isFinite(entry.backend_ms)
        ? { backend_ms: Math.max(0, Math.round(entry.backend_ms * 100) / 100) }
        : {}),
      input_bytes: inputBytes,
      raw_output_bytes: rawOutputBytes,
      output_bytes: outputBytes,
      est_input_tokens: estInputTokens,
      est_output_tokens: estOutputTokens,
      est_raw_output_tokens: estRawOutputTokens,
      token_estimator: TOKEN_ESTIMATOR,
      cum_est_tokens: cum,
      peak_context_est_tokens: peak,
      host_tokens: hostTokens,
      ...(entry.context_used_tokens !== undefined ? { context_used_tokens: finiteOrNull(entry.context_used_tokens) } : {}),
      ...(entry.context_window_tokens !== undefined ? { context_window_tokens: finiteOrNull(entry.context_window_tokens) } : {}),
      ...(entry.budget_strategy !== undefined ? { budget_strategy: strOrNull(entry.budget_strategy) } : {}),
      ok: Boolean(entry.ok),
      exit_code: finiteOrNull(entry.exit_code),
      ...(entry.http_status !== undefined ? { http_status: finiteOrNull(entry.http_status) } : {}),
      error_code: strOrNull(entry.error_code) ? scrubText(entry.error_code, 80, root) : null,
      failure_reason: failureReason,
      retry_of: retryOf,
      retry_of_seq: retryOfSeq,
      retry_count: retryCount,
      truncated: Boolean(entry.truncated),
      ...(strOrNull(entry.artifact_ref) ? { artifact_ref: strOrNull(entry.artifact_ref) } : {}),
    };
    const scrubbed = redact(record, root) as Record<string, unknown>;
    const dir = dirname(targetPath);
    mkdirSync(dir, { recursive: true });
    const line = `${JSON.stringify(scrubbed)}\n`;
    const maxBytes = options.maxSegmentBytes ?? DEFAULT_MAX_SEGMENT_BYTES;
    withFallbackLock(join(dir, '.telemetry.lock'), () => {
      const seg = resolveWriteSegment(targetPath, maxBytes);
      appendFileSync(seg, line, 'utf8');
    });
    return scrubbed;
  } catch {
    droppedEvents += 1;
    return null;
  }
}

export function recordPluginTelemetry(
  entry: PluginTelemetryInput,
  options: PluginTelemetryOptions = {},
): Record<string, unknown> | null {
  ensureAppTelemetry();
  if (appTelemetry) {
    try {
      return appTelemetry.recordToolTelemetry(entry, options);
    } catch { /* fall through to locked sync fallback only when delegate throws */ }
  }
  return recordFallback(entry, options);
}

export function offloadPluginTelemetryArtifact(
  callId: string,
  payload: unknown,
  options: PluginTelemetryOptions = {},
): string | null {
  ensureAppTelemetry();
  if (appTelemetry?.offloadTelemetryArtifact) {
    try {
      const ref = appTelemetry.offloadTelemetryArtifact(callId, payload, options);
      if (ref) return ref;
    } catch { /* fall through */ }
  }
  try {
    const env = options.env ?? process.env;
    const root = options.root ?? defaultWorkspace(env);
    const targetPath = options.filePath ?? resolvePluginTelemetryPath({
      root,
      runId: options.runId,
      sessionId: options.sessionId,
      env,
    });
    const baseDir = dirname(targetPath);
    const artifactsDir = join(baseDir, 'artifacts');
    mkdirSync(artifactsDir, { recursive: true });
    const fullPath = join(artifactsDir, `${sanitizeFileStem(callId)}.json`);
    const body = typeof payload === 'string' ? scrubText(payload, undefined, root) : JSON.stringify(redact(payload, root), null, 2);
    writeFileSync(fullPath, body, 'utf8');
    return relative(baseDir, fullPath).replaceAll('\\', '/');
  } catch {
    return null;
  }
}

export function getDroppedPluginTelemetryCount(): number {
  return droppedEvents;
}

export function resetPluginTelemetryStateForTest(): void {
  seqByPath.clear();
  sessionCounters.clear();
  retryKeys.clear();
  retryScopes.clear();
  droppedEvents = 0;
}
