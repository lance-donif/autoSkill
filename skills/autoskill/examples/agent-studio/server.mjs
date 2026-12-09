// Agent Studio: dependency-free multi-page enterprise agent workbench target range.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { generateCode, renderCaptchaPng } from '../shop-demo/captcha-png.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const WEB = join(THIS_DIR, 'web');
export const MOCK_LOGIN = Object.freeze({ username: 'mock_user', password: 'MockPass!001' });
// Seeded defects for end-to-end checks: a delete that removes nothing, a save that neither persists nor confirms.
export const BUG_SWITCHES = Object.freeze(['delete_noop', 'edit_not_saved']);

export const CONTENT_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
});

export const VERSIONS = Object.freeze(['智能体V2.0', '智能体V1.0']);
export const DOMAINS = Object.freeze(['科技创新域V2.0', '企业服务域', '智能制造域']);
export const STATUSES = Object.freeze(['草稿', '有改动未发布', '已发布', '已停用']);
export const CHANNELS = Object.freeze(['web', 'api', 'wecom']);
export const ALLOWED_UPLOAD_EXTS = Object.freeze(['.png', '.jpg', '.pdf', '.txt']);
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
export const NAME_MAX_LEN = 32;
const SEMVER_RE = /^v\d+\.\d+\.\d+$/;

export const SEED_AGENTS = Object.freeze([
  Object.freeze({
    appId: 'app-1001',
    name: '科技政策问答助手',
    versionType: '智能体V2.0',
    domain: '科技创新域V2.0',
    description: '面向园区科研项目申报与政策解读的智能问答助手。',
    status: '已发布',
    systemPrompt: '你是科技创新政策顾问，请结合知识库准确回答申报条件与审批流程。',
    knowledgeRetrieval: true,
    knowledgeFile: Object.freeze({ name: 'policy-guide.pdf', size: 18432 }),
    releaseVersion: 'v1.2.0',
    releaseNotes: '上线科技创新政策问答检索与引用能力。',
    channels: Object.freeze(['web', 'api']),
  }),
  Object.freeze({
    appId: 'app-1002',
    name: '企业服务工单分派助手',
    versionType: '智能体V2.0',
    domain: '企业服务域',
    description: '自动识别企业客户诉求分类并分派至对应服务团队。',
    status: '草稿',
    systemPrompt: '你是企业服务分派专员，请提取客户核心诉求并输出推荐受理组。',
    knowledgeRetrieval: false,
    knowledgeFile: null,
    releaseVersion: '',
    releaseNotes: '',
    channels: Object.freeze([]),
  }),
  Object.freeze({
    appId: 'app-1003',
    name: '研发评审纪要归档机器人',
    versionType: '智能体V1.0',
    domain: '科技创新域V2.0',
    description: '整理技术架构评审纪要并自动提炼待办行动项。',
    status: '已发布',
    systemPrompt: '请将输入的会议记录整理为结论摘要、风险项与负责人清单。',
    knowledgeRetrieval: true,
    knowledgeFile: Object.freeze({ name: 'review-template.txt', size: 4096 }),
    releaseVersion: 'v1.0.0',
    releaseNotes: 'V1.0 评审纪要结构化归档首发版本。',
    channels: Object.freeze(['wecom']),
  }),
]);

function cloneAgent(agent) {
  return {
    ...agent,
    knowledgeFile: agent.knowledgeFile ? { ...agent.knowledgeFile } : null,
    channels: [...agent.channels],
    debugHistory: (agent.debugHistory || []).map((entry) => ({ ...entry })),
  };
}

function validateUploadMeta(fileMeta) {
  if (fileMeta === null || fileMeta === undefined) return [null, null];
  if (typeof fileMeta !== 'object' || Array.isArray(fileMeta)) {
    return [null, '附件元数据格式无效'];
  }
  const name = typeof fileMeta.name === 'string' ? fileMeta.name.trim() : '';
  const size = Number(fileMeta.size);
  if (!name) return [null, '附件文件名不能为空'];
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot) : '';
  if (!ALLOWED_UPLOAD_EXTS.includes(ext)) {
    return [null, '不支持的文件格式，仅支持 .png、.jpg、.pdf、.txt'];
  }
  if (!Number.isFinite(size) || size <= 0) {
    return [null, '不能上传 0 字节空文件'];
  }
  if (size > MAX_UPLOAD_BYTES) {
    return [null, '文件大小不能超过 2MB'];
  }
  return [{ name, size }, null];
}

export function validateCreateAgent(body, existingAgents = []) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return [null, { body: '请求体必须为 JSON 对象' }, '请求体格式错误'];
  }
  const errors = {};
  const versionType = body.versionType ?? '智能体V2.0';
  if (!VERSIONS.includes(versionType)) {
    errors.versionType = '智能体版本无效';
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) {
    errors.name = '请输入智能体名称';
  } else if (name.length > NAME_MAX_LEN) {
    errors.name = `智能体名称不能超过 ${NAME_MAX_LEN} 个字符`;
  } else if (existingAgents.some((item) => item.name === name)) {
    errors.name = '智能体名称已存在，请更换名称';
  }
  const domain = typeof body.domain === 'string' ? body.domain.trim() : '';
  if (!domain) {
    errors.domain = '请选择所属业务域';
  } else if (!DOMAINS.includes(domain)) {
    errors.domain = '所属业务域无效';
  }
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  if (!description) {
    errors.description = '请输入智能体功能描述';
  }
  const [knowledgeFile, fileErr] = validateUploadMeta(body.knowledgeFile);
  if (fileErr) {
    errors.knowledgeFile = fileErr;
  }
  const firstMessage = Object.values(errors)[0] || '';
  if (firstMessage) {
    return [null, errors, firstMessage];
  }
  return [{ versionType, name, domain, description, knowledgeFile }, {}, ''];
}

export function validatePublishPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return [null, { body: '请求体必须为 JSON 对象' }, '请求体格式错误'];
  }
  const errors = {};
  const releaseVersion = typeof body.releaseVersion === 'string' ? body.releaseVersion.trim() : '';
  if (!SEMVER_RE.test(releaseVersion)) {
    errors.releaseVersion = '版本号格式不正确，需符合 vX.Y.Z（例如 v0.0.1）';
  }
  const releaseNotes = typeof body.releaseNotes === 'string' ? body.releaseNotes.trim() : '';
  if (!releaseNotes) {
    errors.releaseNotes = '请输入版本说明';
  }
  const rawChannels = Array.isArray(body.channels) ? body.channels : [];
  const channels = [...new Set(rawChannels.filter((ch) => CHANNELS.includes(ch)))];
  if (channels.length === 0) {
    errors.channels = '请至少勾选 1 个发布渠道';
  }
  const firstMessage = Object.values(errors)[0] || '';
  if (firstMessage) {
    return [null, errors, firstMessage];
  }
  return [{ releaseVersion, releaseNotes, channels }, {}, ''];
}

export class State {
  constructor(bugs = []) {
    this.bugs = new Set(bugs);
    this.agents = [];
    this.nextId = 1004;
    this.reset();
  }

  reset() {
    this.agents = SEED_AGENTS.map((seed) => ({
      ...seed,
      knowledgeFile: seed.knowledgeFile ? { ...seed.knowledgeFile } : null,
      channels: [...seed.channels],
      debugHistory: [],
    }));
    this.nextId = 1004;
  }

  list({ q = '', version = '', domain = '', status = '' } = {}) {
    const keyword = String(q || '').trim().toLowerCase();
    const ver = version === '全部' ? '' : String(version || '').trim();
    const dom = String(domain || '').trim();
    const st = String(status || '').trim();
    return this.agents
      .filter((item) => {
        if (keyword && !item.name.toLowerCase().includes(keyword)) return false;
        if (ver && item.versionType !== ver) return false;
        if (dom && item.domain !== dom) return false;
        if (st && item.status !== st) return false;
        return true;
      })
      .map(cloneAgent);
  }

  find(appId) {
    return this.agents.find((item) => item.appId === appId) || null;
  }

  create(values) {
    const agent = {
      appId: `app-${this.nextId}`,
      name: values.name,
      versionType: values.versionType,
      domain: values.domain,
      description: values.description,
      status: '草稿',
      systemPrompt: '',
      knowledgeRetrieval: Boolean(values.knowledgeFile),
      knowledgeFile: values.knowledgeFile ? { ...values.knowledgeFile } : null,
      releaseVersion: '',
      releaseNotes: '',
      channels: [],
      debugHistory: [],
    };
    this.nextId += 1;
    this.agents.unshift(agent);
    return cloneAgent(agent);
  }

  saveConfig(appId, body) {
    const agent = this.find(appId);
    if (!agent) return null;
    if (this.bugs.has('edit_not_saved')) return { agent: cloneAgent(agent), message: '' };
    if (typeof body.systemPrompt === 'string') {
      agent.systemPrompt = body.systemPrompt;
    }
    if (typeof body.knowledgeRetrieval === 'boolean') {
      agent.knowledgeRetrieval = body.knowledgeRetrieval;
    }
    let message = '配置已保存';
    if (agent.status === '已发布' || agent.status === '有改动未发布') {
      agent.status = '有改动未发布';
      message = '智能体有改动未发布';
    }
    return { agent: cloneAgent(agent), message };
  }

  debugReply(appId, userText) {
    const agent = this.find(appId);
    if (!agent) return null;
    const kbTag = agent.knowledgeRetrieval ? '已启用知识库检索' : '未启用知识库检索';
    const promptTag = agent.systemPrompt.trim() ? '已加载系统提示词' : '默认系统提示词';
    const reply = `【${agent.name}｜${promptTag}｜${kbTag}】已收到您的调试消息：${userText}`;
    agent.debugHistory.push({ role: 'user', content: userText });
    agent.debugHistory.push({ role: 'assistant', content: reply });
    return { reply, history: agent.debugHistory.map((m) => ({ ...m })) };
  }

  publish(appId, values) {
    const agent = this.find(appId);
    if (!agent) return null;
    agent.releaseVersion = values.releaseVersion;
    agent.releaseNotes = values.releaseNotes;
    agent.channels = [...values.channels];
    agent.status = '已发布';
    return cloneAgent(agent);
  }

  toggleStatus(appId, action) {
    const agent = this.find(appId);
    if (!agent) return [null, 'NOT_FOUND'];
    if (action === 'disable') {
      if (agent.status !== '已发布') return [null, '仅已发布状态的智能体可停用'];
      agent.status = '已停用';
      return [cloneAgent(agent), null];
    }
    if (action === 'enable') {
      if (agent.status !== '已停用') return [null, '仅已停用状态的智能体可启用'];
      agent.status = '已发布';
      return [cloneAgent(agent), null];
    }
    return [null, '不支持的状态流转操作'];
  }

  remove(appId) {
    const idx = this.agents.findIndex((item) => item.appId === appId);
    if (idx < 0) return false;
    if (this.bugs.has('delete_noop')) return true;
    this.agents.splice(idx, 1);
    return true;
  }
}

function readBody(req, maxBytes = 128 * 1024) {
  return new Promise((resolvePromise, rejectPromise) => {
    const lengthHeader = req.headers['content-length'];
    if (lengthHeader !== undefined) {
      const len = Number(lengthHeader);
      if (!Number.isInteger(len) || len < 0 || len > maxBytes) {
        req.destroy();
        rejectPromise(new Error('invalid content-length'));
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

function sendJson(req, res, status, payload) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(data.length),
    'Cache-Control': 'no-store',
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

function handleStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendError(req, res, 405, 'METHOD_NOT_ALLOWED');
    return;
  }
  const cleanName = pathname === '' || pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const webRoot = resolve(WEB);
  const file = resolve(webRoot, cleanName);
  const rel = relative(webRoot, file);
  if (rel.startsWith('..') || rel === '..' || file === webRoot) {
    sendError(req, res, 404, 'NOT_FOUND');
    return;
  }
  let data;
  try {
    data = readFileSync(file);
  } catch {
    sendError(req, res, 404, 'NOT_FOUND');
    return;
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

function handleAgentSubroute(req, res, state, appId, subAction, parseJson) {
  const method = req.method;
  if (!subAction) {
    if (method === 'GET' || method === 'HEAD') {
      const agent = state.find(appId);
      if (!agent) return sendError(req, res, 404, 'NOT_FOUND', { message: '智能体不存在' });
      return sendJson(req, res, 200, cloneAgent(agent));
    }
    if (method === 'DELETE') {
      if (!state.remove(appId)) return sendError(req, res, 404, 'NOT_FOUND', { message: '智能体不存在' });
      return sendJson(req, res, 200, { deleted: true, appId });
    }
    return sendError(req, res, 405, 'METHOD_NOT_ALLOWED');
  }
  if (subAction === 'config' && (method === 'PATCH' || method === 'POST')) {
    const body = parseJson();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(req, res, 422, 'VALIDATION', { message: '请求体格式错误' });
    }
    const saved = state.saveConfig(appId, body);
    if (!saved) return sendError(req, res, 404, 'NOT_FOUND', { message: '智能体不存在' });
    return sendJson(req, res, 200, saved);
  }
  if (subAction === 'debug' && method === 'POST') {
    const body = parseJson();
    const text = typeof body?.message === 'string' ? body.message.trim() : '';
    if (!text) return sendError(req, res, 422, 'VALIDATION', { message: '请输入调试消息' });
    const result = state.debugReply(appId, text);
    if (!result) return sendError(req, res, 404, 'NOT_FOUND', { message: '智能体不存在' });
    return sendJson(req, res, 200, result);
  }
  if (subAction === 'publish' && method === 'POST') {
    if (!state.find(appId)) return sendError(req, res, 404, 'NOT_FOUND', { message: '智能体不存在' });
    const [values, fields, message] = validatePublishPayload(parseJson());
    if (!values) return sendError(req, res, 422, 'VALIDATION', { fields, message });
    const published = state.publish(appId, values);
    return sendJson(req, res, 200, { agent: published, message: '发布成功' });
  }
  if (subAction === 'status' && (method === 'POST' || method === 'PATCH')) {
    const body = parseJson();
    const [updated, errMsg] = state.toggleStatus(appId, body?.action);
    if (errMsg === 'NOT_FOUND') return sendError(req, res, 404, 'NOT_FOUND', { message: '智能体不存在' });
    if (errMsg) return sendError(req, res, 422, 'VALIDATION', { message: errMsg });
    return sendJson(req, res, 200, { agent: updated });
  }
  return sendError(req, res, 404, 'NOT_FOUND');
}

function handleApi(req, res, pathname, searchParams, state, parseJson) {
  const method = req.method;
  if (pathname === '/api/health' && (method === 'GET' || method === 'HEAD')) {
    return sendJson(req, res, 200, { status: 'ok', service: 'agent-studio' });
  }
  if (pathname === '/api/test/reset' && method === 'POST') {
    state.reset();
    return sendJson(req, res, 200, { reset: true });
  }
  if (pathname === '/api/agents' && (method === 'GET' || method === 'HEAD')) {
    const items = state.list({
      q: searchParams.get('q') || '',
      version: searchParams.get('version') || '',
      domain: searchParams.get('domain') || '',
      status: searchParams.get('status') || '',
    });
    return sendJson(req, res, 200, { items, total: items.length });
  }
  if (pathname === '/api/agents' && method === 'POST') {
    const [values, fields, message] = validateCreateAgent(parseJson(), state.agents);
    if (!values) return sendError(req, res, 422, 'VALIDATION', { fields, message });
    const created = state.create(values);
    return sendJson(req, res, 201, created);
  }
  if (pathname.startsWith('/api/agents/')) {
    const rest = pathname.slice('/api/agents/'.length);
    const parts = rest.split('/').filter(Boolean);
    if (parts.length >= 1 && parts.length <= 2) {
      const appId = decodeURIComponent(parts[0]);
      const subAction = parts[1] || '';
      return handleAgentSubroute(req, res, state, appId, subAction, parseJson);
    }
  }
  return sendError(req, res, 404, 'NOT_FOUND');
}

// Login gate: returns true when the request was answered here (login endpoints, redirects, 401s).
function handleLoginGate(req, res, pathname, parseJson, gate) {
  if (pathname === '/api/captcha.png') {
    gate.captcha = generateCode();
    const png = renderCaptchaPng(gate.captcha);
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(png.length), 'Cache-Control': 'no-store' });
    res.end(png);
    return true;
  }
  if (pathname === '/api/login' && req.method === 'POST') {
    const body = parseJson();
    const expected = gate.captcha;
    gate.captcha = '';
    if (!expected || String(body.captcha ?? '').trim().toUpperCase() !== expected) {
      sendError(req, res, 422, 'CAPTCHA_INVALID', { message: '验证码错误，请重新输入' });
    } else if (body.username !== MOCK_LOGIN.username || body.password !== MOCK_LOGIN.password) {
      sendError(req, res, 422, 'LOGIN_INVALID', { message: '账号或密码错误' });
    } else {
      const token = randomUUID();
      gate.sessions.add(token);
      const data = Buffer.from(JSON.stringify({ ok: true }), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(data.length),
        'Set-Cookie': `mock_session=${token}; Path=/; HttpOnly; SameSite=Lax`,
      });
      res.end(data);
    }
    return true;
  }
  const token = /(?:^|;\s*)mock_session=([\w-]+)/.exec(req.headers.cookie || '')?.[1] ?? '';
  if (gate.sessions.has(token) || pathname === '/login.html' || pathname === '/styles.css' || pathname === '/api/health' || pathname === '/api/test/reset') {
    return false;
  }
  if (pathname.startsWith('/api/')) sendError(req, res, 401, 'UNAUTHENTICATED', { message: '请先登录' });
  else {
    res.writeHead(302, { Location: '/login.html', 'Cache-Control': 'no-store' });
    res.end();
  }
  return true;
}

export async function makeServer(port = 0, host = '127.0.0.1', { login = false, bugs = [] } = {}) {
  const unknownBugs = bugs.filter((name) => !BUG_SWITCHES.includes(name));
  if (unknownBugs.length) throw new Error(`未知的 Bug 开关：${unknownBugs.join(', ')}（可用：${BUG_SWITCHES.join(', ')}）`);
  const state = new State(bugs);
  const gate = login ? { sessions: new Set(), captcha: '' } : null;
  const server = createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = parsedUrl.pathname;
    let rawBody = Buffer.alloc(0);
    try {
      rawBody = await readBody(req);
    } catch {
      if (!res.headersSent) sendError(req, res, 400, 'BAD_REQUEST');
      return;
    }
    const parseJson = () => (rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {});
    try {
      if (gate && handleLoginGate(req, res, pathname, parseJson, gate)) return;
      if (!pathname.startsWith('/api/')) {
        handleStatic(req, res, pathname);
        return;
      }
      handleApi(req, res, pathname, parsedUrl.searchParams, state, parseJson);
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
  let port = 8792;
  let login = false;
  let bugs = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--login') {
      login = true;
    } else if (argv[i] === '--bugs' && i + 1 < argv.length) {
      bugs = argv[i + 1].split(',').map((name) => name.trim()).filter(Boolean);
      i += 1;
    } else if (argv[i] === '--port' && i + 1 < argv.length) {
      port = Number.parseInt(argv[i + 1], 10);
      i += 1;
    } else if (argv[i].startsWith('--port=')) {
      port = Number.parseInt(argv[i].slice('--port='.length), 10);
    }
  }
  const server = await makeServer(port, '127.0.0.1', { login, bugs });
  process.stdout.write(`Agent Studio: http://127.0.0.1:${server.serverPort}${login ? `（登录：${MOCK_LOGIN.username} / ${MOCK_LOGIN.password}）` : ''}${bugs.length ? `（Bug 开关：${bugs.join(', ')}）` : ''}\n`);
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
