// Map host gestures to existing application services; business state lives in the Node.js 24 backend.
// Packaging-safe mirror of core/target-semantics.mjs BARE_REF_RE (plugin/ ships outside skills/).
const BARE_REF_RE = /^(?:f\d+)?e\d+$/i;

export interface ProblemError extends Error {
  code: string;
}

export interface HostRoute {
  method: 'GET' | 'POST';
  path: string;
  body?: Record<string, unknown>;
}

export interface HostIdentity {
  host: string;
  host_session_id: string;
  agent_id?: string;
  task_session_id?: string;
  project_id?: string;
  workflow_id?: string;
  cycle_id?: string;
  run_id?: string;
  report_id?: string;
  binding_id?: unknown;
  [key: string]: unknown;
}

export interface HostReceiptRecord {
  operation?: string;
  identity?: HostIdentity;
  request_id?: string;
}

export interface HostReceiptQuery {
  host: string;
  host_session_id: string;
  key: string;
  kind: 'binding' | 'workflow';
  scope?: string;
}

export const READ_RESOURCES: string[] = ['context', 'run', 'report', 'operation', 'knowledge'];

export const ALLOWED_BROWSER_COMMANDS: ReadonlyArray<string> = Object.freeze([
  'open',
  'navigate',
  'goto',
  'reload',
  'back',
  'forward',
  'snapshot',
  'discover',
  'diag',
  'click',
  'dblclick',
  'hover',
  'focus',
  'fill',
  'type',
  'select',
  'check',
  'uncheck',
  'press',
  'upload',
  'drag',
  'wait',
  'assert',
  'dialog',
  'captcha',
  'auth-transfer',
  'tab',
  'scroll',
  'scrollintoview',
  'mouse',
  'get',
  'is',
  'set',
  'screenshot',
  'eval',
  'draft',
  'restart',
  'auto',
  'steps',
  'shadow', 'frame', 'context', 'run-cases',
  'close',
]);

const ALLOWED_BROWSER_COMMAND_SET = new Set<string>(ALLOWED_BROWSER_COMMANDS);
const DENIED_BROWSER_COMMAND_SET = new Set<string>([
  'install',
  'upgrade',
  'update',
  'doctor',
  'skills',
  'connect',
  'dashboard',
  'auth',
  'state',
  'cookies',
  'storage',
  'network',
  'record',
  'flow',
  'mcp',
  'chat',
  'batch',
  'pdf',
  'har',
  'download',
]);
const FIXED_TWO_ARG_BROWSER_OPS = new Set<string>([
  'click',
  'dblclick',
  'hover',
  'focus',
  'uncheck',
  'scrollintoview',
]);
const FIXED_THREE_ARG_BROWSER_OPS = new Set<string>(['fill', 'type']);
const MULTI_ARG_TARGETED_BROWSER_OPS = new Set<string>(['select', 'upload']);

export const COVERAGE_GET_ROUTES: Readonly<Record<string, string>> = Object.freeze({
  'inventory.next': '/inventory/next',
  'coverage.status': '/coverage/matrix',
});

export const COVERAGE_POST_ROUTES: Readonly<Record<string, string>> = Object.freeze({
  'inventory.scan': '/inventory/scan',
  'design.generate': '/design/generate',
  'design.review': '/design/review',
  'design.append': '/design/append',
  'coverage.gaps': '/coverage/gaps',
  'regression.prepare': '/regression/prepare',
});

export const COVERAGE_OPERATIONS: ReadonlyArray<string> = Object.freeze([
  'inventory.scan',
  'inventory.next',
  'design.generate',
  'design.review',
  'design.append',
  'coverage.status',
  'coverage.gaps',
  'regression.prepare',
]);

export const READ_ONLY_TASK_OPERATIONS: ReadonlyArray<string> = Object.freeze([
  ...Object.keys(COVERAGE_GET_ROUTES),
  'coverage.gaps',
]);

export const TASK_OPERATIONS: string[] = [
  'binding.put',
  'binding.select',
  'plan.write',
  'plan.append',
  'scope.set',
  'case.submit',
  'report.build',
  'run.start',
  'run.cancel',
  'report.retry',
  'knowledge.upsert',
  ...COVERAGE_OPERATIONS,
];

export const MODEL_TASK_OPERATIONS: string[] = TASK_OPERATIONS.filter(
  (operation) => !operation.startsWith('plan.'),
);

export function problem(code: string, message: string): ProblemError {
  return Object.assign(new Error(message), { code });
}

export function object(value: unknown, label: string = '参数'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw problem('validation_error', `${label}需要是对象`);
  }
  return value as Record<string, unknown>;
}

export function identifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value) {
    const hint = label === 'project_id' ? '（请放在 payload.project_id 内，不要放在工具参数顶层）' : '';
    throw problem('validation_error', `请明确提供${label}${hint}`);
  }
  return value;
}

export function target(
  query: Record<string, unknown>,
  binding: Record<string, unknown> | null | undefined,
  field: string,
): string {
  return identifier(query[field] ?? binding?.[field], field);
}

function assertNonEmptyTarget(op: string, rawTarget: unknown): void {
  const trimmed = typeof rawTarget === 'string' ? rawTarget.trim() : '';
  if (!trimmed) {
    throw problem('validation_error', `${op} 命令的目标不能为空；请传入快照中的 @编号 或选择器`);
  }
  if (BARE_REF_RE.test(trimmed)) {
    throw problem('validation_error', `元素引用不能省略 @ 前缀：请将 "${trimmed}" 改为 "@${trimmed}"`);
  }
}

function looksLikeCheckboxSelector(token: unknown): boolean {
  const trimmed = String(token ?? '').trim();
  if (!trimmed) return true;
  return (
    /^@?(?:f\d+)?e\d+$/i.test(trimmed)
    || /^(?:css|xpath|text|testid|label|placeholder|id|role)=/i.test(trimmed)
    || /^[#.[]/.test(trimmed)
  );
}

function assertNoExtraArgs(op: string, args: string[], maxLen: number): void {
  if (args.length > maxLen) {
    throw problem(
      'validation_error',
      `${op} 命令不支持额外参数（收到 ${JSON.stringify(args.slice(maxLen))}），超时请通过顶层 timeout 字段设置`,
    );
  }
}

function validateCheckBrowserArgs(args: string[]): void {
  if (args.length < 2) throw problem('validation_error', 'check 命令需要目标选择器或 @编号');
  if (!looksLikeCheckboxSelector(args[1])) return;
  assertNonEmptyTarget('check', args[1]);
  assertNoExtraArgs('check', args, 2);
}

function validatePressOrDragArgs(op: string, args: string[]): void {
  if (op === 'drag') {
    if (args.length < 3) throw problem('validation_error', 'drag 命令需要源目标与终点目标');
    assertNonEmptyTarget('drag', args[1]);
    assertNonEmptyTarget('drag', args[2]);
    assertNoExtraArgs('drag', args, 3);
    return;
  }
  if (args.length < 2) throw problem('validation_error', 'press 命令需要按键名，例如 Enter');
  assertNoExtraArgs('press', args, 3);
  if (args.length === 3) {
    assertNonEmptyTarget('press', args[1]);
    if (!(args[2] ?? '').trim()) throw problem('validation_error', 'press 命令需要非空按键名，例如 Enter');
    return;
  }
  const key = (args[1] ?? '').trim();
  if (!key) throw problem('validation_error', 'press 命令需要非空按键名，例如 Enter');
  if (key.startsWith('@') || BARE_REF_RE.test(key)) {
    throw problem(
      'validation_error',
      'press 命令缺少按键名，格式为 ["press", "Enter"] 或 ["press", "@e12", "Enter"]',
    );
  }
}

function validateTargetedBrowserOpArgs(op: string, args: string[]): boolean {
  if (FIXED_TWO_ARG_BROWSER_OPS.has(op)) {
    if (args.length < 2) throw problem('validation_error', `${op} 命令需要目标选择器或 @编号`);
    assertNonEmptyTarget(op, args[1]);
    assertNoExtraArgs(op, args, 2);
    return true;
  }
  if (FIXED_THREE_ARG_BROWSER_OPS.has(op)) {
    if (args.length < 3) throw problem('validation_error', `${op} 命令需要目标与输入内容`);
    assertNonEmptyTarget(op, args[1]);
    assertNoExtraArgs(op, args, 3);
    return true;
  }
  if (MULTI_ARG_TARGETED_BROWSER_OPS.has(op)) {
    if (args.length < 3) {
      throw problem(
        'validation_error',
        op === 'upload' ? 'upload 命令需要目标与文件路径' : 'select 命令需要目标与选项值',
      );
    }
    assertNonEmptyTarget(op, args[1]);
    return true;
  }
  return false;
}

export function validateBrowserCommandArgs(rawArgs: unknown): void {
  if (!Array.isArray(rawArgs) || !rawArgs.length || !rawArgs.every((item): item is string => typeof item === 'string')) {
    throw problem('validation_error', 'args 需要是非空字符串数组');
  }
  const args = rawArgs.filter((item) => item !== '--ignore-https-errors');
  const op = args[0];
  if (!op || !op.trim()) {
    throw problem('validation_error', 'args 需要是非空字符串数组');
  }
  if (DENIED_BROWSER_COMMAND_SET.has(op)) {
    throw problem('validation_error', `不允许通过 raw 接口执行 ${op} 或受限参数`);
  }
  if (!ALLOWED_BROWSER_COMMAND_SET.has(op)) {
    throw problem('validation_error', `不支持的浏览器命令：${op}`);
  }
  if (validateTargetedBrowserOpArgs(op, args)) return;
  if (op === 'check') {
    validateCheckBrowserArgs(args);
    return;
  }
  if (op === 'press' || op === 'drag') {
    validatePressOrDragArgs(op, args);
    return;
  }
  if ((op === 'steps' || op === 'run-cases') && args.length > 2) {
    throw problem('validation_error', `${op} 命令请通过顶层 stdin 传入 JSON 数组（args 仅需 ["${op}"]）`);
  }
}

export function queryPath(path: string, query: Record<string, unknown> = {}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) {
      params.set(key, typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
    }
  }
  return path + (params.size ? `?${params}` : '');
}

const encoded = (
  query: Record<string, unknown>,
  binding: Record<string, unknown> | null | undefined,
  field: string,
): string => encodeURIComponent(target(query, binding, field));

const pick = (query: Record<string, unknown>, fields: ReadonlyArray<string>): Record<string, unknown> =>
  Object.fromEntries(
    fields.filter((field) => query[field] !== undefined).map((field) => [field, query[field]]),
  );

function serializeArrayQueryValue(list: ReadonlyArray<unknown>): string {
  const scalars = list
    .filter((item) => item !== undefined && item !== null && typeof item !== 'object')
    .map((item) => String(item).trim())
    .filter(Boolean);
  return scalars.length ? scalars.join(',') : '[]';
}

function scalarQuery(
  payload: Record<string, unknown> | null | undefined,
  identity: HostIdentity | null = null,
): Record<string, unknown> {
  const query: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload ?? {})) {
    if (['project_id', 'binding_id', 'binding_token', 'idempotency_key'].includes(key)) continue;
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      const joined = serializeArrayQueryValue(value);
      if (joined !== undefined) query[key] = joined;
      continue;
    }
    if (typeof value === 'object') continue;
    query[key] = value;
  }
  if (!query.session && !query.task_id && identity?.task_session_id) {
    query.session = identity.task_session_id;
  }
  return query;
}

function sessionEnvelope(
  payload: Record<string, unknown> | null | undefined,
  identity: HostIdentity | null | undefined,
): Record<string, unknown> {
  return {
    ...(identity?.host_session_id && !payload?.host_session_id
      ? { host_session_id: identity.host_session_id }
      : {}),
    ...(identity?.task_session_id && !payload?.task_session_id
      ? { task_session_id: identity.task_session_id }
      : {}),
  };
}

function coverageRoute(
  operation: string,
  payload: Record<string, unknown>,
  identity: HostIdentity,
  body: Record<string, unknown>,
): HostRoute | null {
  if (operation === 'coverage.gaps') {
    const projectId = target(payload, identity, 'project_id');
    const query = scalarQuery(payload, identity);
    const gapsBody: Record<string, unknown> = { ...sessionEnvelope(payload, identity), ...payload, project_id: projectId };
    if (
      query.compact === undefined
      && query.compact_gaps === undefined
      && query.brief === undefined
      && query.full === undefined
      && gapsBody.compact === undefined
      && gapsBody.compact_gaps === undefined
      && gapsBody.brief === undefined
      && gapsBody.full === undefined
    ) {
      query.compact = 'true';
      gapsBody.compact = true;
    }
    return {
      method: 'POST',
      path: queryPath(
        `/api/projects/${encodeURIComponent(projectId)}/coverage/gaps`,
        query,
      ),
      body: gapsBody,
    };
  }
  const getSuffix = COVERAGE_GET_ROUTES[operation];
  if (getSuffix) {
    const project = encoded(payload, identity, 'project_id');
    const query = scalarQuery(payload, identity);
    if (operation === 'coverage.status') {
      if (query.compact_gaps === undefined) query.compact_gaps = 'true';
      if (query.compact === undefined && query.brief === undefined && query.full === undefined) {
        query.compact = 'true';
      }
    }
    if (
      operation === 'inventory.next'
      && query.compact === undefined
      && query.brief === undefined
      && query.full === undefined
    ) {
      query.compact = 'true';
    }
    return {
      method: 'GET',
      path: queryPath(`/api/projects/${project}${getSuffix}`, query),
    };
  }
  const postSuffix = COVERAGE_POST_ROUTES[operation];
  if (postSuffix) {
    const projectId = target(payload, identity, 'project_id');
    const postBody: Record<string, unknown> = {
      ...sessionEnvelope(payload, identity),
      ...body,
      project_id: projectId,
    };
    if (
      operation === 'design.review'
      && postBody.compact === undefined
      && postBody.brief === undefined
      && postBody.full === undefined
    ) {
      postBody.compact = true;
    }
    return {
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(projectId)}${postSuffix}`,
      body: postBody,
    };
  }
  return null;
}

const DIRECT_PROJECT_ROUTES: Readonly<Record<string, string>> = Object.freeze({
  'plan.write': '/api/plans/write',
  'plan.append': '/api/plans/append',
  'scope.set': '/api/scope/set',
  'case.submit': '/api/cases/submit',
  'report.build': '/api/reports/build',
  'knowledge.upsert': '/api/knowledge/upsert',
});

export function readRoute(
  resource: string,
  query: Record<string, unknown>,
  binding: Record<string, unknown> | null | undefined,
): string {
  const pages = pick(query, ['limit', 'cursor', 'all', 'case', 'compact', 'brief', 'full', 'include_passed']);
  const kbQuery = pick(query, ['q', 'file', 'offset', 'length', 'limit', 'cursor', 'all', 'query', 'section_id', 'heading', 'toc']);
  const routes: Record<string, () => string> = {
    run: () => {
      const runQuery: Record<string, unknown> = { ...pages };
      if (
        runQuery.compact === undefined
        && runQuery.brief === undefined
        && runQuery.full === undefined
        && runQuery.include_passed === undefined
        && runQuery.case === undefined
        && runQuery.all === undefined
      ) {
        runQuery.compact = 'true';
      }
      return queryPath(`/api/runs/${encoded(query, binding, 'run_id')}`, runQuery);
    },
    report: () => {
      const reportQuery: Record<string, unknown> = { ...pages };
      if (
        reportQuery.compact === undefined
        && reportQuery.brief === undefined
        && reportQuery.full === undefined
        && reportQuery.all === undefined
      ) {
        reportQuery.compact = 'true';
      }
      return queryPath(`/api/task-reports/${encoded(query, binding, 'report_id')}`, reportQuery);
    },
    knowledge: () => queryPath(`/api/projects/${encoded(query, binding, 'project_id')}/knowledge`, kbQuery),
  };
  if (!routes[resource]) throw problem('validation_error', '没有这个读取资源');
  return routes[resource]();
}

export function taskRoute(
  operation: string,
  payload: Record<string, unknown>,
  identity: HostIdentity,
  requestId: string,
): HostRoute {
  const body: Record<string, unknown> = { ...payload, idempotency_key: requestId };
  if (operation.startsWith('binding.')) {
    return {
      method: 'POST',
      path: `/api/host/bindings${operation === 'binding.select' ? '/select' : ''}`,
      body: { ...body, host: 'dsh', host_session_id: identity.host_session_id },
    };
  }
  if (operation === 'run.start') {
    const request = Object.fromEntries(
      Object.entries(object(payload.request ?? payload)).filter(
        ([key]) => !['task_session_id', 'binding_token', 'binding_id'].includes(key),
      ),
    );
    if (request.family !== 'replay') throw problem('validation_error', '执行请求需要 family: replay');
    return {
      method: 'POST',
      path: '/api/execution-requests',
      body: {
        scope: workflowReceiptScope(identity),
        idempotency_key: requestId,
        request: {
          ...request,
          project_id: request.project_id ?? identity.project_id,
          session_id: identity.task_session_id,
        },
      },
    };
  }
  if (operation === 'run.cancel') {
    return {
      method: 'POST',
      path: `/api/runs/${encoded(payload, identity, 'run_id')}/cancel`,
      body: { idempotency_key: requestId },
    };
  }
  if (operation === 'report.retry') {
    return {
      method: 'POST',
      path: `/api/task-reports/${encoded(payload, identity, 'report_id')}/retry`,
      body: { idempotency_key: requestId },
    };
  }
  const directPath = DIRECT_PROJECT_ROUTES[operation];
  if (directPath) {
    return {
      method: 'POST',
      path: directPath,
      body: {
        ...sessionEnvelope(payload, identity),
        ...body,
        project_id: payload.project_id ?? identity.project_id,
      },
    };
  }
  const coverage = coverageRoute(operation, payload, identity, body);
  if (coverage) return coverage;
  throw problem('validation_error', '没有这个任务操作');
}

export function identityOf(
  hostSessionId: string,
  binding: Record<string, unknown> | null | undefined,
  payload: Record<string, unknown> = {},
): HostIdentity {
  const identity: HostIdentity = { host: 'dsh', host_session_id: hostSessionId };
  for (const field of [
    'task_session_id',
    'project_id',
    'workflow_id',
    'cycle_id',
    'run_id',
    'report_id',
  ]) {
    const value = payload[field] ?? binding?.[field];
    if (
      field === 'task_session_id'
      && value !== undefined
      && value !== null
      && typeof value !== 'string'
    ) {
      throw problem('validation_error', 'task_session_id 需要是文字');
    }
    if (value !== undefined && value !== null) identity[field] = value;
  }
  if (binding) identity.binding_id = binding.id ?? binding.binding_id;
  return identity;
}

export function resultIdentity(
  identity: HostIdentity,
  data: Record<string, unknown> | null | undefined,
): HostIdentity {
  const result: HostIdentity = { ...identity };
  if (data?.project_id) result.project_id = String(data.project_id);
  if (data?.workflow_id) result.workflow_id = String(data.workflow_id);
  if (data?.run_id) result.run_id = String(data.run_id);
  if (data?.report_id) result.report_id = String(data.report_id);
  if (data?.binding && typeof data.binding === 'object' && !Array.isArray(data.binding)) {
    return { ...result, ...identityOf(identity.host_session_id, data.binding as Record<string, unknown>) };
  }
  return result;
}

export function workflowReceiptScope(identity: Partial<HostIdentity> | null | undefined): string {
  const host = identity?.host || 'dsh';
  const session = identifier(identity?.host_session_id, 'host_session_id');
  const agentId = typeof identity?.agent_id === 'string' ? identity.agent_id.trim() : '';
  return agentId && agentId !== 'main'
    ? JSON.stringify([host, session, agentId])
    : JSON.stringify([host, session]);
}

export function receiptQuery(saved: unknown): HostReceiptQuery | null {
  if (!saved || typeof saved !== 'object') return null;
  const { operation, identity, request_id: key } = saved as HostReceiptRecord;
  if (typeof operation !== 'string' || !identity?.host_session_id || typeof key !== 'string' || !key) {
    return null;
  }
  const base = { host: 'dsh', host_session_id: identity.host_session_id, key };
  if (operation.startsWith('binding.')) return { ...base, kind: 'binding' };
  if (operation === 'run.start' || READ_ONLY_TASK_OPERATIONS.includes(operation)) return null;
  if (TASK_OPERATIONS.includes(operation)) {
    return { ...base, kind: 'workflow', scope: workflowReceiptScope(identity) };
  }
  return null;
}
