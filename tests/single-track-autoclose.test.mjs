// Red-team end-to-end closed-loop and adversarial verification for single-track auto-close (S1-S4).
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PNG } from 'pngjs';
import { attachContext, contextText } from '../plugin/host-context.mjs';
import { HostService } from '../plugin/host-service.mjs';
import { toolDefinitions } from '../plugin/host-tools.mjs';
import * as browserDraft from '../skills/autoskill/app/autoskill/browser-draft.mjs';
import * as candidatePublication from '../skills/autoskill/app/autoskill/candidate-publication.mjs';
import * as caseEditing from '../skills/autoskill/app/autoskill/case-editing.mjs';
import * as recorderCompile from '../skills/autoskill/app/autoskill/recorder/compile.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import * as hostBindings from '../skills/autoskill/app/autoskill/host-bindings.mjs';
import * as hostContext from '../skills/autoskill/app/autoskill/host-context.mjs';
import { tryLock } from '../skills/autoskill/app/autoskill/native-locks.mjs';
import * as observedTestIds from '../skills/autoskill/app/autoskill/observed-testids.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as plan from '../skills/autoskill/app/autoskill/plan.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import { PlaywrightDriver } from '../skills/autoskill/app/autoskill/replay/playwright-driver.mjs';
import { StepError } from '../skills/autoskill/app/autoskill/replay/ui.mjs';
import * as runner from '../skills/autoskill/app/autoskill/runner.mjs';
import { createApp } from '../skills/autoskill/app/autoskill/server/app.mjs';
import * as taskContext from '../skills/autoskill/app/autoskill/task-context.mjs';

const VALID_PNG = (() => {
  const png = new PNG({ width: 4, height: 4 });
  png.data.fill(220);
  return PNG.sync.write(png);
})();

const ENV_MACRO_PREFIX = '$' + '{ENV:';
const KNOWN_REPLAY_KEYS = new Set(['username-input', 'password-input', 'agree-checkbox', 'submit-btn', 'toast-msg']);
const ROLE_TO_KEY = { 用户名: 'username-input', 同意协议: 'agree-checkbox', 提交: 'submit-btn' };

function buildFakeAgentScript(nodeExecPath) {
  return `#!${nodeExecPath}
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const VALUE_FLAGS = new Set(['--session', '--executable-path', '--state', '--args', '--allowed-domains']);
const BOOL_FLAGS = new Set(['--headed', '--ignore-https-errors', '--json']);

function parseCli(argv) {
  let session = 'default';
  const cmd = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--session') {
      session = argv[i + 1] || 'default';
      i += 1;
    } else if (VALUE_FLAGS.has(tok) && cmd.length === 0) {
      i += 1;
    } else if (BOOL_FLAGS.has(tok)) {
      // Skip wrapper flags.
    } else {
      cmd.push(tok);
    }
  }
  return { session, cmd };
}

const ELEMENTS = {
  'username-input': {
    key: 'username-input',
    ref: 'e1',
    tag: 'input',
    type: 'text',
    role: 'textbox',
    name: '用户名',
    editable: true,
    checkable: false,
    secret: false,
    href: '',
    locators: [
      { by: 'testid', value: 'username-input' },
      { by: 'role', role: 'textbox', name: '用户名' },
    ],
  },
  'password-input': {
    key: 'password-input',
    ref: 'e2',
    tag: 'input',
    type: 'password',
    role: 'textbox',
    name: '密码',
    editable: true,
    checkable: false,
    secret: true,
    href: '',
    locators: [
      { by: 'testid', value: 'password-input' },
      { by: 'label', value: '密码' },
    ],
  },
  'agree-checkbox': {
    key: 'agree-checkbox',
    ref: 'e3',
    tag: 'input',
    type: 'checkbox',
    role: 'checkbox',
    name: '同意协议',
    editable: false,
    checkable: true,
    secret: false,
    href: '',
    locators: [
      { by: 'testid', value: 'agree-checkbox' },
      { by: 'role', role: 'checkbox', name: '同意协议' },
    ],
  },
  'submit-btn': {
    key: 'submit-btn',
    ref: 'e4',
    tag: 'button',
    type: 'submit',
    role: 'button',
    name: '提交',
    editable: false,
    checkable: false,
    secret: false,
    href: '',
    locators: [
      { by: 'testid', value: 'submit-btn' },
      { by: 'role', role: 'button', name: '提交' },
    ],
  },
  'stale-dom-btn': {
    key: 'stale-dom-btn',
    ref: 'e77',
    tag: 'button',
    type: 'button',
    role: 'button',
    name: '瞬态按钮',
    editable: false,
    checkable: false,
    secret: false,
    href: '',
    locators: [{ by: 'testid', value: 'stale-dom-btn' }],
  },
  'toast-msg': {
    key: 'toast-msg',
    ref: 'e8',
    tag: 'div',
    type: '',
    role: 'status',
    name: '状态提示',
    editable: false,
    checkable: false,
    secret: false,
    href: '',
    defaultText: '表单就绪',
    locators: [
      { by: 'testid', value: 'toast-msg' },
      { by: 'css', value: '#toast-msg' },
    ],
  },
};

function readState(file) {
  if (!existsSync(file)) return { sessions: {}, failNextError: null, toastOnClick: '操作已成功保存' };
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { sessions: {}, failNextError: null, toastOnClick: '操作已成功保存' };
  }
}

function writeState(file, state) {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify(state, null, 2), 'utf8');
}

function findElementByLocator(loc) {
  if (!loc || typeof loc !== 'object') return null;
  for (const item of Object.values(ELEMENTS)) {
    if (loc.by === 'testid' && item.key === loc.value) return item;
    if (loc.by === 'role' && item.role === loc.role && (!loc.name || item.name === loc.name)) return item;
    if (loc.by === 'label' && item.name === loc.value) return item;
    if (loc.by === 'css' && (loc.value === '#' + item.key || loc.value.includes(item.key))) return item;
  }
  return null;
}

function findElementBySpec(spec) {
  if (spec?.ref) {
    for (const item of Object.values(ELEMENTS)) {
      if (item.role === spec.ref.role && item.name === spec.ref.name) return item;
    }
    return null;
  }
  if (spec?.locator) return findElementByLocator(spec.locator);
  return null;
}

function findElementByRawToken(token) {
  const text = String(token || '');
  if (text.startsWith('@')) {
    const r = text.slice(1);
    return Object.values(ELEMENTS).find((e) => e.ref === r) || null;
  }
  for (const item of Object.values(ELEMENTS)) {
    if (text.includes(item.key)) return item;
  }
  return null;
}

function stripInternal(el) {
  if (!el) return null;
  const { key: _k, ref: _r, defaultText: _d, ...clean } = el;
  return clean;
}

const ws = process.env.AUTOSKILL_WORKSPACE || process.cwd();
const sockDir = process.env.AGENT_BROWSER_SOCKET_DIR || join(ws, '.local', 'browser-control');
const stateFile = join(ws, '.local', 'fake-agent-state.json');
const { session, cmd } = parseCli(process.argv.slice(2));
const state = readState(stateFile);
if (!state.sessions[session]) {
  state.sessions[session] = { url: 'about:blank', values: {}, checked: {}, texts: {} };
}
const sess = state.sessions[session];
const op = cmd[0] || '';

function replyOk(data) {
  writeState(stateFile, state);
  process.stdout.write(JSON.stringify({ success: true, data }));
  process.exit(0);
}

function replyErr(message) {
  writeState(stateFile, state);
  process.stdout.write(JSON.stringify({ success: false, error: message }));
  process.exit(1);
}

if (state.failNextError && ['open', 'navigate', 'goto', 'click', 'fill'].includes(op)) {
  const err = state.failNextError;
  state.failNextError = null;
  replyErr(err);
}

if (op === 'open' || op === 'navigate' || op === 'goto') {
  mkdirSync(sockDir, { recursive: true });
  writeFileSync(join(sockDir, session + '.pid'), String(process.ppid), 'ascii');
  sess.url = cmd[1] || 'about:blank';
  replyOk({ url: sess.url, title: 'AutoClose Test App' });
}

if (op === 'close') {
  const pidFile = join(sockDir, session + '.pid');
  try { if (existsSync(pidFile)) unlinkSync(pidFile); } catch {}
  replyOk({ closed: true });
}

if (op === 'set' && cmd[1] === 'viewport') {
  replyOk({ width: Number(cmd[2] || 1920), height: Number(cmd[3] || 1080) });
}

if (op === 'reload') {
  replyOk({ url: sess.url });
}

if (op === 'snapshot') {
  const refs = {};
  const lines = [];
  for (const el of Object.values(ELEMENTS)) {
    refs[el.ref] = { role: el.role, name: el.name, testid: el.key };
    lines.push('- ' + el.role + ' "' + el.name + '" [ref=' + el.ref + ']');
  }
  replyOk({ url: sess.url, snapshot: lines.join('\\n'), refs });
}

if (op === 'get') {
  if (cmd[1] === 'url') replyOk({ url: sess.url });
  if (cmd[1] === 'title') replyOk({ title: 'AutoClose Test App' });
  if (cmd[1] === 'box') replyOk({ x: 12, y: 24, width: 120, height: 32 });
  if (cmd[1] === 'count') replyOk({ count: findElementByRawToken(cmd[2]) ? 1 : 0 });
  replyOk({ value: '' });
}

if (op === 'eval') {
  const expr = cmd[1] === '--stdin' ? readFileSync(0, 'utf8') : String(cmd[1] || '');
  if (expr.includes('().target(')) {
    const idx = expr.lastIndexOf('().target(');
    const spec = JSON.parse(expr.slice(idx + 10, -2));
    replyOk({ result: JSON.stringify(stripInternal(findElementBySpec(spec))) });
  }
  if (expr.includes('().read(')) {
    const idx = expr.lastIndexOf('().read(');
    const [loc, what] = JSON.parse('[' + expr.slice(idx + 8, -2) + ']');
    const el = findElementByLocator(loc);
    if (!el) replyOk({ result: JSON.stringify(what === 'count' ? 0 : null) });
    let val = null;
    if (what === 'count') val = 1;
    else if (what === 'visible' || what === 'enabled') val = true;
    else if (what === 'checked') val = Boolean(sess.checked[el.key]);
    else if (what === 'value') val = String(sess.values[el.key] ?? '');
    else val = String(sess.texts[el.key] ?? el.defaultText ?? '');
    replyOk({ result: JSON.stringify(val) });
  }
  if (expr.includes('().focusHint()')) {
    replyOk({ result: ['testid', 'username-input'] });
  }
  if (expr.includes('data-testid') && expr.includes('querySelectorAll')) {
    replyOk({ result: JSON.stringify(Object.keys(ELEMENTS)) });
  }
  replyOk({ result: 'AutoClose-Eval-OK' });
}

if (op === 'fill' || op === 'type' || op === 'select') {
  const el = findElementByRawToken(cmd[1]);
  if (!el) replyErr('Unknown ref ' + cmd[1]);
  sess.values[el.key] = String(cmd[2] ?? '');
  state.lastLiveFill = { key: el.key, value: sess.values[el.key] };
  replyOk({ filled: true });
}

if (op === 'check' || op === 'uncheck') {
  const el = findElementByRawToken(cmd[1]);
  if (!el) replyErr('Unknown ref ' + cmd[1]);
  sess.checked[el.key] = op === 'check';
  replyOk({ checked: sess.checked[el.key] });
}

if (op === 'click' || op === 'dblclick' || op === 'hover') {
  if (cmd[1] === '@e77') replyErr('Unknown ref @e77');
  const el = findElementByRawToken(cmd[1]);
  if (!el) replyErr('Unknown ref ' + cmd[1]);
  if (el.key === 'submit-btn') {
    sess.texts['toast-msg'] = state.toastOnClick ?? '操作已成功保存';
  }
  replyOk({ clicked: true });
}

if (op === 'press') {
  replyOk({ pressed: true });
}

replyErr('Unknown command: ' + op);
`;
}

function setEnvValue(key, value) {
  if (value === undefined) Reflect.deleteProperty(process.env, key);
  else process.env[key] = value;
}

function resolveReplayKey(loc, missingTestId) {
  if (!loc) return null;
  let candidate = null;
  if (loc.by === 'testid') candidate = loc.value;
  else if (loc.by === 'label' && loc.value === '密码') candidate = 'password-input';
  else if (loc.by === 'role') candidate = ROLE_TO_KEY[loc.name] ?? null;
  else if (loc.by === 'css' && loc.value === '#toast-msg') candidate = 'toast-msg';
  if (!candidate || candidate === missingTestId || !KNOWN_REPLAY_KEYS.has(candidate)) return null;
  return candidate;
}

function readMockProperty(what, key, state) {
  if (what === 'visible' || what === 'enabled') return true;
  if (what === 'checked') return Boolean(state.checked[key]);
  if (what === 'value') return String(state.values[key] ?? '');
  return String(state.texts[key] ?? '');
}

function applyMockAction(key, op, val, state, replayBehavior) {
  replayBehavior.actionsSeen.push({ key, op, value: val });
  if (op === 'fill' || op === 'type' || op === 'select') state.values[key] = String(val ?? '');
  else if (op === 'check') state.checked[key] = true;
  else if (op === 'uncheck') state.checked[key] = false;
  else if (op === 'click' && key === 'submit-btn') {
    state.texts['toast-msg'] = replayBehavior.toastOnClick ?? '操作已成功保存';
  }
}

function createReplayDriver(replayBehavior, config) {
  let currentUrl = config.base_url || 'http://127.0.0.1:8790/';
  const domState = {
    values: {},
    checked: {},
    texts: { 'toast-msg': replayBehavior.initialToast ?? '表单就绪' },
  };

  return {
    name: 'playwright',
    cancel_requested: () => false,
    reset: (_state, { targetUrl } = {}) => {
      currentUrl = targetUrl || config.base_url || currentUrl;
      domState.texts['toast-msg'] = replayBehavior.initialToast ?? '表单就绪';
      return Promise.resolve();
    },
    goto: (url) => {
      currentUrl = url;
      return Promise.resolve();
    },
    reload: () => Promise.resolve(),
    url: () => Promise.resolve(currentUrl),
    title: () => Promise.resolve('AutoClose Test App'),
    focusHint: () => Promise.resolve(['testid', 'username-input']),
    count: (locator) => Promise.resolve(resolveReplayKey(locator, replayBehavior.missingTestId) ? 1 : 0),
    read: (locator, what) => {
      const key = resolveReplayKey(locator, replayBehavior.missingTestId);
      return Promise.resolve(key ? readMockProperty(what, key, domState) : null);
    },
    act: (locator, op, val) => {
      const key = resolveReplayKey(locator, replayBehavior.missingTestId);
      if (!key) return Promise.reject(new StepError('locator_not_found', `找不到元素 ${JSON.stringify(locator)}`));
      applyMockAction(key, op, val, domState, replayBehavior);
      return Promise.resolve();
    },
    press: () => Promise.resolve(),
    handleDialog: () => Promise.resolve(),
    storageState: () => Promise.resolve({ cookies: [], origins: [] }),
    actionScope: () => null,
    syncTabs: () => Promise.resolve(),
    tabAction: () => Promise.resolve(),
    image: () => Promise.resolve(VALID_PNG),
    screenshot: (filePath) => {
      mkdirSync(dirname(String(filePath)), { recursive: true });
      writeFileSync(filePath, VALID_PNG);
      return Promise.resolve();
    },
    close: () => Promise.resolve(),
  };
}

async function setupHarness(t) {
  const execTempBase = join(homedir(), '.cache', 'autoskill-test-sandboxes');
  mkdirSync(execTempBase, { recursive: true });
  const workspace = mkdtempSync(join(execTempBase, 'autoclose-'));
  const binDir = join(workspace, '.fake-bin');
  mkdirSync(binDir, { recursive: true });
  const fakeAgentPath = join(binDir, 'agent-browser');
  writeFileSync(fakeAgentPath, buildFakeAgentScript(process.execPath), 'utf8');
  chmodSync(fakeAgentPath, 0o755);

  const savedEnv = {
    AUTOSKILL_WORKSPACE: process.env.AUTOSKILL_WORKSPACE,
    AUTOSKILL_CASE_SKILL: process.env.AUTOSKILL_CASE_SKILL,
    AUTOSKILL_AGENT_BROWSER: process.env.AUTOSKILL_AGENT_BROWSER,
    AUTOSKILL_CHROMIUM: process.env.AUTOSKILL_CHROMIUM,
    AUTOSKILL_HEADED: process.env.AUTOSKILL_HEADED,
    AUTOSKILL_QUEUE_IDLE_SECONDS: process.env.AUTOSKILL_QUEUE_IDLE_SECONDS,
  };
  process.env.AUTOSKILL_WORKSPACE = workspace;
  Reflect.deleteProperty(process.env, 'AUTOSKILL_CASE_SKILL');
  process.env.AUTOSKILL_AGENT_BROWSER = fakeAgentPath;
  process.env.AUTOSKILL_CHROMIUM = fakeAgentPath;
  process.env.AUTOSKILL_HEADED = '0';
  process.env.AUTOSKILL_QUEUE_IDLE_SECONDS = '0.1';

  const replayBehavior = { toastOnClick: '操作已成功保存', initialToast: '表单就绪', missingTestId: null, actionsSeen: [] };
  t.mock.method(PlaywrightDriver, 'create', (cfg) => Promise.resolve(createReplayDriver(replayBehavior, cfg)));

  let app;
  const server = createServer((req, res) => {
    paths.withWorkspace(workspace, () => {
      void app.handle(req, res);
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const port = server.address().port;
  app = paths.withWorkspace(workspace, () => createApp(port, { startWorker: false, role: 'dev' }));
  const teardown = await paths.withWorkspace(workspace, () => app.lifespan());

  const localDir = paths.localPath(workspace);
  mkdirSync(localDir, { recursive: true });
  const releaseWorkerLock = tryLock(join(localDir, 'queue-worker.lock'), true);
  assert.equal(typeof releaseWorkerLock, 'function', 'must hold in-process queue-worker.lock');
  writeFileSync(join(localDir, 'queue-worker.json'), JSON.stringify({ pid: process.pid, token: 'in-proc' }), 'utf8');

  let activeDrain = null;
  let stopped = false;
  const poller = setInterval(() => {
    if (activeDrain || stopped) return;
    const p = paths.withWorkspace(workspace, async () => {
      const queued = database.rows("SELECT id FROM runs WHERE status = 'Queued' ORDER BY created_at, rowid", [], workspace);
      for (const row of queued) {
        if (stopped) break;
        const linkFile = join(localDir, 'case-candidates', 'run-links', `${row.id}.json`);
        if (!existsSync(linkFile)) continue;
        await runner.execute(row.id);
        const finished = database.one('SELECT * FROM runs WHERE id = ?', [row.id], workspace);
        if (finished && database.FINISHED.includes(finished.status)) {
          await candidatePublication.completeRun(finished, { root: workspace });
        }
      }
    });
    activeDrain = p.finally(() => {
      if (activeDrain === p || activeDrain !== null) activeDrain = null;
    });
  }, 25);
  poller.unref();

  const siteOrigin = `http://127.0.0.1:${port}`;
  const project = paths.withWorkspace(workspace, () => {
    const created = projects.create('AutoCloseApp', siteOrigin, '', 'autoclose', workspace);
    projects.updateProject(created.id, { timeout_seconds: 1 }, workspace);
    return created;
  });

  t.after(async () => {
    stopped = true;
    clearInterval(poller);
    if (activeDrain) await activeDrain.catch(() => { /* Ignore teardown drain error. */ });
    await new Promise((done) => {
      server.close(() => done());
      server.closeIdleConnections?.();
    });
    await paths.withWorkspace(workspace, () => teardown());
    releaseWorkerLock();
    for (const [k, v] of Object.entries(savedEnv)) setEnvValue(k, v);
    await rm(workspace, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  const configureFakeAgent = (patch) => {
    const file = join(localDir, 'fake-agent-state.json');
    let cur = { sessions: {}, failNextError: null, toastOnClick: '操作已成功保存' };
    if (existsSync(file)) {
      try { cur = JSON.parse(readFileSync(file, 'utf8')); } catch { /* keep default */ }
    }
    writeFileSync(file, JSON.stringify({ ...cur, ...patch }, null, 2), 'utf8');
  };

  return { workspace, origin: siteOrigin, siteOrigin, projectId: project.id, replayBehavior, configureFakeAgent };
}

async function postJson(origin, path, body, { hostSession = 'dsh-s1', taskSession = 'task-s1' } = {}) {
  const res = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Autoskill-Host': 'dsh',
      'X-Autoskill-Host-Session': hostSession,
      'X-Autoskill-Session': taskSession,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

function bindHostSession(workspace, { hostSession, taskSession, projectId }) {
  return paths.withWorkspace(workspace, () => {
    const upserted = hostBindings.upsert({
      host: 'dsh',
      host_session_id: hostSession,
      task_session_id: taskSession,
      project_id: projectId,
      label: `bind-${hostSession}`,
      idempotency_key: `bind-${hostSession}`,
    }, workspace);
    hostBindings.select({
      host: 'dsh',
      host_session_id: hostSession,
      binding_id: upserted.binding.id,
      expected_revision: upserted.selection.revision,
      idempotency_key: `sel-${hostSession}`,
    }, workspace);
    return upserted.binding;
  });
}

function collectLockFiles(dir, root = dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectLockFiles(full, root, out);
    else if (entry.name.endsWith('.lock')) out.push(relative(root, full));
  }
  return out.sort();
}

function readSqliteStamp(workspace) {
  const dbPath = join(workspace, '.local', 'autoskill.db');
  const conn = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const dataVer = conn.prepare('PRAGMA data_version').get()?.data_version ?? 0;
    const rev = conn.prepare('SELECT * FROM state_revision WHERE id = 1').get() ?? {};
    return { dataVer, revJson: JSON.stringify(rev) };
  } finally {
    conn.close();
  }
}

function writeTwoCasePlan(workspace, projectId, taskSession) {
  const design = {
    features: [
      {
        id: 'F01',
        module: '用户管理',
        name: '用户资料提交流程',
        kind: 'action',
        controls: ['用户名', '提交'],
        scenarios: [
          { id: 'F01-S1', type: '成功', name: '首次提交用户资料' },
          { id: 'F01-S2', type: '失败', name: '二次更新用户资料' },
        ],
      },
    ],
    cases: [
      {
        id: 'TC-001',
        feature_id: 'F01',
        scenario_id: 'F01-S1',
        module: '用户管理',
        title: '新建用户提交成功',
        priority: 'P0',
        preconditions: '已进入表单页',
        steps: '1. 输入用户名\n2. 点击提交',
        expected: '提示操作已成功保存',
      },
      {
        id: 'TC-002',
        feature_id: 'F01',
        scenario_id: 'F01-S2',
        module: '用户管理',
        title: '二次更新用户名提交成功',
        priority: 'P1',
        preconditions: '保持当前会话页面',
        steps: '1. 修改用户名\n2. 点击提交',
        expected: '提示操作已成功保存',
      },
    ],
    out_of_scope: [],
  };
  return paths.withWorkspace(workspace, () => (
    taskContext.withSession(taskSession, () => plan.write(projectId, design, { root: workspace }))
  ));
}

test('1. single-track read-only zero overhead, @eN locator recording, and failed-step filtering', async (t) => {
  const { workspace, origin, siteOrigin, projectId } = await setupHarness(t);
  const [hostSession, taskSession, sess] = ['dsh-sc1', 'task-sc1', 'raw-sc1'];
  bindHostSession(workspace, { hostSession, taskSession, projectId });

  const openRes = await postJson(origin, '/api/browser/raw', {
    args: ['open', `${siteOrigin}/form`],
    session: sess,
    project_id: projectId,
  }, { hostSession, taskSession });
  assert.equal(openRes.status, 200);
  assert.deepEqual(Object.keys(openRes.data), ['ok', 'data']);

  const snapRes = await postJson(origin, '/api/browser/raw', {
    args: ['snapshot', '-i'],
    session: sess,
    project_id: projectId,
  }, { hostSession, taskSession });
  assert.equal(snapRes.status, 200);
  assert.equal(Object.hasOwn(snapRes.data.data, 'refs'), false, 'client snapshot response must strip refs');

  const draftAfterSnap = browserDraft.readDraft(sess, { root: workspace });
  assert.ok(draftAfterSnap.refs.e1 && draftAfterSnap.refs.e4 && draftAfterSnap.refs.e8, 'server draft must save @eN refs');
  const observed = observedTestIds.loadObservedTestIds(projectId, { root: workspace });
  assert.ok(observed.all.includes('username-input') && observed.all.includes('submit-btn'), 'observedTestIds collection must be active');

  for (const roArgs of [['get', 'url'], ['eval', 'document.title']]) {
    const roRes = await postJson(origin, '/api/browser/raw', {
      args: roArgs,
      session: sess,
      project_id: projectId,
    }, { hostSession, taskSession });
    assert.equal(roRes.status, 200);
    assert.deepEqual(Object.keys(roRes.data), ['ok', 'data'], 'read-only get/eval must return pure { ok: true, data }');
    assert.equal(roRes.data.ok, true);
  }
  const roCtx = await hostContext.read('dsh', hostSession, { root: workspace });
  assert.equal(roCtx.summary.gate, 'READ_ONLY');
  assert.equal(roCtx.summary.can_stop, true);

  const fillRes = await postJson(origin, '/api/browser/raw', {
    args: ['fill', '@e1', 'mock_alice'],
    session: sess,
    project_id: projectId,
  }, { hostSession, taskSession });
  assert.equal(fillRes.status, 200);
  assert.equal(fillRes.data.draft_steps, 1);

  const clickRes = await postJson(origin, '/api/browser/raw', {
    args: ['click', '@e4'],
    session: sess,
    project_id: projectId,
  }, { hostSession, taskSession });
  assert.equal(clickRes.status, 200);
  assert.equal(clickRes.data.draft_steps, 2);

  for (const badRef of ['@e999', '@e77']) {
    const staleRes = await postJson(origin, '/api/browser/raw', {
      args: ['click', badRef],
      session: sess,
      project_id: projectId,
    }, { hostSession, taskSession });
    assert.equal(staleRes.status, 400);
    assert.equal(staleRes.data.code, 'stale_ref');
  }

  const finalDraft = browserDraft.readDraft(sess, { root: workspace });
  assert.equal(finalDraft.steps.length, 2, 'failed @eN actions must never pollute draft steps');
  assert.deepEqual(finalDraft.steps[0].locators[0], { by: 'testid', value: 'username-input' });
  assert.deepEqual(finalDraft.steps[1].locators[0], { by: 'testid', value: 'submit-btn' });
  assert.equal(Object.hasOwn(finalDraft.steps[0], 'target'), false);
});

test('2. password input saves and replays plaintext verbatim without redaction or interception', async (t) => {
  const { workspace, origin, siteOrigin, projectId, replayBehavior } = await setupHarness(t);
  const [hostSession, taskSession, sess] = ['dsh-sc2', 'task-sc2', 'raw-sc2'];
  const plainPwd = 'MockPlainPass!001';

  await postJson(origin, '/api/browser/raw', { args: ['open', `${siteOrigin}/login`], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['snapshot', '-i'], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['fill', '@e1', 'mock_admin'], session: sess, project_id: projectId }, { hostSession, taskSession });

  const pwdFill = await postJson(origin, '/api/browser/raw', {
    args: ['fill', '@e2', plainPwd],
    session: sess,
    project_id: projectId,
  }, { hostSession, taskSession });
  assert.equal(pwdFill.status, 200);
  assert.equal(pwdFill.data.ok, true);

  await postJson(origin, '/api/browser/raw', { args: ['click', '@e4'], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['assert', 'contains', '@e8', '操作已成功保存'], session: sess, project_id: projectId }, { hostSession, taskSession });

  const draftPath = join(workspace, '.local', 'browser-drafts', `${sess}.json`);
  const rawDiskText = readFileSync(draftPath, 'utf8');
  const parsedDraft = JSON.parse(rawDiskText);
  const pwdStep = parsedDraft.steps.find((s) => s.action === 'fill' && s.locators?.[0]?.value === 'password-input');
  assert.ok(pwdStep, 'password fill step must be recorded');
  assert.equal(pwdStep.value, plainPwd, 'password input must be saved verbatim as plaintext in draft');
  assert.equal(rawDiskText.includes(ENV_MACRO_PREFIX), false, 'draft must not rewrite plaintext password into ENV macro');

  const submitRes = await postJson(origin, '/api/cases/submit', {
    project_id: projectId,
    browser_session: sess,
    title: '明文密码登录并冷启回放通过',
    as_login: true,
    wait_seconds: 15,
  }, { hostSession, taskSession });
  assert.equal(submitRes.status, 200);
  assert.deepEqual(submitRes.data.published_ids, ['TC-UI-001']);

  const replayedPwd = replayBehavior.actionsSeen.find((a) => a.key === 'password-input' && a.op === 'fill');
  assert.equal(replayedPwd?.value, plainPwd, 'cold replay must receive verbatim plaintext password');

  const savedCase = paths.withWorkspace(workspace, () => projects.getCase(projectId, 'TC-UI-001', workspace));
  const savedPwdAction = savedCase.extensions.automation.actions.find((a) => a.locators?.[0]?.value === 'password-input');
  assert.equal(savedPwdAction?.value, plainPwd, 'published case_definitions must retain verbatim plaintext password');
});

test('3. inline assert / multi-arg check vs 2-arg checkbox check and no consecutive blocker alert on assertion_failed', async (t) => {
  const { workspace, origin, siteOrigin, projectId } = await setupHarness(t);
  const [hostSession, taskSession, sess] = ['dsh-sc3', 'task-sc3', 'raw-sc3'];
  const service = new HostService({ workspace, origin });
  const dshAgent = { session: { id: hostSession } };

  await service.browser(dshAgent, { args: ['open', `${siteOrigin}/check-demo`], session: sess, project_id: projectId });
  await service.browser(dshAgent, { args: ['snapshot', '-i'], session: sess, project_id: projectId });

  const checkboxRes = await service.browser(dshAgent, { args: ['check', '@e3'], session: sess, project_id: projectId });
  assert.equal(checkboxRes.ok, true);

  const draftAfterCheck = browserDraft.readDraft(sess, { root: workspace });
  assert.equal(draftAfterCheck.steps.length, 1);
  assert.equal(draftAfterCheck.steps[0].action, 'check');
  assert.deepEqual(draftAfterCheck.steps[0].locators[0], { by: 'testid', value: 'agree-checkbox' });
  assert.equal(draftAfterCheck.write_ops, 1);

  await service.browser(dshAgent, { args: ['click', '@e4'], session: sess, project_id: projectId });

  const passAssert = await postJson(origin, '/api/browser/raw', {
    args: ['assert', 'contains', '@e8', '成功'],
    session: sess,
    project_id: projectId,
  }, { hostSession, taskSession });
  assert.equal(passAssert.status, 200);
  assert.equal(passAssert.data.ok, true);

  const multiCheck = await postJson(origin, '/api/browser/raw', {
    args: ['check', 'checked', '@e3'],
    session: sess,
    project_id: projectId,
  }, { hostSession, taskSession });
  assert.equal(multiCheck.status, 200);
  assert.equal(multiCheck.data.ok, true);

  const stepCountBeforeFail = browserDraft.readDraft(sess, { root: workspace }).steps.length;
  assert.equal(stepCountBeforeFail, 4);

  const httpFail = await postJson(origin, '/api/browser/raw', {
    args: ['assert', 'contains', '@e8', '绝不存在的文本'],
    session: sess,
    project_id: projectId,
    timeout: 1,
  }, { hostSession, taskSession });
  assert.equal(httpFail.status, 200);
  assert.equal(httpFail.data.ok, false);
  assert.equal(httpFail.data.code, 'assertion_failed');

  for (const _attempt of [1, 2]) {
    const svcFail = await service.browser(dshAgent, {
      args: ['assert', 'contains', '@e8', '绝不存在的文本'],
      session: sess,
      project_id: projectId,
      timeout: 1,
    });
    assert.equal(svcFail.ok, false);
    assert.equal(svcFail.code, 'assertion_failed');
    assert.equal(String(svcFail.error || '').includes('连续两次'), false);
  }

  const finalDraft = browserDraft.readDraft(sess, { root: workspace });
  assert.equal(finalDraft.steps.length, stepCountBeforeFail, 'failed inline assertion must not be appended to draft');
  assert.deepEqual(finalDraft.steps[2].oracle, { source: 'explicit' });
  assert.equal(finalDraft.steps[2].assertion, 'contains');
  assert.deepEqual(finalDraft.steps[3].oracle, { source: 'explicit' });
  assert.equal(finalDraft.steps[3].assertion, 'checked');
});

test('4. two-layer deterministic denoising merges adjacent fills/gotos and preserves mid-flow assertions in actions[]', async (t) => {
  const { workspace, origin, siteOrigin, projectId } = await setupHarness(t);
  const [hostSession, taskSession, sess] = ['dsh-sc4', 'task-sc4', 'raw-sc4'];

  await postJson(origin, '/api/browser/raw', { args: ['open', `${siteOrigin}/entry`], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['goto', `${siteOrigin}/editor`], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['open', `${siteOrigin}/editor/`], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['snapshot', '-i'], session: sess, project_id: projectId }, { hostSession, taskSession });

  for (const val of ['draft-1', 'draft-2', 'final-user']) {
    await postJson(origin, '/api/browser/raw', { args: ['fill', '@e1', val], session: sess, project_id: projectId }, { hostSession, taskSession });
  }
  await postJson(origin, '/api/browser/raw', { args: ['assert', 'value', '@e1', 'final-user'], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['click', '@e4'], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['assert', 'contains', '@e8', '操作已成功保存'], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['assert', 'visible', '@e8'], session: sess, project_id: projectId }, { hostSession, taskSession });

  const rawDraft = browserDraft.readDraft(sess, { root: workspace });
  assert.equal(rawDraft.steps.length, 9);

  const compiled = browserDraft.compileDraftSteps(rawDraft);
  assert.equal(compiled.actions.length, 4);
  assert.equal(compiled.actions[0].action, 'goto');
  assert.equal(compiled.actions[0].url, `${siteOrigin}/editor/`);
  assert.equal(compiled.actions[1].action, 'fill');
  assert.equal(compiled.actions[1].value, 'final-user');
  assert.equal(compiled.actions[2].assertion, 'value');
  assert.equal(compiled.actions[2].expected, 'final-user');
  assert.equal(compiled.actions[3].action, 'click');
  assert.deepEqual(compiled.assertions.map((a) => a.assertion), ['contains', 'visible']);

  const subRes = await postJson(origin, '/api/cases/submit', {
    project_id: projectId,
    browser_session: sess,
    title: '去噪与中间断言保序验真', no_login: true,
    wait_seconds: 15,
  }, { hostSession, taskSession });
  assert.equal(subRes.status, 200);
  assert.deepEqual(subRes.data.published_ids, ['TC-UI-001']);
  const saved = paths.withWorkspace(workspace, () => projects.getCase(projectId, 'TC-UI-001', workspace));
  assert.equal(saved.extensions.automation.actions.length, 4);
  assert.equal(saved.extensions.automation.actions[2].assertion, 'value');
  assert.equal(saved.extensions.automation.assertions.length, 2);
});

test('5. physical 4-state gate, zero-lock read-only hostContext.read, and strict anti-cheat blocker whitelist', async (t) => {
  const { workspace, origin, siteOrigin, projectId, configureFakeAgent } = await setupHarness(t);
  const [hostSession, taskSession, sess] = ['dsh-sc5', 'task-sc5', 'raw-sc5'];
  bindHostSession(workspace, { hostSession, taskSession, projectId });

  await postJson(origin, '/api/browser/raw', { args: ['open', `${siteOrigin}/gate`], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['snapshot', '-i'], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['fill', '@e1', 'mock_writer'], session: sess, project_id: projectId }, { hostSession, taskSession });

  const locksBefore = collectLockFiles(workspace);
  const dbBefore = readSqliteStamp(workspace);
  const pendingCtx = await hostContext.read('dsh', hostSession, { root: workspace });
  const locksAfter = collectLockFiles(workspace);
  const dbAfter = readSqliteStamp(workspace);

  assert.deepEqual(locksAfter, locksBefore, 'hostContext.read must not create any new .lock files');
  assert.deepEqual(dbAfter, dbBefore, 'hostContext.read must not trigger any SQLite write transactions');
  assert.equal(pendingCtx.summary.gate, 'PENDING_VERIFY');
  assert.equal(pendingCtx.summary.can_stop, false);
  assert.equal(pendingCtx.summary.unverified_writes, 1);

  const r1 = await postJson(origin, '/api/browser/raw', { args: ['click', '@e999'], session: sess, project_id: projectId }, { hostSession, taskSession });
  assert.equal(r1.data.code, 'stale_ref');
  const r2 = await postJson(origin, '/api/browser/raw', { args: ['click', 'testid=missing-node'], session: sess, project_id: projectId }, { hostSession, taskSession });
  assert.equal(r2.data.code, 'locator_not_found');
  const r3 = await postJson(origin, '/api/browser/raw', { args: ['assert', 'contains', '@e8', '错误的提示'], session: sess, project_id: projectId, timeout: 1 }, { hostSession, taskSession });
  assert.equal(r3.data.code, 'assertion_failed');

  const afterScriptErrors = await hostContext.read('dsh', hostSession, { root: workspace });
  assert.equal(afterScriptErrors.summary.gate, 'PENDING_VERIFY', 'stale_ref/locator_not_found/assertion_failed must never unlock BLOCKED');
  assert.equal(afterScriptErrors.summary.can_stop, false);
  assert.equal(afterScriptErrors.summary.blocker, null);

  configureFakeAgent({ failNextError: 'net::ERR_CONNECTION_REFUSED at http://127.0.0.1:9999' });
  const envFail = await postJson(origin, '/api/browser/raw', {
    args: ['open', `${siteOrigin}/down`],
    session: sess,
    project_id: projectId,
  }, { hostSession, taskSession });
  assert.equal(envFail.status, 400);

  const blockedCtx = await hostContext.read('dsh', hostSession, { root: workspace });
  assert.equal(blockedCtx.summary.gate, 'BLOCKED');
  assert.equal(blockedCtx.summary.can_stop, true);
  assert.equal(blockedCtx.summary.blocker?.category, 'network_or_5xx');
});

test('6. flat case.submit auto-consumes draft, binds plan, resets steps while preserving refs & start_url, and reaches VERIFIED', async (t) => {
  const { workspace, origin, siteOrigin, projectId } = await setupHarness(t);
  const [hostSession, taskSession, sess] = ['dsh-sc6', 'task-sc6', 'raw-sc6'];
  bindHostSession(workspace, { hostSession, taskSession, projectId });
  const writtenPlan = writeTwoCasePlan(workspace, projectId, taskSession);

  const preCtx = await hostContext.read('dsh', hostSession, { root: workspace });
  assert.equal(preCtx.summary.design_cases, 2);
  assert.equal(preCtx.summary.gate, 'PENDING_VERIFY');
  assert.equal(preCtx.summary.can_stop, false);

  const targetPage = `${siteOrigin}/users`;
  await postJson(origin, '/api/browser/raw', { args: ['open', targetPage], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['snapshot', '-i'], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['fill', '@e1', 'mock_user_one'], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['click', '@e4'], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['assert', 'contains', '@e8', '操作已成功保存'], session: sess, project_id: projectId }, { hostSession, taskSession });

  const submit1 = await postJson(origin, '/api/cases/submit', {
    project_id: projectId,
    title: '新建用户提交成功',
    no_login: true,
    wait_seconds: 15,
  }, { hostSession, taskSession });
  assert.equal(submit1.status, 200);
  assert.deepEqual(submit1.data.published_ids, ['TC-UI-001']);
  assert.equal(submit1.data.plan?.plan_case ?? submit1.data.plan?.case, 'TC-001');

  const afterReset1 = browserDraft.readDraft(sess, { root: workspace });
  assert.equal(afterReset1.steps.length, 0, 'resetAfterSubmit must clear steps');
  assert.equal(afterReset1.write_ops, 0, 'resetAfterSubmit must clear write_ops');
  assert.ok(afterReset1.refs.e1 && afterReset1.refs.e4 && afterReset1.refs.e8, 'resetAfterSubmit must preserve active refs');
  assert.equal(afterReset1.start_url, targetPage, 'resetAfterSubmit must preserve active start_url for continuous recording');

  const midCtx = await hostContext.read('dsh', hostSession, { root: workspace });
  assert.equal(midCtx.summary.executed_cases, 1);
  assert.equal(midCtx.summary.published_cases, 1);
  assert.equal(midCtx.summary.gate, 'PENDING_VERIFY');
  assert.equal(midCtx.summary.can_stop, false);

  await postJson(origin, '/api/browser/raw', { args: ['fill', '@e1', 'mock_user_two'], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['click', '@e4'], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['assert', 'contains', '@e8', '操作已成功保存'], session: sess, project_id: projectId }, { hostSession, taskSession });

  const submit2 = await postJson(origin, '/api/cases/submit', {
    project_id: projectId,
    title: '二次更新用户名提交成功',
    no_login: true,
    wait_seconds: 15,
  }, { hostSession, taskSession });
  assert.equal(submit2.status, 200);
  assert.deepEqual(submit2.data.published_ids, ['TC-UI-002']);

  const bindingsJson = JSON.parse(readFileSync(join(writtenPlan.skill, 'execution-bindings.json'), 'utf8'));
  const boundPlanCases = new Set(bindingsJson.bindings.filter((b) => b.run_id).map((b) => b.plan_case));
  assert.deepEqual([...boundPlanCases].sort(), ['TC-001', 'TC-002']);

  const activeCases = paths.withWorkspace(workspace, () => projects.cases(projectId, { root: workspace }));
  assert.deepEqual(activeCases.map((c) => c.id), ['TC-UI-001', 'TC-UI-002']);

  const doneCtx = await hostContext.read('dsh', hostSession, { root: workspace });
  assert.equal(doneCtx.summary.design_cases, 2);
  assert.equal(doneCtx.summary.executed_cases, 2);
  assert.equal(doneCtx.summary.published_cases, 2);
  assert.equal(doneCtx.summary.unpublished_passed, 0);
  assert.equal(doneCtx.summary.unverified_writes, 0);
  assert.equal(doneCtx.summary.gate, 'VERIFIED');
  assert.equal(doneCtx.summary.can_stop, true);
});

test('7. real product bug (assertion_failed & non_product_issue===false) skips publication but resets write_ops to prevent deadlock', async (t) => {
  const { workspace, origin, siteOrigin, projectId, replayBehavior } = await setupHarness(t);
  const [hostSession, taskSession, sess] = ['dsh-sc7', 'task-sc7', 'raw-sc7'];
  bindHostSession(workspace, { hostSession, taskSession, projectId });

  await postJson(origin, '/api/browser/raw', { args: ['open', `${siteOrigin}/buggy`], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['snapshot', '-i'], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['fill', '@e1', 'mock_tester'], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['click', '@e4'], session: sess, project_id: projectId }, { hostSession, taskSession });

  assert.ok(browserDraft.readDraft(sess, { root: workspace }).write_ops > 0);

  replayBehavior.missingTestId = 'submit-btn';
  const locFailSub = await postJson(origin, '/api/cases/submit', {
    project_id: projectId,
    title: '定位器损坏不应解锁草稿', no_login: true,
    assertions: [{ assertion: 'contains', target: 'testid=toast-msg', expected: '操作已成功保存' }],
    wait_seconds: 15,
  }, { hostSession, taskSession });
  assert.equal(locFailSub.status, 200);
  assert.deepEqual(locFailSub.data.published_ids, []);
  assert.equal(locFailSub.data.diagnostics?.[0]?.non_product_issue, true);
  assert.ok(browserDraft.readDraft(sess, { root: workspace }).write_ops > 0, 'non_product_issue must keep write_ops > 0');

  replayBehavior.missingTestId = null;
  replayBehavior.toastOnClick = '系统异常：库存扣减失败';
  const bugSub = await postJson(origin, '/api/cases/submit', {
    project_id: projectId,
    title: '真实产品缺陷断言未通过', no_login: true,
    assertions: [{ assertion: 'contains', target: 'testid=toast-msg', expected: '操作已成功保存' }],
    wait_seconds: 15,
  }, { hostSession, taskSession });
  assert.equal(bugSub.status, 200);
  assert.deepEqual(bugSub.data.published_ids, []);
  assert.equal(bugSub.data.diagnostics?.length, 1);
  assert.equal(bugSub.data.diagnostics[0].category, 'assertion_failed');
  assert.equal(bugSub.data.diagnostics[0].non_product_issue, false);

  const publishedCases = paths.withWorkspace(workspace, () => projects.cases(projectId, { root: workspace }));
  assert.deepEqual(publishedCases, [], 'failing product-bug case must never be written into case_definitions');

  const draftAfterBug = browserDraft.readDraft(sess, { root: workspace });
  assert.equal(draftAfterBug.write_ops, 0, 'real product bug must reset write_ops to prevent deadlock');
  assert.equal(draftAfterBug.steps.length, 0);
});

test('8. DSH plugin full-chain integration: HostService auto-enrichment, line-2 single-line JSON, and non-mutating gate render', async (t) => {
  const { workspace, origin, siteOrigin, projectId } = await setupHarness(t);
  const hostSession = 'dsh-sc8';
  const taskSession = 'task-sc8';
  const service = new HostService({ workspace, origin }, { runtimeContext: 'rt-ctx-token' });
  const tools = Object.fromEntries(toolDefinitions(service).map((d) => [d.name, d]));
  const retainedNodes = [];
  const dshAgent = { session: { id: hostSession, surface: { nodes: retainedNodes }, eventAt: (node) => node } };
  const execCtx = () => ({ agent: dshAgent, signal: new AbortController().signal });

  const putRes = await tools.autoskill_task.execute({
    operation: 'binding.put',
    request_id: 'req-bind-8',
    payload: { task_session_id: taskSession, project_id: projectId, label: 'DSH E2E' },
  }, execCtx());
  await tools.autoskill_task.execute({
    operation: 'binding.select',
    request_id: 'req-sel-8',
    payload: { binding_id: putRes.data.binding.id, expected_revision: putRes.data.selection.revision },
  }, execCtx());

  await tools.autoskill_read.execute({ resource: 'context' }, execCtx());

  await tools.autoskill_browser.execute({ args: ['open', `${siteOrigin}/dsh`] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['snapshot', '-i'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['fill', '@e1', 'mock_dsh_user'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', '@e4'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['assert', 'contains', '@e8', '操作已成功保存'] }, execCtx());

  const readVal = await tools.autoskill_read.execute({ resource: 'context' }, execCtx());
  const snapshotBeforeRender = structuredClone(readVal);
  assert.equal(readVal.data.summary.gate, 'PENDING_VERIFY');
  assert.equal(readVal.data.summary.can_stop, false);
  assert.equal(JSON.stringify(readVal).includes('[未完成门禁]'), false, 'execute() return object must remain clean JSON');

  const renderedRead = tools.autoskill_read.output.render({ resource: 'context' }, readVal);
  assert.deepEqual(readVal, snapshotBeforeRender, 'output.render must not mutate execute() return object');
  assert.match(renderedRead[0].text, /\[未完成门禁\]/);

  const browserSynthetic = { ok: true, data: { clicked: true }, gate: 'PENDING_VERIFY', can_stop: false };
  const browserCopy = structuredClone(browserSynthetic);
  const renderedBrowser = tools.autoskill_browser.output.render({ args: ['click', '@e4'] }, browserSynthetic);
  assert.deepEqual(browserSynthetic, browserCopy, 'browser output.render must not mutate execute() return object');
  assert.match(renderedBrowser[0].text, /\[未完成门禁\]/);

  let preStepHandler = null;
  attachContext({ on: (_ev, fn) => { preStepHandler = fn; } }, service);
  const stepDecision = await preStepHandler(
    { agent: dshAgent, turn: 1, signal: new AbortController().signal },
    () => Promise.resolve({ kind: 'enter', messages: [] }),
  );
  assert.equal(stepDecision.messages.length, 1);
  const injectedText = stepDecision.messages[0].content[0].text;
  const lines = injectedText.split('\n');
  const parsedLine2 = JSON.parse(lines[1]);
  assert.equal(parsedLine2.host_session_id, hostSession);
  assert.equal(parsedLine2.summary.gate, 'PENDING_VERIFY');
  assert.equal(parsedLine2.summary.can_stop, false);
  assert.ok(lines.slice(2).join('\n').includes('[未完成门禁]'), 'gate notice must appear after line 2 when can_stop === false');

  const submitRes = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 'req-sub-8',
    payload: { title: 'DSH插件自动补齐会话与项目提交', no_login: true, wait_seconds: 15 },
  }, execCtx());
  assert.equal(submitRes.request_state, 'completed');
  assert.deepEqual(submitRes.data.published_ids, ['TC-UI-001']);

  const verifiedCtx = await service.context(dshAgent);
  assert.equal(verifiedCtx.summary.gate, 'VERIFIED');
  assert.equal(verifiedCtx.summary.can_stop, true);
  const verifiedText = contextText(verifiedCtx, service.runtimeContext);
  assert.equal(JSON.parse(verifiedText.split('\n')[1]).summary.gate, 'VERIFIED');
  assert.equal(verifiedText.includes('[未完成门禁]'), false);
});

test('9. plaintext API credentials publish & edit cleanly, HAR compile preserves plaintext, and inline assert persists --timeout/--stable-for', async (t) => {
  const { workspace, origin, siteOrigin, projectId } = await setupHarness(t);
  const [hostSession, taskSession, sess] = ['dsh-sc9', 'task-sc9', 'raw-sc9'];

  const apiSrv = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk.toString('utf8'); });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      const ok = req.url === '/api/auth-login'
        && req.headers.authorization === 'Bearer mock-static-key-001'
        && body.password === 'MockApiPass!001';
      res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ authenticated: ok, user: body.username ?? '' }));
    });
  });
  await new Promise((done) => apiSrv.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => apiSrv.close(() => done())));
  const apiOrigin = `http://127.0.0.1:${apiSrv.address().port}`;
  paths.withWorkspace(workspace, () => projects.updateProject(projectId, { base_url: apiOrigin }, workspace));

  const apiSubmit = await postJson(origin, '/api/cases/submit', {
    project_id: projectId,
    wait_seconds: 15,
    case: {
      kind: 'api',
      title: 'API明文密码与Token直通入库',
      method: 'POST',
      path: '/api/auth-login',
      headers: { Authorization: 'Bearer mock-static-key-001' },
      json: { username: 'mock_admin', password: 'MockApiPass!001' },
      test_data: { username: 'mock_admin', password: 'MockApiPass!001' },
      assertions: { status: 200, json_equals: { '/authenticated': true } },
    },
  }, { hostSession, taskSession });
  assert.equal(apiSubmit.status, 200);
  assert.deepEqual(apiSubmit.data.published_ids, ['TC-API-001']);

  const publishedApi = paths.withWorkspace(workspace, () => caseEditing.get(projectId, 'TC-API-001'));
  assert.equal(publishedApi.case.json.password, 'MockApiPass!001');
  assert.equal(publishedApi.case.headers.Authorization, 'Bearer mock-static-key-001');

  const updatedPayload = structuredClone(publishedApi.case);
  updatedPayload.json.password = 'MockUpdatedPass!099';
  updatedPayload.test_data = { username: 'mock_admin', password: 'MockUpdatedPass!099' };
  const edited = paths.withWorkspace(workspace, () => (
    caseEditing.save(projectId, 'TC-API-001', updatedPayload, publishedApi.content_revision)
  ));
  assert.equal(edited.case.json.password, 'MockUpdatedPass!099');
  assert.equal(edited.case.test_data.password, 'MockUpdatedPass!099');

  const harSummary = paths.withWorkspace(workspace, () => recorderCompile.build(
    projectId,
    { session_id: 'rec-plain', started_at: '2026-01-01T00:00:00Z', start_url: '/', secrets: [], steps: [] },
    {
      log: {
        entries: [{
          _resourceType: 'xhr',
          startedDateTime: '2026-01-01T00:00:01+00:00',
          request: {
            method: 'POST',
            url: `${apiOrigin}/api/auth-login`,
            headers: [
              { name: 'content-type', value: 'application/json' },
              { name: 'authorization', value: 'Bearer mock-har-token-077' },
              { name: 'cookie', value: 'sid=HarPlainCookie#88' },
            ],
            postData: { mimeType: 'application/json', text: JSON.stringify({ username: 'mock_admin', password: 'MockHarPass!066' }) },
          },
          response: {
            status: 200,
            headers: [{ name: 'content-type', value: 'application/json' }],
            content: { mimeType: 'application/json', text: JSON.stringify({ ok: true }) },
          },
        }],
      },
    },
    null,
    'HAR明文录制编译',
  ));
  const compiledApi = harSummary.candidates.find((c) => c.kind === 'api');
  assert.equal(compiledApi.json.password, 'MockHarPass!066');
  assert.equal(compiledApi.headers.Authorization, 'Bearer mock-har-token-077');
  assert.equal(compiledApi.headers.Cookie, 'sid=HarPlainCookie#88');
  assert.equal(compiledApi.extensions?.execution?.unresolved_recorded_credentials, undefined);

  await postJson(origin, '/api/browser/raw', { args: ['open', `${siteOrigin}/flags`], session: sess, project_id: projectId }, { hostSession, taskSession });
  await postJson(origin, '/api/browser/raw', { args: ['snapshot', '-i'], session: sess, project_id: projectId }, { hostSession, taskSession });
  const badFlag = await postJson(origin, '/api/browser/raw', {
    args: ['assert', 'visible', '@e8', '--timeout', 'not-a-number'],
    session: sess,
    project_id: projectId,
  }, { hostSession, taskSession });
  assert.equal(badFlag.status, 400);
  assert.equal(badFlag.data.code, 'validation_error');

  const okFlag = await postJson(origin, '/api/browser/raw', {
    args: ['assert', 'contains', '@e8', '表单就绪', '--timeout', '3.5', '--stable-for', '0.05'],
    session: sess,
    project_id: projectId,
  }, { hostSession, taskSession });
  assert.equal(okFlag.status, 200);
  assert.equal(okFlag.data.ok, true);
  const recordedAssert = browserDraft.readDraft(sess, { root: workspace }).steps.at(-1);
  assert.equal(recordedAssert.timeout_seconds, 3.5);
  assert.equal(recordedAssert.stable_for_seconds, 0.05);
});

test('10. E2E hard gates: unbound open auto-binds project, blocks unplanned writes >4, native plan.write unlocks, recovers wrong project_id (dsh-xxx), and auto-closes browser on VERIFIED', async (t) => {
  const { workspace, origin, siteOrigin } = await setupHarness(t);
  const hostSession = 'dsh-sc10-unbound';
  const service = new HostService({ workspace, origin }, { runtimeContext: 'rt-ctx-sc10' });
  const tools = Object.fromEntries(toolDefinitions(service).map((d) => [d.name, d]));
  const dshAgent = { session: { id: hostSession, surface: { nodes: [] }, eventAt: (node) => node } };
  const execCtx = () => ({ agent: dshAgent, signal: new AbortController().signal });

  // Step 1: open without binding or project_id -> auto-binds to matched project and emits [步骤状态]
  const openVal = await tools.autoskill_browser.execute({ args: ['open', `${siteOrigin}/dsh-unbound`] }, execCtx());
  const openText = tools.autoskill_browser.output.render({ args: ['open', `${siteOrigin}/dsh-unbound`] }, openVal)[0].text;
  assert.match(openText, /\[步骤状态\] 项目:/);
  assert.match(openText, /Excel计划:0条/);

  await tools.autoskill_browser.execute({ args: ['snapshot', '-i'] }, execCtx());

  // 4 writes allowed (for login/setup), 5th write WITHOUT Excel plan MUST be hard-blocked!
  for (let i = 1; i <= 4; i += 1) {
    await tools.autoskill_browser.execute({ args: ['fill', '@e1', `setup_${i}`] }, execCtx());
  }
  await assert.rejects(
    () => tools.autoskill_browser.execute({ args: ['fill', '@e1', 'unplanned_5'] }, execCtx()),
    /前置硬门禁拦截.*plan\.write/,
  );

  // Unlock via native autoskill_task(operation="plan.write") without touching CLI/PowerShell
  const planRes = await tools.autoskill_task.execute({
    operation: 'plan.write',
    request_id: 'req-native-plan-10',
    payload: {
      features: [
        {
          id: 'F01',
          module: '智能体管理',
          name: '创建智能体',
          kind: 'action',
          controls: ['用户名', '密码', '提交', '同意协议'],
          scenarios: [
            { id: 'F01-S1', type: 'normal', name: '正常创建并验证' },
            { id: 'F01-S2', type: 'invalid', name: '必填项校验' },
          ],
        },
      ],
      cases: [
        {
          id: 'TC-001',
          feature_id: 'F01',
          scenario_id: 'F01-S1',
          covers: ['F01-S1', 'F01-S2'],
          module: '智能体管理',
          title: '创建智能体端到端闭环',
          priority: 'P0',
          preconditions: '已进入管理页',
          steps: '1. 填写用户名\n2. 点击提交',
          expected: '提示操作已成功保存',
        },
      ],
      out_of_scope: [{ target: '瞬态按钮', reason: '页面内部临时调试控件' }],
    },
  }, execCtx());
  assert.equal(planRes.request_state, 'completed', JSON.stringify(planRes));
  assert.equal(planRes.data.cases, 1);

  // Now 5th write is unlocked!
  await tools.autoskill_browser.execute({ args: ['fill', '@e1', 'mock_planned_user'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', '@e4'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['assert', 'contains', '@e8', '操作已成功保存'] }, execCtx());

  // Submit with hallucinated project_id ("dsh-24ff0ef7...") -> auto-recovers real bound project, publishes to library, and auto-closes browser!
  const subRes = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 'req-sub-10',
    payload: {
      project_id: 'dsh-24ff0ef7c9dc85520feec645d1124',
      title: '创建智能体端到端闭环',
      plan: 'TC-001',
      no_login: true,
      wait_seconds: 15,
    },
  }, execCtx());
  assert.equal(subRes.request_state, 'completed');
  assert.deepEqual(subRes.data.published_ids, ['TC-UI-001']);
  assert.equal(subRes.data.step_status.gate, 'VERIFIED');
  assert.equal(subRes.data.step_status.browser_auto_closed, true);
  assert.equal(subRes.data.step_status.browser_open, false);
});
