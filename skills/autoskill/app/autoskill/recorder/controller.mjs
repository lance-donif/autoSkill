// Own one Playwright context across CLI invocations. Only the local recorder knows this pipe.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { perform } from './page-actions.mjs';

const [, , session, endpoint] = process.argv;
const key = session ? join(browserControl(), session) : '';
const state = { tabs: new Map(), dialog: null, explorationTransitions: [], origin: null };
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
  return recordExplorationTransition(controllerState.explorationTransitions, {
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
}

async function launch({ executablePath, stateFile, headed, ignoreHTTPSErrors, origin }) {
  if (!executablePath) throw new Error(missingChromeMessage());
  const env = { ...process.env };
  browserTemp.prepare(env, key);
  profile = mkdtempSync(join(tmpdir(), 'autoskill-pw-'));
  state.origin = origin || null;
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
    if (isManagedLoopbackBlocked() && typeof stateFile === 'string' && existsSync(stateFile)) {
      const parsedState = JSON.parse(readFileSync(stateFile, 'utf8'));
      await context.setStorageState(toBrowserStorageState(parsedState));
    } else {
      await context.setStorageState(stateFile);
    }
  }
  function track(page) {
    state.page = page;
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
    return { transitions: [...state.explorationTransitions] };
  }
  if (stopping || Date.now() >= request.deadline) throw new Error('浏览器命令已过期');
  if (!state.context) await launch(request.launch);
  const ms = Math.max(1, request.deadline - Date.now() - 200);
  state.context.setDefaultTimeout(Math.min(ms, 10000));
  state.context.setDefaultNavigationTimeout(ms);
  const beforeUrl = fromBrowserLoopbackUrl(state.page?.url() || '');
  const safetyDecision = evaluateExplorationGuard(request, state);
  if (!safetyDecision.allowed) {
    recordControllerTransition(state, request, beforeUrl, beforeUrl, safetyDecision);
    throw new Error(safetyDecision.reason);
  }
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

if (session && endpoint) {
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
          socket.end(JSON.stringify({ data: await execute(request) ?? {} }));
        } catch (error) {
          if (!state.context) await stop();
          socket.end(JSON.stringify({ error: error.message.slice(0, 1500) }));
        } finally { resetIdle(); }
      }).catch(() => socket.destroy());
    });
  });
  server.listen(endpoint, () => {
    if (process.platform !== 'win32') chmodSync(endpoint, 0o600);
    resetIdle();
  });
  process.once('SIGTERM', stop);
}
