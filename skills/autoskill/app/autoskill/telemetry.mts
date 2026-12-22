// Native, zero-dependency JSONL tool telemetry sink, token estimator, summary aggregator,
// and baseline-derived acceptance threshold calculator (schema: autoskill.tool_telemetry.v1).
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative } from 'node:path';
import { withFileLock } from './locking.mts';
import { workspace } from './paths.mts';
import { redact, scrubText } from './runtime-log.mts';

export const TELEMETRY_SCHEMA_ID = 'autoskill.tool_telemetry.v1' as const;
export const TELEMETRY_SCHEMA_V = 1 as const;
export const TOKEN_ESTIMATOR = 'utf8_class_v1' as const;
export const DEFAULT_MAX_SEGMENT_BYTES = 64 * 1024 * 1024;
export const MAX_FAILURE_REASON_CHARS = 300;
export const WILSON_Z_95 = 1.959963984540054;
export const MAD_NORMAL_SCALE = 1.4826;

export const TELEMETRY_HOPS = ['plugin', 'cli', 'http', 'script', 'substep'] as const;
export type TelemetryHop = (typeof TELEMETRY_HOPS)[number];

export interface TelemetryEvent {
  readonly schema: typeof TELEMETRY_SCHEMA_ID;
  readonly schema_v: typeof TELEMETRY_SCHEMA_V;
  readonly seq: number;
  readonly ts: string;
  readonly started_at: string;
  readonly call_id: string;
  readonly parent_call_id?: string;
  readonly hop: TelemetryHop;
  readonly run_id: string | null;
  readonly session_id: string | null;
  readonly host_session_id: string | null;
  readonly task_session_id: string | null;
  readonly agent_id: string | null;
  readonly project_id: string | null;
  readonly phase: string | null;
  readonly round: number | null;
  readonly tool: string;
  readonly operation: string;
  readonly action: string;
  readonly request_id: string | null;
  readonly target_key?: string | null;
  readonly duration_ms: number;
  readonly backend_ms?: number;
  readonly input_bytes: number;
  readonly raw_output_bytes: number;
  readonly output_bytes: number;
  readonly est_input_tokens: number;
  readonly est_output_tokens: number;
  readonly est_raw_output_tokens: number;
  readonly token_estimator: typeof TOKEN_ESTIMATOR;
  readonly cum_est_tokens: number;
  readonly peak_context_est_tokens: number;
  readonly host_tokens: number | null;
  readonly context_used_tokens?: number | null;
  readonly context_window_tokens?: number | null;
  readonly budget_strategy?: string | null;
  readonly ok: boolean;
  readonly exit_code: number | null;
  readonly http_status?: number | null;
  readonly error_code: string | null;
  readonly failure_reason: string | null;
  readonly retry_of: string | null;
  readonly retry_of_seq: number | null;
  readonly retry_count: number;
  readonly truncated: boolean;
  readonly artifact_ref?: string;
}

export interface TelemetryEventInput {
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

export interface RecordTelemetryOptions {
  root?: string;
  filePath?: string;
  env?: NodeJS.ProcessEnv;
  maxSegmentBytes?: number;
  autoRetry?: boolean;
}

export interface RoundTokenSummary {
  readonly round: number;
  readonly calls: number;
  readonly est_input_tokens: number;
  readonly est_output_tokens: number;
  readonly cumulative_est_tokens: number;
  readonly host_tokens: number | null;
}

export interface BloatCallEntry {
  readonly call_id: string;
  readonly seq: number;
  readonly tool: string;
  readonly operation: string;
  readonly output_bytes: number;
  readonly raw_output_bytes: number;
  readonly est_output_tokens: number;
  readonly truncated: boolean;
}

export interface SummarizeExtra {
  coverageRate?: number | null;
  coverageCovered?: number | null;
  coverageTotal?: number | null;
  coverageGapsRemaining?: number | null;
  replayPassRate?: number | null;
  replayPassed?: number;
  replayTotal?: number;
}

export interface TelemetrySummary {
  readonly total_calls: number;
  readonly ok_calls: number;
  readonly failed_calls: number;
  readonly retried_calls: number;
  readonly first_try_calls: number;
  readonly first_try_success_calls: number;
  readonly tool_success_rate: number;
  readonly tool_accuracy_rate: number;
  readonly validation_error_count: number;
  readonly validation_error_rate: number;
  readonly stale_ref_count: number;
  readonly stale_ref_rate: number;
  readonly retry_rate: number;
  readonly total_input_bytes: number;
  readonly total_raw_output_bytes: number;
  readonly total_output_bytes: number;
  readonly total_est_input_tokens: number;
  readonly total_est_output_tokens: number;
  readonly total_est_raw_output_tokens: number;
  readonly total_est_tokens: number;
  readonly compression_ratio: number;
  readonly per_round_tokens: RoundTokenSummary[];
  readonly peak_context_est_tokens: number;
  readonly peak_source: 'host_measured' | 'cumulative_est';
  readonly total_duration_ms: number;
  readonly phase_durations_ms: Record<string, number>;
  readonly tool_duration_p50_ms: number;
  readonly tool_duration_p95_ms: number;
  readonly op_output_bytes: Record<string, number[]>;
  readonly coverage_rate: number | null;
  readonly coverage_covered: number | null;
  readonly coverage_total: number | null;
  readonly coverage_gaps_remaining: number | null;
  readonly replay_pass_rate: number | null;
  readonly replay_passed: number;
  readonly replay_total: number;
  readonly top_bloat_calls: BloatCallEntry[];
}

export type UpperBoundBasis =
  | 'insufficient_baseline'
  | 'observed_max_single_or_pair_baseline'
  | 'zero_spread_baseline_max'
  | 'median_plus_t95_mad_pred';

export interface ThresholdBound {
  readonly upper: number;
  readonly basis: UpperBoundBasis;
  readonly sample_count: number;
  readonly median: number | null;
  readonly mad_sigma: number | null;
  readonly t_critical_95: number | null;
  readonly observed_max: number | null;
}

export interface RateBound {
  readonly bound: number;
  readonly successes: number;
  readonly total: number;
  readonly observed_rate: number;
  readonly direction: 'lower' | 'upper';
  readonly z: typeof WILSON_Z_95;
  readonly basis?: 'wilson_95' | 'empirical_min_no_denominator';
}

export interface AcceptanceThresholds {
  readonly status: 'derived' | 'insufficient_baseline';
  readonly baseline_runs: number;
  readonly token_estimator: typeof TOKEN_ESTIMATOR;
  readonly upper_bounds: {
    readonly total_est_tokens: ThresholdBound;
    readonly peak_context_est_tokens: ThresholdBound;
    readonly total_duration_ms: ThresholdBound;
    readonly tool_duration_p95_ms: ThresholdBound;
    readonly phase_durations_ms: Record<string, ThresholdBound>;
    readonly retry_rate: RateBound;
  };
  readonly lower_bounds: {
    readonly tool_accuracy_rate: RateBound;
    readonly tool_success_rate: RateBound;
    readonly coverage_rate: RateBound | null;
    readonly replay_pass_rate: RateBound | null;
  };
  readonly contract_invariants: {
    readonly max_remaining_reachable_gaps: 0;
    readonly basis: 'R2_contract';
  };
  readonly soft_output_bytes_cap: Record<string, number>;
  readonly warnings: string[];
}

// Two-sided 95% Student-t critical values (t_{0.975, df}) for df = 1..30; >30 falls back to WILSON_Z_95.
const T95_TABLE: Readonly<Record<number, number>> = Object.freeze({
  1: 12.7062, 2: 4.3027, 3: 3.1824, 4: 2.7764, 5: 2.5706,
  6: 2.4469, 7: 2.3646, 8: 2.306, 9: 2.2622, 10: 2.2281,
  11: 2.201, 12: 2.1788, 13: 2.1604, 14: 2.1448, 15: 2.1314,
  16: 2.1199, 17: 2.1098, 18: 2.1009, 19: 2.093, 20: 2.086,
  21: 2.0796, 22: 2.0739, 23: 2.0687, 24: 2.0639, 25: 2.0595,
  26: 2.0555, 27: 2.0518, 28: 2.0484, 29: 2.0452, 30: 2.0423,
});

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

const seqByPath = new Map<string, number>();
const sessionCounters = new Map<string, SessionCounters>();
const retryKeys = new Map<string, RetryRecord>();
const retryScopes = new Set<string>();
let droppedEvents = 0;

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

function strOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function scrubOptionalText(value: unknown, limit: number, root?: string): string | null {
  if (value === null || value === undefined) return null;
  const raw = value instanceof Error ? `${value.name}: ${value.message}` : String(value);
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return scrubText(trimmed, limit, root);
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Deterministic unicode-class token estimator: ceil(ascii/4) + ceil(nonAscii/1.5). */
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

/** Convenience helper returning both estimated input and output tokens plus byte lengths. */
export function estimateTokenPair(
  inputText: string,
  outputText: string,
): {
  input_bytes: number;
  output_bytes: number;
  est_input_tokens: number;
  est_output_tokens: number;
  token_estimator: typeof TOKEN_ESTIMATOR;
} {
  return {
    input_bytes: utf8Bytes(inputText),
    output_bytes: utf8Bytes(outputText),
    est_input_tokens: estimateTokens(inputText),
    est_output_tokens: estimateTokens(outputText),
    token_estimator: TOKEN_ESTIMATOR,
  };
}

export function resolveTelemetryPath(options: {
  root?: string;
  runId?: string | null;
  sessionId?: string | null;
  env?: NodeJS.ProcessEnv;
} = {}): string {
  const env = options.env ?? process.env;
  const override = strOrNull(env.AUTOSKILL_TELEMETRY_PATH) ?? strOrNull(env.AUTOSKILL_TELEMETRY_FILE);
  if (override) return override;
  const root = options.root ?? workspace();
  const id = strOrNull(options.runId) ?? strOrNull(options.sessionId) ?? 'default';
  return join(root, '.local', 'telemetry', `${sanitizeFileStem(id)}.jsonl`);
}

function segmentParts(basePath: string): { dir: string; stem: string; ext: string; pattern: RegExp } {
  const dir = dirname(basePath);
  const ext = extname(basePath) || '.jsonl';
  const fileName = basename(basePath);
  const stem = ext && fileName.endsWith(ext) ? fileName.slice(0, -ext.length) : fileName;
  const pattern = new RegExp(`^${escapeRegExp(stem)}\\.part-(\\d+)${escapeRegExp(ext)}$`);
  return { dir, stem, ext, pattern };
}

function fileSizeOrZero(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

function formatPartPath(dir: string, stem: string, partIndex: number, ext: string): string {
  return join(dir, `${stem}.part-${String(partIndex).padStart(4, '0')}${ext}`);
}

/** Monotonic non-destructive segment selection: base file -> .part-0001.jsonl -> .part-0002.jsonl ... */
function resolveWriteSegment(basePath: string, maxSegmentBytes: number): string {
  const limit = Math.max(128, Math.floor(maxSegmentBytes));
  if (!existsSync(basePath) || fileSizeOrZero(basePath) < limit) {
    return basePath;
  }
  const { dir, stem, ext, pattern } = segmentParts(basePath);
  let maxPart = 0;
  try {
    for (const name of readdirSync(dir)) {
      const m = pattern.exec(name);
      if (!m || !m[1]) continue;
      const n = Number.parseInt(m[1], 10);
      if (Number.isInteger(n) && n > maxPart) maxPart = n;
    }
  } catch {
    return basePath;
  }
  if (maxPart === 0) {
    return formatPartPath(dir, stem, 1, ext);
  }
  const currentPart = formatPartPath(dir, stem, maxPart, ext);
  return fileSizeOrZero(currentPart) < limit ? currentPart : formatPartPath(dir, stem, maxPart + 1, ext);
}

export function listTelemetrySegments(basePath: string): string[] {
  const { dir, pattern } = segmentParts(basePath);
  const parts: Array<{ index: number; path: string }> = [];
  if (existsSync(dir)) {
    try {
      for (const name of readdirSync(dir)) {
        const m = pattern.exec(name);
        if (!m || !m[1]) continue;
        const n = Number.parseInt(m[1], 10);
        if (Number.isInteger(n)) parts.push({ index: n, path: join(dir, name) });
      }
    } catch {
      // Ignore unreadable directory.
    }
  }
  parts.sort((a, b) => a.index - b.index);
  const out: string[] = [];
  if (existsSync(basePath)) out.push(basePath);
  for (const part of parts) {
    out.push(part.path);
  }
  return out;
}

export function readTelemetryEvents(basePath: string): TelemetryEvent[] {
  const events: TelemetryEvent[] = [];
  for (const file of listTelemetrySegments(basePath)) {
    try {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed: unknown = JSON.parse(line);
          if (parsed && typeof parsed === 'object' && (parsed as { schema_v?: unknown }).schema_v === 1) {
            events.push(parsed as TelemetryEvent);
          }
        } catch {
          // Skip malformed line without losing healthy events.
        }
      }
    } catch {
      // Ignore transient read errors.
    }
  }
  return events;
}

function evictRetryScopeIfNeeded(scopeKey: string): void {
  if (retryScopes.has(scopeKey)) {
    retryScopes.delete(scopeKey);
    retryScopes.add(scopeKey);
    return;
  }
  retryScopes.add(scopeKey);
  while (retryScopes.size > MAX_RETRY_SCOPES) {
    const oldestScope = retryScopes.values().next().value;
    if (oldestScope === undefined) break;
    retryScopes.delete(oldestScope);
    for (const [k, rec] of retryKeys.entries()) {
      if (rec.scopeKey === oldestScope) retryKeys.delete(k);
    }
  }
}

function lookupRetry(
  scopeKey: string,
  keys: string[],
  callId: string,
  seq: number,
  ok: boolean,
): { retryOf: string | null; retryOfSeq: number | null; retryCount: number } {
  evictRetryScopeIfNeeded(scopeKey);
  let matched: RetryRecord | null = null;
  for (const key of keys) {
    const prev = retryKeys.get(key);
    if (prev) {
      if (key.includes('\0req\0') || !prev.lastOk) {
        matched = prev;
        break;
      }
    }
  }
  const retryOf = matched ? matched.firstCallId : null;
  const retryOfSeq = matched ? matched.firstSeq : null;
  const retryCount = matched ? matched.count + 1 : 0;
  for (const key of keys) {
    if (ok && !key.includes('\0req\0')) {
      retryKeys.delete(key);
      continue;
    }
    const prev = retryKeys.get(key);
    const updated: RetryRecord = matched && (key.includes('\0req\0') || !ok)
      ? { firstCallId: matched.firstCallId, firstSeq: matched.firstSeq, count: retryCount, lastOk: ok, scopeKey }
      : { firstCallId: prev?.firstCallId ?? callId, firstSeq: prev?.firstSeq ?? seq, count: prev ? prev.count + 1 : 0, lastOk: ok, scopeKey };
    touchMap(retryKeys, key, updated, MAX_RETRY_KEYS);
  }
  return { retryOf, retryOfSeq, retryCount };
}

function nextSequence(targetPath: string, provided?: number): number {
  if (typeof provided === 'number' && Number.isInteger(provided) && provided > 0) {
    const current = seqByPath.get(targetPath) ?? 0;
    if (provided >= current) touchMap(seqByPath, targetPath, provided, MAX_TRACKED_PATHS);
    return provided;
  }
  const next = (seqByPath.get(targetPath) ?? 0) + 1;
  touchMap(seqByPath, targetPath, next, MAX_TRACKED_PATHS);
  return next;
}

function updateSessionTokenCounters(
  sessionKey: string,
  estInput: number,
  estOutput: number,
  hostTokens: number | null,
  providedCum?: number,
  providedPeak?: number,
): { cum: number; peak: number } {
  const prev = sessionCounters.get(sessionKey) ?? { cumEstTokens: 0, peakEstTokens: 0 };
  const cum = providedCum !== undefined && Number.isFinite(providedCum) && providedCum >= 0
    ? Math.round(providedCum)
    : prev.cumEstTokens + estInput + estOutput;
  const peakCandidate = Math.max(
    prev.peakEstTokens,
    cum,
    hostTokens ?? 0,
    providedPeak !== undefined && Number.isFinite(providedPeak) && providedPeak >= 0 ? Math.round(providedPeak) : 0,
  );
  touchMap(sessionCounters, sessionKey, { cumEstTokens: cum, peakEstTokens: peakCandidate }, MAX_TRACKED_SESSIONS);
  return { cum, peak: peakCandidate };
}

export function buildTelemetryEvent(
  entry: TelemetryEventInput,
  options: RecordTelemetryOptions = {},
): { event: TelemetryEvent; targetPath: string } {
  const targetPath = options.filePath ?? resolveTelemetryPath({
    root: options.root,
    runId: entry.run_id,
    sessionId: entry.session_id ?? entry.host_session_id ?? entry.task_session_id,
    env: options.env,
  });
  const nowIso = new Date().toISOString();
  const seq = nextSequence(targetPath, entry.seq);
  const callId = strOrNull(entry.call_id) ?? randomUUID();
  const hop: TelemetryHop = entry.hop && TELEMETRY_HOPS.includes(entry.hop) ? entry.hop : 'cli';
  const operation = strOrNull(entry.operation) ?? strOrNull(entry.action) ?? 'default';
  const action = strOrNull(entry.action) ?? operation;
  const hostSessionId = strOrNull(entry.host_session_id);
  const taskSessionId = strOrNull(entry.task_session_id);
  const sessionId = strOrNull(entry.session_id) ?? hostSessionId ?? taskSessionId;
  const requestId = strOrNull(entry.request_id);

  const inputText = typeof entry.input_text === 'string' ? entry.input_text : '';
  const outputText = typeof entry.output_text === 'string' ? entry.output_text : '';
  const rawOutputText = typeof entry.raw_output_text === 'string' ? entry.raw_output_text : outputText;

  const inputBytes = entry.input_bytes !== undefined ? nonNegInt(entry.input_bytes) : utf8Bytes(inputText);
  const outputBytes = entry.output_bytes !== undefined ? nonNegInt(entry.output_bytes) : utf8Bytes(outputText);
  const rawOutputBytes = entry.raw_output_bytes !== undefined ? nonNegInt(entry.raw_output_bytes) : Math.max(outputBytes, utf8Bytes(rawOutputText));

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
  const { cum, peak } = updateSessionTokenCounters(
    sessionKey,
    estInputTokens,
    estOutputTokens,
    hostTokens,
    entry.cum_est_tokens,
    entry.peak_context_est_tokens,
  );

  const effectiveRoot = options.root ?? workspace();
  let retryOf = strOrNull(entry.retry_of);
  let retryOfSeq = finiteOrNull(entry.retry_of_seq);
  let retryCount = nonNegInt(entry.retry_count ?? 0);
  const targetKey = strOrNull(entry.target_key);
  if (options.autoRetry !== false && retryOf === null && retryCount === 0) {
    const scopeKey = `${strOrNull(entry.run_id) ?? ''}|${sessionId ?? 'default'}|${strOrNull(entry.agent_id) ?? 'main'}`;
    const keys: string[] = [];
    if (requestId && entry.tool === 'autoskill_task') {
      keys.push(`${scopeKey}\0req\0${requestId}`);
    }
    if (targetKey) {
      keys.push(`${scopeKey}\0op\0${entry.tool}\0${operation}\0${targetKey}`);
    }
    if (keys.length > 0) {
      const tracked = lookupRetry(scopeKey, keys, callId, seq, entry.ok);
      retryOf = tracked.retryOf;
      retryOfSeq = tracked.retryOfSeq;
      retryCount = tracked.retryCount;
    }
  }

  const event: TelemetryEvent = {
    schema: TELEMETRY_SCHEMA_ID,
    schema_v: TELEMETRY_SCHEMA_V,
    seq,
    ts: strOrNull(entry.ts) ?? nowIso,
    started_at: strOrNull(entry.started_at) ?? strOrNull(entry.ts) ?? nowIso,
    call_id: callId,
    ...(strOrNull(entry.parent_call_id) ? { parent_call_id: strOrNull(entry.parent_call_id) ?? undefined } : {}),
    hop,
    run_id: strOrNull(entry.run_id),
    session_id: sessionId,
    host_session_id: hostSessionId,
    task_session_id: taskSessionId,
    agent_id: strOrNull(entry.agent_id),
    project_id: strOrNull(entry.project_id),
    phase: strOrNull(entry.phase),
    round: finiteOrNull(entry.round),
    tool: scrubText(entry.tool || 'unknown', 80, effectiveRoot),
    operation: scrubText(operation, 160, effectiveRoot),
    action: scrubText(action, 160, effectiveRoot),
    request_id: requestId,
    ...(targetKey ? { target_key: scrubText(targetKey, 160, effectiveRoot) } : {}),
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
    error_code: strOrNull(entry.error_code) ? scrubText(entry.error_code, 80, effectiveRoot) : null,
    failure_reason: scrubOptionalText(entry.failure_reason, MAX_FAILURE_REASON_CHARS, effectiveRoot),
    retry_of: retryOf,
    retry_of_seq: retryOfSeq,
    retry_count: retryCount,
    truncated: Boolean(entry.truncated),
    ...(strOrNull(entry.artifact_ref) ? { artifact_ref: strOrNull(entry.artifact_ref) ?? undefined } : {}),
  };

  return { event, targetPath };
}

/** Fail-open synchronous JSONL append protected by locking.mts (.telemetry.lock) with monotonic segments. */
export function recordToolTelemetry(
  entry: TelemetryEventInput,
  options: RecordTelemetryOptions = {},
): TelemetryEvent | null {
  try {
    const env = options.env ?? process.env;
    const hasExplicitSink = Boolean(
      options.filePath
      || options.root
      || strOrNull(env.AUTOSKILL_TELEMETRY_PATH)
      || strOrNull(env.AUTOSKILL_TELEMETRY_FILE)
      || strOrNull(env.AUTOSKILL_WORKSPACE),
    );
    const lockRoot = options.root ?? workspace();
    if (!hasExplicitSink && !existsSync(join(lockRoot, '.local'))) {
      return null;
    }
    const { event, targetPath } = buildTelemetryEvent(entry, options);
    const dir = dirname(targetPath);
    mkdirSync(dir, { recursive: true });
    const lockPath = join(dir, '.telemetry.lock');
    const maxSegmentBytes = options.maxSegmentBytes ?? DEFAULT_MAX_SEGMENT_BYTES;
    const scrubbedRecord = redact(event, lockRoot);
    const line = `${JSON.stringify(scrubbedRecord)}\n`;
    withFileLock(lockPath, () => {
      const segPath = resolveWriteSegment(targetPath, maxSegmentBytes);
      appendFileSync(segPath, line, 'utf8');
    }, lockRoot);
    return scrubbedRecord as TelemetryEvent;
  } catch {
    droppedEvents += 1;
    return null;
  }
}

/** Offload oversized raw JSON payload into `<telemetryDir>/artifacts/<call_id>.json` with secret redaction. */
export function offloadTelemetryArtifact(
  callId: string,
  payload: unknown,
  options: { root?: string; filePath?: string; env?: NodeJS.ProcessEnv; runId?: string | null; sessionId?: string | null } = {},
): string | null {
  try {
    const targetPath = options.filePath ?? resolveTelemetryPath({
      root: options.root,
      runId: options.runId,
      sessionId: options.sessionId,
      env: options.env,
    });
    const baseDir = dirname(targetPath);
    const artifactsDir = join(baseDir, 'artifacts');
    mkdirSync(artifactsDir, { recursive: true });
    const safeName = `${sanitizeFileStem(callId)}.json`;
    const fullPath = join(artifactsDir, safeName);
    const effectiveRoot = options.root ?? workspace();
    const body = typeof payload === 'string'
      ? scrubText(payload, null, effectiveRoot)
      : JSON.stringify(redact(payload, effectiveRoot), null, 2);
    writeFileSync(fullPath, body, 'utf8');
    return relative(baseDir, fullPath).replaceAll('\\', '/');
  } catch {
    return null;
  }
}

export interface CliTelemetryRecorder {
  readonly callId: string;
  readonly startedAt: string;
  finish: (details: {
    ok: boolean;
    exitCode: number;
    outputText?: string;
    errorCode?: string | null;
    failureReason?: unknown;
    projectId?: string | null;
    phase?: string | null;
  }) => TelemetryEvent | null;
}

/** Convenience wrapper for CLI commands (cli.mts) and legacy scripts (qa.mjs). */
export function createCliTelemetryRecorder(opts: {
  tool: string;
  operation: string;
  inputText?: string;
  sessionId?: string | null;
  runId?: string | null;
  projectId?: string | null;
  hop?: TelemetryHop;
  phase?: string | null;
  env?: NodeJS.ProcessEnv;
  root?: string;
  filePath?: string;
}): CliTelemetryRecorder {
  const callId = randomUUID();
  const startedAt = new Date().toISOString();
  const startedPerf = performance.now();
  let finished = false;
  return {
    callId,
    startedAt,
    finish(details) {
      if (finished) return null;
      finished = true;
      return recordToolTelemetry({
        call_id: callId,
        started_at: startedAt,
        hop: opts.hop ?? 'cli',
        run_id: opts.runId ?? null,
        session_id: opts.sessionId ?? null,
        task_session_id: opts.sessionId ?? null,
        project_id: details.projectId ?? opts.projectId ?? null,
        phase: details.phase ?? opts.phase ?? null,
        tool: opts.tool,
        operation: opts.operation,
        action: opts.operation,
        duration_ms: Math.max(0, performance.now() - startedPerf),
        input_text: opts.inputText ?? '',
        output_text: details.outputText ?? '',
        ok: details.ok,
        exit_code: details.exitCode,
        error_code: details.errorCode ?? null,
        failure_reason: details.failureReason ?? null,
      }, { root: opts.root, filePath: opts.filePath, env: opts.env });
    },
  };
}

export function getDroppedTelemetryCount(): number {
  return droppedEvents;
}

export function resetTelemetryStateForTest(): void {
  seqByPath.clear();
  sessionCounters.clear();
  retryKeys.clear();
  retryScopes.clear();
  droppedEvents = 0;
}

// ---------- Pure statistical helpers ----------

export function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const clampedQ = Math.max(0, Math.min(1, q));
  const pos = (sorted.length - 1) * clampedQ;
  const base = Math.floor(pos);
  const rest = pos - base;
  const low = sorted[base] ?? 0;
  const high = sorted[base + 1] ?? low;
  return low + rest * (high - low);
}

export function median(values: readonly number[]): number {
  return quantile(values, 0.5);
}

export function madSigma(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const med = median(values);
  const devs = values.filter((v) => Number.isFinite(v)).map((v) => Math.abs(v - med));
  return MAD_NORMAL_SCALE * median(devs);
}

export function tCritical95(df: number): number {
  if (!Number.isFinite(df) || df < 1) return WILSON_Z_95;
  const rounded = Math.floor(df);
  return T95_TABLE[rounded] ?? WILSON_Z_95;
}

export function wilsonInterval(successes: number, total: number, z = WILSON_Z_95): { lower: number; upper: number; observed: number } {
  if (!Number.isFinite(total) || total <= 0) {
    return { lower: 0, upper: 1, observed: 0 };
  }
  const k = Math.max(0, Math.min(total, successes));
  const p = k / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  return {
    lower: Math.max(0, center - margin),
    upper: Math.min(1, center + margin),
    observed: p,
  };
}

export function wilsonLower(successes: number, total: number, z = WILSON_Z_95): number {
  return wilsonInterval(successes, total, z).lower;
}

export function wilsonUpper(successes: number, total: number, z = WILSON_Z_95): number {
  return wilsonInterval(successes, total, z).upper;
}

// ---------- Pure telemetry aggregation ----------

interface ReplayRetryState {
  firstCallId: string;
  firstSeq: number;
  count: number;
}

function isValidationOrArgError(ev: TelemetryEvent): boolean {
  const code = (ev.error_code ?? '').toLowerCase();
  if (code === 'validation_error' || code === 'invalid_args' || code === 'idempotency_conflict') return true;
  const reason = (ev.failure_reason ?? '').toLowerCase();
  return reason.includes('validation_error') || reason.includes('未声明的参数') || reason.includes('参数错误');
}

function isStaleRefError(ev: TelemetryEvent): boolean {
  const code = (ev.error_code ?? '').toLowerCase();
  return code === 'stale_ref' || (ev.failure_reason ?? '').includes('Unknown ref');
}

/** Pure aggregator with offline deterministic retry replay for short-lived CLI/script events. */
export function summarizeTelemetry(
  events: readonly TelemetryEvent[],
  extra: SummarizeExtra = {},
): TelemetrySummary {
  const offlineRetry = new Map<string, ReplayRetryState>();
  const roundMap = new Map<number, { calls: number; input: number; output: number; cum: number; hostTokens: number | null }>();
  const phaseDurations: Record<string, number> = {};
  const durations: number[] = [];
  const opOutputBytes: Record<string, number[]> = {};

  let okCalls = 0;
  let failedCalls = 0;
  let retriedCalls = 0;
  let firstTryCalls = 0;
  let firstTrySuccessCalls = 0;
  let validationErrorCount = 0;
  let staleRefCount = 0;
  let totalInputBytes = 0;
  let totalRawOutputBytes = 0;
  let totalOutputBytes = 0;
  let totalEstInputTokens = 0;
  let totalEstOutputTokens = 0;
  let totalEstRawOutputTokens = 0;
  let totalDurationMs = 0;
  let maxHostTokens: number | null = null;
  let maxCumEstTokens = 0;
  const runningEstBySession = new Map<string, number>();

  for (const ev of events) {
    const scopeId = `${ev.run_id ?? ''}|${ev.session_id ?? 'default'}|${ev.agent_id ?? 'main'}`;
    const targetIdentity = ev.request_id ?? ev.target_key ?? '';
    const retryKey = `${scopeId}\0${ev.tool}\0${ev.operation}\0${targetIdentity}`;
    const prevFail = offlineRetry.get(retryKey);
    const isRetry = ev.retry_count > 0 || Boolean(ev.retry_of) || (ev.retry_of_seq !== null && ev.retry_of_seq !== undefined) || Boolean(prevFail);
    if (isRetry) {
      retriedCalls += 1;
    } else {
      firstTryCalls += 1;
      if (ev.ok && !isValidationOrArgError(ev)) {
        firstTrySuccessCalls += 1;
      }
    }
    if (!ev.ok) {
      failedCalls += 1;
      if (!prevFail) {
        offlineRetry.set(retryKey, { firstCallId: ev.call_id, firstSeq: ev.seq, count: 1 });
      } else {
        prevFail.count += 1;
      }
      if (isValidationOrArgError(ev)) validationErrorCount += 1;
      if (isStaleRefError(ev)) staleRefCount += 1;
    } else {
      okCalls += 1;
      offlineRetry.delete(retryKey);
    }

    totalInputBytes += ev.input_bytes;
    totalRawOutputBytes += ev.raw_output_bytes;
    totalOutputBytes += ev.output_bytes;
    totalEstInputTokens += ev.est_input_tokens;
    totalEstOutputTokens += ev.est_output_tokens;
    totalEstRawOutputTokens += ev.est_raw_output_tokens;
    totalDurationMs += ev.duration_ms;
    durations.push(ev.duration_ms);

    const sessionRunKey = `${ev.run_id ?? ''}\0${ev.session_id ?? 'default'}`;
    const nextRunning = (runningEstBySession.get(sessionRunKey) ?? 0) + ev.est_input_tokens + ev.est_output_tokens;
    runningEstBySession.set(sessionRunKey, nextRunning);
    const cumCandidate = Math.max(ev.cum_est_tokens, nextRunning);
    if (cumCandidate > maxCumEstTokens) maxCumEstTokens = cumCandidate;
    const hostTok = ev.host_tokens ?? ev.context_used_tokens ?? null;
    if (hostTok !== null && Number.isFinite(hostTok) && hostTok > 0) {
      maxHostTokens = maxHostTokens === null ? hostTok : Math.max(maxHostTokens, hostTok);
    }

    const phaseKey = ev.phase ?? 'unknown';
    phaseDurations[phaseKey] = (phaseDurations[phaseKey] ?? 0) + ev.duration_ms;

    const opKey = `${ev.tool}:${ev.operation}`;
    const list = opOutputBytes[opKey];
    if (list) list.push(ev.output_bytes);
    else {
      opOutputBytes[opKey] = [ev.output_bytes];
    }

    const r = ev.round !== null && Number.isFinite(ev.round) ? ev.round : 0;
    const bucket = roundMap.get(r) ?? { calls: 0, input: 0, output: 0, cum: 0, hostTokens: null };
    bucket.calls += 1;
    bucket.input += ev.est_input_tokens;
    bucket.output += ev.est_output_tokens;
    bucket.cum = Math.max(bucket.cum, cumCandidate);
    if (hostTok !== null && Number.isFinite(hostTok)) {
      bucket.hostTokens = bucket.hostTokens === null ? hostTok : Math.max(bucket.hostTokens, hostTok);
    }
    roundMap.set(r, bucket);
  }

  const totalCalls = events.length;
  const perRoundTokens: RoundTokenSummary[] = [...roundMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([round, b]) => ({
      round,
      calls: b.calls,
      est_input_tokens: b.input,
      est_output_tokens: b.output,
      cumulative_est_tokens: b.cum,
      host_tokens: b.hostTokens,
    }));

  const topBloatCalls: BloatCallEntry[] = [...events]
    .sort((a, b) => b.output_bytes - a.output_bytes)
    .slice(0, 10)
    .map((ev) => ({
      call_id: ev.call_id,
      seq: ev.seq,
      tool: ev.tool,
      operation: ev.operation,
      output_bytes: ev.output_bytes,
      raw_output_bytes: ev.raw_output_bytes,
      est_output_tokens: ev.est_output_tokens,
      truncated: ev.truncated,
    }));

  const replayPassed = extra.replayPassed ?? 0;
  const replayTotal = extra.replayTotal ?? 0;
  const replayPassRate = extra.replayPassRate !== undefined
    ? extra.replayPassRate
    : (replayTotal > 0 ? replayPassed / replayTotal : null);

  return {
    total_calls: totalCalls,
    ok_calls: okCalls,
    failed_calls: failedCalls,
    retried_calls: retriedCalls,
    first_try_calls: firstTryCalls,
    first_try_success_calls: firstTrySuccessCalls,
    tool_success_rate: totalCalls > 0 ? okCalls / totalCalls : 1,
    tool_accuracy_rate: firstTryCalls > 0 ? firstTrySuccessCalls / firstTryCalls : 1,
    validation_error_count: validationErrorCount,
    validation_error_rate: totalCalls > 0 ? validationErrorCount / totalCalls : 0,
    stale_ref_count: staleRefCount,
    stale_ref_rate: totalCalls > 0 ? staleRefCount / totalCalls : 0,
    retry_rate: totalCalls > 0 ? retriedCalls / totalCalls : 0,
    total_input_bytes: totalInputBytes,
    total_raw_output_bytes: totalRawOutputBytes,
    total_output_bytes: totalOutputBytes,
    total_est_input_tokens: totalEstInputTokens,
    total_est_output_tokens: totalEstOutputTokens,
    total_est_raw_output_tokens: totalEstRawOutputTokens,
    total_est_tokens: totalEstInputTokens + totalEstOutputTokens,
    compression_ratio: totalOutputBytes > 0 ? totalRawOutputBytes / totalOutputBytes : 1,
    per_round_tokens: perRoundTokens,
    peak_context_est_tokens: maxHostTokens !== null ? maxHostTokens : maxCumEstTokens,
    peak_source: maxHostTokens !== null ? 'host_measured' : 'cumulative_est',
    total_duration_ms: Math.round(totalDurationMs * 100) / 100,
    phase_durations_ms: phaseDurations,
    tool_duration_p50_ms: Math.round(quantile(durations, 0.5) * 100) / 100,
    tool_duration_p95_ms: Math.round(quantile(durations, 0.95) * 100) / 100,
    op_output_bytes: opOutputBytes,
    coverage_rate: extra.coverageRate !== undefined
      ? extra.coverageRate
      : (extra.coverageTotal && extra.coverageTotal > 0 ? Math.max(0, Math.min(1, (extra.coverageCovered ?? 0) / extra.coverageTotal)) : null),
    coverage_covered: extra.coverageCovered ?? null,
    coverage_total: extra.coverageTotal ?? null,
    coverage_gaps_remaining: extra.coverageGapsRemaining ?? null,
    replay_pass_rate: replayPassRate,
    replay_passed: replayPassed,
    replay_total: replayTotal,
    top_bloat_calls: topBloatCalls,
  };
}

// ---------- Pure baseline-derived acceptance thresholds (zero hardcoded 128k!) ----------

function deriveUpperBound(values: readonly number[]): ThresholdBound {
  const clean = values.filter((v) => Number.isFinite(v) && v >= 0);
  const m = clean.length;
  if (m === 0) {
    return {
      upper: 0,
      basis: 'insufficient_baseline',
      sample_count: 0,
      median: null,
      mad_sigma: null,
      t_critical_95: null,
      observed_max: null,
    };
  }
  const obsMax = Math.max(...clean);
  if (m <= 2) {
    return {
      upper: obsMax,
      basis: 'observed_max_single_or_pair_baseline',
      sample_count: m,
      median: median(clean),
      mad_sigma: null,
      t_critical_95: null,
      observed_max: obsMax,
    };
  }
  const med = median(clean);
  const sigma = madSigma(clean);
  if (sigma === 0) {
    return {
      upper: obsMax,
      basis: 'zero_spread_baseline_max',
      sample_count: m,
      median: med,
      mad_sigma: 0,
      t_critical_95: tCritical95(m - 1),
      observed_max: obsMax,
    };
  }
  const tCrit = tCritical95(m - 1);
  // Single-run prediction interval factor sqrt(1 + 1/m) avoids shrinking toward median-only CI as m grows.
  return {
    upper: med + tCrit * sigma * Math.sqrt(1 + 1 / m),
    basis: 'median_plus_t95_mad_pred',
    sample_count: m,
    median: med,
    mad_sigma: sigma,
    t_critical_95: tCrit,
    observed_max: obsMax,
  };
}

function makeRateBound(successes: number, total: number, direction: 'lower' | 'upper'): RateBound {
  const iv = wilsonInterval(successes, total, WILSON_Z_95);
  return {
    bound: direction === 'lower' ? iv.lower : iv.upper,
    successes,
    total,
    observed_rate: iv.observed,
    direction,
    z: WILSON_Z_95,
    basis: 'wilson_95',
  };
}

/** Derive R3 acceptance thresholds strictly from unmodified baseline runs (zero magic caps like 128k). */
export function deriveAcceptanceThresholds(baselines: readonly TelemetrySummary[]): AcceptanceThresholds {
  const m = baselines.length;
  if (m === 0) {
    const empty = deriveUpperBound([]);
    return {
      status: 'insufficient_baseline',
      baseline_runs: 0,
      token_estimator: TOKEN_ESTIMATOR,
      upper_bounds: {
        total_est_tokens: empty,
        peak_context_est_tokens: empty,
        total_duration_ms: empty,
        tool_duration_p95_ms: empty,
        phase_durations_ms: {},
        retry_rate: makeRateBound(0, 0, 'upper'),
      },
      lower_bounds: {
        tool_accuracy_rate: makeRateBound(0, 0, 'lower'),
        tool_success_rate: makeRateBound(0, 0, 'lower'),
        coverage_rate: null,
        replay_pass_rate: null,
      },
      contract_invariants: {
        max_remaining_reachable_gaps: 0,
        basis: 'R2_contract',
      },
      soft_output_bytes_cap: {},
      warnings: ['insufficient_baseline: provide at least 1 unmodified baseline run to derive thresholds'],
    };
  }

  const warnings: string[] = [];
  if (m < 3) {
    warnings.push(`baseline_runs=${m} < 3: upper bounds use honest observed_max instead of narrow confidence intervals`);
  }

  const phaseKeys = new Set<string>();
  const opBytesPool = new Map<string, number[]>();
  let totalCalls = 0;
  let totalOk = 0;
  let totalFirstTry = 0;
  let totalFirstTryOk = 0;
  let totalRetried = 0;
  let replayPassed = 0;
  let replayTotal = 0;
  const coverageRates: number[] = [];
  let coverageCoveredSum = 0;
  let coverageTotalSum = 0;

  for (const b of baselines) {
    totalCalls += b.total_calls;
    totalOk += b.ok_calls;
    totalFirstTry += b.first_try_calls;
    totalFirstTryOk += b.first_try_success_calls;
    totalRetried += b.retried_calls;
    replayPassed += b.replay_passed;
    replayTotal += b.replay_total;
    if (b.coverage_rate !== null && Number.isFinite(b.coverage_rate)) {
      coverageRates.push(Math.max(0, Math.min(1, b.coverage_rate)));
    }
    if (b.coverage_total !== null && Number.isFinite(b.coverage_total) && b.coverage_total > 0) {
      coverageTotalSum += b.coverage_total;
      coverageCoveredSum += Math.max(0, Math.min(b.coverage_total, b.coverage_covered ?? 0));
    }
    for (const p of Object.keys(b.phase_durations_ms)) {
      phaseKeys.add(p);
    }
    for (const [opKey, arr] of Object.entries(b.op_output_bytes)) {
      const bucket = opBytesPool.get(opKey) ?? [];
      for (const n of arr) {
        bucket.push(n);
      }
      opBytesPool.set(opKey, bucket);
    }
  }

  const phaseBounds: Record<string, ThresholdBound> = {};
  for (const p of phaseKeys) {
    const presentValues = baselines
      .filter((b) => Object.hasOwn(b.phase_durations_ms, p))
      .map((b) => b.phase_durations_ms[p] ?? 0);
    phaseBounds[p] = deriveUpperBound(presentValues);
  }

  const softOutputBytesCap: Record<string, number> = {};
  for (const [opKey, samples] of opBytesPool.entries()) {
    softOutputBytesCap[opKey] = Math.round(Math.max(quantile(samples, 0.95), median(samples)));
  }

  let coverageBound: RateBound | null = null;
  if (coverageTotalSum > 0) {
    coverageBound = makeRateBound(coverageCoveredSum, coverageTotalSum, 'lower');
  } else if (coverageRates.length > 0) {
    const avgCoverage = coverageRates.reduce((s, v) => s + v, 0) / coverageRates.length;
    const minCoverage = Math.min(...coverageRates);
    warnings.push('coverage_rate lacks true denominator counts; using empirical_min_no_denominator instead of Wilson bound');
    coverageBound = {
      bound: minCoverage,
      successes: 0,
      total: 0,
      observed_rate: avgCoverage,
      direction: 'lower',
      z: WILSON_Z_95,
      basis: 'empirical_min_no_denominator',
    };
  }

  return {
    status: 'derived',
    baseline_runs: m,
    token_estimator: TOKEN_ESTIMATOR,
    upper_bounds: {
      total_est_tokens: deriveUpperBound(baselines.map((b) => b.total_est_tokens)),
      peak_context_est_tokens: deriveUpperBound(baselines.map((b) => b.peak_context_est_tokens)),
      total_duration_ms: deriveUpperBound(baselines.map((b) => b.total_duration_ms)),
      tool_duration_p95_ms: deriveUpperBound(baselines.map((b) => b.tool_duration_p95_ms)),
      phase_durations_ms: phaseBounds,
      retry_rate: makeRateBound(totalRetried, totalCalls, 'upper'),
    },
    lower_bounds: {
      tool_accuracy_rate: makeRateBound(totalFirstTryOk, totalFirstTry, 'lower'),
      tool_success_rate: makeRateBound(totalOk, totalCalls, 'lower'),
      coverage_rate: coverageBound,
      replay_pass_rate: replayTotal > 0 ? makeRateBound(replayPassed, replayTotal, 'lower') : null,
    },
    contract_invariants: {
      max_remaining_reachable_gaps: 0,
      basis: 'R2_contract',
    },
    soft_output_bytes_cap: softOutputBytesCap,
    warnings,
  };
}
