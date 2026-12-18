// Share one transport adapter between native tools, human commands and authenticated UI routes.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { skillAppModuleUrl, workspaceFor } from './data-root.mjs';
import { compactionCheckpoint } from './host-compaction.mjs';
import { REPORT_FORMATS, reportFiles } from './host-files.mjs';
import { HostJournal, hash, scopeKeyFor } from './host-journal.mjs';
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
} from './host-operations.mjs';
import { emitRuntimeLog } from './runtime-log.mjs';

let browserDraftPromise = null;
function loadBrowserDraft() {
  if (!browserDraftPromise) {
    browserDraftPromise = import(skillAppModuleUrl('browser-draft.mjs')).catch((error) => {
      browserDraftPromise = null;
      throw error;
    });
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
  ...COVERAGE_OPERATIONS,
]);

const LONG_RUNNING_COVERAGE_OPERATIONS = new Set([
  'inventory.scan',
  'design.generate',
  'design.review',
  'regression.prepare',
]);

function cleanToken(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).trim();
}

export function hostSessionId(agent) {
  return identifier(
    typeof agent === 'string' ? agent : agent?.session?.id,
    '当前 DSH 会话身份',
  );
}

export function agentIdentity(agent) {
  const id = hostSessionId(agent);
  if (!agent || typeof agent !== 'object') {
    return { hostSessionId: id, agentId: 'main' };
  }
  const candidates = [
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

export { scopeKeyFor as agentScopeKey };

function resolveScope(agentOrKey) {
  if (typeof agentOrKey === 'string') {
    if (agentOrKey.startsWith('[')) {
      let parsed = null;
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

function defaultBrowserSession(hId, aId) {
  return !aId || aId === 'main'
    ? `dsh-${hash(hId).slice(0, 12)}`
    : `dsh-${hash([hId, aId]).slice(0, 12)}`;
}

function capMap(map, key, value) {
  if (map.size >= 128 && !map.has(key)) map.delete(map.keys().next().value);
  map.set(key, value);
}

function mergeCachedBinding(map, scopeKey, fields, { explicitProject = false, clearIfEmpty = false } = {}) {
  const prev = map.get(scopeKey) || {};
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
  const next = { ...prev };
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

function syncBrowserContextOnBinding(map, scopeKey, operation, data, payload, context) {
  if (!operation.startsWith('binding.')) return;
  const selId = data?.selection?.binding_id ?? data?.binding?.id ?? payload.binding_id;
  const matched = selId
    ? (context?.bindings?.items ?? []).find((b) => b.id === selId || b.binding_id === selId)
    : null;
  const nextProj = data?.binding?.project_id ?? matched?.project_id ?? payload.project_id;
  const nextSess = data?.binding?.task_session_id ?? matched?.task_session_id ?? payload.task_session_id;
  const nextBind = selId ?? matched?.id ?? payload.binding_token;
  mergeCachedBinding(
    map,
    scopeKey,
    {
      projectId: nextProj,
      bindingId: nextBind,
      taskSessionId: nextSess,
      bindingToken: payload.binding_token ?? nextBind,
    },
    { explicitProject: false, clearIfEmpty: true },
  );
}

function applyCachedIdentity(baseIdentity, cached, agentId, overrideProjectId = '') {
  const next = { ...baseIdentity, agent_id: agentId };
  const cachedTask = cleanToken(cached?.taskSessionId ?? cached?.task_session_id);
  const cachedBind = cleanToken(cached?.bindingId ?? cached?.binding_id);
  const cachedProj = cleanToken(overrideProjectId || cached?.projectId || cached?.project_id);
  if (!next.task_session_id && cachedTask) next.task_session_id = cachedTask;
  if (!next.binding_id && cachedBind) next.binding_id = cachedBind;
  if (!next.project_id && cachedProj) next.project_id = cachedProj;
  return next;
}

export function enrichCaseSubmitPayload(payload, savedBrowser) {
  if (!savedBrowser) return payload;
  const next = { ...payload };
  if (!next.browser_session && savedBrowser.session) next.browser_session = savedBrowser.session;
  const projectId = savedBrowser.projectId ?? savedBrowser.project_id;
  if (!next.project_id && projectId) next.project_id = projectId;
  return next;
}

function requestTimeoutMs(operation, enriched) {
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

function envelope(operation, requestId, identity, data, requestState = 'completed') {
  return {
    version: 1,
    operation,
    request_id: requestId,
    request_state: requestState,
    identity: resultIdentity(identity, data),
    data,
  };
}

export function errorText(value, fallback = 'autoSkill 请求失败', depth = 0) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed && trimmed !== '[object Object]' ? trimmed : fallback;
  }
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'object') return String(value) || fallback;
  if (!Array.isArray(value) && depth < 4) {
    for (const key of ['message', 'detail', 'error']) {
      const nested = errorText(value[key], '', depth + 1);
      if (nested) return nested;
    }
  }
  try {
    const serialized = JSON.stringify(value);
    if (serialized && serialized !== '{}' && serialized !== '[]') return serialized;
  } catch {
    // Fall through to fallback.
  }
  return fallback;
}

function transportError(error, fallback, signal) {
  if (error?.name === 'TimeoutError' || signal?.reason?.name === 'TimeoutError') {
    return problem('timeout', '等待 autoSkill 响应超时');
  }
  if (
    signal?.aborted
    || error?.name === 'AbortError'
    || error?.code === 'ABORTED'
    || error?.kind === 'user'
  ) {
    return Object.assign(problem('ABORTED', '操作已取消'), { name: 'AbortError' });
  }
  const message = errorText(error, fallback);
  if (error instanceof Error && error.message === message) return error;
  const code = typeof error?.code === 'string' && error.code ? error.code : 'transport_error';
  const wrapped = problem(code, message);
  if (typeof error?.name === 'string' && error.name) wrapped.name = error.name;
  if (error?.code !== undefined && typeof error.code !== 'string') wrapped.code = error.code;
  return wrapped;
}

const MAX_BODY_CHARS = 20_000_000;

async function readBody(response) {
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
      return { parsed: JSON.parse(raw), text: raw };
    } catch {
      return { parsed: null, text: raw.trim().slice(0, 4096) };
    }
  }
  return { parsed: await response.json(), text: '' };
}

function failed(operation, requestId, identity, error, state) {
  const recovery =
    state === 'failed'
      ? { note: '请求已被拒绝、未执行；按报错修正后直接重试。' }
      : {
          resource: 'operation',
          query: { request_id: requestId },
          note: '中断等待不代表业务已取消；先查询原操作，不要换键重复执行。',
        };
  return {
    ...envelope(operation, requestId, identity, null, state),
    error: { code: error.code ?? 'transport_error', message: errorText(error) },
    recovery,
  };
}

function identityHeader(name, value = '') {
  const str = typeof value === 'string' ? value : '';
  const encoded = { [`${name}-B64`]: Buffer.from(str, 'utf8').toString('base64url') };
  return /^[\x20-\x7e]*$/.test(str) ? { ...encoded, [name]: str } : encoded;
}

function buildRequestHeaders({ identity, bindingToken, agentId, projectId }) {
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

function attachStepStatusHeader(response, parsed) {
  const stepHdr =
    typeof response.headers?.get === 'function'
      ? response.headers.get('x-autoskill-step-status')
      : null;
  if (!stepHdr || !parsed || typeof parsed !== 'object') return;
  try {
    const decoded = JSON.parse(Buffer.from(stepHdr, 'base64url').toString('utf8'));
    Object.defineProperty(parsed, '_step_status', {
      value: decoded,
      enumerable: false,
      configurable: true,
    });
  } catch {
    // Ignore malformed step header.
  }
}

function replayPage(value, query) {
  const rows = value.results ?? [];
  const revision = hash(rows);
  let offset = 0;
  if (query.cursor) {
    let cursor;
    try {
      cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString());
    } catch {
      throw problem('cursor_expired', '运行结果游标无效');
    }
    if (cursor.revision !== revision || !Number.isInteger(cursor.offset) || cursor.offset < 0) {
      throw problem('cursor_expired', '运行结果已变化，请从第一页读取');
    }
    offset = cursor.offset;
  }
  const limit = query.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1) throw problem('validation_error', 'limit 需要是正整数');
  const selected = query.all ? rows : rows.slice(offset, offset + limit);
  const end = query.all ? rows.length : offset + selected.length;
  const next =
    end < rows.length
      ? Buffer.from(JSON.stringify({ revision, offset: end })).toString('base64url')
      : null;
  return {
    ...value,
    results: query.all
      ? selected
      : selected.map(({ detail, ...row }) => ({
          ...row,
          detail_loaded: false,
          detail_ref: { run_id: value.id, result_id: row.id },
          state: row.state ?? detail?.state,
          assertion_count: detail?.assertions?.length ?? 0,
        })),
    page: {
      total: rows.length,
      returned: selected.length,
      has_more: next !== null,
      next_cursor: next,
      content_revision: revision,
    },
  };
}

function collectFrozenIdsFromOp(payload, data) {
  const frozenCases = [];
  for (const list of [
    payload?.cases,
    payload?.scenarios,
    data?.scenarios,
    data?.scope?.remaining,
    data?.freeze?.design?.cases,
  ]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const cid = item?.case_id ?? item?.id ?? item?.scenario_id;
      if (typeof cid === 'string' && cid.trim()) frozenCases.push(cid.trim());
    }
  }
  return [...new Set(frozenCases)];
}

function slimGoalPayload(payload) {
  if (!payload || typeof payload !== 'object') return undefined;
  const out = {};
  for (const key of ['goal', 'requirement', 'label', 'title']) {
    if (typeof payload[key] === 'string' && payload[key].trim()) out[key] = payload[key].trim();
  }
  return Object.keys(out).length ? out : undefined;
}

function extractCompactionPatch(operation, requestId, payload, data, identity, agentId = 'main') {
  const frozenCases = collectFrozenIdsFromOp(payload, data);
  const failedCases = Array.isArray(data?.failed_cases) ? [...data.failed_cases] : [];
  if (operation === 'case.submit' && payload?.bug && data?.case_id) {
    failedCases.push({ case_id: data.case_id, reason: String(payload.bug) });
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
    _step_status: data?._step_status,
    ...(frozenCases.length ? { frozen_case_ids: frozenCases } : {}),
    ...(failedCases.length ? { failed_cases: failedCases } : {}),
  };
}

export class HostService {
  constructor(spec, options = {}) {
    this.spec = spec;
    this.workspace = options.workspace ?? spec?.workspace ?? workspaceFor(spec);
    this.fetch = options.fetch ?? spec?.fetch ?? globalThis.fetch;
    this.fs = options.fs;
    this.workingDirectory = options.workingDirectory;
    this.runtimeContext = options.runtimeContext;
    this.journal = new HostJournal(this.workspace);
    this.browserFailures = new Map();
    this.browserContext = new Map();
    this.compactionCache = new Map();
  }

  compactionFilePath(agentOrScopeKey) {
    const { scopeKey } = resolveScope(agentOrScopeKey);
    return join(this.journal.folder, `compaction-${hash(scopeKey)}.json`);
  }

  async getCompactionCheckpoint(agentOrScopeKey) {
    const { scopeKey } = resolveScope(agentOrScopeKey);
    if (this.compactionCache.has(scopeKey)) return this.compactionCache.get(scopeKey);
    try {
      const parsed = JSON.parse(await readFile(this.compactionFilePath(scopeKey), 'utf8'));
      capMap(this.compactionCache, scopeKey, parsed);
      return parsed;
    } catch {
      return await this.journal.getLifecycle(scopeKey).catch(() => null);
    }
  }

  async saveCompactionCheckpoint(agentOrScopeKey, patch) {
    const { agentId, scopeKey } = resolveScope(agentOrScopeKey);
    const existing = await this.getCompactionCheckpoint(scopeKey);
    const scopedPatch =
      patch && typeof patch === 'object' && !patch.agent_id
        ? { ...patch, agent_id: agentId }
        : patch;
    const merged = compactionCheckpoint(scopedPatch, existing);
    if (!merged) return null;
    capMap(this.compactionCache, scopeKey, merged);
    await mkdir(this.journal.folder, { recursive: true });
    const file = this.compactionFilePath(scopeKey);
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(merged), { encoding: 'utf8', flag: 'wx' });
    await rename(tmp, file);
    return merged;
  }

  async request(
    path,
    { method, body, signal, identity, bindingToken, agentId, projectId, timeoutMs = 20000 } = {},
  ) {
    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const resolvedMethod = method ?? (body === undefined ? 'GET' : 'POST');
    let response;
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
    let parsed;
    let rawText;
    try {
      ({ parsed, text: rawText } = await readBody(response));
    } catch (error) {
      throw transportError(error, `autoSkill 响应读取失败 (HTTP ${response.status})`, requestSignal);
    }
    if (!response.ok) {
      const code = typeof parsed?.code === 'string' && parsed.code ? parsed.code : 'http_error';
      const fallback = `autoSkill HTTP ${response.status}`;
      const message = parsed !== null ? errorText(parsed, fallback) : errorText(rawText, fallback);
      throw Object.assign(problem(code, message), {
        status: response.status,
        details: parsed?.details,
      });
    }
    if (parsed === null) {
      throw Object.assign(
        problem('http_error', rawText || `autoSkill 返回了非 JSON 响应 (HTTP ${response.status})`),
        { status: response.status },
      );
    }
    attachStepStatusHeader(response, parsed);
    return parsed;
  }

  async context(agent, query = {}, signal = undefined) {
    const { hostSessionId: id, agentId, scopeKey } = resolveScope(agent);
    const cached = this.browserContext.get(scopeKey) || {};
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
    if (!query.binding_id && data?.binding) {
      mergeCachedBinding(this.browserContext, scopeKey, {
        projectId: data.binding.project_id,
        bindingId: data.binding.id ?? data.binding.binding_id,
        taskSessionId: data.binding.task_session_id,
      });
    }
    const scopedData = { ...data, agent_id: agentId };
    const savedLifecycle = await this.getCompactionCheckpoint(scopeKey).catch(() => null);
    const lifecycle = compactionCheckpoint(scopedData, savedLifecycle);
    await this.journal.saveLifecycle(scopeKey, scopedData).catch(() => null);
    await this.saveCompactionCheckpoint(scopeKey, scopedData).catch(() => null);
    return {
      version: 1,
      host_session_id: id,
      agent_id: agentId,
      ...data,
      ...(lifecycle ? { lifecycle } : {}),
    };
  }

  async filesContext(agent, signal) {
    const active = typeof agent === 'object' ? agent : this.agents?.get(agent);
    const fs = this.fs;
    const directory = this.workingDirectory;
    const cwd = active && directory ? await directory.ensure(active, signal) : undefined;
    return { fs: active ? fs : undefined, cwd, signal };
  }

  async read(agent, args, signal) {
    object(args);
    const query = object(args.query ?? {});
    const { hostSessionId: id, agentId, scopeKey } = resolveScope(agent);
    const cachedBefore = this.browserContext.get(scopeKey) || {};
    if (args.resource === 'operation') {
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
      { ...query, binding_id: args.binding_id ?? query.binding_id },
      signal,
    );
    const cached = this.browserContext.get(scopeKey) || {};
    const identity = applyCachedIdentity(identityOf(id, context.binding, query), cached, agentId);
    if (args.resource === 'context') return envelope('context', null, identity, context);
    const effectiveQuery =
      args.resource === 'report'
      && !query.report_id
      && !context.binding?.report_id
      && context.reports?.[0]?.report_id
        ? { ...query, report_id: context.reports[0].report_id }
        : query;
    const routeBinding = context.binding ? { ...identity, ...context.binding, project_id: context.binding.project_id || identity.project_id } : identity;
    const route = readRoute(args.resource, effectiveQuery, routeBinding);
    const data =
      args.resource === 'run'
        ? await this.readRun(identity, query, signal, cached)
        : await this.request(route, {
            signal,
            identity,
            agentId,
            bindingToken: cached.bindingToken || identity.binding_id,
            projectId: identity.project_id,
          });
    const withFiles =
      args.resource === 'report'
        ? { ...data, host_files: await reportFiles(data, await this.filesContext(agent, signal), query) }
        : data;
    return envelope(args.resource, null, identity, withFiles);
  }

  async readRun(identity, query, signal, cached = null) {
    const id = identifier(identity.run_id, 'run_id');
    const run = await this.request(`/api/runs/${encodeURIComponent(id)}`, {
      signal,
      identity,
      agentId: identity.agent_id,
      bindingToken: cached?.bindingToken || identity.binding_id,
      projectId: identity.project_id,
    });
    if (query.case) {
      const found = (run.results ?? []).filter(
        (row) =>
          String(row.id) === String(query.case).replace(/^result:/, '') || row.case_id === query.case,
      );
      if (found.length !== 1) {
        throw problem('validation_error', '请用本次运行中唯一的 result:<结果 id> 读取详情');
      }
      return { ...run, results: found };
    }
    return replayPage(run, query);
  }

  async task(agent, args, signal) {
    object(args);
    const { scopeKey } = resolveScope(agent);
    const requestId = identifier(args.request_id, '稳定的 request_id；重试沿用原值');
    if (!TASK_OPERATIONS.includes(args.operation)) {
      throw problem('validation_error', '没有这个任务操作');
    }
    const isReadOnly = READ_ONLY_TASK_OPERATIONS.includes(args.operation);
    const payload = object(args.payload ?? {});
    const fingerprint = hash({
      operation: args.operation,
      binding_id: args.binding_id ?? null,
      payload,
    });
    if (isReadOnly) {
      signal?.throwIfAborted();
      return this.dispatch(agent, args, fingerprint, signal);
    }
    const retryable = (saved) =>
      saved.result?.request_state === 'failed'
      && ['validation_error', 'selection_required'].includes(saved.result?.error?.code);
    const alwaysRun = args.operation === 'report.build';
    return await this.journal.serial(scopeKey, requestId, async () => {
      const saved = await this.journal.get(scopeKey, requestId);
      const previous = alwaysRun && saved?.operation === args.operation ? null : saved;
      if (previous) {
        const retryableValidationFailure =
          previous.operation === args.operation && retryable(previous);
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
      return this.dispatch(agent, args, fingerprint, signal);
    });
  }

  async recordUnknownWriteCheckpoint(scopeKey, agentId, identity, operation, requestId) {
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

  async dispatch(agent, args, fingerprint, signal) {
    const { hostSessionId: id, agentId, scopeKey } = resolveScope(agent);
    const isReadOnly = READ_ONLY_TASK_OPERATIONS.includes(args.operation);
    const context = await this.context(agent, { binding_id: args.binding_id }, signal);
    const payload = object(args.payload ?? {});
    const cached = this.browserContext.get(scopeKey);
    const enriched = ENRICHED_PROJECT_OPERATIONS.has(args.operation)
      ? enrichCaseSubmitPayload(payload, cached)
      : payload;
    const supplied =
      args.operation === 'run.start' && payload.request
        ? {
            ...payload,
            ...payload.request,
            task_session_id: payload.request.session_id ?? payload.task_session_id,
          }
        : enriched;
    const identity = applyCachedIdentity(identityOf(id, context.binding, supplied), cached, agentId);
    if (
      !args.operation.startsWith('binding.')
      && !PROJECT_SCOPED_OPERATIONS.has(args.operation)
      && identity.task_session_id === undefined
    ) {
      throw problem(
        'selection_required',
        '请先绑定并选中任务，或明确提供 task_session_id；不会按最近任务猜测',
      );
    }
    const journal = {
      fingerprint,
      operation: args.operation,
      payload,
      identity,
      request_id: args.request_id,
      result: envelope(args.operation, args.request_id, identity, null, 'unknown'),
    };
    if (!isReadOnly) await this.journal.save(scopeKey, args.request_id, journal);
    let dispatched = false;
    try {
      const route = taskRoute(args.operation, enriched, identity, args.request_id);
      signal?.throwIfAborted();
      dispatched = true;
      const reqTimeoutMs = requestTimeoutMs(args.operation, enriched);
      const data = await this.request(route.path, {
        method: route.method,
        body: route.body,
        signal,
        identity,
        agentId,
        bindingToken: payload.binding_token ?? cached?.bindingToken ?? identity.binding_id,
        projectId: identity.project_id,
        ...(reqTimeoutMs ? { timeoutMs: reqTimeoutMs } : {}),
      });
      syncBrowserContextOnBinding(this.browserContext, scopeKey, args.operation, data, payload, context);
      const result = envelope(args.operation, args.request_id, identity, data);
      if (!isReadOnly) await this.journal.save(scopeKey, args.request_id, { ...journal, result });
      const patch = extractCompactionPatch(
        args.operation,
        args.request_id,
        enriched,
        data,
        result.identity,
        agentId,
      );
      await this.journal.saveLifecycle(scopeKey, patch).catch(() => null);
      await this.saveCompactionCheckpoint(scopeKey, patch).catch(() => null);
      return result;
    } catch (error) {
      const uncertain = dispatched && !isReadOnly && (!error.status || error.status >= 500);
      const state = uncertain ? 'unknown' : 'failed';
      emitRuntimeLog(this.workspace, 'warn', 'task.failed', {
        session_id: identity.task_session_id,
        project_id: identity.project_id,
        run_id: identity.run_id,
        status: state,
        code: error.code ?? 'transport_error',
        err: errorText(error),
        meta: { operation: args.operation, request_id: args.request_id, agent_id: agentId },
      });
      const result = failed(args.operation, args.request_id, identity, error, state);
      if (!isReadOnly) await this.journal.save(scopeKey, args.request_id, { ...journal, result });
      if (!isReadOnly && state === 'unknown') {
        await this.recordUnknownWriteCheckpoint(
          scopeKey,
          agentId,
          identity,
          args.operation,
          args.request_id,
        );
      }
      return result;
    }
  }

  async clearUnknownWriteCheckpoint(scopeKey, agentId, identity, requestId) {
    await this.saveCompactionCheckpoint(scopeKey, {
      agent_id: agentId,
      ...(identity ? { identity: { ...identity, agent_id: agentId } } : {}),
      resolved_unknown_write_ids: [requestId],
    }).catch(() => null);
  }

  async probeRemoteReceiptWithoutJournal(id, agentId, scopeKey, requestId, signal) {
    if (!this.spec?.origin) return null;
    const cached = this.browserContext.get(scopeKey) || null;
    const identity = applyCachedIdentity(identityOf(id, null), cached, agentId);
    const reqOpts = {
      signal,
      identity,
      agentId,
      bindingToken: cached?.bindingToken || identity.binding_id,
      projectId: identity.project_id,
      timeoutMs: 5000,
    };
    const wfQuery = {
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
    const bindQuery = { host: 'dsh', host_session_id: id, kind: 'binding', key: requestId };
    const bind = await this.request(queryPath('/api/host/requests', bindQuery), reqOpts).catch(() => null);
    if (bind?.state === 'completed') {
      return envelope('binding.put', requestId, identity, bind.response);
    }
    const execPath = queryPath('/api/execution-requests', {
      scope: JSON.stringify(['dsh', id]),
      idempotency_key: requestId,
    });
    const execData = await this.request(execPath, reqOpts).catch(() => null);
    if (execData?.run_id) {
      return envelope('run.start', requestId, identity, execData);
    }
    return null;
  }

  async operation(agent, requestId, signal) {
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
    await this.journal.saveLifecycle(scopeKey, patch).catch(() => null);
    await this.saveCompactionCheckpoint(scopeKey, patch).catch(() => null);
    return result;
  }

  async reconcile(saved, signal) {
    const outcome = await this.reconcileOutcome(saved, signal);
    return outcome.data;
  }

  async reconcileOutcome(saved, signal, agentId = 'main', scopeKey = null) {
    const cached = scopeKey ? this.browserContext.get(scopeKey) : null;
    const identity = applyCachedIdentity(saved.identity ?? {}, cached, agentId);
    const reqOpts = {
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
            scope: JSON.stringify(['dsh', identity.host_session_id]),
            idempotency_key: saved.request_id,
          }),
          reqOpts,
        );
        return { data, confirmedMissing: false };
      }
      const query = receiptQuery({ ...saved, identity });
      if (!query) return { data: null, confirmedMissing: false };
      const receipt = await this.request(queryPath('/api/host/requests', query), reqOpts);
      if (receipt.state === 'completed') return { data: receipt.response, confirmedMissing: false };
      return { data: null, confirmedMissing: receipt.state === 'missing' };
    } catch (error) {
      if (error.status === 404) return { data: null, confirmedMissing: true };
      throw error;
    }
  }

  async download(agent, reportId, format, signal) {
    hostSessionId(agent);
    identifier(reportId, 'report_id');
    if (!REPORT_FORMATS.includes(format)) {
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

  rememberBrowser(agentOrScopeKey, session, projectId, closing, explicitProject = false) {
    const { scopeKey } = resolveScope(agentOrScopeKey);
    const prev = this.browserContext.get(scopeKey) || {};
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
    capMap(this.browserContext, scopeKey, {
      ...prev,
      session,
      projectId,
      project_id: projectId,
      explicitProject: Boolean(explicitProject || prev.explicitProject),
    });
  }

  buildBrowserRequest(agentOrScopeKey, args) {
    const { hostSessionId: id, agentId, scopeKey } = resolveScope(agentOrScopeKey);
    const remembered = this.browserContext.get(scopeKey) || {};
    const asked = typeof args.session === 'string' ? args.session.trim() : '';
    const session =
      asked && asked !== id && asked !== scopeKey
        ? asked
        : (remembered.session ?? defaultBrowserSession(id, agentId));
    const projectId = args.project_id ?? remembered.projectId ?? remembered.project_id;
    const body = { args: args.args, session };
    for (const field of ['stdin', 'headed', 'timeout', 'insecure_tls']) {
      if (args[field] !== undefined) body[field] = args[field];
    }
    if (projectId !== undefined) body.project_id = projectId;
    const rawSeconds =
      typeof args.timeout === 'number' && Number.isFinite(args.timeout) && args.timeout > 0
        ? Math.min(120, args.timeout)
        : 60;
    const waiting = body.args[0] === 'wait' && body.args[1] === 'ai' && body.args[2] !== 'arm';
    const seconds = waiting
      ? Math.min(
          86400,
          Number(body.args.slice(2).find((v) => /^\d+(?:\.\d+)?$/.test(v)) ?? 300),
        )
      : rawSeconds;
    return { body, projectId, timeoutMs: Math.round((seconds + 30) * 1000) };
  }

  rememberBinding(agentOrScopeKey, binding = {}) {
    const { scopeKey } = resolveScope(agentOrScopeKey);
    mergeCachedBinding(this.browserContext, scopeKey, {
      projectId: binding?.project_id ?? binding?.projectId,
      bindingId: binding?.id ?? binding?.binding_id ?? binding?.bindingId,
      taskSessionId: binding?.task_session_id ?? binding?.taskSessionId ?? binding?.session_id,
      bindingToken: binding?.binding_token ?? binding?.bindingToken,
    });
  }

  async verifyRemoteLifecycleFrozen(agentOrScopeKey, projectId, signal) {
    if (!projectId) return false;
    const { hostSessionId: id, agentId, scopeKey } = resolveScope(agentOrScopeKey);
    const cached = this.browserContext.get(scopeKey) || {};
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
      const isFrozenPhase = ['READY', 'EXECUTING', 'VERIFYING', 'AUDITING'].includes(lc?.phase);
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

  async assertBrowserPreSendGate(agentOrScopeKey, body, projectId, signal) {
    const op = String(body.args[0] || '').trim().toLowerCase();
    if (!op) return;
    const { assertFormalBrowserWriteAllowed } = await loadBrowserDraft();
    const { hostSessionId: id, agentId, scopeKey } = resolveScope(agentOrScopeKey);
    const cached = this.compactionCache.get(scopeKey) || null;
    const cachedFrozenHash =
      cached?.project_id === projectId
      && cached?.design_hash
      && ['READY', 'EXECUTING', 'VERIFYING', 'AUDITING'].includes(cached?.phase)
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
      if (
        error.code === 'DESIGN_NOT_FROZEN'
        && (await this.verifyRemoteLifecycleFrozen(scopeKey, projectId, signal))
      ) {
        return;
      }
      throw problem(error.code || 'DESIGN_NOT_FROZEN', error.message);
    }
  }

  async browser(agent, args, signal) {
    object(args);
    const { hostSessionId: id, agentId, scopeKey } = resolveScope(agent);
    validateBrowserCommandArgs(args.args);
    const { body, projectId, timeoutMs } = this.buildBrowserRequest(agent, args);
    await this.assertBrowserPreSendGate(agent, body, projectId, signal);

    const cached = this.browserContext.get(scopeKey) || {};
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
      const effectiveProj = projectId ?? (result?._step_status?.project_id || undefined);
      this.rememberBrowser(
        scopeKey,
        body.session,
        effectiveProj,
        args.args[0] === 'close',
        Boolean(args.project_id),
      );
      const scopedResult =
        result && typeof result === 'object' ? { ...result, agent_id: agentId } : result;
      await this.journal.saveLifecycle(scopeKey, scopedResult).catch(() => null);
      await this.saveCompactionCheckpoint(scopeKey, scopedResult).catch(() => null);
      return result;
    } catch (error) {
      if (
        error.code === 'ABORTED'
        || error?.code === 'assertion_failed'
        || error?.code === 'stale_ref'
      ) {
        throw error;
      }
      const signature = hash([body.args[0], error.code, error.message]);
      if (this.browserFailures.get(key) === signature) {
        error.message +=
          '\n同一会话连续两次遇到此错误：停止原样重试。保留浏览器，先用 ["snapshot"] 核对页面、弹窗与登录权限；验证码超时应排查本地识别服务，不改用截图、图片读取工具或 Base64 搬图。无法恢复则记录阻塞，继续不依赖它的功能。';
      }
      capMap(this.browserFailures, key, signature);
      throw error;
    }
  }
}
