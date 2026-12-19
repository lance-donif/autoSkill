// Own one Playwright context across CLI invocations. Only the local recorder knows this pipe.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { DIALOG_BLOCKED } from './transport.mjs';
import {
  fromBrowserLoopbackUrl,
  isManagedLoopbackBlocked,
  missingChromeMessage,
  QUIET_CHROME_ARGS,
  toBrowserLoopbackUrl,
  toBrowserStorageState,
} from '../browser-config.mjs';
import * as browserTemp from '../browser-temp.mjs';
import { classifyActionSafety } from '../exploration/safety.mjs';
import { recordExplorationTransition } from '../exploration/transition.mjs';
import { withNamedLock } from '../locking.mjs';
import { browserControl } from '../paths.mjs';
import * as sessions from '../sessions.mjs';
import { perform } from './page-actions.mjs';

const [, , session, endpoint] = process.argv;
const key = session ? join(browserControl(), session) : '';
const DIAG_RING_LIMIT = 100;
const TRANSITIONS_RING_LIMIT = 200;
const MAX_DIALOG_MESSAGE_CHARS = 500;
const state = { tabs: new Map(), diag: new WeakMap(), dialog: null, explorationTransitions: [], origin: null, timeoutMs: 0 };
state.getDiag = (opts) => getDiag(state, opts);

function pushRing(list, item, limit = DIAG_RING_LIMIT) {
  list.push(item);
  if (list.length > limit) list.splice(0, list.length - limit);
}

export function attachPageDiag(controllerState, page) {
  if (!controllerState.diag) controllerState.diag = new WeakMap();
  if (controllerState.diag.has(page)) return controllerState.diag.get(page);
  const buf = { responses: [], failed: [], downloads: [], errors: [] };
  controllerState.diag.set(page, buf);
  page.on('response', (res) => {
    try {
      const hdrs = typeof res.headers === 'function' ? (res.headers() || {}) : {};
      const req = typeof res.request === 'function' ? res.request() : null;
      const frame = typeof res.frame === 'function' ? res.frame() : null;
      pushRing(buf.responses, {
        url: fromBrowserLoopbackUrl(res.url?.() || ''),
        status: Number(res.status?.() ?? 0),
        contentType: String(hdrs['content-type'] || ''),
        contentLength: hdrs['content-length'] ?? null,
        resourceType: String(req?.resourceType?.() || ''),
        frameUrl: fromBrowserLoopbackUrl(frame?.url?.() || ''),
        ts: Date.now(),
      });
    } catch { /* ignore listener errors */ }
  });
  page.on('requestfailed', (req) => {
    try {
      const frame = typeof req.frame === 'function' ? req.frame() : null;
      pushRing(buf.failed, {
        url: fromBrowserLoopbackUrl(req.url?.() || ''),
        method: String(req.method?.() || 'GET'),
        resourceType: String(req.resourceType?.() || ''),
        errorText: String(req.failure?.()?.errorText || 'failed'),
        frameUrl: fromBrowserLoopbackUrl(frame?.url?.() || ''),
        ts: Date.now(),
      });
    } catch { /* ignore listener errors */ }
  });
  page.on('download', (dl) => {
    try {
      pushRing(buf.downloads, {
        url: fromBrowserLoopbackUrl(dl.url?.() || ''),
        suggestedFilename: String(dl.suggestedFilename?.() || ''),
        ts: Date.now(),
      });
    } catch { /* ignore listener errors */ }
  });
  page.on('pageerror', (err) => {
    pushRing(buf.errors, {
      kind: 'pageerror',
      message: String(err?.message || err).slice(0, 300),
      ts: Date.now(),
    });
  });
  page.on('console', (msg) => {
    try {
      if (msg?.type?.() === 'error') {
        pushRing(buf.errors, {
          kind: 'console_error',
          message: String(msg.text?.() || '').slice(0, 300),
          ts: Date.now(),
        });
      }
    } catch { /* ignore listener errors */ }
  });
  return buf;
}

export async function getDiag(controllerState, { recent = 20 } = {}) {
  const page = controllerState?.page;
  const limit = Math.max(1, Math.min(DIAG_RING_LIMIT, Number.parseInt(String(recent ?? 20), 10) || 20));
  const buf = (page && controllerState?.diag?.get(page)) || { responses: [], failed: [], downloads: [], errors: [] };
  const recentResponses = buf.responses.slice(-limit);
  const anomalies = [];
  for (const r of buf.responses) {
    const isRedirectOrNoContent = r.status === 204 || (r.status >= 300 && r.status < 400);
    const mime = String(r.contentType || '').toLowerCase().split(';', 1)[0].trim();
    const isDocOrFrame = r.resourceType === 'document' || r.resourceType === 'iframe';
    const isZero = !isRedirectOrNoContent && r.contentLength !== null && String(r.contentLength).trim() === '0';
    const isNonHtmlDoc = !isRedirectOrNoContent && isDocOrFrame && Boolean(mime)
      && !['text/html', 'application/xhtml+xml', 'text/plain', 'image/svg+xml', 'application/pdf', 'application/xml', 'text/xml'].includes(mime);
    if (r.status >= 400 || (isDocOrFrame && (isZero || isNonHtmlDoc))) {
      anomalies.push({
        kind: r.status >= 400 ? 'http_error' : (isNonHtmlDoc ? 'non_html_document' : 'zero_byte_document'),
        ...r,
      });
    }
  }
  for (const f of buf.failed) {
    anomalies.push({ kind: 'request_failed', ...f });
  }
  const activeDialog = controllerState?.dialog
    ? {
        type: String(controllerState.dialog.type?.() || 'dialog'),
        message: String(controllerState.dialog.message?.() || '').slice(0, MAX_DIALOG_MESSAGE_CHARS),
      }
    : null;
  const frames = [];
  if (page && typeof page.frames === 'function') {
    const main = typeof page.mainFrame === 'function' ? page.mainFrame() : null;
    for (const frame of page.frames()) {
      const fUrl = fromBrowserLoopbackUrl(frame.url?.() || '');
      let bodyTextLen = null;
      let readyState = '';
      let hasVisualChildren = false;
      if (!activeDialog) {
        try {
          const info = await frame.evaluate(() => {
            const text = (document.body?.innerText || '').trim();
            const visual = Boolean(document.body?.querySelector('iframe,frame,canvas,svg,img,input,table,video'));
            return { len: text.length, readyState: document.readyState || '', visual };
          });
          bodyTextLen = info.len;
          readyState = info.readyState;
          hasVisualChildren = Boolean(info.visual);
        } catch {
          bodyTextLen = null;
        }
      }
      const isAboutBlank = !fUrl || fUrl === 'about:blank';
      frames.push({
        url: fUrl,
        name: String(frame.name?.() || ''),
        isMain: frame === main,
        readyState,
        bodyTextLen,
        blank: !activeDialog && bodyTextLen === 0 && !hasVisualChildren && !isAboutBlank,
      });
    }
  }
  return {
    recent_responses: recentResponses,
    anomalies: anomalies.slice(-limit),
    downloads: buf.downloads.slice(-limit),
    errors: buf.errors.slice(-limit),
    frames,
    ...(activeDialog ? { active_dialog: activeDialog } : {}),
  };
}
let profile;
let stopping = false;
let idle;
let queue = Promise.resolve();
let server = null;

const MUTATING_CONTROLLER_OPS = new Set(['upload', 'fill', 'type', 'select', 'check', 'uncheck', 'drag']);

export function evaluateExplorationGuard(request, controllerState = {}) {
  const exploration = request?.exploration;
  const safety = exploration?.safety;
  if (!safety) return { allowed: true, level: 'safe', category: 'safe', reason: '' };
  const safetyConfig = safety === true ? { mode: 'passive' } : safety;
  if (safetyConfig.enabled === false) return { allowed: true, level: 'safe', category: 'safe', reason: '' };

  const currentUrl = fromBrowserLoopbackUrl(controllerState.page?.url?.() || '');
  const origin = safetyConfig.origin || (currentUrl ? new URL(currentUrl).origin : '');
  const [op, targetArg] = Array.isArray(request.args) ? request.args : [];

  const action = {
    name: String(exploration.action?.name || exploration.label || '').trim(),
    role: String(exploration.action?.role || '').trim(),
    href: ['open', 'navigate', 'goto'].includes(op) ? String(targetArg || '') : String(exploration.action?.href || ''),
    method: MUTATING_CONTROLLER_OPS.has(op) ? 'POST' : String(exploration.action?.method || ''),
    type: op === 'upload' ? 'file' : String(exploration.action?.type || ''),
    download: Boolean(exploration.action?.download),
    target: String(exploration.action?.target || ''),
  };

  return classifyActionSafety(action, { origin, ...safetyConfig });
}

export function recordControllerTransition(controllerState, request, beforeUrl, afterUrl, blockedDecision = null) {
  if (!request?.exploration?.recordTransitions && !blockedDecision) return null;
  if (!Array.isArray(controllerState.explorationTransitions)) {
    controllerState.explorationTransitions = [];
  }
  const [op, targetArg] = Array.isArray(request.args) ? request.args : [];
  const action = request.exploration?.action || {};
  const transition = recordExplorationTransition(controllerState.explorationTransitions, {
    fromUrl: fromBrowserLoopbackUrl(beforeUrl || ''),
    toUrl: fromBrowserLoopbackUrl(afterUrl || beforeUrl || ''),
    kind: request.exploration?.kind,
    trigger: {
      name: String(action.name || request.exploration?.label || op || '').trim(),
      role: String(action.role || '').trim(),
      href: ['open', 'navigate', 'goto'].includes(op) ? String(targetArg || '') : String(action.href || ''),
      ref: String(action.ref || (typeof targetArg === 'string' && targetArg.startsWith('@e') ? targetArg : '')),
    },
    blocked: Boolean(blockedDecision && !blockedDecision.allowed),
    reason: blockedDecision && !blockedDecision.allowed ? blockedDecision.reason : '',
  });
  if (controllerState.explorationTransitions.length > TRANSITIONS_RING_LIMIT) {
    controllerState.explorationTransitions.splice(0, controllerState.explorationTransitions.length - TRANSITIONS_RING_LIMIT);
  }
  return transition;
}

export async function applyStorageStateToContext(context, stateInput, { targetUrl = '' } = {}) {
  if (!context || !stateInput) return;
  let parsed = null;
  if (typeof stateInput === 'string') {
    if (!existsSync(stateInput)) return;
    parsed = JSON.parse(readFileSync(stateInput, 'utf8'));
  } else if (typeof stateInput === 'object') {
    parsed = stateInput;
  }
  if (!parsed || typeof parsed !== 'object') return;
  const prepared = typeof targetUrl === 'string' && /^https?:\/\//i.test(targetUrl)
    ? sessions.cloneStateForOrigin(parsed, targetUrl)
    : parsed;
  let sessionStorageMap = null;
  let cleanState = prepared;
  if (Object.hasOwn(prepared, '_session_storage')) {
    sessionStorageMap = prepared._session_storage;
    cleanState = Object.fromEntries(Object.entries(prepared).filter(([k]) => k !== '_session_storage'));
  }
  await context.setStorageState(isManagedLoopbackBlocked() ? toBrowserStorageState(cleanState) : cleanState);
  const mappedSessionStorage = sessionStorageMap
    ? (isManagedLoopbackBlocked()
      ? toBrowserStorageState({ _session_storage: sessionStorageMap })._session_storage
      : sessionStorageMap)
    : null;
  if (mappedSessionStorage && typeof mappedSessionStorage === 'object' && Object.keys(mappedSessionStorage).length) {
    const payload = JSON.stringify(mappedSessionStorage);
    await context.addInitScript(
      `(() => {
        const data = ${payload};
        const items = data[window.location.origin];
        if (!items) return;
        for (const [k, v] of Object.entries(items)) {
          if (window.sessionStorage.getItem(k) === null) window.sessionStorage.setItem(k, String(v));
        }
      })();`,
    );
  }
}

export function resolveActionTimeoutMs(request, stateTimeoutMs = 0, nowMs = Date.now()) {
  const remaining = Math.max(1, Number(request?.deadline || nowMs) - nowMs - 200);
  const explicitSeconds = Number(
    request?.timeout_seconds
      ?? request?.timeoutSeconds
      ?? request?.launch?.timeout_seconds
      ?? request?.launch?.timeoutSeconds
      ?? 0,
  );
  const configuredMs = Number.isFinite(explicitSeconds) && explicitSeconds > 0
    ? Math.round(explicitSeconds * 1000)
    : (Number.isFinite(stateTimeoutMs) && stateTimeoutMs > 0 ? Math.round(stateTimeoutMs) : 0);
  return configuredMs > 0 ? Math.min(remaining, configuredMs) : remaining;
}

async function launch({ executablePath, stateFile, headed, ignoreHTTPSErrors, origin, timeout_seconds, timeoutSeconds }) {
  if (!executablePath) throw new Error(missingChromeMessage());
  const env = { ...process.env };
  browserTemp.prepare(env, key);
  profile = mkdtempSync(join(tmpdir(), 'autoskill-pw-'));
  state.origin = origin || null;
  const parsedTimeoutSec = Number(timeout_seconds ?? timeoutSeconds ?? 0);
  state.timeoutMs = Number.isFinite(parsedTimeoutSec) && parsedTimeoutSec > 0 ? Math.round(parsedTimeoutSec * 1000) : 0;
  const context = await chromium.launchPersistentContext(profile, {
    executablePath, env, headless: !headed, ignoreHTTPSErrors,
    viewport: headed ? null : { width: 1920, height: 1080 },
    args: [...QUIET_CHROME_ARGS, '--remote-debugging-port=0', ...(headed ? ['--start-maximized'] : [])],
  });
  state.context = context;
  let activePortRaw = '';
  for (let attempt = 0; attempt < 15; attempt += 1) {
    try {
      activePortRaw = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim();
      if (activePortRaw) break;
    } catch (err) {
      if (attempt === 14 || !['EBUSY', 'ENOENT', 'EPERM'].includes(err?.code)) throw err;
    }
    await delay(40);
  }
  const [port, path] = activePortRaw.split(/\r?\n/);
  state.cdpUrl = 'ws://127.0.0.1:' + port + path;
  if (origin) {
    const allowedUrl = new URL(toBrowserLoopbackUrl(origin));
    const allowedOrigins = new Set([allowedUrl.origin]);
    if (allowedUrl.protocol === 'http:' && !allowedUrl.port) {
      allowedOrigins.add(`https://${allowedUrl.hostname}`);
    }
    await context.route('**/*', (route) => {
      const request = route.request();
      if (request.isNavigationRequest() && !request.frame().parentFrame()) {
        const reqOrigin = new URL(request.url()).origin;
        if (!allowedOrigins.has(reqOrigin)) return route.abort();
      }
      return route.continue();
    });
  }
  if (stateFile) {
    await applyStorageStateToContext(context, stateFile, { targetUrl: origin || '' });
  }
  function track(page) {
    state.page = page;
    attachPageDiag(state, page);
    state.tabs.set(page, (async () => {
      const cdp = await context.newCDPSession(page);
      try { return (await cdp.send('Target.getTargetInfo')).targetInfo.targetId; }
      finally { await cdp.detach(); }
    })().catch(() => null));
    page.on('close', () => {
      state.tabs.delete(page);
      if (page === state.page) state.page = context.pages().at(-1);
    });
  }
  for (const page of context.pages()) track(page);
  context.on('page', track);
  context.on('dialog', (dialog) => { state.dialog = dialog; });
  context.on('close', () => { if (!stopping) void stop(); });
}

async function stop() {
  if (stopping) return;
  stopping = true;
  clearTimeout(idle);
  server?.close();
  try {
    await state.context?.close();
  } finally {
    withNamedLock('browser-controller', session, () => {
      try {
        if (Number(readFileSync(key + '.pid')) !== process.pid) return;
        for (const ending of ['.pid', '.owner.json']) rmSync(key + ending, { force: true });
      } catch { /* controller already unregistered */ }
    });
    browserTemp.release(browserTemp.location(key));
    if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function execute(request) {
  if (request.args[0] === 'close') { await stop(); return {}; }
  if (request.args[0] === 'exploration' && request.args[1] === 'transitions') {
    return { transitions: state.explorationTransitions.slice(-TRANSITIONS_RING_LIMIT) };
  }
  if (stopping || Date.now() >= request.deadline) throw new Error('浏览器命令已过期');
  if (!state.context) await launch(request.launch);
  const ms = Math.max(1, request.deadline - Date.now() - 200);
  state.context.setDefaultTimeout(resolveActionTimeoutMs(request, state.timeoutMs));
  state.context.setDefaultNavigationTimeout(ms);
  const beforeUrl = fromBrowserLoopbackUrl(state.page?.url() || '');
  const safetyDecision = evaluateExplorationGuard(request, state);
  if (!safetyDecision.allowed) {
    recordControllerTransition(state, request, beforeUrl, beforeUrl, safetyDecision);
    throw new Error(safetyDecision.reason);
  }
  if (request.args[0] === 'diag') return getDiag(state, { recent: request.args[1] ?? 20 });
  if (request.args[0] === 'dialog') return perform(state, request);
  if (state.dialog) throw new Error(DIALOG_BLOCKED);
  let notify;
  const opened = new Promise((resolve) => { notify = () => resolve({ hasDialog: true }); });
  state.context.once('dialog', notify);
  try {
    const result = await Promise.race([perform(state, request), opened]);
    const afterUrl = fromBrowserLoopbackUrl(state.page?.url() || '');
    const transition = recordControllerTransition(state, request, beforeUrl, afterUrl);
    if (transition && result && typeof result === 'object') {
      return { ...result, explorationTransition: transition };
    }
    return result;
  } finally { state.context.off('dialog', notify); }
}

function resetIdle() {
  clearTimeout(idle);
  if (!stopping) idle = setTimeout(stop, 30 * 60 * 1000);
}

function verifyAuthToken(provided, expected) {
  if (!expected) return true;
  if (typeof provided !== 'string' || !provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function writeOwnerFile(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') {
    try { chmodSync(tmp, 0o600); } catch { /* ignore */ }
  }
  renameSync(tmp, file);
}

function readOwnerFile(file) {
  try {
    const val = JSON.parse(readFileSync(file, 'utf-8'));
    return val && typeof val === 'object' && !Array.isArray(val) ? val : {};
  } catch { return {}; }
}

if (session && endpoint) {
  const isTcpEndpoint = endpoint.startsWith('tcp://');
  const ipcToken = isTcpEndpoint ? (process.env.AUTOSKILL_IPC_TOKEN || randomBytes(32).toString('hex')) : '';
  server = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (part) => {
      buffer += part;
      if (!buffer.endsWith('\n')) return;
      socket.pause();
      queue = queue.then(async () => {
        if (socket.destroyed) return;
        clearTimeout(idle);
        try {
          const request = JSON.parse(buffer);
          if (isTcpEndpoint && !verifyAuthToken(request?.authToken, ipcToken)) {
            socket.end(JSON.stringify({ error: '未经授权的录制器 IPC 请求' }));
            return;
          }
          if (request && typeof request === 'object' && 'authToken' in request) {
            delete request.authToken;
          }
          socket.end(JSON.stringify({ data: await execute(request) ?? {} }));
        } catch (error) {
          if (!state.context) await stop();
          socket.end(JSON.stringify({ error: error.message.slice(0, 1500) }));
        } finally { resetIdle(); }
      }).catch(() => socket.destroy());
    });
  });
  server.on('error', () => {
    stop().finally(() => process.exit(1));
  });
  const parsedTcp = isTcpEndpoint ? new URL(endpoint) : null;
  const tcpHost = parsedTcp?.hostname || '127.0.0.1';
  const tcpPort = parsedTcp ? Number(parsedTcp.port) : 0;
  const listenArgs = isTcpEndpoint
    ? [Number.isInteger(tcpPort) && tcpPort >= 0 ? tcpPort : 0, tcpHost]
    : [endpoint];
  server.listen(...listenArgs, () => {
    if (isTcpEndpoint) {
      const addr = server.address();
      if (addr && typeof addr === 'object' && addr.port) {
        const boundEndpoint = `tcp://${tcpHost}:${addr.port}`;
        const ownerFile = key + '.owner.json';
        writeOwnerFile(ownerFile, { ...readOwnerFile(ownerFile), endpoint: boundEndpoint, token: ipcToken });
      }
    } else if (process.platform !== 'win32') {
      chmodSync(endpoint, 0o600);
    }
    resetIdle();
  });
  process.once('SIGTERM', stop);
}
