// Share one transport adapter between native tools, human commands and authenticated UI routes.
import { join } from 'node:path';
import { skillAppModuleUrl, workspaceFor } from './data-root.mts';
import type { WorkspaceSpec } from './data-root.mts';
import { compactionCheckpoint } from './host-compaction.mts';
import { REPORT_FORMATS, reportFiles } from './host-files.mts';
import type { HostFs, ReportFormat } from './host-files.mts';
import {
  HostJournal as RawHostJournal,
  hash as rawHash,
  readJsonOrNull as rawReadJsonOrNull,
  scopeKeyFor as rawScopeKeyFor,
  writeJsonAtomic as rawWriteJsonAtomic,
} from './host-journal.mts';
import {
  COVERAGE_OPERATIONS,
  identifier,
  identityOf,
  object,
  problem,
  queryPath,
  READ_ONLY_TASK_OPERATIONS,
  readRoute,
  receiptQuery,
  resultIdentity,
  TASK_OPERATIONS,
  taskRoute,
  validateBrowserCommandArgs,
  workflowReceiptScope,
} from './host-operations.mts';
import type { HostIdentity, ProblemError } from './host-operations.mts';
import { emitRuntimeLog } from './runtime-log.mts';

export interface TransportMeta {
  backend_ms: number;
  raw_output_bytes: number;
  http_status: number;
}

const transportMetaByResult = new WeakMap<object, TransportMeta>();

export function getTransportMeta(value: unknown): TransportMeta | null {
  return value && typeof value === 'object' ? (transportMetaByResult.get(value) ?? null) : null;
}

function attachTransportMeta(target: unknown, meta: TransportMeta | null): void {
  if (meta && target && typeof target === 'object') {
    transportMetaByResult.set(target, meta);
  }
}

type UnknownRecord = Record<string, unknown>;
type RequestState = 'completed' | 'failed' | 'unknown';

interface BrowserDraftModule {
  assertFormalBrowserWriteAllowed: (
    session: string,
    op: string,
    args: string[],
    options: UnknownRecord,
  ) => void;
}

interface AgentSessionLike {
  id?: string | number;
  agentId?: string | number;
  subagentId?: string | number;
}

interface AgentLike {
  id?: string | number;
  agentId?: string | number;
  subagentId?: string | number;
  session?: AgentSessionLike;
}

type AgentOrKey = string | AgentLike | null | undefined;

interface ScopeInfo {
  hostSessionId: string;
  agentId: string;
  scopeKey: string;
}

interface CachedBinding {
  session?: string;
  projectId?: string;
  project_id?: string;
  bindingId?: string;
  binding_id?: string;
  taskSessionId?: string;
  task_session_id?: string;
  bindingToken?: string;
  explicitProject?: boolean;
}

interface BindingFields {
  projectId?: unknown;
  project_id?: unknown;
  bindingId?: unknown;
  binding_id?: unknown;
  taskSessionId?: unknown;
  task_session_id?: unknown;
  bindingToken?: unknown;
  binding_token?: unknown;
  id?: unknown;
  session_id?: unknown;
}

interface WorkingDirectoryLike {
  ensure(agent: AgentLike, signal?: AbortSignal): Promise<string | undefined>;
}

interface AgentsRegistryLike {
  get(key: string): AgentLike | undefined;
}

interface HostServiceSpec extends WorkspaceSpec {
  origin: string;
  workspace?: string;
  fetch?: typeof globalThis.fetch;
}

interface HostServiceOptions {
  workspace?: string;
  fetch?: typeof globalThis.fetch;
  fs?: HostFs;
  workingDirectory?: WorkingDirectoryLike;
  runtimeContext?: unknown;
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  identity?: Partial<HostIdentity> | null;
  bindingToken?: unknown;
  agentId?: string | null;
  projectId?: string | null;
  timeoutMs?: number;
}

interface ServiceEnvelope {
  version: 1;
  operation: string;
  request_id: string | null;
  request_state: RequestState;
  identity: HostIdentity;
  data: unknown;
  error?: { code: string; message: string };
  recovery?: UnknownRecord;
}

interface JournalEntry {
  fingerprint: string;
  operation: string;
  payload: UnknownRecord;
  identity: HostIdentity;
  request_id: string;
  result: ServiceEnvelope;
}

interface HostJournalLike {
  folder: string;
  get(scopeKey: string, requestId: string): Promise<JournalEntry | null>;
  save(scopeKey: string, requestId: string, value: JournalEntry): Promise<JournalEntry>;
  getLifecycle(scopeKey: string): Promise<UnknownRecord | null>;
  saveLifecycle(scopeKey: string, patch: unknown): Promise<UnknownRecord | null>;
  serial<T>(scopeKey: string, requestId: string, action: () => Promise<T>): Promise<T>;
}

interface ExtendedProblemError extends ProblemError {
  status?: number;
  details?: unknown;
}

interface BrowserRequestBody {
  args: string[];
  session: string;
  stdin?: unknown;
  headed?: unknown;
  timeout?: unknown;
  insecure_tls?: unknown;
  project_id?: unknown;
  [key: string]: unknown;
}

interface ResponseLike {
  ok: boolean;
  status: number;
  headers?: { get?(name: string): string | null };
  text?(): Promise<string>;
  json(): Promise<unknown>;
}

const hash = rawHash as (value: unknown) => string;
const readJsonOrNull = rawReadJsonOrNull as (file: string) => Promise<unknown>;
const scopeKeyFor = rawScopeKeyFor as (hostSessionId: string, agentId?: string) => string;
const writeJsonAtomic = rawWriteJsonAtomic as <T>(file: string, value: T) => Promise<T>;
const HostJournalCtor = RawHostJournal as unknown as new (workspace: string) => HostJournalLike;

function asRecord(value: unknown): UnknownRecord | null {
  return value && typeof value === 'object' ? (value as UnknownRecord) : null;
}

function getProp(value: unknown, key: string): unknown {
  const rec = asRecord(value);
  return rec ? rec[key] : undefined;
}

function getErrorStatus(error: unknown): number | undefined {
  const status = getProp(error, 'status');
  return typeof status === 'number' ? status : undefined;
}

function getErrorCode(error: unknown): string | undefined {
  const code = getProp(error, 'code');
  return typeof code === 'string' && code ? code : undefined;
}

function getErrorName(error: unknown): string | undefined {
  const name = getProp(error, 'name');
  return typeof name === 'string' && name ? name : undefined;
}

function createExtendedProblem(code: string, message: string): ExtendedProblemError {
  return problem(code, message) as ExtendedProblemError;
}

let browserDraftPromise: Promise<BrowserDraftModule> | null = null;
function loadBrowserDraft(): Promise<BrowserDraftModule> {
  if (!browserDraftPromise) {
    browserDraftPromise = (import(skillAppModuleUrl('browser-draft.mts')) as Promise<BrowserDraftModule>).catch(
      (error: unknown) => {
        browserDraftPromise = null;
        throw error;
      },
    );
  }
  return browserDraftPromise;
}

const ENRICHED_PROJECT_OPERATIONS = new Set([
  'case.submit',
  'plan.write',
  'plan.append',
  'report.build',
  ...COVERAGE_OPERATIONS,
]);

const PROJECT_SCOPED_OPERATIONS = new Set([
  'run.cancel',
  'report.retry',
  'scope.set',
  'case.submit',
  'plan.write',
  'plan.append',
  'report.build',
  'knowledge.upsert',
  ...COVERAGE_OPERATIONS,
]);

const LONG_RUNNING_COVERAGE_OPERATIONS = new Set([
  'inventory.scan',
  'design.generate',
  'design.review',
  'regression.prepare',
]);

function cleanToken(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).trim();
}

export function hostSessionId(agent: AgentOrKey): string {
  return identifier(
    typeof agent === 'string' ? agent : agent?.session?.id,
    '当前 DSH 会话身份',
  );
}

export function agentIdentity(agent: AgentOrKey): { hostSessionId: string; agentId: string } {
  const id = hostSessionId(agent);
  if (!agent || typeof agent !== 'object') {
    return { hostSessionId: id, agentId: 'main' };
  }
  const candidates: unknown[] = [
    agent.agentId,
    agent.subagentId,
    agent.session?.agentId,
    agent.session?.subagentId,
    agent.id,
  ];
  for (const candidate of candidates) {
    const cleaned = cleanToken(candidate);
    // DSH's real Agent.id is its SessionId. It is not a second agent identity;
    // treating it as one splits HTTP routes (which pass a string) from tools
    // (which pass the Agent) for the same session.
    if (cleaned && cleaned !== id) return { hostSessionId: id, agentId: cleaned };
  }
  return { hostSessionId: id, agentId: 'main' };
}

export const agentScopeKey = scopeKeyFor;

function resolveScope(agentOrKey: AgentOrKey): ScopeInfo {
  if (typeof agentOrKey === 'string') {
    if (agentOrKey.startsWith('[')) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(agentOrKey);
      } catch {
        parsed = null;
      }
      if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string') {
        const hId = identifier(parsed[0], '当前 DSH 会话身份');
        const aId = cleanToken(parsed[1]) || 'main';
        return { hostSessionId: hId, agentId: aId, scopeKey: scopeKeyFor(hId, aId) };
      }
    }
    const hId = hostSessionId(agentOrKey);
    return { hostSessionId: hId, agentId: 'main', scopeKey: hId };
  }
  const { hostSessionId: hId, agentId: aId } = agentIdentity(agentOrKey);
  return { hostSessionId: hId, agentId: aId, scopeKey: scopeKeyFor(hId, aId) };
}

function defaultBrowserSession(hId: string, aId: string): string {
  return !aId || aId === 'main'
    ? `dsh-${hash(hId).slice(0, 12)}`
    : `dsh-${hash([hId, aId]).slice(0, 12)}`;
}

function capMap<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.size >= 128 && !map.has(key)) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, value);
}

function mergeCachedBinding(
  map: Map<string, CachedBinding>,
  scopeKey: string,
  fields: BindingFields,
  { explicitProject = false, clearIfEmpty = false }: { explicitProject?: boolean; clearIfEmpty?: boolean } = {},
): void {
  const prev = map.get(scopeKey) ?? {};
  const projectId = cleanToken(fields.projectId ?? fields.project_id);
  const bindingId = cleanToken(fields.bindingId ?? fields.binding_id);
  const taskSessionId = cleanToken(fields.taskSessionId ?? fields.task_session_id);
  const bindingToken = cleanToken(fields.bindingToken ?? fields.binding_token);
  if (clearIfEmpty && !projectId && !bindingId && !taskSessionId) {
    if (prev.session) {
      capMap(map, scopeKey, { session: prev.session });
    } else {
      map.delete(scopeKey);
    }
    return;
  }
  const next: CachedBinding = { ...prev };
  if (projectId && (explicitProject || !prev.explicitProject)) {
    next.projectId = projectId;
    next.project_id = projectId;
    next.explicitProject = Boolean(explicitProject);
  }
  if (bindingId) {
    next.bindingId = bindingId;
    next.binding_id = bindingId;
  }
  if (taskSessionId) {
    next.taskSessionId = taskSessionId;
    next.task_session_id = taskSessionId;
  }
  if (bindingToken) next.bindingToken = bindingToken;
  capMap(map, scopeKey, next);
}

function syncBrowserContextOnBinding(
  map: Map<string, CachedBinding>,
  scopeKey: string,
  operation: string,
  data: unknown,
  payload: UnknownRecord,
  context: UnknownRecord,
  previousBindingId = '',
): void {
  if (!operation.startsWith('binding.')) return;
  const dataRec = asRecord(data);
  const selId =
    getProp(dataRec?.selection, 'binding_id')
    ?? getProp(dataRec?.binding, 'id')
    ?? payload.binding_id;
  const items = getProp(context.bindings, 'items');
  const matched = selId && Array.isArray(items)
    ? asRecord(items.find((b) => getProp(b, 'id') === selId || getProp(b, 'binding_id') === selId))
    : null;
  const nextProj = getProp(dataRec?.binding, 'project_id') ?? matched?.project_id ?? payload.project_id;
  const nextSess =
    getProp(dataRec?.binding, 'task_session_id') ?? matched?.task_session_id ?? payload.task_session_id;
  const nextBind = selId ?? matched?.id ?? payload.binding_token;
  const prev = map.get(scopeKey);
  const nextBindId = cleanToken(nextBind);
  const prevBindId = cleanToken(previousBindingId || prev?.bindingId || prev?.binding_id);
  if (prev && nextBindId && prevBindId && nextBindId !== prevBindId && !cleanToken(nextProj)) {
    const cleared: CachedBinding = { ...prev };
    Reflect.deleteProperty(cleared, 'projectId');
    Reflect.deleteProperty(cleared, 'project_id');
    Reflect.deleteProperty(cleared, 'explicitProject');
    capMap(map, scopeKey, cleared);
  }
  mergeCachedBinding(
    map,
    scopeKey,
    {
      projectId: nextProj,
      bindingId: nextBind,
      taskSessionId: nextSess,
      bindingToken: payload.binding_token ?? nextBind,
    },
    { explicitProject: true, clearIfEmpty: true },
  );
}

function applyCachedIdentity(
  baseIdentity: Partial<HostIdentity>,
  cached: CachedBinding | null | undefined,
  agentId: string,
  overrideProjectId = '',
): HostIdentity {
  const next: HostIdentity = {
    host: 'dsh',
    host_session_id: '',
    ...baseIdentity,
    agent_id: agentId,
  };
  const cachedTask = cleanToken(cached?.taskSessionId ?? cached?.task_session_id);
  const cachedBind = cleanToken(cached?.bindingId ?? cached?.binding_id);
  const cachedProj = cleanToken(overrideProjectId || cached?.projectId || cached?.project_id);
  if (!next.task_session_id && cachedTask) next.task_session_id = cachedTask;
  if (!next.binding_id && cachedBind) next.binding_id = cachedBind;
  if (!next.project_id && cachedProj) next.project_id = cachedProj;
  return next;
}

export function enrichCaseSubmitPayload(
  payload: UnknownRecord,
  savedBrowser: CachedBinding | null | undefined,
): UnknownRecord {
  if (!savedBrowser) return payload;
  const next: UnknownRecord = { ...payload };
  if (!next.browser_session && savedBrowser.session) next.browser_session = savedBrowser.session;
  const projectId = savedBrowser.projectId ?? savedBrowser.project_id;
  if (!next.project_id && projectId) next.project_id = projectId;
  return next;
}

function requestTimeoutMs(operation: string, enriched: UnknownRecord): number | undefined {
  if (operation === 'case.submit' || operation === 'report.build') {
    const wait = Number(enriched.wait_seconds ?? (operation === 'report.build' ? 300 : 180));
    return Math.round((Math.min(360, wait) + 60) * 1000);
  }
  if (LONG_RUNNING_COVERAGE_OPERATIONS.has(operation)) {
    const wait = Number(enriched.wait_seconds ?? 120);
    return Math.round((Math.min(300, wait) + 30) * 1000);
  }
  return undefined;
}

function envelope(
  operation: string,
  requestId: string | null,
  identity: Partial<HostIdentity> | null | undefined,
  data: unknown,
  requestState: RequestState = 'completed',
): ServiceEnvelope {
  const fullIdentity: HostIdentity = {
    host: 'dsh',
    host_session_id: '',
    ...identity,
  };
  return {
    version: 1,
    operation,
    request_id: requestId,
    request_state: requestState,
    identity: resultIdentity(fullIdentity, asRecord(data)),
    data,
  };
}

export function errorText(value: unknown, fallback = 'autoSkill 请求失败', depth = 0): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed && trimmed !== '[object Object]' ? trimmed : fallback;
  }
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'object') return String(value) || fallback;
  if (!Array.isArray(value) && depth < 4) {
    const rec = value as UnknownRecord;
    for (const key of ['message', 'detail', 'error']) {
      const nested: string = errorText(rec[key], '', depth + 1);
      if (nested) return nested;
    }
  }
  try {
    const serialized = JSON.stringify(value);
    if (serialized && serialized !== '{}' && serialized !== '[]') {
      return serialized.length > 1000 ? serialized.slice(0, 1000) : serialized;
    }
  } catch {
    // Fall through to fallback.
  }
  return fallback;
}

function transportError(error: unknown, fallback: string, signal: AbortSignal | undefined): Error {
  const errName = getErrorName(error);
  const errCode = getProp(error, 'code');
  const errKind = getProp(error, 'kind');
  const reasonName = getErrorName(signal?.reason);
  if (errName === 'TimeoutError' || reasonName === 'TimeoutError') {
    return problem('timeout', '等待 autoSkill 响应超时');
  }
  if (
    signal?.aborted
    || errName === 'AbortError'
    || errCode === 'ABORTED'
    || errKind === 'user'
  ) {
    return Object.assign(problem('ABORTED', '操作已取消'), { name: 'AbortError' });
  }
  const message = errorText(error, fallback);
  if (error instanceof Error && error.message === message) return error;
  const code = typeof errCode === 'string' && errCode ? errCode : 'transport_error';
  const wrapped = problem(code, message);
  if (errName) wrapped.name = errName;
  if (errCode !== undefined && typeof errCode !== 'string') {
    (wrapped as unknown as UnknownRecord).code = errCode;
  }
  return wrapped;
}

const MAX_BODY_CHARS = 4_000_000;

async function readBody(response: ResponseLike): Promise<{ parsed: unknown; text: string }> {
  if (typeof response.text === 'function') {
    const raw = await response.text();
    if (!raw.trim()) return { parsed: null, text: '' };
    if (raw.length > MAX_BODY_CHARS) {
      throw problem(
        'payload_too_large',
        `autoSkill 响应体过大（${raw.length} 字符，上限 ${MAX_BODY_CHARS}），已拦截以防内存溢出`,
      );
    }
    try {
      return { parsed: JSON.parse(raw) as unknown, text: raw };
    } catch {
      return { parsed: null, text: raw.trim().slice(0, 4096) };
    }
  }
  return { parsed: await response.json(), text: '' };
}

function failed(
  operation: string,
  requestId: string | null,
  identity: Partial<HostIdentity> | null | undefined,
  error: unknown,
  state: RequestState,
): ServiceEnvelope {
  const recovery: UnknownRecord =
    state === 'failed'
      ? { note: '请求已被拒绝、未执行；按报错修正后直接重试。' }
      : {
          resource: 'operation',
          query: { request_id: requestId },
          note: '中断等待不代表业务已取消；先查询原操作，不要换键重复执行。',
        };
  return {
    ...envelope(operation, requestId, identity, null, state),
    error: { code: getErrorCode(error) ?? 'transport_error', message: errorText(error) },
    recovery,
  };
}

function identityHeader(name: string, value: unknown = ''): Record<string, string> {
  const str = typeof value === 'string' ? value : '';
  const encoded: Record<string, string> = {
    [`${name}-B64`]: Buffer.from(str, 'utf8').toString('base64url'),
  };
  return /^[\x20-\x7e]*$/.test(str) ? { ...encoded, [name]: str } : encoded;
}

function buildRequestHeaders({
  identity,
  bindingToken,
  agentId,
  projectId,
}: Pick<RequestOptions, 'identity' | 'bindingToken' | 'agentId' | 'projectId'>): Record<string, string> {
  const resolvedAgentId = cleanToken(agentId ?? identity?.agent_id) || 'main';
  const resolvedProjectId = cleanToken(projectId ?? identity?.project_id);
  const resolvedBinding = cleanToken(bindingToken ?? identity?.binding_id);
  return {
    'Content-Type': 'application/json',
    'X-Autoskill-Host': 'dsh',
    ...identityHeader('X-Autoskill-Host-Session', identity?.host_session_id ?? ''),
    ...identityHeader('X-Autoskill-Agent-Id', resolvedAgentId),
    ...identityHeader('X-Autoskill-Session', identity?.task_session_id ?? ''),
    'X-Autoskill-Workflow-Binding': resolvedBinding,
    ...(resolvedProjectId ? identityHeader('X-Autoskill-Project-Id', resolvedProjectId) : {}),
  };
}

function attachStepStatusHeader(response: ResponseLike, parsed: unknown): void {
  const stepHdr =
    typeof response.headers?.get === 'function'
      ? response.headers.get('x-autoskill-step-status')
      : null;
  if (!stepHdr || !parsed || typeof parsed !== 'object') return;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(stepHdr, 'base64url').toString('utf8'));
    Object.defineProperty(parsed, '_step_status', {
      value: decoded,
      enumerable: false,
      configurable: true,
    });
  } catch {
    // Ignore malformed step header.
  }
}

function replayPage(value: UnknownRecord, query: UnknownRecord): UnknownRecord {
  const rows = Array.isArray(value.results) ? value.results : [];
  const revision = hash({
    total: rows.length,
    items: rows.map((row) => {
      const rec = asRecord(row);
      const detail = asRecord(rec?.detail);
      return [
        rec?.id ?? null,
        rec?.status ?? rec?.state ?? detail?.state ?? null,
        rec?.updated_at ?? null,
        Array.isArray(detail?.assertions) ? detail.assertions.length : 0,
      ];
    }),
  });
  let offset = 0;
  if (typeof query.cursor === 'string' && query.cursor) {
    let cursor: UnknownRecord | null = null;
    try {
      cursor = asRecord(JSON.parse(Buffer.from(query.cursor, 'base64url').toString()));
    } catch {
      throw problem('cursor_expired', '运行结果游标无效');
    }
    if (
      !cursor
      || cursor.revision !== revision
      || typeof cursor.offset !== 'number'
      || !Number.isInteger(cursor.offset)
      || cursor.offset < 0
    ) {
      throw problem('cursor_expired', '运行结果已变化，请从第一页读取');
    }
    offset = cursor.offset;
  }
  const all = query.all === true || query.all === 'true';
  if (all && typeof query.cursor === 'string' && query.cursor) {
    throw problem('validation_error', 'all 不能与分页游标同时使用');
  }
  const rawLimit = Number(query.limit ?? 50);
  if (!Number.isInteger(rawLimit) || rawLimit < 1) throw problem('validation_error', 'limit 需要是正整数');
  const limit = Math.min(rawLimit, 100);
  const selected = all ? rows.slice(offset) : rows.slice(offset, offset + limit);
  const end = offset + selected.length;
  const next =
    end < rows.length
      ? Buffer.from(JSON.stringify({ revision, offset: end })).toString('base64url')
      : null;
  return {
    ...value,
    results: selected.map((rawRow) => {
      const rec = asRecord(rawRow) ?? {};
      const { detail, ...row } = rec;
      const detailRec = asRecord(detail);
      const assertions = detailRec?.assertions;
      return {
        ...row,
        detail_loaded: false,
        detail_ref: { run_id: value.id, result_id: row.id },
        state: row.state ?? detailRec?.state,
        assertion_count: Array.isArray(assertions) ? assertions.length : 0,
      };
    }),
    page: {
      total: rows.length,
      returned: selected.length,
      has_more: next !== null,
      next_cursor: next,
      content_revision: revision,
    },
  };
}

function collectFrozenIdsFromOp(
  operation: string,
  payload: UnknownRecord,
  data: unknown,
): { ids: string[]; replace: boolean; designVersion?: number | string } {
  const dataRec = asRecord(data);
  const frozenCases: string[] = [];
  const pushIds = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const rec = asRecord(item);
      const cid = rec?.case_id ?? rec?.id ?? rec?.scenario_id;
      if (typeof cid === 'string' && cid.trim()) frozenCases.push(cid.trim());
    }
  };

  if (operation === 'design.review') {
    const freezeRec = asRecord(dataRec?.freeze);
    const isFrozen = dataRec?.approved !== false && (Boolean(freezeRec) || Boolean(dataRec?.frozen_at));
    if (!isFrozen) return { ids: [], replace: false };
    const frozenDesignCases = getProp(getProp(dataRec?.freeze, 'design'), 'cases');
    pushIds(Array.isArray(frozenDesignCases) ? frozenDesignCases : dataRec?.cases);
    const rawVersion = freezeRec?.design_version ?? dataRec?.design_version;
    const designVersion =
      typeof rawVersion === 'number' || (typeof rawVersion === 'string' && rawVersion.trim())
        ? rawVersion
        : undefined;
    return {
      ids: [...new Set(frozenCases)],
      replace: true,
      ...(designVersion !== undefined ? { designVersion } : {}),
    };
  }
  if (operation === 'design.append') {
    if (!dataRec?.frozen_at) return { ids: [], replace: false };
    pushIds(payload?.cases);
    pushIds(payload?.scenarios);
    pushIds(dataRec?.cases);
    pushIds(dataRec?.scenarios);
    return { ids: [...new Set(frozenCases)], replace: false };
  }
  if (operation === 'scope.set') {
    if (dataRec?.lifecycle_frozen === false || dataRec?.requires_design_review === true) {
      return { ids: [], replace: false };
    }
    pushIds(getProp(dataRec?.scope, 'remaining'));
    return { ids: [...new Set(frozenCases)], replace: false };
  }
  if (operation === 'design.generate') {
    return { ids: [], replace: false };
  }
  pushIds(getProp(getProp(dataRec?.freeze, 'design'), 'cases'));
  return { ids: [...new Set(frozenCases)], replace: false };
}

function slimGoalPayload(payload: UnknownRecord | null | undefined): UnknownRecord | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const out: UnknownRecord = {};
  for (const key of ['goal', 'requirement', 'label', 'title']) {
    const val = payload[key];
    if (typeof val === 'string' && val.trim()) out[key] = val.trim();
  }
  return Object.keys(out).length ? out : undefined;
}

function extractCompactionPatch(
  operation: string,
  requestId: string | null,
  payload: UnknownRecord,
  data: unknown,
  identity: Partial<HostIdentity>,
  agentId = 'main',
): UnknownRecord {
  const dataRec = asRecord(data);
  const frozen = collectFrozenIdsFromOp(operation, payload, data);
  const failedCases: unknown[] = Array.isArray(dataRec?.failed_cases) ? [...dataRec.failed_cases] : [];
  if (operation === 'case.submit' && payload?.bug && dataRec?.case_id) {
    failedCases.push({ case_id: dataRec.case_id, reason: String(payload.bug) });
  }
  const goalPayload = slimGoalPayload(payload);
  return {
    operation,
    request_id: requestId,
    request_state: 'completed',
    agent_id: agentId,
    identity: { ...identity, agent_id: agentId },
    ...(goalPayload ? { payload: goalPayload } : {}),
    resolved_unknown_write_ids: requestId ? [requestId] : [],
    data,
    _step_status: dataRec?._step_status,
    ...(frozen.replace
      ? {
          frozen_case_ids: frozen.ids,
          replace_frozen_case_ids: true,
          ...(frozen.designVersion !== undefined ? { design_version: frozen.designVersion } : {}),
        }
      : frozen.ids.length
        ? { frozen_case_ids: frozen.ids }
        : {}),
    ...(failedCases.length ? { failed_cases: failedCases } : {}),
  };
}

export class HostService {
  spec: HostServiceSpec;
  workspace: string;
  fetch: typeof globalThis.fetch;
  fs: HostFs | undefined;
  workingDirectory: WorkingDirectoryLike | undefined;
  runtimeContext: unknown;
  journal: HostJournalLike;
  browserFailures: Map<string, string>;
  browserContext: Map<string, CachedBinding>;
  compactionCache: Map<string, UnknownRecord>;
  agents: AgentsRegistryLike | undefined;

  constructor(spec: HostServiceSpec, options: HostServiceOptions = {}) {
    this.spec = spec;
    this.workspace = options.workspace ?? spec?.workspace ?? workspaceFor(spec);
    this.fetch = options.fetch ?? spec?.fetch ?? globalThis.fetch;
    this.fs = options.fs;
    this.workingDirectory = options.workingDirectory;
    this.runtimeContext = options.runtimeContext;
    this.journal = new HostJournalCtor(this.workspace);
    this.browserFailures = new Map();
    this.browserContext = new Map();
    this.compactionCache = new Map();
    this.agents = undefined;
  }

  compactionFilePath(agentOrScopeKey: AgentOrKey): string {
    const { scopeKey } = resolveScope(agentOrScopeKey);
    return join(this.journal.folder, `compaction-${hash(scopeKey)}.json`);
  }

  async getCompactionCheckpoint(agentOrScopeKey: AgentOrKey): Promise<UnknownRecord | null> {
    const { scopeKey } = resolveScope(agentOrScopeKey);
    if (this.compactionCache.has(scopeKey)) return this.compactionCache.get(scopeKey) ?? null;
    const parsed = asRecord(await readJsonOrNull(this.compactionFilePath(scopeKey)).catch(() => null));
    if (parsed !== null) {
      capMap(this.compactionCache, scopeKey, parsed);
      return parsed;
    }
    return await this.journal.getLifecycle(scopeKey).catch(() => null);
  }

  async saveCompactionCheckpoint(
    agentOrScopeKey: AgentOrKey,
    patch: unknown,
  ): Promise<UnknownRecord | null> {
    const { agentId, scopeKey } = resolveScope(agentOrScopeKey);
    return await this.journal.serial(scopeKey, '__compaction__', async () => {
      const existing = await this.getCompactionCheckpoint(scopeKey);
      const patchRec = asRecord(patch);
      const scopedPatch = patchRec && !patchRec.agent_id ? { ...patchRec, agent_id: agentId } : patch;
      const merged = compactionCheckpoint(scopedPatch, existing);
      if (!merged) return null;
      capMap(this.compactionCache, scopeKey, merged);
      await writeJsonAtomic(this.compactionFilePath(scopeKey), merged);
      return merged;
    });
  }

  async persistLifecycle(scopeKey: string, patch: unknown): Promise<void> {
    await this.journal.saveLifecycle(scopeKey, patch).catch(() => null);
    await this.saveCompactionCheckpoint(scopeKey, patch).catch(() => null);
  }

  async request(
    path: string,
    {
      method,
      body,
      signal,
      identity,
      bindingToken,
      agentId,
      projectId,
      timeoutMs = 20000,
    }: RequestOptions = {},
  ): Promise<UnknownRecord> {
    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const resolvedMethod = method ?? (body === undefined ? 'GET' : 'POST');
    const startedPerf = performance.now();
    let response: Response;
    try {
      response = await this.fetch(this.spec.origin + path, {
        method: resolvedMethod,
        signal: requestSignal,
        headers: buildRequestHeaders({ identity, bindingToken, agentId, projectId }),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw transportError(error, `autoSkill 请求失败 (${path})`, requestSignal);
    }
    let parsed: unknown;
    let rawText: string;
    try {
      ({ parsed, text: rawText } = await readBody(response));
    } catch (error) {
      throw transportError(error, `autoSkill 响应读取失败 (HTTP ${response.status})`, requestSignal);
    }
    const parsedRec = asRecord(parsed);
    if (!response.ok) {
      const code = typeof parsedRec?.code === 'string' && parsedRec.code ? parsedRec.code : 'http_error';
      const fallback = `autoSkill HTTP ${response.status}`;
      const message = parsed !== null ? errorText(parsed, fallback) : errorText(rawText, fallback);
      const err = createExtendedProblem(code, message);
      err.status = response.status;
      err.details = parsedRec?.details;
      throw err;
    }
    if (parsed === null || parsedRec === null) {
      const err = createExtendedProblem(
        'http_error',
        rawText || `autoSkill 返回了非 JSON 响应 (HTTP ${response.status})`,
      );
      err.status = response.status;
      throw err;
    }
    attachStepStatusHeader(response, parsedRec);
    transportMetaByResult.set(parsedRec, {
      backend_ms: Math.max(0, performance.now() - startedPerf),
      raw_output_bytes: Buffer.byteLength(rawText, 'utf8'),
      http_status: response.status,
    });
    return parsedRec;
  }

  async context(
    agent: AgentOrKey,
    query: UnknownRecord = {},
    signal: AbortSignal | undefined = undefined,
  ): Promise<UnknownRecord> {
    const { hostSessionId: id, agentId, scopeKey } = resolveScope(agent);
    const cached = this.browserContext.get(scopeKey) ?? {};
    const ctxIdentity = applyCachedIdentity(identityOf(id, null), cached, agentId);
    const allowed = Object.fromEntries(
      ['binding_id', 'limit', 'cursor', 'runs_limit', 'runs_cursor', 'revision_only']
        .filter((key) => query[key] !== undefined)
        .map((key) => [key, query[key]]),
    );
    const data = await this.request(
      queryPath('/api/host/context', { ...allowed, host: 'dsh', host_session_id: id }),
      {
        signal,
        identity: ctxIdentity,
        agentId,
        bindingToken: cached.bindingToken || ctxIdentity.binding_id,
        projectId: ctxIdentity.project_id,
      },
    );
    const bindingRec = asRecord(data?.binding);
    if (!query.binding_id && bindingRec) {
      mergeCachedBinding(this.browserContext, scopeKey, {
        projectId: bindingRec.project_id,
        bindingId: bindingRec.id ?? bindingRec.binding_id,
        taskSessionId: bindingRec.task_session_id,
      });
    }
    const scopedData: UnknownRecord = {
      ...data,
      agent_id: agentId,
      ...(data?._step_status !== undefined ? { _step_status: data._step_status } : {}),
    };
    const savedLifecycle = await this.getCompactionCheckpoint(scopeKey).catch(() => null);
    const lifecycle = compactionCheckpoint(scopedData, savedLifecycle);
    await this.persistLifecycle(scopeKey, scopedData);
    return {
      version: 1,
      host_session_id: id,
      agent_id: agentId,
      ...data,
      ...(lifecycle ? { lifecycle } : {}),
    };
  }

  async filesContext(
    agent: AgentOrKey,
    signal?: AbortSignal,
  ): Promise<{ fs: HostFs | undefined; cwd: string | undefined; signal: AbortSignal | undefined }> {
    const active =
      typeof agent === 'object' && agent !== null
        ? agent
        : typeof agent === 'string'
          ? this.agents?.get(agent)
          : undefined;
    const fs = this.fs;
    const directory = this.workingDirectory;
    const cwd = active && directory ? await directory.ensure(active, signal) : undefined;
    return { fs: active ? fs : undefined, cwd, signal };
  }

  async read(agent: AgentOrKey, args: unknown, signal?: AbortSignal): Promise<ServiceEnvelope> {
    const argsRec = object(args);
    const resource = typeof argsRec.resource === 'string' ? argsRec.resource : '';
    const query = object(argsRec.query ?? {});
    const { hostSessionId: id, agentId, scopeKey } = resolveScope(agent);
    const cachedBefore = this.browserContext.get(scopeKey) ?? {};
    if (resource === 'operation') {
      const result = await this.operation(
        agent,
        identifier(query.request_id, '原 request_id'),
        signal,
      );
      const opIdentity = applyCachedIdentity(identityOf(id, null), cachedBefore, agentId);
      return envelope('operation', null, opIdentity, result);
    }
    const context = await this.context(
      agent,
      { ...query, binding_id: argsRec.binding_id ?? query.binding_id },
      signal,
    );
    const cached = this.browserContext.get(scopeKey) ?? {};
    const bindingRec = asRecord(context.binding);
    const identity = applyCachedIdentity(identityOf(id, bindingRec, query), cached, agentId);
    if (resource === 'context') return envelope('context', null, identity, context);
    const reports = Array.isArray(context.reports) ? context.reports : [];
    const firstReportId = getProp(reports[0], 'report_id');
    const effectiveQuery =
      resource === 'report'
      && !query.report_id
      && !bindingRec?.report_id
      && firstReportId
        ? { ...query, report_id: firstReportId }
        : query;
    const routeBinding: UnknownRecord = bindingRec
      ? {
          ...identity,
          ...bindingRec,
          project_id: bindingRec.project_id || identity.project_id,
        }
      : { ...identity };
    const route = readRoute(resource, effectiveQuery, routeBinding);
    const data =
      resource === 'run'
        ? await this.readRun(identity, query, signal, cached)
        : await this.request(route, {
            signal,
            identity,
            agentId,
            bindingToken: cached.bindingToken || identity.binding_id,
            projectId: identity.project_id,
          });
    const withFiles =
      resource === 'report'
        ? { ...data, host_files: await reportFiles(data, await this.filesContext(agent, signal), query) }
        : data;
    const out = envelope(resource, null, identity, withFiles);
    attachTransportMeta(out, getTransportMeta(data));
    return out;
  }

  async readRun(
    identity: HostIdentity,
    query: UnknownRecord,
    signal: AbortSignal | undefined,
    cached: CachedBinding | null = null,
  ): Promise<UnknownRecord> {
    const id = identifier(identity.run_id, 'run_id');
    const run = await this.request(`/api/runs/${encodeURIComponent(id)}`, {
      signal,
      identity,
      agentId: identity.agent_id,
      bindingToken: cached?.bindingToken || identity.binding_id,
      projectId: identity.project_id,
    });
    if (query.case) {
      const results = Array.isArray(run.results) ? run.results : [];
      const found = results.filter((rawRow) => {
        const row = asRecord(rawRow);
        if (!row) return false;
        return (
          String(row.id) === String(query.case).replace(/^result:/, '') || row.case_id === query.case
        );
      });
      if (found.length !== 1) {
        throw problem('validation_error', '请用本次运行中唯一的 result:<结果 id> 读取详情');
      }
      const single = { ...run, results: found };
      attachTransportMeta(single, getTransportMeta(run));
      return single;
    }
    const paged = replayPage(run, query);
    attachTransportMeta(paged, getTransportMeta(run));
    return paged;
  }

  async task(agent: AgentOrKey, args: unknown, signal?: AbortSignal): Promise<ServiceEnvelope> {
    const argsRec = object(args);
    const operation = typeof argsRec.operation === 'string' ? argsRec.operation : '';
    const { scopeKey } = resolveScope(agent);
    const requestId = identifier(argsRec.request_id, '稳定的 request_id；重试沿用原值');
    if (!TASK_OPERATIONS.includes(operation)) {
      throw problem('validation_error', '没有这个任务操作');
    }
    const isReadOnly = READ_ONLY_TASK_OPERATIONS.includes(operation);
    const payload = operation === 'case.submit' && Array.isArray(argsRec.payload)
      ? { cases: argsRec.payload }
      : object(argsRec.payload ?? {});
    const fingerprint = hash({
      operation,
      binding_id: argsRec.binding_id ?? null,
      payload,
    });
    if (isReadOnly) {
      signal?.throwIfAborted();
      return this.dispatch(agent, argsRec, fingerprint, signal);
    }
    const retryable = (saved: JournalEntry): boolean =>
      saved.result?.request_state === 'failed'
      && ['validation_error', 'selection_required'].includes(saved.result?.error?.code ?? '');
    const alwaysRun = operation === 'report.build';
    return await this.journal.serial(scopeKey, requestId, async () => {
      const saved = await this.journal.get(scopeKey, requestId);
      const previous = alwaysRun && saved?.operation === operation ? null : saved;
      if (previous) {
        const retryableValidationFailure =
          previous.operation === operation && retryable(previous);
        if (!retryableValidationFailure) {
          if (previous.fingerprint !== fingerprint) {
            throw problem(
              'idempotency_conflict',
              '同一 request_id 已用于不同操作或参数；修改参数重试请更换新的 request_id（如 p2、s2）',
            );
          }
          const reconciled = await this.operation(agent, requestId, signal);
          if (reconciled?.request_state !== 'unknown') return reconciled;
        }
      }
      signal?.throwIfAborted();
      return this.dispatch(agent, argsRec, fingerprint, signal);
    });
  }

  async recordUnknownWriteCheckpoint(
    scopeKey: string,
    agentId: string,
    identity: Partial<HostIdentity>,
    operation: string,
    requestId: string,
  ): Promise<void> {
    await this.saveCompactionCheckpoint(scopeKey, {
      agent_id: agentId,
      identity: { ...identity, agent_id: agentId },
      operation,
      request_id: requestId,
      request_state: 'unknown',
      pending_unknown_writes: [
        {
          request_id: requestId,
          operation,
          at: new Date().toISOString(),
        },
      ],
    }).catch(() => null);
  }

  async dispatch(
    agent: AgentOrKey,
    args: UnknownRecord,
    fingerprint: string,
    signal?: AbortSignal,
  ): Promise<ServiceEnvelope> {
    const operation = typeof args.operation === 'string' ? args.operation : '';
    const requestId = typeof args.request_id === 'string' ? args.request_id : '';
    const { hostSessionId: id, agentId, scopeKey } = resolveScope(agent);
    const isReadOnly = READ_ONLY_TASK_OPERATIONS.includes(operation);
    const prevBindingBeforeContext = this.browserContext.get(scopeKey);
    const prevBindingId = cleanToken(
      prevBindingBeforeContext?.bindingId ?? prevBindingBeforeContext?.binding_id,
    );
    const context = await this.context(agent, { binding_id: args.binding_id }, signal);
    const payload = operation === 'case.submit' && Array.isArray(args.payload)
      ? { cases: args.payload }
      : object(args.payload ?? {});
    const cached = this.browserContext.get(scopeKey);
    let enriched = ENRICHED_PROJECT_OPERATIONS.has(operation)
      ? enrichCaseSubmitPayload(payload, cached)
      : payload;
    // A new DSH binding must start on the same default session used by browser commands.
    if (
      operation === 'binding.put'
      && !cleanToken(enriched.task_session_id)
      && !cleanToken(enriched.binding_id)
    ) {
      enriched = { ...enriched, task_session_id: defaultBrowserSession(id, agentId) };
    }
    const requestRec = asRecord(payload.request);
    const supplied: UnknownRecord =
      operation === 'run.start' && requestRec
        ? {
            ...payload,
            ...requestRec,
            task_session_id: requestRec.session_id ?? payload.task_session_id,
          }
        : enriched;
    const bindingRec = asRecord(context.binding);
    const identity = applyCachedIdentity(identityOf(id, bindingRec, supplied), cached, agentId);
    if (
      !operation.startsWith('binding.')
      && !PROJECT_SCOPED_OPERATIONS.has(operation)
      && identity.task_session_id === undefined
    ) {
      throw problem(
        'selection_required',
        '请先绑定并选中任务，或明确提供 task_session_id；不会按最近任务猜测',
      );
    }
    const journal: JournalEntry = {
      fingerprint,
      operation,
      payload,
      identity,
      request_id: requestId,
      result: envelope(operation, requestId, identity, null, 'unknown'),
    };
    if (!isReadOnly) await this.journal.save(scopeKey, requestId, journal);
    let dispatched = false;
    try {
      const route = taskRoute(operation, enriched, identity, requestId);
      signal?.throwIfAborted();
      dispatched = true;
      const reqTimeoutMs = requestTimeoutMs(operation, enriched);
      const bindingToken =
        typeof payload.binding_token === 'string'
          ? payload.binding_token
          : (cached?.bindingToken ?? identity.binding_id);
      const data = await this.request(route.path, {
        method: route.method,
        body: route.body,
        signal,
        identity,
        agentId,
        bindingToken,
        projectId: identity.project_id,
        ...(reqTimeoutMs ? { timeoutMs: reqTimeoutMs } : {}),
      });
      syncBrowserContextOnBinding(
        this.browserContext,
        scopeKey,
        operation,
        data,
        payload,
        context,
        prevBindingId,
      );
      const result = envelope(operation, requestId, identity, data);
      attachTransportMeta(result, getTransportMeta(data));
      if (!isReadOnly) await this.journal.save(scopeKey, requestId, { ...journal, result });
      const patch = extractCompactionPatch(
        operation,
        requestId,
        enriched,
        data,
        result.identity,
        agentId,
      );
      await this.persistLifecycle(scopeKey, patch);
      return result;
    } catch (error) {
      const status = getErrorStatus(error);
      const uncertain = dispatched && !isReadOnly && (!status || status >= 500);
      const state: RequestState = uncertain ? 'unknown' : 'failed';
      emitRuntimeLog(this.workspace, 'warn', 'task.failed', {
        session_id: identity.task_session_id,
        project_id: identity.project_id,
        run_id: identity.run_id,
        status: state,
        code: getErrorCode(error) ?? 'transport_error',
        err: errorText(error),
        meta: { operation, request_id: requestId, agent_id: agentId },
      });
      const result = failed(operation, requestId, identity, error, state);
      if (!isReadOnly) await this.journal.save(scopeKey, requestId, { ...journal, result });
      if (!isReadOnly && state === 'unknown') {
        await this.recordUnknownWriteCheckpoint(
          scopeKey,
          agentId,
          identity,
          operation,
          requestId,
        );
      }
      return result;
    }
  }

  async clearUnknownWriteCheckpoint(
    scopeKey: string,
    agentId: string,
    identity: Partial<HostIdentity> | null | undefined,
    requestId: string,
  ): Promise<void> {
    await this.saveCompactionCheckpoint(scopeKey, {
      agent_id: agentId,
      ...(identity ? { identity: { ...identity, agent_id: agentId } } : {}),
      resolved_unknown_write_ids: [requestId],
    }).catch(() => null);
  }

  async probeRemoteReceiptWithoutJournal(
    id: string,
    agentId: string,
    scopeKey: string,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<ServiceEnvelope | null> {
    if (!this.spec?.origin) return null;
    const cached = this.browserContext.get(scopeKey) ?? null;
    const identity = applyCachedIdentity(identityOf(id, null), cached, agentId);
    const reqOpts: RequestOptions = {
      signal,
      identity,
      agentId,
      bindingToken: cached?.bindingToken || identity.binding_id,
      projectId: identity.project_id,
      timeoutMs: 5000,
    };
    const wfQuery: UnknownRecord = {
      host: 'dsh',
      host_session_id: id,
      kind: 'workflow',
      key: requestId,
      scope: workflowReceiptScope(identity),
    };
    const wf = await this.request(queryPath('/api/host/requests', wfQuery), reqOpts).catch(() => null);
    if (wf?.state === 'completed') {
      return envelope('operation', requestId, identity, wf.response);
    }
    if (wf?.state === 'pending') {
      return envelope('operation', requestId, identity, null, 'unknown');
    }
    const bindQuery: UnknownRecord = { host: 'dsh', host_session_id: id, kind: 'binding', key: requestId };
    const bind = await this.request(queryPath('/api/host/requests', bindQuery), reqOpts).catch(() => null);
    if (bind?.state === 'completed') {
      return envelope('binding.put', requestId, identity, bind.response);
    }
    const execPath = queryPath('/api/execution-requests', {
      scope: workflowReceiptScope(identity),
      idempotency_key: requestId,
    });
    const execData = await this.request(execPath, reqOpts).catch(() => null);
    if (execData?.run_id) {
      return envelope('run.start', requestId, identity, execData);
    }
    return null;
  }

  async operation(
    agent: AgentOrKey,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<ServiceEnvelope> {
    const { hostSessionId: id, agentId, scopeKey } = resolveScope(agent);
    const saved = await this.journal.get(scopeKey, requestId);
    if (!saved) {
      const remoteRecovered = await this.probeRemoteReceiptWithoutJournal(
        id,
        agentId,
        scopeKey,
        requestId,
        signal,
      );
      if (remoteRecovered) {
        if (remoteRecovered.request_state === 'completed') {
          await this.clearUnknownWriteCheckpoint(scopeKey, agentId, remoteRecovered.identity, requestId);
        }
        return remoteRecovered;
      }
      return failed(
        'operation',
        requestId,
        { ...identityOf(id, null), agent_id: agentId },
        problem('receipt_missing', '本宿主没有这个操作回执'),
        'unknown',
      );
    }
    if (saved.result.request_state !== 'unknown' && saved.operation !== 'run.start') {
      if (saved.result.request_state === 'completed' || saved.result.request_state === 'failed') {
        await this.clearUnknownWriteCheckpoint(scopeKey, agentId, saved.identity, requestId);
      }
      return saved.result;
    }
    const outcome = await this.reconcileOutcome(saved, signal, agentId, scopeKey);
    if (!outcome.data) {
      if (outcome.confirmedMissing) {
        await this.clearUnknownWriteCheckpoint(scopeKey, agentId, saved.identity, requestId);
      }
      return saved.result;
    }
    const result = envelope(saved.operation, requestId, saved.identity, outcome.data);
    await this.journal.save(scopeKey, requestId, { ...saved, result });
    const patch = extractCompactionPatch(
      saved.operation,
      requestId,
      saved.payload,
      outcome.data,
      result.identity,
      agentId,
    );
    await this.persistLifecycle(scopeKey, patch);
    return result;
  }

  async reconcileOutcome(
    saved: JournalEntry,
    signal: AbortSignal | undefined,
    agentId = 'main',
    scopeKey: string | null = null,
  ): Promise<{ data: unknown; confirmedMissing: boolean }> {
    const cached = scopeKey ? this.browserContext.get(scopeKey) : null;
    const identity = applyCachedIdentity(saved.identity ?? {}, cached, agentId);
    const reqOpts: RequestOptions = {
      signal,
      identity,
      agentId,
      bindingToken: cached?.bindingToken || identity.binding_id,
      projectId: identity.project_id,
    };
    try {
      if (saved.operation === 'run.start') {
        const data = await this.request(
          queryPath('/api/execution-requests', {
            scope: workflowReceiptScope(identity),
            idempotency_key: saved.request_id,
          }),
          reqOpts,
        );
        return { data, confirmedMissing: false };
      }
      const query = receiptQuery({ ...saved, identity });
      if (!query) return { data: null, confirmedMissing: false };
      const receipt = await this.request(
        queryPath('/api/host/requests', query as unknown as UnknownRecord),
        reqOpts,
      );
      if (receipt.state === 'completed') return { data: receipt.response, confirmedMissing: false };
      return { data: null, confirmedMissing: receipt.state === 'missing' };
    } catch (error) {
      if (getErrorStatus(error) === 404) return { data: null, confirmedMissing: true };
      throw error;
    }
  }

  async download(
    agent: AgentOrKey,
    reportId: string,
    format: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    hostSessionId(agent);
    identifier(reportId, 'report_id');
    if (!REPORT_FORMATS.includes(format as ReportFormat)) {
      throw problem('validation_error', '报告格式需要是 excel、markdown 或 bugs');
    }
    const response = await this.fetch(
      `${this.spec.origin}/api/task-reports/${encodeURIComponent(reportId)}/${format}`,
      { signal },
    );
    const headers = new Headers({ 'Cache-Control': 'no-store' });
    for (const key of ['content-type', 'content-disposition', 'content-length']) {
      const value = response.headers.get(key);
      if (value) headers.set(key, value);
    }
    return new Response(response.body, { status: response.status, headers });
  }

  rememberBrowser(
    agentOrScopeKey: AgentOrKey,
    session: string,
    projectId: string | undefined,
    closing: boolean,
    explicitProject = false,
  ): void {
    const { scopeKey } = resolveScope(agentOrScopeKey);
    const prev = this.browserContext.get(scopeKey) ?? {};
    if (closing) {
      const keepSession = prev.session ?? session;
      const keepProject = prev.projectId ?? prev.project_id ?? projectId;
      capMap(this.browserContext, scopeKey, {
        ...prev,
        session: keepSession,
        projectId: keepProject,
        project_id: keepProject,
      });
      return;
    }
    const nextProjectId = projectId ?? prev.projectId ?? prev.project_id;
    capMap(this.browserContext, scopeKey, {
      ...prev,
      session,
      ...(nextProjectId !== undefined ? { projectId: nextProjectId, project_id: nextProjectId } : {}),
      explicitProject: Boolean(explicitProject || prev.explicitProject),
    });
  }

  buildBrowserRequest(
    agentOrScopeKey: AgentOrKey,
    args: UnknownRecord,
  ): { body: BrowserRequestBody; projectId: string | undefined; timeoutMs: number } {
    const { hostSessionId: id, agentId, scopeKey } = resolveScope(agentOrScopeKey);
    const remembered = this.browserContext.get(scopeKey) ?? {};
    const asked = typeof args.session === 'string' ? args.session.trim() : '';
    const session =
      asked && asked !== id && asked !== scopeKey
        ? asked
        : (remembered.session ?? defaultBrowserSession(id, agentId));
    const rawProjectId = args.project_id ?? remembered.projectId ?? remembered.project_id;
    const projectId = typeof rawProjectId === 'string' && rawProjectId ? rawProjectId : undefined;
    const cmdArgs = Array.isArray(args.args) ? args.args.map((v) => String(v)) : [];
    const body: BrowserRequestBody = { args: cmdArgs, session };
    for (const field of ['stdin', 'headed', 'timeout', 'insecure_tls']) {
      if (args[field] !== undefined) body[field] = args[field];
    }
    if (projectId !== undefined) body.project_id = projectId;
    const rawSeconds =
      typeof args.timeout === 'number' && Number.isFinite(args.timeout) && args.timeout > 0
        ? Math.min(120, args.timeout)
        : 60;
    const waiting = cmdArgs[0] === 'wait' && cmdArgs[1] === 'ai' && cmdArgs[2] !== 'arm';
    const seconds = waiting
      ? Math.min(
          86400,
          Number(cmdArgs.slice(2).find((v) => /^\d+(?:\.\d+)?$/.test(v)) ?? 300),
        )
      : rawSeconds;
    return { body, projectId, timeoutMs: Math.round((seconds + 30) * 1000) };
  }

  rememberBinding(agentOrScopeKey: AgentOrKey, binding: BindingFields = {}): void {
    const { scopeKey } = resolveScope(agentOrScopeKey);
    mergeCachedBinding(this.browserContext, scopeKey, {
      projectId: binding?.project_id ?? binding?.projectId,
      bindingId: binding?.id ?? binding?.binding_id ?? binding?.bindingId,
      taskSessionId: binding?.task_session_id ?? binding?.taskSessionId ?? binding?.session_id,
      bindingToken: binding?.binding_token ?? binding?.bindingToken,
    });
  }

  async verifyRemoteLifecycleFrozen(
    agentOrScopeKey: AgentOrKey,
    projectId: string | undefined,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!projectId) return false;
    const { hostSessionId: id, agentId, scopeKey } = resolveScope(agentOrScopeKey);
    const cached = this.browserContext.get(scopeKey) ?? {};
    const identity = applyCachedIdentity(identityOf(id, null), cached, agentId, projectId);
    const remoteSession = identity.task_session_id || id;
    try {
      const lc = await this.request(
        queryPath(`/api/projects/${encodeURIComponent(projectId)}/lifecycle`, { session: remoteSession }),
        {
          signal,
          identity,
          agentId,
          bindingToken: cached.bindingToken || identity.binding_id,
          projectId,
          timeoutMs: 5000,
        },
      );
      const phase = typeof lc?.phase === 'string' ? lc.phase : '';
      const isFrozenPhase = ['READY', 'EXECUTING', 'VERIFYING', 'AUDITING'].includes(phase);
      if (lc?.design_hash && lc?.design_version && (lc.frozen_at || isFrozenPhase)) {
        await this.saveCompactionCheckpoint(scopeKey, {
          project_id: projectId,
          agent_id: agentId,
          lifecycle: lc,
        }).catch(() => null);
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  async assertBrowserPreSendGate(
    agentOrScopeKey: AgentOrKey,
    body: BrowserRequestBody,
    projectId: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const op = String(body.args[0] || '').trim().toLowerCase();
    if (!op) return;
    const { assertFormalBrowserWriteAllowed } = await loadBrowserDraft();
    const { hostSessionId: id, agentId, scopeKey } = resolveScope(agentOrScopeKey);
    const cached = this.compactionCache.get(scopeKey) ?? null;
    const cachedPhase = typeof cached?.phase === 'string' ? cached.phase : '';
    const cachedFrozenHash =
      cached?.project_id === projectId
      && typeof cached?.design_hash === 'string'
      && cached.design_hash
      && ['READY', 'EXECUTING', 'VERIFYING', 'AUDITING'].includes(cachedPhase)
        ? cached.design_hash
        : '';
    try {
      assertFormalBrowserWriteAllowed(body.session, op, body.args, {
        projectId: projectId || '',
        hostSessionId: id,
        agentId,
        agent_id: agentId,
        ...(cachedFrozenHash ? { designHash: cachedFrozenHash } : {}),
        root: this.workspace,
      });
    } catch (error) {
      const code = getErrorCode(error);
      if (
        code === 'DESIGN_NOT_FROZEN'
        && (await this.verifyRemoteLifecycleFrozen(scopeKey, projectId, signal))
      ) {
        return;
      }
      throw problem(code || 'DESIGN_NOT_FROZEN', errorText(error));
    }
  }

  async browser(
    agent: AgentOrKey,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<UnknownRecord> {
    const argsRec = object(args);
    const { hostSessionId: id, agentId, scopeKey } = resolveScope(agent);
    validateBrowserCommandArgs(argsRec.args);
    const { body, projectId, timeoutMs } = this.buildBrowserRequest(agent, argsRec);
    await this.assertBrowserPreSendGate(agent, body, projectId, signal);

    const cached = this.browserContext.get(scopeKey) ?? {};
    const identity = applyCachedIdentity(identityOf(id, null), cached, agentId, projectId);
    const key = JSON.stringify([scopeKey, body.session]);
    try {
      const result = await this.request('/api/browser/raw', {
        body,
        signal,
        identity,
        agentId,
        bindingToken: cached.bindingToken || identity.binding_id,
        projectId: identity.project_id,
        timeoutMs,
      });
      if (result?.ok !== false) this.browserFailures.delete(key);
      const stepProj = getProp(result?._step_status, 'project_id');
      const effectiveProj = projectId ?? (typeof stepProj === 'string' && stepProj ? stepProj : undefined);
      this.rememberBrowser(
        scopeKey,
        body.session,
        effectiveProj,
        body.args[0] === 'close',
        Boolean(argsRec.project_id),
      );
      const scopedResult: UnknownRecord = {
        ...result,
        agent_id: agentId,
        ...(result?._step_status !== undefined ? { _step_status: result._step_status } : {}),
      };
      await this.persistLifecycle(scopeKey, scopedResult);
      return result;
    } catch (error) {
      const code = getErrorCode(error);
      if (
        code === 'ABORTED'
        || code === 'assertion_failed'
        || code === 'stale_ref'
      ) {
        throw error;
      }
      const message = errorText(error);
      const signature = hash([body.args[0], code, message]);
      if (this.browserFailures.get(key) === signature && error instanceof Error) {
        error.message +=
          '\n同一会话连续两次遇到此错误：停止原样重试。保留浏览器，先用 ["snapshot"] 核对页面、弹窗与登录权限；验证码超时应排查本地识别服务，不改用截图、图片读取工具或 Base64 搬图。无法恢复则记录阻塞，继续不依赖它的功能。';
      }
      capMap(this.browserFailures, key, signature);
      throw error;
    }
  }
}
