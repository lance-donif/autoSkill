// Thin client for the autoSkill v3 host surface (`/api/host/*`). No task binding, workflow or delivery state:
// v3 has one project per data root, and every answer here comes from state that actually exists.
import { emitRuntimeLog } from './runtime.mjs';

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

export function hostSessionId(agent) {
  return identifier(typeof agent === 'string' ? agent : agent?.session?.id, '当前 DSH 会话身份');
}

export const BROWSER_KEYS = ['args', 'session', 'stdin', 'headed', 'timeout', 'insecure_tls'];

function errorText(value, fallback) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    for (const key of ['message', 'error', 'detail']) {
      const nested = errorText(value[key], '');
      if (nested) return nested;
    }
  }
  return fallback;
}

export class HostService {
  constructor(spec, options = {}) {
    this.spec = spec;
    this.workspace = spec.workspace;
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  /** One request shape for every route: JSON in, JSON out, failures carry `code` and `message`. */
  async request(path, { method = 'GET', body, signal, timeoutMs = 20000, headers = {} } = {}) {
    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let response;
    try {
      response = await this.fetch(this.spec.origin + path, {
        method,
        signal: requestSignal,
        headers: { 'Content-Type': 'application/json', 'X-Autoskill-Host': 'dsh', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      if (requestSignal.reason?.name === 'TimeoutError' || error?.name === 'TimeoutError') throw problem('timeout', '等待 autoSkill 响应超时');
      if (signal?.aborted || error?.name === 'AbortError') throw Object.assign(problem('ABORTED', '操作已取消'), { name: 'AbortError' });
      throw problem('transport_error', `autoSkill 请求失败 (${path})：${errorText(error, '无法连接本机 autoSkill 服务')}`);
    }
    const raw = await response.text();
    let parsed = null;
    try { parsed = raw.trim() ? JSON.parse(raw) : null; } catch { /* non-JSON is reported below */ }
    if (!response.ok) {
      const code = typeof parsed?.code === 'string' && parsed.code ? parsed.code : 'http_error';
      throw Object.assign(problem(code, errorText(parsed, `autoSkill HTTP ${response.status}`)), { status: response.status });
    }
    if (parsed === null) throw problem('http_error', raw.trim() || `autoSkill 返回了非 JSON 响应 (HTTP ${response.status})`);
    return parsed;
  }

  // --- reads ---

  state(signal) {
    return this.request('/api/host/state', { signal });
  }

  cases(scope = 'all', signal) {
    return this.request(`/api/host/cases?scope=${encodeURIComponent(scope)}`, { signal });
  }

  caseStates(query = {}, signal) {
    return this.request('/api/host/case-states' + queryString(query), { signal });
  }

  specs(signal) {
    return this.request('/api/host/specs', { signal });
  }

  runs(limit = 20, signal) {
    return this.request(`/api/host/runs?limit=${encodeURIComponent(limit)}`, { signal });
  }

  run(runId, signal) {
    return this.request(`/api/host/runs/${encodeURIComponent(identifier(runId, 'run_id'))}`, { signal });
  }

  report(runId, signal) {
    return this.request(`/api/host/runs/${encodeURIComponent(identifier(runId, 'run_id'))}/report`, { signal });
  }

  bugs(query = {}, signal) {
    return this.request('/api/host/bugs' + queryString(query), { signal });
  }

  schedules(signal) {
    return this.request('/api/host/schedules', { signal });
  }

  loadTests(query = {}, signal) {
    return this.request('/api/host/load-tests' + queryString(query), { signal });
  }

  // --- writes ---

  initProject(payload, signal) {
    return this.request('/api/host/project/init', { method: 'POST', body: object(payload, 'payload'), signal });
  }

  writeSpec(payload, signal) {
    return this.request('/api/host/specs', { method: 'POST', body: object(payload, 'payload'), signal, timeoutMs: 60000 });
  }

  async startRun(payload, agent, signal) {
    const body = object(payload, 'payload');
    try {
      return await this.request('/api/host/runs', {
        method: 'POST', body, signal, timeoutMs: 30000,
        headers: { ...sessionHeaders(agent), ...(body.request_id ? { 'X-Autoskill-Request-Id': String(body.request_id) } : {}) },
      });
    } catch (error) {
      emitRuntimeLog(this.workspace, 'warn', 'run.start_failed', { code: error.code, err: error.message });
      throw error;
    }
  }

  cancelRun(runId, signal) {
    return this.request(`/api/host/runs/${encodeURIComponent(identifier(runId, 'run_id'))}/cancel`, { method: 'POST', body: {}, signal });
  }

  addSchedule(payload, signal) {
    return this.request('/api/host/schedules', { method: 'POST', body: object(payload, 'payload'), signal });
  }

  toggleSchedule(scheduleId, enabled, signal) {
    return this.request(`/api/host/schedules/${encodeURIComponent(identifier(scheduleId, 'schedule_id'))}`, {
      method: 'PATCH', body: { enabled: Boolean(enabled) }, signal,
    });
  }

  removeSchedule(scheduleId, signal) {
    return this.request(`/api/host/schedules/${encodeURIComponent(identifier(scheduleId, 'schedule_id'))}`, { method: 'DELETE', signal });
  }

  exportBundle(payload = {}, signal) {
    return this.request('/api/host/sync/export', { method: 'POST', body: object(payload, 'payload'), signal, timeoutMs: 120000 });
  }

  // --- browser ---

  async browser(agent, args, signal) {
    object(args);
    const undeclared = Object.keys(args).filter((key) => !BROWSER_KEYS.includes(key));
    if (undeclared.length) throw problem('validation_error', '浏览器工具包含未声明的参数：' + undeclared.join('、'));
    if (!Array.isArray(args.args) || !args.args.length || !args.args.every((item) => typeof item === 'string')) {
      throw problem('validation_error', 'args 需要是非空字符串数组');
    }
    const body = { args: args.args, session: args.session ?? defaultBrowserSession(agent) };
    for (const key of ['stdin', 'headed', 'timeout', 'insecure_tls']) {
      if (args[key] !== undefined) body[key] = args[key];
    }
    return this.request('/api/host/browser/raw', { method: 'POST', body, signal, timeoutMs: 15 * 60 * 1000, headers: sessionHeaders(agent) });
  }

  browserSessions(signal) {
    return this.request('/api/host/browser/sessions', { signal, timeoutMs: 30000 });
  }

  /** Stream a report file back to the host without buffering it in memory. */
  async download(runId, format, signal) {
    identifier(runId, 'run_id');
    if (!['excel', 'markdown', 'bugs'].includes(format)) throw problem('validation_error', '报告格式需要是 excel、markdown 或 bugs');
    const response = await this.fetch(`${this.spec.origin}/api/host/runs/${encodeURIComponent(runId)}/report/${format}`, { signal });
    if (!response.ok) {
      const text = await response.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* keep the raw text */ }
      throw problem(typeof parsed?.code === 'string' ? parsed.code : 'http_error', errorText(parsed, `autoSkill HTTP ${response.status}`));
    }
    const headers = new Headers({ 'Cache-Control': 'no-store' });
    for (const key of ['content-type', 'content-disposition', 'content-length']) {
      const value = response.headers.get(key);
      if (value) headers.set(key, value);
    }
    return new Response(response.body, { status: response.status, headers });
  }
}

function queryString(query) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  }
  return params.size ? '?' + params.toString() : '';
}

/** The host session identity travels in headers; non-ASCII values go base64url so proxies cannot mangle them. */
function sessionHeaders(agent) {
  const id = typeof agent === 'string' ? agent : agent?.session?.id;
  if (typeof id !== 'string' || !id) return {};
  const encoded = { 'X-Autoskill-Host-Session-B64': Buffer.from(id, 'utf8').toString('base64url') };
  return /^[\x20-\x7e]*$/.test(id) ? { ...encoded, 'X-Autoskill-Host-Session': id } : encoded;
}

export function defaultBrowserSession(agent) {
  const id = typeof agent === 'string' ? agent : agent?.session?.id ?? 'session';
  return 'dsh-' + hash(id).slice(0, 12);
}

function hash(value) {
  // Small stable digest for session names; not a security boundary.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}
