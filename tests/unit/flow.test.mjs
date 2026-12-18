import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { startTestServer, withTempWorkspace } from '../support/tear-runner.mjs';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mjs';
import * as db from '../../skills/autoskill/app/autoskill/database.mjs';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mjs';
import * as runner from '../../skills/autoskill/app/autoskill/runner.mjs';
import { upsertAccount } from '../../skills/autoskill/app/autoskill/platform-accounts.mjs';
import { planFlow, queueFlow } from '../../skills/autoskill/app/autoskill/flow.mjs';
import { fromBrowserLoopbackUrl, QUIET_CHROME_ARGS, toBrowserLoopbackUrl } from '../../skills/autoskill/app/autoskill/browser-config.mjs';
import { PlaywrightDriver } from '../../skills/autoskill/app/autoskill/replay/playwright-driver.mjs';
import { waitForReply, testReply } from '../../skills/autoskill/app/autoskill/replay/ai-turn.mjs';
import * as ui from '../../skills/autoskill/app/autoskill/replay/ui.mjs';
import { navigationCommands } from '../../skills/autoskill/app/autoskill/recorder/navigation.mjs';
import { AttachedPage } from '../../skills/autoskill/app/autoskill/recorder/context.mjs';
import { recordTurn } from '../../skills/autoskill/app/autoskill/recorder/turn.mjs';
import { perform } from '../../skills/autoskill/app/autoskill/recorder/page-actions.mjs';
import { explore } from '../../skills/autoskill/app/autoskill/jev-explore.mjs';
import * as scope from '../../skills/autoskill/app/autoskill/test-scope.mjs';
import { validate } from '../../skills/autoskill/app/autoskill/replay/ir.mjs';
import * as browserDraft from '../../skills/autoskill/app/autoskill/browser-draft.mjs';

const executablePath = process.env.AUTOSKILL_CHROMIUM || '/usr/bin/chromium';
const browserTest = { skip: !existsSync(executablePath) && '需安装 Chromium' };

let sharedBrowser = null;
let sharedRawServer = null;
let sharedRawRoot = null;
const SHARED_RAW_SESSION = 'flow-raw-shared';

function closeHttpServer(server) {
  server.closeAllConnections?.();
  return new Promise(resolve => server.close(() => resolve()));
}

async function getSharedRawServer() {
  if (!sharedRawServer) {
    sharedRawRoot = mkdtempSync(join(tmpdir(), 'autoskill-flow-raw-'));
    mkdirSync(join(sharedRawRoot, 'case-sheet'), { recursive: true });
    sharedRawServer = await startTestServer(sharedRawRoot);
  }
  return sharedRawServer;
}

before(async () => {
  if (existsSync(executablePath)) {
    sharedBrowser = await chromium.launch({ executablePath, headless: true, args: [...QUIET_CHROME_ARGS] });
  }
});

after(async () => {
  if (sharedRawServer) {
    await sharedRawServer.request('/api/browser/raw', {
      method: 'POST',
      headers: { 'x-autoskill-bridge': '1' },
      body: { args: ['close'], session: SHARED_RAW_SESSION, headed: false },
    }).catch(() => undefined);
    await sharedRawServer.close();
    sharedRawServer = null;
  }
  if (sharedRawRoot) {
    rmSync(sharedRawRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    sharedRawRoot = null;
  }
  if (sharedBrowser) {
    await sharedBrowser.close();
    sharedBrowser = null;
  }
  if (process.platform !== 'win32') return;
  // Check for leaked browser and server handles before the Windows test runner exits.
  const pending = () => process.getActiveResourcesInfo().filter(name =>
    ['ProcessWrap', 'TCPServerWrap', 'TCPSocketWrap', 'PipeWrap'].includes(name));
  const deadline = Date.now() + 5000;
  while (pending().length && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.deepEqual(pending(), []);
});

const project = 'shop-orders';
const api = (id, path, options) => builder.api_case(id, '读取订单状态', 'GET', path,
  { status: 200, body_contains: ['ok'] }, options);
function seed(root, url, cases) {
  projects.createProject('商城订单服务', url, '电商', project, root);
  projects.saveCases(project, cases, {
    requirementRecords: [{ id: 'REQ-RECORDED', module: '订单', title: '订单状态', source: 'spec' }], root,
  });
}
test('明确选择路径，拒绝跨类型依赖、断链和循环', () => {
  const a = api('a', '/a');
  const b = builder.ui_case('b', '确认订单', { start_url: '/b', actions: [], assertions: [] });
  const c = api('c', '/c', { depends_on: ['b'] });
  b.extensions.flow = { api: ['a'], mixed: ['a', 'b', 'c'] };
  const plan = mode => planFlow([a,b,c], ['b'], mode, 2);
  assert.deepEqual(plan('api'), [['a']]);
  assert.deepEqual(plan('ui'), [['b']]);
  assert.throws(() => plan('mixed'), /depends_on/);
  b.extensions.depends_on = ['a'];
  assert.deepEqual(plan('mixed'), [['a','b','c']]);
  assert.throws(() => plan('ui'), /纯 UI/);
  a.extensions.depends_on = ['c'];
  assert.throws(() => plan('api'), /循环/);
});

test('长任务等到本轮结束，旧回复不通过，取消立即终止', async () => {
  let t = 0;
  const baseline = { count: 1, id: 'old' };
  const options = { baseline, now: () => t, sleep: ms => { t += ms; }, timeoutSeconds: 3600, requireDone: true };
  const result = await waitForReply(() => ({ count: 2, id: 'new', busy: t < 1800000, done: t >= 1800000, text: '完成' }), options);
  assert.equal(result.timedOut, false);
  assert.ok(result.elapsedMs >= 1802000);
  assert.ok((await waitForReply(() => ({ ...baseline, text: '完成', done: true }), { ...options, timeoutSeconds: 1 })).timedOut);
  await assert.rejects(waitForReply(() => ({}), { ...options, check() { throw Error('取消'); } }), /取消/);
  assert.ok(testReply('reply_json', '{"ok":true,"n":1}', '{"ok":true}'));
  assert.ok(!testReply('reply_json', '{"ok":false}', '{"ok":true}'));
  assert.throws(() => validate({ start_url: '/', assertions: [{ assertion: 'reply_contains', expected: 'ok' }] }), /起点/);
});

test('Chromium 中每轮只断言最新回复，仪表盘可配置混合回放和账号池', browserTest, () => withTempWorkspace(async root => {
  const server = await startTestServer(root);
  const context = await sharedBrowser.newContext();
  try {
    const page = await context.newPage();
    const driver = await PlaywrightDriver.attached(page, { timeout_seconds: 4 });
    await page.setContent('<div class="reply done">旧答案</div>');
    for (const text of ['第一轮', '第二轮']) {
      await ui.perform(driver, { action: 'ai_begin', reply_selector: '.reply', done_selector: '.done' }, '', [], 1);
      await page.evaluate(value => {
        const reply = document.createElement('div');
        reply.className = 'reply done';
        reply.textContent = value;
        document.body.append(reply);
      }, text);
      await ui.perform(driver, { action: 'wait_ai_idle', quiet_ms: 50, timeout_seconds: 3 }, '', [], 1);
      assert.deepEqual(await ui.evaluate(driver, { assertion: 'reply_equals', expected: text }), [true, text]);
      assert.equal((await ui.evaluate(driver, { assertion: 'reply_contains', expected: '旧答案' }))[0], false);
    }
    await page.goto(toBrowserLoopbackUrl(server.baseUrl));
    await page.getByTitle('回放设置', { exact: true }).click();
    await page.getByLabel('回放方式').selectOption('mixed');
    await page.getByRole('switch', { name: '自动分配账号' }).click();
    assert.equal(await page.getByLabel('回放方式').inputValue(), 'mixed');
    assert.equal(await page.locator('.flow-settings select').last().inputValue(), '2');
  } finally {
    await context.close();
    await server.close();
  }
}));

test('同一批次的独立账号可同时领取，环境与账号变量分别冻结', () => withTempWorkspace(async root => {
  const cases = [api('TC-API-001','/a/{{buyer}}'),api('TC-API-002','/b/{{buyer}}')];
  seed(root, 'http://127.0.0.1:8792', cases);
  const ids = ['alice', 'bob'];
  for (const id of ids) upsertAccount(id, { username: id, variables: { buyer: id } }, root);
  const cfg = projects.config(project);
  cfg.environments = [{ id: 'qa', name: '测试', base_url: cfg.base_url, account_ids: ids, variables: { zone: 'west' } }];
  projects.setConfig(project, cfg, root);
  const runs = await queueFlow(project, null, 'playwright', { pool: true, mode: 'api', environmentId: 'qa', parallel: 2 });
  assert.deepEqual(runs.map(r => r.account_id), ids);
  assert.equal(runs[0].batch_id, runs[1].batch_id);
  for (const run of runs) assert.ok(db.claimRun(run.id, process.pid, 2, run.id));
  const [third] = await queueFlow(project, [cases[0].id], 'playwright', { environmentId: 'qa', accountId: ids[0] });
  assert.ok(!db.claimRun(third.id, process.pid, 3, third.id));
}));

test('真实 API → UI → API 传递变量和双向 Cookie，失败时不走后续页面', browserTest, () => withTempWorkspace(async root => {
  const seen = [];
  let fail = false;
  const server = createServer((req, res) => {
    if (req.url === '/favicon.ico') return res.end();
    seen.push(req.url);
    if (req.url === '/start') {
      res.writeHead(fail ? 400 : 200, { 'set-cookie': 'ticket=ok; Path=/', 'content-type': 'application/json' });
      return res.end('{"id":"A5","message":"ok"}');
    }
    if (req.url === '/confirm/A5' && req.headers.cookie?.includes('ticket=ok')) {
      res.writeHead(200, { 'set-cookie': 'receipt=ok; Path=/', 'content-type': 'text/html' });
      return res.end('<title>Receipt</title><span id="code">B7</span>');
    }
    if (req.url === '/verify/B7' && req.headers.cookie?.includes('receipt=ok')) return res.end('ok');
    res.writeHead(403);
    res.end('unexpected');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const a = api('TC-API-001', '/start', { extract: { order: '/id' } });
    const b = builder.ui_case('TC-UI-001', '查看确认结果', { start_url: '/confirm/{{order}}', actions: [],
      assertions: [{ assertion: 'title', expected: 'Receipt', oracle: { source: 'explicit' } }] }, { depends_on: [a.id] });
    b.extensions.extract = { code: '#code' };
    const c = api('TC-API-002', '/verify/{{code}}', { depends_on: [b.id] });
    seed(root, 'http://127.0.0.1:' + server.address().port, [a,b,c]);
    const execute = async () => {
      const [run] = await queueFlow(project, [c.id], 'playwright', { mode: 'mixed', headed: false });
      await runner.execute(run.id);
      return db.rows('SELECT case_id,status,reason FROM results WHERE run_id=?', [run.id]);
    };
    const results = await execute();
    assert.equal(results.length, 3);
    assert.ok(results.every(r => r.status === 'Pass'), JSON.stringify({ results, seen }));
    assert.deepEqual(seen, ['/start', '/confirm/A5', '/verify/B7']);
    fail = true;
    seen.length = 0;
    const failed = await execute();
    assert.deepEqual(seen, ['/start']);
    assert.equal(failed.find(r => r.case_id === c.id).status, 'Blocked');
  } finally { await closeHttpServer(server); }
}));

test('同项目不同任务隔离，相同清单保留进度，同名不同预期不自动关联', () => withTempWorkspace(() => {
  const key = scope.taskKey(project, 'host', 'first');
  const items = ['通过','不通过'].map(expected => ({ title: '校验订单', expected }));
  scope.setScope(key, items);
  assert.equal(scope.tickScope(key, { title: '校验订单', caseId: 'a' }), null);
  scope.tickScope(key, { item: 1, caseId: 'a', runIds: ['r'] });
  assert.deepEqual(scope.setScope(key, items).items[0].run_ids, ['r']);
  assert.equal(scope.readScope(scope.taskKey(project, 'host', 'second')), null);
  assert.ok(!scope.setScope(key, [{ title: '校验订单', expected: '新预期' }]).items[0].done);
}));

test('私有 Jev 测试服务只选可用站内入口，录制步骤能在无模型时执行', browserTest, async () => {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/decide') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      const criteria = request.questions.next.criteria;
      requests.push(criteria);
      const choice = requests.length === 1 ? 'a0' : 'DONE';
      const probabilities = Object.fromEntries(Object.keys(criteria).map(id => [id, Number(id === choice)]));
      return res.end(JSON.stringify({ model: request.model, answers: { next: { type: 'choice', choice, confidence: 1, probabilities } } }));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' });
    res.end(req.url === '/orders' ? '<h1>订单列表</h1>' :
      '<a href="/orders">我的订单</a><button>清空</button><a href="http://127.0.0.1:1">外部</a>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const context = await sharedBrowser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(toBrowserLoopbackUrl(base));
    const steps = [];
    const nav = navigationCommands(page, step => steps.push(step));
    const result = await explore({ goal: '打开订单', exec: nav.exec,
      cfg: { auto: true, key: 'local-only-key', model: 'test', url: base + '/decide' } });
    await nav.release();
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(Object.keys(requests[0]).filter(key => /^a/.test(key)), ['a0']);
    assert.equal(steps.length, 1);
    await page.goto(toBrowserLoopbackUrl(base));
    const driver = await PlaywrightDriver.attached(page, { timeout_seconds: 3 });
    await ui.perform(driver, steps[0], base, [base], 3);
    assert.equal(fromBrowserLoopbackUrl(page.url()), base + '/orders');
    assert.equal(requests.length, 2);

    const attachment = new AttachedPage('local', {});
    attachment.page = page;
    const rec = {};
    const recorded = [];
    const call = async (...args) => {
      const { step, turn } = await recordTurn(args, rec, fn => fn(attachment));
      recorded.push(step);
      rec.turn = turn;
    };
    await call('wait','ai','arm','.message','.ready');
    await page.setContent('<div class="message ready">订单已完成</div>');
    await call('wait','ai','5');
    await call('assert','reply_contains','已完成');
    validate({ start_url: '/', actions: recorded });
    assert.equal(recorded.at(-1).recording_result.passed, true);
  } finally {
    await context.close();
    await closeHttpServer(server);
  }
});

test('两个账号的接口请求真实重叠且使用各自输入', () => withTempWorkspace(async root => {
  const seen = [];
  let active = 0;
  let peak = 0;
  let releaseBarrier;
  let barrierTimer;
  const bothArrived = new Promise(resolve => {
    releaseBarrier = () => {
      clearTimeout(barrierTimer);
      resolve();
    };
    barrierTimer = setTimeout(resolve, 2000);
    barrierTimer.unref?.();
  });
  const server = createServer((req, res) => {
    seen.push(req.url);
    peak = Math.max(peak, ++active);
    if (active >= 2) releaseBarrier();
    bothArrived.then(() => {
      active--;
      res.end('ok');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + server.address().port;
    seed(root, base, ['001','002'].map(id => api('TC-API-' + id, '/{{zone}}/{{buyer}}')));
    const ids = ['alice','bob'];
    for (const id of ids) upsertAccount(id, { username: id, variables: { buyer: id } }, root);
    const cfg = projects.config(project);
    cfg.environments = [{ id: 'qa', name: '测试', base_url: base, account_ids: ids, variables: { zone: 'west' } }];
    projects.setConfig(project, cfg);
    const runs = await queueFlow(project, null, 'playwright', { mode: 'api', pool: true, parallel: 2, environmentId: 'qa' });
    await Promise.all(runs.map(run => runner.execute(run.id)));
    assert.deepEqual(seen.sort(), ['/west/alice', '/west/bob']);
    assert.equal(peak, 2);
  } finally {
    clearTimeout(barrierTimer);
    await closeHttpServer(server);
  }
}));

test('仪表盘提交 API 路径，项目报告保留此次执行结果', () => withTempWorkspace(async root => {
  const dashboard = await startTestServer(root);
  try {
    const c = api('TC-API-001', '/api/settings');
    c.assertions.body_contains = ['browser'];
    seed(root, dashboard.baseUrl, [c]);
    const response = await dashboard.request('/api/runs', {
      method: 'POST', body: { items: [{ project_id: project, case_ids: [c.id] }], mode: 'api', parallel: 1, pool: false },
    });
    assert.equal(response.json?.runs?.length, 1, response.text);
    const result = await runner.execute(response.json.runs[0].id);
    assert.equal(result.passed, 1);
    const report = await dashboard.request('/api/projects/' + project + '/report', {
      method: 'POST', body: { delivery_dir: root + '/delivery' },
    });
    assert.equal(report.json?.report?.status, 'ready', report.text);
    assert.ok(report.json.report.excel);
  } finally { await dashboard.close(); }
}));

test('完整 UI 用例回放两次发送、两次本轮断言，无起点的旧等待不再放行', browserTest, () => withTempWorkspace(async root => {
  assert.throws(() => validate({ start_url: '/', actions: [{ action: 'wait_ai_idle' }] }), /起点/);
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' });
    res.end(`<button id="send">发送</button><script>
      let n = 0;
      document.querySelector('#send').onclick = () => {
        const m = document.createElement('article');
        document.body.append(m);
        m.textContent = '生成中';
        setTimeout(() => { m.className = 'complete'; m.textContent = '回答' + (++n); }, 20);
      };
    </script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const actions = [1, 2].flatMap(n => [
      { action: 'ai_begin', reply_selector: 'article', done_selector: '.complete' },
      { action: 'click', locators: [{ by: 'css', value: '#send' }] },
      { action: 'wait_ai_idle', quiet_ms: 200, timeout_seconds: 4 },
      { assertion: 'reply_equals', expected: '回答' + n, timeout_seconds: 0, oracle: { source: 'explicit' } },
    ]);
    const c = builder.ui_case('TC-UI-001', '多轮对话保留上下文', { start_url: '/', actions, assertions: [] });
    seed(root, 'http://127.0.0.1:' + server.address().port, [c]);
    const [run] = await queueFlow(project, [c.id], 'playwright', { mode: 'ui', headed: false });
    await runner.execute(run.id);
    const row = db.one('SELECT status, reason, detail FROM results WHERE run_id=?', [run.id]);
    assert.equal(row.status, 'Pass', row.reason);
    const waits = JSON.parse(row.detail).steps.filter(s => s.wait);
    assert.equal(waits.length, 2);
    assert.ok(waits.every(s => s.wait.first_ms < s.wait.elapsed_ms));
  } finally { await closeHttpServer(server); }
}));

test('导航已提交但正文尚未到达时快照等待首个主体', browserTest, async () => {
  const site = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.write('<!doctype html><html><head><title>Opening</title>');
    setTimeout(() => res.end('</head><body><button>Late button</button></body></html>'), 120);
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const context = await sharedBrowser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(toBrowserLoopbackUrl(`http://127.0.0.1:${site.address().port}/`), { waitUntil: 'commit' });
    const result = await perform({ page }, { args: ['snapshot'] });
    assert.match(result.snapshot, /Late button/);
  } finally {
    await context.close();
    await closeHttpServer(site);
  }
});

test('默认快照可读取 frameset，指定选择器仍限定在原区域', browserTest, async () => {
  const context = await sharedBrowser.newContext();
  try {
    const page = await context.newPage();
    await page.setContent('<frameset><frame name="child"></frameset>');
    await page.frame({ name: 'child' }).setContent('<button>Inside frame</button>');
    const result = await perform({ page }, { args: ['snapshot'] });
    assert.match(result.snapshot, /Inside frame/);
    await page.setContent('<main><button>Keep</button></main><button>Outside</button>');
    const scoped = await perform({ page }, { args: ['snapshot', '-s', 'main'] });
    assert.match(scoped.snapshot, /Keep/);
    assert.doesNotMatch(scoped.snapshot, /Outside/);
  } finally {
    await context.close();
  }
});

test('快照处理加载提示并保留原文，不替用户选择确认框', browserTest, async () => {
  const srv = await getSharedRawServer();
  const site = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<body>Ready<script>${req.url === '/alert' ? 'alert' : 'confirm'}('Notice')</script></body>`);
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const url = toBrowserLoopbackUrl(`http://127.0.0.1:${site.address().port}`);
  const raw = (...args) => srv.request('/api/browser/raw', {
    method: 'POST', headers: { 'x-autoskill-bridge': '1' }, body: { args, session: SHARED_RAW_SESSION, headed: false },
  });
  try {
    const opened = await raw('open', url + '/alert');
    assert.equal(opened.status, 200, opened.text);
    const view = await raw('snapshot');
    assert.equal(view.status, 200, view.text);
    assert.match(view.text, /Ready/);
    assert.match(opened.text + view.text, /Notice/);
    await raw('open', url + '/confirm');
    const pending = await raw('snapshot');
    assert.match(pending.text, /Notice/);
    assert.match((await raw('dialog', 'status')).text, /"hasDialog":true/);
  } finally {
    await raw('dialog', 'dismiss').catch(() => undefined);
    browserDraft.clearDraft(SHARED_RAW_SESSION, { root: sharedRawRoot });
    await closeHttpServer(site);
  }
});

test('已持久化的大型设计可完整投影，外部清单仍需按批次提交', () => withTempWorkspace(root => {
  const cases = Array.from({ length: 2023 }, (_, i) => ({ title: '操作 ' + i, case_id: 'TC-' + i }));
  assert.throws(() => scope.setScope('external-list', cases, { root }), /清单最多/);
  const options = { source: 'design', append: true, syncLifecycle: false, root };
  const key = scope.taskKey('work', 'host', 'task');
  scope.setScope(key, cases.slice(0, 1907), options);
  const result = scope.setScope(key, cases, options);
  assert.equal(result.items.length, 2023);
  assert.equal(result.items.at(-1).case_id, 'TC-2022');
}));

test('generic 同名提示按快照引用定位到指定元素，不误读相邻提示', browserTest, async () => {
  const srv = await getSharedRawServer();
  const site = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<main><div>First notice</div><div>Second notice</div></main>');
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const url = toBrowserLoopbackUrl(`http://127.0.0.1:${site.address().port}`);
  const raw = (...args) => srv.request('/api/browser/raw', {
    method: 'POST', headers: { 'x-autoskill-bridge': '1' }, body: { args, session: SHARED_RAW_SESSION, headed: false },
  });
  try {
    const opened = await raw('open', url);
    assert.equal(opened.status, 200, opened.text);
    const view = await raw('snapshot', '--full');
    const ref = /generic \[ref=((?:f\d+)?e\d+)\]: Second notice/.exec(view.json?.data?.snapshot)?.[1];
    assert.ok(ref, view.text);
    const result = await raw('assert', 'contains', '@' + ref, 'Second notice');
    assert.equal(result.status, 200, result.text);
    assert.equal(result.json.data.actual, 'Second notice');
  } finally {
    browserDraft.clearDraft(SHARED_RAW_SESSION, { root: sharedRawRoot });
    await closeHttpServer(site);
  }
});

test('拖拽保留两端定位，冷启后校验落点，重复目标拒绝拖动', browserTest, () => withTempWorkspace(async root => {
  const draft = await import('../../skills/autoskill/app/autoskill/browser-draft.mjs');
  const context = await sharedBrowser.newContext();
  const html = '<div id="from" draggable="true" ondragstart="event.dataTransfer.setData(\'text/plain\',\'A\')">A</div>'
    + '<div class="to" ondragover="event.preventDefault()" ondrop="event.preventDefault(); this.textContent=event.dataTransfer.getData(\'text/plain\')">empty</div>';
  try {
    const page = await context.newPage();
    await page.setContent(html);
    const args = ['drag', 'css=#from', 'css=.to'];
    await perform({ page }, { args });
    assert.equal(await page.locator('.to').textContent(), 'A');
    draft.recordRawStep('drag-test', args, { root });
    const recorded = draft.readDraft('drag-test', { root });
    assert.equal(recorded.write_ops, 1);
    const [step] = recorded.steps;
    assert.equal(step.action, 'drag');
    validate({ start_url: '/', actions: [step] });
    assert.throws(() => validate({ start_url: '/', actions: [{ ...step, destination: [] }] }), /终点/);
    await page.close();
    const fresh = await context.newPage();
    await fresh.setContent(html);
    const driver = await PlaywrightDriver.attached(fresh, { timeout_seconds: 3 });
    await ui.perform(driver, step, '', [], 3);
    assert.equal(await fresh.locator('.to').textContent(), 'A');
    await fresh.setContent(html + '<div class="to">other</div>');
    await assert.rejects(ui.perform(driver, step, '', [], 0.5), /target_ambiguous|不唯一/);
    assert.equal(await fresh.locator('.to').first().textContent(), 'empty');
  } finally {
    await context.close();
  }
}));

test('异步目录先出现空容器时等待显式链接，不能重复点击', browserTest, async () => {
  const srv = await getSharedRawServer();
  const site = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<ul></ul><script>
      window.count = 0;
      setTimeout(() => {
        const link = document.createElement('a');
        link.href = '#result';
        link.textContent = 'Go';
        link.onclick = () => document.title = String(++window.count);
        document.querySelector('ul').append(link);
      }, 150);
    </script>`);
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const raw = (...args) => srv.request('/api/browser/raw', {
    method: 'POST', headers: { 'x-autoskill-bridge': '1' }, body: { args, session: SHARED_RAW_SESSION, headed: false },
  });
  try {
    const opened = await raw('open', toBrowserLoopbackUrl(`http://127.0.0.1:${site.address().port}`));
    assert.equal(opened.status, 200, opened.text);
    const click = await raw('click', 'css=ul > a');
    assert.equal(click.status, 200, click.text);
    const title = await raw('get', 'title');
    assert.equal(title.json.data.title, '1', title.text);
  } finally {
    await closeHttpServer(site);
  }
});

test('显式 CSS 混入 Playwright nth 时在操作前返回定位建议', async () => {
  const { resolveTarget } = await import('../../skills/autoskill/app/autoskill/recorder/session.mjs');
  await assert.rejects(resolveTarget({}, 'css=input[type=checkbox] >> nth=0', true, { browserSession: 'no-page' }),
    { code: 'validation_error', message: /nth.*snapshot/ });
});
