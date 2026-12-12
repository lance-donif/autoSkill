// Own one Playwright context across CLI invocations. Only the local recorder knows this pipe.
import { createServer } from 'node:net';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { QUIET_CHROME_ARGS, missingChromeMessage } from '../browser-config.mjs';
import * as browserTemp from '../browser-temp.mjs';
import { browserControl } from '../paths.mjs';
import { withNamedLock } from '../locking.mjs';
import { perform } from './page-actions.mjs';

const [, , session, endpoint] = process.argv;
const key = join(browserControl(), session);
const state = { tabs: new Map(), dialog: null };
let profile;
let stopping = false;
let idle;
let queue = Promise.resolve();

async function launch({ executablePath, stateFile, headed, ignoreHTTPSErrors, origin, recordHar }) {
  if (!executablePath) throw new Error(missingChromeMessage());
  const env = { ...process.env };
  browserTemp.prepare(env, key);
  profile = mkdtempSync(join(tmpdir(), 'autoskill-pw-'));
  const context = await chromium.launchPersistentContext(profile, {
    executablePath, env, headless: !headed, ignoreHTTPSErrors,
    viewport: headed ? null : { width: 1920, height: 1080 },
    args: [...QUIET_CHROME_ARGS, '--remote-debugging-port=0', ...(headed ? ['--start-maximized'] : [])],
    ...(recordHar ? { recordHar: { path: recordHar } } : {}),
  });
  state.context = context;
  const [port, path] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
  state.cdpUrl = 'ws://127.0.0.1:' + port + path;
  if (origin) await context.route('**/*', route => {
    const request = route.request();
    if (request.isNavigationRequest() && !request.frame().parentFrame() && new URL(request.url()).origin !== origin) return route.abort();
    return route.continue();
  });
  if (stateFile) await context.setStorageState(stateFile);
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
  context.on('dialog', dialog => { state.dialog = dialog; });
  context.on('close', () => { if (!stopping) void stop(); });
}

async function stop() {
  if (stopping) return;
  stopping = true;
  clearTimeout(idle);
  server.close();
  try { await state.context?.close(); }
  finally {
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
  if (stopping || Date.now() >= request.deadline) throw new Error('浏览器命令已过期');
  if (!state.context) await launch(request.launch);
  const ms = Math.max(1, request.deadline - Date.now() - 200);
  state.context.setDefaultTimeout(Math.min(ms, 10000));
  state.context.setDefaultNavigationTimeout(ms);
  if (request.args[0] === 'dialog') return perform(state, request);
  if (state.dialog) throw new Error('请先处理浏览器对话框');
  let notify;
  const opened = new Promise(resolve => { notify = () => resolve({ hasDialog: true }); });
  state.context.once('dialog', notify);
  try { return await Promise.race([perform(state, request), opened]); }
  finally { state.context.off('dialog', notify); }
}

function resetIdle() {
  clearTimeout(idle);
  if (!stopping) idle = setTimeout(stop, 30 * 60 * 1000);
}

const server = createServer(socket => {
  socket.on('error', () => socket.destroy());
  socket.setEncoding('utf8');
  let buffer = '';
  socket.on('data', part => {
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
