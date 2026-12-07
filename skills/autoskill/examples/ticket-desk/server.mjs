// Ticket Desk: a small, dependency-free demo system used to exercise autoSkill.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const WEB = join(THIS_DIR, 'web');
export const COOKIE = 'td_session';
export const CONTENT_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
});

// Synthetic accounts for the demo only; they are documented in README.md.
export const USERS = Object.freeze({
  mock_admin: { password: 'MockAdminPass!001', id: 'U-1', name: '测试管理员', role: 'admin' },
  mock_viewer: { password: 'MockViewerPass!001', id: 'U-2', name: '只读访客', role: 'viewer' },
});
export const PRIORITIES = Object.freeze(['low', 'medium', 'high']);
export const STATUSES = Object.freeze(['open', 'in_progress', 'resolved']);
export const SEED = Object.freeze([
  ['登录页在窄屏下按钮被遮挡', 'high', 'open'],
  ['导出报表缺少合计行', 'medium', 'in_progress'],
  ['帮助文档链接失效', 'low', 'resolved'],
]);

function compareSecret(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isoTimestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -now.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const tz = `${sign}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`;
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T`
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}${tz}`;
}

export function publicUser(username) {
  const user = USERS[username];
  return { id: user.id, username, name: user.name, role: user.role };
}

export function validateTicket(body, titleMax = 80) {
  const errors = {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return [{}, { body: 'must be a JSON object' }];
  }
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title) {
    errors.title = 'required';
  } else if (title.length > titleMax) {
    errors.title = 'too_long';
  }
  const priority = body.priority ?? 'medium';
  if (!PRIORITIES.includes(priority)) {
    errors.priority = 'invalid';
  }
  const description = body.description ?? '';
  if (typeof description !== 'string' || description.length > 2000) {
    errors.description = 'invalid';
  }
  return [{ title, priority, description }, errors];
}

export class State {
  constructor(titleMax = 80) {
    this.sessions = new Map();
    this.tickets = [];
    this.nextId = 1001;
    this.bug = false;
    this.titleMax = titleMax;
    this.reset();
  }

  reset() {
    this.sessions.clear();
    this.bug = false;
    this.tickets = [];
    this.nextId = 1001;
    for (const [title, priority, status] of SEED) {
      this._add(title, priority, '', 'U-1', status);
    }
  }

  _add(title, priority, description, userId, status = 'open') {
    const ticket = {
      id: `T-${this.nextId}`,
      title,
      priority,
      status,
      description,
      created_by: userId,
      created_at: isoTimestamp(),
    };
    this.nextId += 1;
    this.tickets.unshift(ticket);
    return ticket;
  }

  login(username, password) {
    const user = Object.hasOwn(USERS, username) ? USERS[username] : null;
    if (!user || !compareSecret(user.password, password)) {
      return null;
    }
    const token = randomBytes(24).toString('base64url');
    this.sessions.set(token, username);
    return [token, publicUser(username)];
  }

  userFor(token) {
    return token ? (this.sessions.get(token) ?? null) : null;
  }

  logout(token) {
    if (token) this.sessions.delete(token);
  }

  expireAll() {
    const count = this.sessions.size;
    this.sessions.clear();
    return count;
  }
}

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    let val = part.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    cookies[key] = val;
  }
  return cookies;
}

function readBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolvePromise, rejectPromise) => {
    const lengthHeader = req.headers['content-length'];
    if (lengthHeader !== undefined) {
      const len = Number(lengthHeader);
      if (!Number.isInteger(len) || len < 0) {
        rejectPromise(new Error('invalid content-length'));
        return;
      }
      if (len > maxBytes) {
        req.destroy();
        rejectPromise(new Error('body too large'));
        return;
      }
    }
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        rejectPromise(new Error('body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks)));
    req.on('error', rejectPromise);
  });
}

function sendJson(req, res, status, payload, extraHeaders = {}) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(data.length),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(data);
  }
}

function sendError(req, res, status, code, extra = {}) {
  sendJson(req, res, status, { code, ...extra });
}

function extractToken(req) {
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  return cookies[COOKIE] ?? null;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function handleTicketsApi(req, res, path, query, user, state, parseJson) {
  const method = req.method;
  if (path === '/api/tickets' && (method === 'GET' || method === 'HEAD')) {
    const status = query.get('status') || '';
    const keyword = (query.get('q') || '').trim().toLowerCase();
    if (status && !STATUSES.includes(status)) {
      return sendError(req, res, 422, 'VALIDATION', { fields: { status: 'invalid' } });
    }
    const items = state.tickets
      .filter((t) => (!status || t.status === status) && (!keyword || t.title.toLowerCase().includes(keyword)))
      .map((t) => ({ ...t }));
    return sendJson(req, res, 200, { items, total: items.length });
  }
  if (path === '/api/tickets' && method === 'POST') {
    if (user.role !== 'admin') {
      return sendError(req, res, 403, 'FORBIDDEN', { message: '当前角色不能新建工单' });
    }
    const [values, errors] = validateTicket(parseJson(), state.titleMax);
    if (Object.keys(errors).length) {
      return sendError(req, res, 422, 'VALIDATION', { fields: errors, title_max: state.titleMax });
    }
    const priority = state.bug ? 'medium' : values.priority;
    const ticket = { ...state._add(values.title, priority, values.description, user.id) };
    return sendJson(req, res, 201, ticket);
  }
  if (path.startsWith('/api/tickets/')) {
    const ticketId = path.slice(path.lastIndexOf('/') + 1);
    const idx = state.tickets.findIndex((t) => t.id === ticketId);
    if (idx < 0) {
      return sendError(req, res, 404, 'NOT_FOUND');
    }
    const ticket = state.tickets[idx];
    if (method === 'GET' || method === 'HEAD') {
      return sendJson(req, res, 200, { ...ticket });
    }
    if (method === 'DELETE') {
      if (user.role !== 'admin') {
        return sendError(req, res, 403, 'FORBIDDEN', { message: '当前角色不能删除工单' });
      }
      state.tickets.splice(idx, 1);
      return sendJson(req, res, 200, { deleted: true, id: ticketId });
    }
    if (method === 'PATCH') {
      if (user.role !== 'admin') {
        return sendError(req, res, 403, 'FORBIDDEN', { message: '当前角色不能修改工单' });
      }
      const body = parseJson();
      const status = body && typeof body === 'object' && !Array.isArray(body) ? body.status : null;
      if (!STATUSES.includes(status)) {
        return sendError(req, res, 422, 'VALIDATION', { fields: { status: 'invalid' } });
      }
      ticket.status = status;
      return sendJson(req, res, 200, { ...ticket });
    }
  }
  return sendError(req, res, 404, 'NOT_FOUND');
}

function handleStatic(req, res, path) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendError(req, res, 405, 'METHOD_NOT_ALLOWED');
  }
  const name = path === '' || path === '/' ? 'index.html' : path.replace(/^\/+/, '');
  const webRoot = resolve(WEB);
  const file = resolve(webRoot, name);
  const rel = relative(webRoot, file);
  if (rel.startsWith('..') || rel === '..' || file === webRoot) {
    return sendError(req, res, 404, 'NOT_FOUND');
  }
  let data;
  try {
    data = readFileSync(file);
  } catch {
    return sendError(req, res, 404, 'NOT_FOUND');
  }
  res.writeHead(200, {
    'Content-Type': CONTENT_TYPES[extname(file)] || 'application/octet-stream',
    'Content-Length': String(data.length),
    'Cache-Control': 'no-store',
  });
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(data);
  }
}

export async function makeServer(port = 8790, host = '127.0.0.1', titleMax = 80) {
  const state = new State(titleMax);
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
  const server = createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const path = parsedUrl.pathname;
    let rawBody = Buffer.alloc(0);
    try {
      rawBody = await readBody(req);
    } catch {
      if (!res.headersSent) sendError(req, res, 400, 'BAD_REQUEST');
      return;
    }
    const parseJson = () => (rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {});

    try {
      if (!path.startsWith('/api/')) {
        handleStatic(req, res, path);
        return;
      }
      const method = req.method;
      if (path === '/api/health' && (method === 'GET' || method === 'HEAD')) {
        return sendJson(req, res, 200, { status: 'ok', service: 'ticket-desk' });
      }
      if (path === '/api/config' && (method === 'GET' || method === 'HEAD')) {
        return sendJson(req, res, 200, { title_max: state.titleMax });
      }
      if (path === '/api/test/config' && method === 'POST') {
        const body = parseJson();
        const value = body && typeof body === 'object' && !Array.isArray(body) ? body.title_max : null;
        if (typeof value === 'boolean' || !Number.isInteger(value) || value < 1) {
          return sendError(req, res, 422, 'VALIDATION', { fields: { title_max: 'invalid' } });
        }
        state.titleMax = value;
        return sendJson(req, res, 200, { title_max: state.titleMax });
      }
      if (path === '/api/login' && method === 'POST') {
        const raw = parseJson();
        const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
        const result = state.login(String(body.username ?? ''), String(body.password ?? ''));
        if (!result) {
          return sendError(req, res, 401, 'INVALID_CREDENTIALS', { message: '账号或密码不正确' });
        }
        const [token, user] = result;
        const cookie = `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax`;
        return sendJson(req, res, 200, { token, user }, { 'Set-Cookie': cookie });
      }
      if (path === '/api/test/reset' && method === 'POST') {
        state.reset();
        return sendJson(req, res, 200, { reset: true });
      }
      if (path === '/api/test/bug' && method === 'POST') {
        const body = parseJson();
        state.bug = Boolean(body && typeof body === 'object' && !Array.isArray(body) && body.on);
        return sendJson(req, res, 200, { bug: state.bug });
      }
      if (path === '/api/test/expire-sessions' && method === 'POST') {
        return sendJson(req, res, 200, { expired: state.expireAll() });
      }

      const token = extractToken(req);
      const username = state.userFor(token);
      if (!username) {
        return sendError(req, res, 401, 'UNAUTHENTICATED', { message: '请先登录' });
      }
      const user = publicUser(username);
      if (path === '/api/me' && (method === 'GET' || method === 'HEAD')) {
        return sendJson(req, res, 200, user);
      }
      if (path === '/api/logout' && method === 'POST') {
        state.logout(token);
        const expired = `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
        return sendJson(req, res, 200, { ok: true }, { 'Set-Cookie': expired });
      }
      handleTicketsApi(req, res, path, parsedUrl.searchParams, user, state, parseJson);
    } catch {
      if (!res.headersSent) sendError(req, res, 400, 'BAD_REQUEST');
    }
  });
  server.state = state;
  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen({ port, host, exclusive: true }, () => {
      server.removeListener('error', rejectPromise);
      resolvePromise();
    });
  });
  const addr = server.address();
  server.serverPort = typeof addr === 'object' && addr ? addr.port : port;
  server.server_port = server.serverPort;
  return server;
}

export async function main(argv = process.argv.slice(2)) {
  let port = 8790;
  let titleMax = 80;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port' && i + 1 < argv.length) {
      port = Number.parseInt(argv[++i], 10);
    } else if (argv[i].startsWith('--port=')) {
      port = Number.parseInt(argv[i].slice('--port='.length), 10);
    } else if (argv[i] === '--title-max' && i + 1 < argv.length) {
      titleMax = Number.parseInt(argv[++i], 10);
    } else if (argv[i].startsWith('--title-max=')) {
      titleMax = Number.parseInt(argv[i].slice('--title-max='.length), 10);
    }
  }
  const server = await makeServer(port, '127.0.0.1', titleMax);
  process.stdout.write(`Ticket Desk: http://127.0.0.1:${server.serverPort}\n`);
  const stop = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
