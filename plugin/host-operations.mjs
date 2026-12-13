// Map host gestures to existing application services; business state lives in the Node.js 24 backend.
export const READ_RESOURCES = ['context', 'run', 'report', 'operation'];

export const COVERAGE_GET_ROUTES = Object.freeze({
  'inventory.next': '/inventory/next',
  'coverage.status': '/coverage/matrix',
  'coverage.gaps': '/coverage/gaps',
});

export const COVERAGE_POST_ROUTES = Object.freeze({
  'inventory.scan': '/inventory/scan',
  'design.generate': '/design/generate',
  'design.review': '/design/review',
  'design.append': '/design/append',
  'regression.prepare': '/regression/prepare',
});

export const COVERAGE_OPERATIONS = Object.freeze([
  'inventory.scan',
  'inventory.next',
  'design.generate',
  'design.review',
  'design.append',
  'coverage.status',
  'coverage.gaps',
  'regression.prepare',
]);

export const READ_ONLY_TASK_OPERATIONS = Object.freeze(Object.keys(COVERAGE_GET_ROUTES));

export const TASK_OPERATIONS = [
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
  ...COVERAGE_OPERATIONS,
];

export const MODEL_TASK_OPERATIONS = TASK_OPERATIONS.filter(
  (operation) => !operation.startsWith('plan.'),
);

export function problem(code, message) {
  return Object.assign(new Error(message), { code });
}

export function object(value, label = '参数') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw problem('validation_error', `${label}需要是对象`);
  }
  return value;
}

export function identifier(value, label) {
  if (typeof value !== 'string' || !value) throw problem('validation_error', `请明确提供${label}`);
  return value;
}

export function target(query, binding, field) {
  return identifier(query[field] ?? binding?.[field], field);
}

export function queryPath(path, query = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) {
      params.set(key, typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
    }
  }
  return path + (params.size ? `?${params}` : '');
}

const encoded = (query, binding, field) => encodeURIComponent(target(query, binding, field));
const pick = (query, fields) =>
  Object.fromEntries(
    fields.filter((field) => query[field] !== undefined).map((field) => [field, query[field]]),
  );

function serializeArrayQueryValue(list) {
  const scalars = list
    .filter((item) => item !== undefined && item !== null && typeof item !== 'object')
    .map((item) => String(item).trim())
    .filter(Boolean);
  return scalars.length ? scalars.join(',') : '[]';
}

function scalarQuery(payload, identity = null) {
  const query = {};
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

function sessionEnvelope(payload, identity) {
  return {
    ...(identity?.host_session_id && !payload?.host_session_id
      ? { host_session_id: identity.host_session_id }
      : {}),
    ...(identity?.task_session_id && !payload?.task_session_id
      ? { task_session_id: identity.task_session_id }
      : {}),
  };
}

function coverageRoute(operation, payload, identity, body) {
  if (operation === 'coverage.gaps') {
    const projectId = target(payload, identity, 'project_id');
    return {
      method: 'POST',
      path: queryPath(
        `/api/projects/${encodeURIComponent(projectId)}/coverage/gaps`,
        scalarQuery(payload, identity),
      ),
      body: { ...sessionEnvelope(payload, identity), ...payload, project_id: projectId },
    };
  }
  const getSuffix = COVERAGE_GET_ROUTES[operation];
  if (getSuffix) {
    const project = encoded(payload, identity, 'project_id');
    const query = scalarQuery(payload, identity);
    if (operation === 'coverage.status' && query.compact_gaps === undefined) {
      query.compact_gaps = 'true';
    }
    return {
      method: 'GET',
      path: queryPath(`/api/projects/${project}${getSuffix}`, query),
    };
  }
  const postSuffix = COVERAGE_POST_ROUTES[operation];
  if (postSuffix) {
    const projectId = target(payload, identity, 'project_id');
    return {
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(projectId)}${postSuffix}`,
      body: { ...sessionEnvelope(payload, identity), ...body, project_id: projectId },
    };
  }
  return null;
}

const DIRECT_PROJECT_ROUTES = Object.freeze({
  'plan.write': '/api/plans/write',
  'plan.append': '/api/plans/append',
  'scope.set': '/api/scope/set',
  'case.submit': '/api/cases/submit',
  'report.build': '/api/reports/build',
});

export function readRoute(resource, query, binding) {
  const pages = pick(query, ['limit', 'cursor', 'all', 'case']);
  const routes = {
    run: () => queryPath(`/api/runs/${encoded(query, binding, 'run_id')}`, pages),
    report: () => `/api/task-reports/${encoded(query, binding, 'report_id')}`,
  };
  if (!routes[resource]) throw problem('validation_error', '没有这个读取资源');
  return routes[resource]();
}

export function taskRoute(operation, payload, identity, requestId) {
  const body = { ...payload, idempotency_key: requestId };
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
        scope: JSON.stringify(['dsh', identity.host_session_id]),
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
      body: {},
    };
  }
  if (operation === 'report.retry') {
    return {
      method: 'POST',
      path: `/api/task-reports/${encoded(payload, identity, 'report_id')}/retry`,
      body: {},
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

export function identityOf(hostSessionId, binding, payload = {}) {
  const identity = { host: 'dsh', host_session_id: hostSessionId };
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

export function resultIdentity(identity, data) {
  const result = { ...identity };
  if (data?.project_id) result.project_id = data.project_id;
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
