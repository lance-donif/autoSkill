// End-to-end verification for progressive page-by-page plan.append, binding preservation, and vertical subpage route awareness.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { PNG } from 'pngjs';
import { TASK_OPERATIONS, taskRoute } from '../plugin/host-operations.mjs';
import { HostService } from '../plugin/host-service.mjs';
import { toolDefinitions } from '../plugin/host-tools.mjs';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as candidatePublication from '../skills/autoskill/app/autoskill/candidate-publication.mjs';
const MAIN_MJS = fileURLToPath(new URL('../skills/autoskill/app/autoskill/main.mjs', import.meta.url));
import * as cliArguments from '../skills/autoskill/app/autoskill/cli-arguments.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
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
import { loadWorkbook } from '../skills/autoskill/app/autoskill/xlsx.mjs';

const VALID_PNG = (() => {
  const png = new PNG({ width: 4, height: 4 });
  png.data.fill(220);
  return PNG.sync.write(png);
})();

const KNOWN_REPLAY_KEYS = new Set([
  'agent-name-input',
  'create-agent-btn',
  'system-prompt-input',
  'save-config-btn',
  'toast-msg',
]);

function buildMultiRouteFakeAgentScript(nodeExecPath) {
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
    } else if (!BOOL_FLAGS.has(tok)) {
      cmd.push(tok);
    }
  }
  return { session, cmd };
}

const LIST_ELEMENTS = {
  'agent-name-input': {
    key: 'agent-name-input',
    ref: 'e1',
    tag: 'input',
    type: 'text',
    role: 'textbox',
    name: '智能体名称',
    editable: true,
    checkable: false,
    secret: false,
    href: '',
    locators: [
      { by: 'testid', value: 'agent-name-input' },
      { by: 'role', role: 'textbox', name: '智能体名称' },
    ],
  },
  'create-agent-btn': {
    key: 'create-agent-btn',
    ref: 'e2',
    tag: 'button',
    type: 'button',
    role: 'button',
    name: '新建智能体',
    editable: false,
    checkable: false,
    secret: false,
    href: '',
    locators: [
      { by: 'testid', value: 'create-agent-btn' },
      { by: 'role', role: 'button', name: '新建智能体' },
    ],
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
    defaultText: '就绪',
    locators: [
      { by: 'testid', value: 'toast-msg' },
      { by: 'css', value: '#toast-msg' },
    ],
  },
};

const CONFIG_ELEMENTS = {
  'system-prompt-input': {
    key: 'system-prompt-input',
    ref: 'e1',
    tag: 'textarea',
    type: '',
    role: 'textbox',
    name: '系统提示词',
    editable: true,
    checkable: false,
    secret: false,
    href: '',
    locators: [
      { by: 'testid', value: 'system-prompt-input' },
      { by: 'role', role: 'textbox', name: '系统提示词' },
    ],
  },
  'save-config-btn': {
    key: 'save-config-btn',
    ref: 'e2',
    tag: 'button',
    type: 'button',
    role: 'button',
    name: '保存配置',
    editable: false,
    checkable: false,
    secret: false,
    href: '',
    locators: [
      { by: 'testid', value: 'save-config-btn' },
      { by: 'role', role: 'button', name: '保存配置' },
    ],
  },
  'toast-msg': LIST_ELEMENTS['toast-msg'],
};

function activeElements(url) {
  return String(url || '').includes('/config') ? CONFIG_ELEMENTS : LIST_ELEMENTS;
}

function readState(file) {
  if (!existsSync(file)) return { sessions: {} };
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { sessions: {} };
  }
}

function writeState(file, state) {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify(state, null, 2), 'utf8');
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
  state.sessions[session] = { url: 'about:blank', values: {}, texts: {} };
}
const sess = state.sessions[session];
const elements = activeElements(sess.url);
const op = cmd[0] || '';

function findByLocator(loc) {
  if (!loc || typeof loc !== 'object') return null;
  for (const item of Object.values(elements)) {
    if (loc.by === 'testid' && item.key === loc.value) return item;
    if (loc.by === 'role' && item.role === loc.role && (!loc.name || item.name === loc.name)) return item;
    if (loc.by === 'css' && (loc.value === '#' + item.key || loc.value.includes(item.key))) return item;
  }
  return null;
}

function findBySpec(spec) {
  if (spec?.ref) {
    for (const item of Object.values(elements)) {
      if (item.role === spec.ref.role && item.name === spec.ref.name) return item;
    }
    return null;
  }
  if (spec?.locator) return findByLocator(spec.locator);
  return null;
}

function findByToken(token) {
  const text = String(token || '');
  if (text.startsWith('@')) {
    const r = text.slice(1);
    return Object.values(elements).find((e) => e.ref === r) || null;
  }
  for (const item of Object.values(elements)) {
    if (text.includes(item.key)) return item;
  }
  return null;
}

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

if (op === 'open' || op === 'navigate' || op === 'goto') {
  mkdirSync(sockDir, { recursive: true });
  writeFileSync(join(sockDir, session + '.pid'), String(process.ppid), 'ascii');
  sess.url = cmd[1] || 'about:blank';
  replyOk({ url: sess.url, title: 'Agent Studio Portal' });
}

if (op === 'close') {
  const pidFile = join(sockDir, session + '.pid');
  try { if (existsSync(pidFile)) unlinkSync(pidFile); } catch {}
  replyOk({ closed: true });
}

if (op === 'set' && cmd[1] === 'viewport') {
  replyOk({ width: Number(cmd[2] || 1920), height: Number(cmd[3] || 1080) });
}

if (op === 'snapshot') {
  const curEls = activeElements(sess.url);
  const refs = {};
  const lines = [];
  for (const el of Object.values(curEls)) {
    refs[el.ref] = { role: el.role, name: el.name, testid: el.key };
    lines.push('- ' + el.role + ' "' + el.name + '" [ref=' + el.ref + ']');
  }
  replyOk({ url: sess.url, snapshot: lines.join('\\n'), refs });
}

if (op === 'get') {
  if (cmd[1] === 'url') replyOk({ url: sess.url });
  if (cmd[1] === 'title') replyOk({ title: 'Agent Studio Portal' });
  if (cmd[1] === 'count') replyOk({ count: findByToken(cmd[2]) ? 1 : 0 });
  replyOk({ value: '' });
}

if (op === 'eval') {
  const expr = cmd[1] === '--stdin' ? readFileSync(0, 'utf8') : String(cmd[1] || '');
  if (expr.includes('().target(')) {
    const idx = expr.lastIndexOf('().target(');
    const spec = JSON.parse(expr.slice(idx + 10, -2));
    replyOk({ result: JSON.stringify(stripInternal(findBySpec(spec))) });
  }
  if (expr.includes('().read(')) {
    const idx = expr.lastIndexOf('().read(');
    const [loc, what] = JSON.parse('[' + expr.slice(idx + 8, -2) + ']');
    const el = findByLocator(loc);
    if (!el) replyOk({ result: JSON.stringify(what === 'count' ? 0 : null) });
    let val = null;
    if (what === 'count') val = 1;
    else if (what === 'visible' || what === 'enabled') val = true;
    else if (what === 'value') val = String(sess.values[el.key] ?? '');
    else val = String(sess.texts[el.key] ?? el.defaultText ?? '');
    replyOk({ result: JSON.stringify(val) });
  }
  if (expr.includes('data-testid') && expr.includes('querySelectorAll')) {
    replyOk({ result: JSON.stringify(Object.keys(activeElements(sess.url))) });
  }
  replyOk({ result: 'OK' });
}

if (op === 'fill' || op === 'type') {
  const el = findByToken(cmd[1]);
  if (!el) replyErr('Unknown ref ' + cmd[1]);
  sess.values[el.key] = String(cmd[2] ?? '');
  replyOk({ filled: true });
}

if (op === 'click') {
  const el = findByToken(cmd[1]);
  if (!el) replyErr('Unknown ref ' + cmd[1]);
  if (el.key === 'create-agent-btn') {
    const nameVal = String(sess.values['agent-name-input'] || '').trim();
    sess.texts['toast-msg'] = nameVal ? '智能体创建成功' : '请输入智能体名称';
  } else if (el.key === 'save-config-btn') {
    const promptVal = String(sess.values['system-prompt-input'] || '').trim();
    sess.texts['toast-msg'] = promptVal ? '配置已保存' : '系统提示词不能为空';
  }
  replyOk({ clicked: true });
}

replyErr('Unknown command: ' + op);
`;
}

function setEnvValue(key, value) {
  if (value === undefined) Reflect.deleteProperty(process.env, key);
  else process.env[key] = value;
}

function resolveReplayKey(loc) {
  if (!loc) return null;
  let candidate = null;
  if (loc.by === 'testid') candidate = loc.value;
  else if (loc.by === 'css' && loc.value === '#toast-msg') candidate = 'toast-msg';
  else if (loc.by === 'role') {
    const byName = {
      智能体名称: 'agent-name-input',
      新建智能体: 'create-agent-btn',
      系统提示词: 'system-prompt-input',
      保存配置: 'save-config-btn',
    };
    candidate = byName[loc.name] ?? null;
  }
  return candidate && KNOWN_REPLAY_KEYS.has(candidate) ? candidate : null;
}

function createReplayDriver(config) {
  let currentUrl = config.base_url || 'http://127.0.0.1:8790/';
  const domState = { values: {}, texts: { 'toast-msg': '就绪' } };
  return {
    name: 'playwright',
    cancel_requested: () => false,
    reset: (_state, { targetUrl } = {}) => {
      currentUrl = targetUrl || config.base_url || currentUrl;
      domState.values = {};
      domState.texts = { 'toast-msg': '就绪' };
      return Promise.resolve();
    },
    goto: (url) => {
      currentUrl = url;
      return Promise.resolve();
    },
    reload: () => Promise.resolve(),
    url: () => Promise.resolve(currentUrl),
    title: () => Promise.resolve('Agent Studio Portal'),
    focusHint: () => Promise.resolve(['testid', 'agent-name-input']),
    count: (locator) => Promise.resolve(resolveReplayKey(locator) ? 1 : 0),
    read: (locator, what) => {
      const key = resolveReplayKey(locator);
      if (!key) return Promise.resolve(null);
      if (what === 'visible' || what === 'enabled') return Promise.resolve(true);
      if (what === 'value') return Promise.resolve(String(domState.values[key] ?? ''));
      return Promise.resolve(String(domState.texts[key] ?? ''));
    },
    act: (locator, op, val) => {
      const key = resolveReplayKey(locator);
      if (!key) return Promise.reject(new StepError('locator_not_found', `找不到元素 ${JSON.stringify(locator)}`));
      if (op === 'fill' || op === 'type') {
        domState.values[key] = String(val ?? '');
      } else if (op === 'click' && key === 'create-agent-btn') {
        const nameVal = String(domState.values['agent-name-input'] || '').trim();
        domState.texts['toast-msg'] = nameVal ? '智能体创建成功' : '请输入智能体名称';
      } else if (op === 'click' && key === 'save-config-btn') {
        const promptVal = String(domState.values['system-prompt-input'] || '').trim();
        domState.texts['toast-msg'] = promptVal ? '配置已保存' : '系统提示词不能为空';
      }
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
  const workspace = mkdtempSync(join(execTempBase, 'prog-plan-'));
  const binDir = join(workspace, '.fake-bin');
  mkdirSync(binDir, { recursive: true });
  const fakeAgentPath = join(binDir, 'agent-browser');
  writeFileSync(fakeAgentPath, buildMultiRouteFakeAgentScript(process.execPath), 'utf8');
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

  t.mock.method(PlaywrightDriver, 'create', (cfg) => Promise.resolve(createReplayDriver(cfg)));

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
  assert.equal(typeof releaseWorkerLock, 'function');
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
    const created = projects.create('EnterprisePortal3000', siteOrigin, '', 'enterprise-portal', workspace);
    projects.updateProject(created.id, { timeout_seconds: 1 }, workspace);
    return created;
  });

  t.after(async () => {
    stopped = true;
    clearInterval(poller);
    if (activeDrain) await activeDrain.catch(() => { /* ignore drain error */ });
    await new Promise((done) => {
      server.close(() => done());
      server.closeIdleConnections?.();
    });
    await paths.withWorkspace(workspace, () => teardown());
    releaseWorkerLock();
    for (const [k, v] of Object.entries(savedEnv)) setEnvValue(k, v);
    await rm(workspace, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  return { workspace, origin: siteOrigin, siteOrigin, projectId: project.id };
}

function read14ColCaseRows(workbookPath) {
  const wb = loadWorkbook(workbookPath);
  try {
    const sheet = wb.getSheet('功能测试用例');
    assert.equal(sheet.row(1).slice(0, 14).length, 14, 'must be a 14-column functional workbook');
    const out = [];
    for (let r = 2; r <= sheet.max_row; r += 1) {
      const id = String(sheet.cell(r, 1).value ?? '').trim();
      const name = String(sheet.cell(r, 2).value ?? '').trim();
      const description = String(sheet.cell(r, 4).value ?? '').trim();
      const actual = String(sheet.cell(r, 9).value ?? '').trim();
      const conclusion = String(sheet.cell(r, 10).value ?? '').trim();
      const remarks = String(sheet.cell(r, 13).value ?? '').trim();
      if (id.startsWith('FT-') && name) {
        out.push({ id, name, description, actual, conclusion, remarks });
      }
    }
    return out;
  } finally {
    wb.close();
  }
}

test('1. plan.append merges features/controls/scenarios/cases/out_of_scope/visited_routes and works via CLI dispatchPlan', async () => {
  const execTempBase = join(homedir(), '.cache', 'autoskill-test-sandboxes');
  mkdirSync(execTempBase, { recursive: true });
  const root = mkdtempSync(join(execTempBase, 'plan-append-unit-'));
  try {
    paths.withWorkspace(root, () => {
      database.init(root);
      const pid = projects.create('StudioUnit', 'https://app.test', '', 'studio-unit', root).id;

      // Calling plan.append when no plan exists yet falls back cleanly to plan.write.
      const first = taskContext.withSession('unit-sess-1', () => plan.append(pid, {
        visited_routes: ['https://app.test/list?tab=all'],
        features: [
          {
            id: 'F01',
            module: '智能体列表',
            name: '新建智能体',
            kind: 'input',
            controls: ['智能体名称', '新建按钮'],
            scenarios: [
              { id: 'F01-S1', type: '正常', name: '合法名称创建' },
              { id: 'F01-S2', type: '无效', name: '空名称拦截' },
            ],
          },
        ],
        cases: [
          {
            id: 'TC-001',
            scenario: 'F01-S1',
            covers: ['F01-S1', 'F01-S2'],
            module: '智能体列表',
            title: '新建智能体成功',
            priority: 'P0',
            preconditions: '已进入列表页',
            steps: ['1. 输入智能体名称', '2. 点击新建按钮'],
            expected: ['1. 创建成功'],
          },
        ],
        out_of_scope: [{ target: '帮助链接', reason: '静态外链' }],
      }, { strictStructure: true, root }));

      assert.equal(first.cases, 1);
      assert.deepEqual(first.visited_routes, ['/list']);

      // Append same feature F01 (new control + new boundary scenario), new feature F02, new cases, and deduplicated out_of_scope.
      const deltaFile = join(root, 'delta-config.json');
      writeFileSync(deltaFile, JSON.stringify({
        visited_routes: ['https://app.test/config?id=1', 'https://app.test/#/publish?step=2'],
        features: [
          {
            id: 'F01',
            controls: ['新建按钮', '描述输入'],
            scenarios: [
              { id: 'F01-S2', type: '无效', name: '空名称与空白字符拦截' },
              { id: 'F01-S3', type: '边界', name: '最大长度名称创建' },
            ],
          },
          {
            id: 'F02',
            module: '智能体配置',
            name: '系统提示词保存',
            kind: 'action',
            route: '/config',
            controls: ['系统提示词', '保存配置'],
            scenarios: [
              { id: 'F02-S1', type: '成功', name: '保存合法提示词' },
              { id: 'F02-S2', type: '失败', name: '空提示词拦截' },
            ],
          },
        ],
        cases: [
          {
            id: 'TC-002',
            scenario: 'F01-S3',
            title: '最大长度智能体名称创建',
            steps: ['1. 输入64字符名称并创建'],
            expected: ['1. 创建成功'],
          },
          {
            id: 'TC-003',
            scenario: 'F02-S1',
            covers: ['F02-S1', 'F02-S2'],
            title: '保存系统提示词与空值校验',
            steps: ['1. 输入提示词点击保存配置'],
            expected: ['1. 提示配置已保存'],
          },
        ],
        out_of_scope: [
          { target: '帮助链接', reason: '静态说明外链' },
          { target: '调试开关', reason: '仅开发环境可见' },
        ],
      }), 'utf8');

      const parsedArgs = cliArguments.parseCommand([
        '--session', 'unit-sess-1',
        'plan', 'append', pid,
        '--file', deltaFile,
      ]);
      assert.equal(parsedArgs.command, 'plan');
      assert.equal(parsedArgs.action, 'append');

      const cliRun = spawnSync(
        process.execPath,
        [MAIN_MJS, '--session', 'unit-sess-1', 'plan', 'append', pid, '--file', deltaFile],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            AUTOSKILL_WORKSPACE: root,
            AUTOSKILL_BRIDGE: 'off',
          },
        },
      );
      assert.equal(cliRun.status, 0, cliRun.stderr || cliRun.stdout);
      const appended = JSON.parse(cliRun.stdout);
      assert.equal(appended.cases, 3);
      assert.equal(appended.appended, true);
      assert.equal(appended.task_id, first.task_id, 'plan.append must preserve existing task_id');
      assert.deepEqual(appended.visited_routes, ['/list', '/config', '/#/publish']);

      const covJson = JSON.parse(readFileSync(join(appended.skill, 'coverage.json'), 'utf8'));
      assert.equal(covJson.features.length, 2);
      assert.deepEqual(covJson.features[0].controls, ['智能体名称', '新建按钮', '描述输入']);
      assert.deepEqual(covJson.features[0].scenarios.map((s) => s.id), ['F01-S1', 'F01-S2', 'F01-S3']);
      assert.equal(covJson.features[0].scenarios[1].name, '空名称与空白字符拦截');
      assert.deepEqual(covJson.out_of_scope, [
        { target: '帮助链接', reason: '静态说明外链' },
        { target: '调试开关', reason: '仅开发环境可见' },
      ]);

      // Verify host-operations exposes plan.append -> POST /api/plans/append.
      assert.ok(TASK_OPERATIONS.includes('plan.append'));
      const route = taskRoute('plan.append', { cases: [] }, { host_session_id: 'dsh-u1', project_id: pid }, 'req-pa-1');
      assert.equal(route.path, '/api/plans/append');
      assert.equal(route.body.project_id, pid);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('2. E2E progressive multi-page flow: page 1 plan.write + case.submit TC-001 -> jump to /config subpage prompt -> native plan.append preserves TC-001 binding & historical module cases, clears route prompt, and flips gate VERIFIED -> PENDING_VERIFY -> VERIFIED', async (t) => {
  const { workspace, origin, siteOrigin, projectId } = await setupHarness(t);

  // Pre-seed historical module cases & unrelated top-level route controls in the same multi-thousand-page project_id.
  paths.withWorkspace(workspace, () => {
    const histApi = builder.api_case('TC-HIST-API-001', '历史账单模块健康检查', 'GET', '/api/billing/health', { status: 200 });
    const histUi = builder.ui_case(
      'TC-HIST-UI-001',
      '历史订单中心列表查询',
      {
        start_url: '/orders',
        actions: [{ action: 'click', locators: [{ by: 'testid', value: 'order-query-btn' }] }],
        assertions: [{ assertion: 'visible', locators: [{ by: 'testid', value: 'order-table' }], oracle: { source: 'explicit' } }],
      },
      { module: '订单中心', risk: 'read' },
    );
    projects.saveCases(projectId, [histApi, histUi], { root: workspace });

    // Simulate controls observed on unrelated top-level menus in past iterations.
    observedTestIds.recordObservedControls(projectId, `${siteOrigin}/orders`, {
      e1: { role: 'button', name: '导出全部订单' },
      e2: { role: 'textbox', name: '订单号筛选' },
    }, { root: workspace });
    observedTestIds.recordObservedTestIds(projectId, `${siteOrigin}/billing`, ['invoice-export-btn', 'tax-rate-input'], { root: workspace });

    // Simulate an older iteration's plan under a previous task session.
    taskContext.withSession('task-historical-orders', () => {
      plan.write(projectId, {
        visited_routes: ['/orders'],
        features: [{
          id: 'F-ORD',
          module: '订单中心',
          name: '订单导出',
          kind: 'action',
          controls: ['导出全部订单', '订单号筛选'],
          scenarios: [
            { id: 'F-ORD-S1', type: '成功', name: '正常导出订单' },
            { id: 'F-ORD-S2', type: '失败', name: '空筛选提示' },
          ],
        }],
        cases: [{
          id: 'TC-ORD-001',
          scenario: 'F-ORD-S1',
          covers: ['F-ORD-S1', 'F-ORD-S2'],
          title: '历史迭代订单导出用例',
          steps: ['1. 点击导出全部订单'],
          expected: ['1. 导出成功'],
        }],
      }, { strictStructure: true, root: workspace });
    });
  });

  const hostSession = 'dsh-prog-e2e';
  const service = new HostService({ workspace, origin }, { runtimeContext: 'rt-ctx-prog' });
  const tools = Object.fromEntries(toolDefinitions(service).map((d) => [d.name, d]));
  const dshAgent = { session: { id: hostSession, surface: { nodes: [] }, eventAt: (node) => node } };
  const execCtx = () => ({ agent: dshAgent, signal: new AbortController().signal });

  // Step 1: Open target feature page 1 (/list) and snapshot.
  await tools.autoskill_browser.execute({ args: ['open', `${siteOrigin}/list`], project_id: projectId }, execCtx());
  await tools.autoskill_browser.execute({ args: ['snapshot', '-i'] }, execCtx());

  // Write initial plan for /list (TC-001). Unrelated /orders and /billing controls must NOT block this session's plan!
  const writeRes = await tools.autoskill_task.execute({
    operation: 'plan.write',
    request_id: 'req-prog-write-1',
    payload: {
      features: [
        {
          id: 'F01',
          module: '智能体列表',
          name: '新建智能体入口',
          kind: 'action',
          controls: ['智能体名称', '新建智能体'],
          scenarios: [
            { id: 'F01-S1', type: '成功', name: '输入合法智能体名称创建成功' },
            { id: 'F01-S2', type: '失败', name: '空名称创建拦截' },
          ],
        },
      ],
      cases: [
        {
          id: 'TC-001',
          scenario: 'F01-S1',
          covers: ['F01-S1', 'F01-S2'],
          module: '智能体列表',
          title: '列表页新建智能体成功',
          priority: 'P0',
          preconditions: '已进入智能体列表页',
          steps: '1. 填写智能体名称\n2. 点击新建智能体',
          expected: '提示智能体创建成功',
        },
      ],
      out_of_scope: [],
    },
  }, execCtx());
  assert.equal(writeRes.request_state, 'completed', JSON.stringify(writeRes));
  assert.equal(writeRes.data.cases, 1);
  assert.deepEqual(writeRes.data.visited_routes, ['/list']);
  const initial14ColRows = read14ColCaseRows(writeRes.data.delivery_excel);
  assert.equal(initial14ColRows.length, 1);
  assert.equal(initial14ColRows[0].conclusion, '未执行');

  // Execute and submit TC-001 on /list.
  await tools.autoskill_browser.execute({ args: ['fill', '@e1', '客服助手Alpha'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', '@e2'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['assert', 'contains', '@e8', '智能体创建成功'] }, execCtx());

  const sub1 = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 'req-prog-sub-1',
    payload: {
      title: '列表页新建智能体成功',
      plan: 'TC-001',
      no_login: true,
      wait_seconds: 15,
    },
  }, execCtx());
  assert.equal(sub1.request_state, 'completed', JSON.stringify(sub1));
  assert.equal(sub1.data.published_ids.length, 1);
  const publishedTc1Id = sub1.data.published_ids[0];
  assert.equal(sub1.data.step_status.gate, 'VERIFIED');
  assert.equal(sub1.data.step_status.executed_cases, 1);
  assert.equal(sub1.data.step_status.design_cases, 1);

  // Step 2: Browser jumps into vertical subpage /config!
  // Also verify non-DSH /api/browser/raw still returns pure { ok: true, data } without body pollution.
  const bridgeRawRes = await fetch(`${origin}/api/browser/raw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Autoskill-Bridge': '1' },
    body: JSON.stringify({ args: ['open', `${siteOrigin}/config`], session: 'raw-non-dsh-check' }),
  });
  const bridgeRawBody = await bridgeRawRes.json();
  assert.deepEqual(Object.keys(bridgeRawBody), ['ok', 'data']);

  const navArgs = { args: ['open', `${siteOrigin}/config`] };
  const navConfigVal = await tools.autoskill_browser.execute(navArgs, execCtx());
  assert.ok(Reflect.ownKeys(navConfigVal).every((k) => typeof k === 'string' && Object.prototype.propertyIsEnumerable.call(navConfigVal, k)));
  const navRendered = tools.autoskill_browser.output.render(navArgs, Object.freeze(JSON.parse(JSON.stringify(navConfigVal))))[0].text;
  assert.match(navRendered, /检测到进入新子页\(\/config\)/);
  assert.match(navRendered, /\["discover"\]/);
  assert.match(navRendered, /plan\.append/);
  assert.match(navRendered, /纵向子页/);
  assert.match(navRendered, /严禁横向漫游/);

  // Snapshot /config to collect its live controls.
  const snapArgs = { args: ['snapshot', '-i'] };
  const snapConfigVal = await tools.autoskill_browser.execute(snapArgs, execCtx());
  const snapRendered = tools.autoskill_browser.output.render(snapArgs, Object.freeze(JSON.parse(JSON.stringify(snapConfigVal))))[0].text;
  assert.match(snapRendered, /检测到进入新子页\(\/config\)/);

  // Step 3: Call native autoskill_task(operation="plan.append") to append config-page feature F02 and TC-002, TC-003!
  const appendRes = await tools.autoskill_task.execute({
    operation: 'plan.append',
    request_id: 'req-prog-append-2',
    payload: {
      features: [
        {
          id: 'F02',
          module: '智能体配置',
          name: '配置页系统提示词保存',
          kind: 'input',
          controls: ['系统提示词', '保存配置'],
          scenarios: [
            { id: 'F02-S1', type: '正常', name: '填写系统提示词并保存成功' },
            { id: 'F02-S2', type: '无效', name: '空系统提示词点击保存提示必填' },
          ],
        },
      ],
      cases: [
        {
          id: 'TC-002',
          scenario: 'F02-S1',
          module: '智能体配置',
          title: '配置页填写系统提示词保存成功',
          priority: 'P0',
          preconditions: '已进入智能体配置子页',
          steps: '1. 填写系统提示词\n2. 点击保存配置',
          expected: '提示配置已保存',
        },
        {
          id: 'TC-003',
          scenario: 'F02-S2',
          module: '智能体配置',
          title: '配置页空系统提示词保存拦截',
          priority: 'P1',
          preconditions: '已进入智能体配置子页',
          steps: '1. 清空系统提示词\n2. 点击保存配置',
          expected: '提示系统提示词不能为空',
        },
      ],
      out_of_scope: [],
    },
  }, execCtx());

  assert.equal(appendRes.request_state, 'completed', JSON.stringify(appendRes));
  assert.equal(appendRes.data.cases, 3);
  assert.equal(appendRes.data.task_id, writeRes.data.task_id, 'task_id must stay identical across progressive appends');
  assert.deepEqual(appendRes.data.visited_routes, ['/list', '/config']);

  // Verify unplanned_route prompt is automatically cleared and gate flipped back from VERIFIED to PENDING_VERIFY!
  assert.equal(appendRes.data.step_status.unplanned_route, undefined);
  assert.equal(appendRes.data.step_status.design_cases, 3);
  assert.equal(appendRes.data.step_status.executed_cases, 1);
  assert.equal(appendRes.data.step_status.gate, 'PENDING_VERIFY');

  const midHostCtx = await hostContext.read('dsh', hostSession, { root: workspace });
  assert.equal(midHostCtx.summary.gate, 'PENDING_VERIFY');
  assert.equal(midHostCtx.summary.can_stop, false);
  assert.equal(midHostCtx.summary.design_cases, 3);
  assert.equal(midHostCtx.summary.executed_cases, 1);
  // 2 historical cases + 1 published TC-001 = 3 published cases in project library, yet status bar still drives remaining 2 cases!
  assert.equal(midHostCtx.summary.published_cases, 3);
  const appendRendered = tools.autoskill_task.output.render({ operation: 'plan.append' }, appendRes)[0].text;
  assert.equal(appendRendered.includes('检测到进入新子页'), false);
  assert.match(appendRendered, /继续执行未测计划用例并逐条 case\.submit 入库/);

  // Verify 14-column Excel increased to 3 rows AND TC-001's executed Pass status + binding are 100% preserved!
  const appended14ColRows = read14ColCaseRows(appendRes.data.delivery_excel);
  assert.equal(appended14ColRows.length, 3);
  const rowTc1 = appended14ColRows.find((r) => r.remarks.includes('原始标识：TC-001'));
  const rowTc2 = appended14ColRows.find((r) => r.remarks.includes('原始标识：TC-002'));
  const rowTc3 = appended14ColRows.find((r) => r.remarks.includes('原始标识：TC-003'));
  assert.equal(rowTc1?.conclusion, '通过', 'TC-001 executed Pass status in 14-column Excel must be preserved after plan.append');
  assert.ok(rowTc1?.actual.includes('通过'), 'TC-001 actual execution evidence must be preserved in 14-column Excel');
  assert.equal(rowTc2?.conclusion, '未执行');
  assert.equal(rowTc3?.conclusion, '未执行');

  const bindingsAfterAppend = JSON.parse(readFileSync(join(appendRes.data.skill, 'execution-bindings.json'), 'utf8'));
  const verifiedBindings = bindingsAfterAppend.bindings.filter((b) => b.run_id);
  assert.equal(verifiedBindings.length, 1);
  assert.equal(verifiedBindings[0].plan_case, 'TC-001');
  assert.equal(verifiedBindings[0].case_id, publishedTc1Id);

  // Step 4: Execute and submit TC-002 and TC-003 on /config to complete the closed loop!
  await tools.autoskill_browser.execute({ args: ['fill', '@e1', '你是专业售后智能客服'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', '@e2'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['assert', 'contains', '@e8', '配置已保存'] }, execCtx());
  const sub2 = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 'req-prog-sub-2',
    payload: {
      title: '配置页填写系统提示词保存成功',
      plan: 'TC-002',
      no_login: true,
      wait_seconds: 15,
    },
  }, execCtx());
  assert.equal(sub2.request_state, 'completed');
  assert.equal(sub2.data.step_status.gate, 'PENDING_VERIFY');
  assert.equal(sub2.data.step_status.executed_cases, 2);

  await tools.autoskill_browser.execute({ args: ['fill', '@e1', ''] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', '@e2'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['assert', 'contains', '@e8', '系统提示词不能为空'] }, execCtx());
  const sub3 = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 'req-prog-sub-3',
    payload: {
      title: '配置页空系统提示词保存拦截',
      plan: 'TC-003',
      no_login: true,
      wait_seconds: 15,
    },
  }, execCtx());
  assert.equal(sub3.request_state, 'completed');
  assert.equal(sub3.data.step_status.gate, 'VERIFIED');
  assert.equal(sub3.data.step_status.executed_cases, 3);
  assert.equal(sub3.data.step_status.design_cases, 3);
  assert.equal(sub3.data.step_status.browser_auto_closed, true);

  // Verify final 14-column Excel has all 3 cases Passing, and historical module cases in library remain 100% untouched!
  const final14ColRows = read14ColCaseRows(appendRes.data.delivery_excel);
  assert.equal(final14ColRows.length, 3);
  assert.deepEqual(final14ColRows.map((r) => r.conclusion), ['通过', '通过', '通过']);

  const allLibraryCases = paths.withWorkspace(workspace, () => projects.cases(projectId, { root: workspace }));
  const allLibraryIds = allLibraryCases.map((c) => c.id);
  assert.ok(allLibraryIds.includes('TC-HIST-API-001'), 'historical API case must remain intact');
  assert.ok(allLibraryIds.includes('TC-HIST-UI-001'), 'historical UI case must remain intact');
  assert.equal(allLibraryCases.length, 5);
});
