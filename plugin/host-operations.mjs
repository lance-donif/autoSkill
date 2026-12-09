// Map host gestures to existing application services; business state lives in the Node.js 24 backend.
export const READ_RESOURCES = ['context', 'run', 'report', 'operation'];
export const TASK_OPERATIONS = ['binding.put', 'binding.select', 'plan.write', 'plan.append', 'scope.set', 'case.submit', 'report.build', 'run.start', 'run.cancel', 'report.retry'];
// The model only sees the direct-test operations; legacy plan operations stay callable but are not advertised.
export const MODEL_TASK_OPERATIONS = TASK_OPERATIONS.filter((operation) => !operation.startsWith('plan.'));

export function problem(code, message) {
  return Object.assign(new Error(message), { code });
}

export function object(value, label = '参数') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw problem('validation_error', label + '需要是对象');
  return value;
}

export function identifier(value, label) {
  if (typeof value !== 'string' || !value) throw problem('validation_error', '请明确提供' + label);
  return value;
}

export function target(query, binding, field) {
  return identifier(query[field] ?? binding?.[field], field);
}

export function queryPath(path, query = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) params.set(key, typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
  }
  return path + (params.size ? '?' + params : '');
}

const encoded = (query, binding, field) => encodeURIComponent(target(query, binding, field));
const pick = (query, fields) => Object.fromEntries(fields.filter((field) => query[field] !== undefined).map((field) => [field, query[field]]));

export function readRoute(resource, query, binding) {
  const pages = pick(query, ['limit', 'cursor', 'all', 'case']);
  const routes = {
    run: () => queryPath('/api/runs/' + encoded(query, binding, 'run_id'), pages),
    report: () => '/api/task-reports/' + encoded(query, binding, 'report_id'),
  };
  if (!routes[resource]) throw problem('validation_error', '没有这个读取资源');
  return routes[resource]();
}

export function taskRoute(operation, payload, identity, requestId) {
  const body = { ...payload, idempotency_key: requestId };
  if (operation.startsWith('binding.')) {
    return { path: '/api/host/bindings' + (operation === 'binding.select' ? '/select' : ''),
      body: { ...body, host: 'dsh', host_session_id: identity.host_session_id } };
  }
  if (operation === 'run.start') {
    const request = Object.fromEntries(Object.entries(object(payload.request ?? payload)).filter(([key]) => !['task_session_id', 'binding_token', 'binding_id'].includes(key)));
    if (request.family !== 'replay') throw problem('validation_error', '执行请求需要 family: replay');
    return { path: '/api/execution-requests', body: { scope: JSON.stringify(['dsh', identity.host_session_id]), idempotency_key: requestId,
      request: { ...request, project_id: request.project_id ?? identity.project_id, session_id: identity.task_session_id } } };
  }
  if (operation === 'run.cancel') return { path: '/api/runs/' + encoded(payload, identity, 'run_id') + '/cancel', body: {} };
  if (operation === 'plan.write') {
    return { path: '/api/plans/write', body: { ...body, project_id: payload.project_id ?? identity.project_id } };
  }
  if (operation === 'plan.append') {
    return { path: '/api/plans/append', body: { ...body, project_id: payload.project_id ?? identity.project_id } };
  }
  if (operation === 'scope.set') {
    return { path: '/api/scope/set', body: { ...body, project_id: payload.project_id ?? identity.project_id } };
  }
  if (operation === 'case.submit') {
    return { path: '/api/cases/submit', body: { ...body, project_id: payload.project_id ?? identity.project_id } };
  }
  if (operation === 'report.build') {
    return { path: '/api/reports/build', body: { ...body, project_id: payload.project_id ?? identity.project_id } };
  }
  if (operation === 'report.retry') return { path: '/api/task-reports/' + encoded(payload, identity, 'report_id') + '/retry', body: {} };
  throw problem('validation_error', '没有这个任务操作');
}

export function identityOf(hostSessionId, binding, payload = {}) {
  const identity = { host: 'dsh', host_session_id: hostSessionId };
  for (const field of ['task_session_id', 'project_id', 'workflow_id', 'cycle_id', 'run_id', 'report_id']) {
    const value = payload[field] ?? binding?.[field];
    if (field === 'task_session_id' && value !== undefined && value !== null && typeof value !== 'string') throw problem('validation_error', 'task_session_id 需要是文字');
    if (value !== undefined && value !== null) identity[field] = value;
  }
  if (binding) identity.binding_id = binding.id ?? binding.binding_id;
  return identity;
}

export function resultIdentity(identity, data) {
  const result = { ...identity };
  if (data?.workflow_id) result.workflow_id = data.workflow_id;
  if (data?.run_id) result.run_id = data.run_id;
  if (data?.report_id) result.report_id = data.report_id;
  if (data?.binding) return { ...result, ...identityOf(identity.host_session_id, data.binding) };
  return result;
}

export function receiptQuery(saved) {
  const { operation, identity, request_id: key } = saved;
  const base = { host: 'dsh', host_session_id: identity.host_session_id, key };
  if (operation.startsWith('binding.')) return { ...base, kind: 'binding' };
  return null;
}
