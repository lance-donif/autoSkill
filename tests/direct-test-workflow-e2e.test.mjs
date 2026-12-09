// End-to-end verification for the planless DSH workflow:
// 1) No plan.write required (>4 writes unblocked by plan_required)
// 2) Login uniqueness (multiple as_login submits stay at 1 login case; listUnpublished suppresses superseded logins)
// 3) Deferred staging on case.submit + single batch cold verification (trigger='candidate') on report.build
// 4) Passed cases enter formal #/cases; failed Bug stays as candidate
// 5) #/runs stays completely empty; 14-col Excel + Markdown report + Bug list delivered to autoSkill交付/
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { HostService } from '../plugin/host-service.mjs';
import { toolDefinitions } from '../plugin/host-tools.mjs';
import * as browserDraft from '../skills/autoskill/app/autoskill/browser-draft.mjs';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as candidatePublication from '../skills/autoskill/app/autoskill/candidate-publication.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import { tryLock } from '../skills/autoskill/app/autoskill/native-locks.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import { PlaywrightDriver } from '../skills/autoskill/app/autoskill/replay/playwright-driver.mjs';
import * as runner from '../skills/autoskill/app/autoskill/runner.mjs';
import { createApp } from '../skills/autoskill/app/autoskill/server/app.mjs';
import { loadWorkbook } from '../skills/autoskill/app/autoskill/xlsx.mjs';

const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lmN0AAAAASUVORK5CYII=',
  'base64',
);

function resolveReplayKey(loc) {
  if (!loc) return null;
  if (loc.by === 'testid') return loc.value;
  if (loc.by === 'label' && loc.value === '密码') return 'password-input';
  if (loc.by === 'css' && loc.value === '#toast-msg') return 'toast-msg';
  const map = { 账号: 'username-input', 密码: 'password-input', 登录: 'login-btn', 名称: 'item-input', 保存: 'save-btn', 触发Bug: 'bug-btn' };
  return loc.by === 'role' ? (map[loc.name] ?? null) : null;
}

function createReplayDriver(config) {
  let currentUrl = config.base_url || 'http://127.0.0.1:8790/';
  const dom = { values: {}, texts: { 'toast-msg': '表单就绪' } };
  return {
    name: 'playwright',
    cancel_requested: () => false,
    reset: (_s, { targetUrl } = {}) => { currentUrl = targetUrl || config.base_url || currentUrl; dom.texts['toast-msg'] = '表单就绪'; return Promise.resolve(); },
    goto: (url) => { currentUrl = url; return Promise.resolve(); },
    reload: () => Promise.resolve(),
    url: () => Promise.resolve(currentUrl),
    title: () => Promise.resolve('Mock App'),
    focusHint: () => Promise.resolve(['testid', 'username-input']),
    count: (loc) => Promise.resolve(resolveReplayKey(loc) ? 1 : 0),
    read: (loc, what) => {
      const key = resolveReplayKey(loc);
      if (!key) return Promise.resolve(null);
      if (what === 'visible' || what === 'enabled') return Promise.resolve(true);
      if (what === 'value') return Promise.resolve(String(dom.values[key] ?? ''));
      return Promise.resolve(String(dom.texts[key] ?? ''));
    },
    act: (loc, op, val) => {
      const key = resolveReplayKey(loc);
      if (!key) return Promise.reject(Object.assign(new Error(`找不到元素 ${JSON.stringify(loc)}`), { code: 'locator_not_found' }));
      if (op === 'fill' || op === 'type') dom.values[key] = String(val ?? '');
      if (op === 'click' && key === 'login-btn') dom.texts['toast-msg'] = '登录成功，欢迎 mock_user';
      if (op === 'click' && key === 'save-btn') dom.texts['toast-msg'] = '保存成功';
      if (op === 'click' && key === 'bug-btn') dom.texts['toast-msg'] = '错误：库存扣减异常';
      return Promise.resolve();
    },
    press: () => Promise.resolve(),
    handleDialog: () => Promise.resolve(),
    storageState: () => Promise.resolve({ cookies: [], origins: [] }),
    actionScope: () => null,
    syncTabs: () => Promise.resolve(),
    tabAction: () => Promise.resolve(),
    image: () => Promise.resolve(VALID_PNG),
    screenshot: (filePath) => { mkdirSync(dirname(String(filePath)), { recursive: true }); writeFileSync(filePath, VALID_PNG); return Promise.resolve(); },
    close: () => Promise.resolve(),
  };
}

function setEnv(k, v) {
  if (v === undefined) Reflect.deleteProperty(process.env, k);
  else process.env[k] = v;
}

const REFS = {
  e1: { role: 'textbox', name: '账号', locators: [{ by: 'testid', value: 'username-input' }] },
  e2: { role: 'textbox', name: '密码', locators: [{ by: 'testid', value: 'password-input' }] },
  e3: { role: 'button', name: '登录', locators: [{ by: 'testid', value: 'login-btn' }] },
  e4: { role: 'textbox', name: '名称', locators: [{ by: 'testid', value: 'item-input' }] },
  e5: { role: 'button', name: '保存', locators: [{ by: 'testid', value: 'save-btn' }] },
  e6: { role: 'button', name: '触发Bug', locators: [{ by: 'testid', value: 'bug-btn' }] },
  e8: { role: 'status', name: '状态提示', locators: [{ by: 'css', value: '#toast-msg' }] },
};

test('Planless DSH workflow: unique login, no plan_required gate, single batch verify on report.build, empty #/runs, and 3-piece delivery', async (t) => {
  const baseTemp = join(homedir(), '.cache', 'autoskill-test-sandboxes');
  mkdirSync(baseTemp, { recursive: true });
  const workspace = mkdtempSync(join(baseTemp, 'direct-flow-'));

  const savedEnv = {
    AUTOSKILL_WORKSPACE: process.env.AUTOSKILL_WORKSPACE,
    AUTOSKILL_CASE_SKILL: process.env.AUTOSKILL_CASE_SKILL,
    AUTOSKILL_HEADED: process.env.AUTOSKILL_HEADED,
  };
  process.env.AUTOSKILL_WORKSPACE = workspace;
  Reflect.deleteProperty(process.env, 'AUTOSKILL_CASE_SKILL');
  process.env.AUTOSKILL_HEADED = '0';

  t.mock.method(PlaywrightDriver, 'create', (cfg) => Promise.resolve(createReplayDriver(cfg)));

  let app;
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/app')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body>mock app</body></html>');
      return;
    }
    paths.withWorkspace(workspace, () => { void app.handle(req, res); });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  app = paths.withWorkspace(workspace, () => createApp(server.address().port, { startWorker: false, role: 'dev' }));
  const teardown = await paths.withWorkspace(workspace, () => app.lifespan());

  const localDir = paths.localPath(workspace);
  mkdirSync(localDir, { recursive: true });
  const releaseLock = tryLock(join(localDir, 'queue-worker.lock'), true);
  writeFileSync(join(localDir, 'queue-worker.json'), JSON.stringify({ pid: process.pid, token: 'in-proc' }), 'utf8');

  let activeDrain = null;
  let stopped = false;
  const poller = setInterval(() => {
    if (activeDrain || stopped) return;
    const p = paths.withWorkspace(workspace, async () => {
      const queued = database.rows("SELECT id FROM runs WHERE status = 'Queued' ORDER BY created_at, rowid", [], workspace);
      for (const row of queued) {
        if (stopped) break;
        if (!existsSync(join(localDir, 'case-candidates', 'run-links', `${row.id}.json`))) continue;
        await runner.execute(row.id);
        const finished = database.one('SELECT * FROM runs WHERE id = ?', [row.id], workspace);
        if (finished && database.FINISHED.includes(finished.status)) {
          await candidatePublication.completeRun(finished, { root: workspace });
        }
      }
    });
    activeDrain = p.finally(() => { activeDrain = null; });
  }, 25);
  poller.unref();

  const proj = paths.withWorkspace(workspace, () => {
    const p = projects.create('Mock直接实测项目', `${origin}/app`, '', 'mock-direct', workspace);
    projects.updateProject(p.id, { timeout_seconds: 1 }, workspace);
    return p;
  });

  t.after(async () => {
    stopped = true;
    clearInterval(poller);
    if (activeDrain) await activeDrain.catch(() => { /* ignore teardown drain error */ });
    await new Promise((done) => { server.close(() => done()); server.closeIdleConnections?.(); });
    await paths.withWorkspace(workspace, () => teardown());
    releaseLock?.();
    for (const [k, v] of Object.entries(savedEnv)) setEnv(k, v);
    rmSync(workspace, { recursive: true, force: true });
  });

  const hostSession = 'dsh-direct-flow';
  const browserSession = 'dsh-direct-browser';
  const service = new HostService({ workspace, origin }, { runtimeContext: 'rt-direct' });
  const tools = Object.fromEntries(toolDefinitions(service).map((d) => [d.name, d]));
  const execCtx = () => ({ agent: { session: { id: hostSession, surface: { nodes: [] }, eventAt: (n) => n } }, signal: new AbortController().signal });
  const agentObj = execCtx().agent;

  const bindRes = await tools.autoskill_task.execute({
    operation: 'binding.put',
    request_id: 'b-init',
    payload: { project_id: proj.id, task_session_id: 'task-direct' },
  }, execCtx());
  assert.equal(bindRes.request_state, 'completed');

  // 1. Seed draft with 5 writes without calling plan.write and prove POST /api/browser/raw does NOT throw plan_required
  paths.withWorkspace(workspace, () => {
    browserDraft.updateSnapshot(browserSession, {
      url: `${origin}/app`,
      projectId: proj.id,
      hostSessionId: hostSession,
      taskSessionId: 'task-direct',
      refs: REFS,
      root: workspace,
    });
    for (let i = 0; i < 4; i += 1) {
      browserDraft.recordRawStep(browserSession, ['fill', '@e1', `mock_user_${i}`], { projectId: proj.id, hostSessionId: hostSession, root: workspace });
    }
    browserDraft.recordRawStep(browserSession, ['fill', '@e1', 'mock_user'], { projectId: proj.id, hostSessionId: hostSession, root: workspace });
    browserDraft.recordRawStep(browserSession, ['fill', '@e2', 'MockPass!001'], { isSecret: true, projectId: proj.id, hostSessionId: hostSession, root: workspace });
    browserDraft.recordRawStep(browserSession, ['click', '@e3'], { projectId: proj.id, hostSessionId: hostSession, root: workspace });
  });

  const fifthWriteRes = await fetch(`${origin}/api/browser/raw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Autoskill-Host': 'dsh', 'X-Autoskill-Host-Session': hostSession },
    body: JSON.stringify({ args: ['fill', '@e1', 'after_4_writes'], session: browserSession, project_id: proj.id }),
  });
  const fifthBody = await fifthWriteRes.json();
  assert.notEqual(fifthBody.code, 'plan_required', 'plan_required gate must no longer reject writes when design_cases=0');

  // Record 6-write login draft cleanly via updateSnapshot/recordRawStep
  paths.withWorkspace(workspace, () => {
    browserDraft.clearDraft(browserSession, { keepContext: true, projectId: proj.id, root: workspace });
    browserDraft.recordRawStep(browserSession, ['fill', '@e1', 'mock_user'], { projectId: proj.id, hostSessionId: hostSession, root: workspace });
    browserDraft.recordRawStep(browserSession, ['fill', '@e2', 'MockPass!001'], { isSecret: true, projectId: proj.id, hostSessionId: hostSession, root: workspace });
    browserDraft.recordRawStep(browserSession, ['click', '@e3'], { projectId: proj.id, hostSessionId: hostSession, root: workspace });
  });

  // 2. Submit login 3 times -> stays at 1 unique login case (TC-UI-001)
  const login1 = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 's0-a',
    payload: {
      browser_session: browserSession,
      from_browser_draft: true,
      defer_verify: true,
      title: '账号登录',
      as_login: true,
      steps: ['1. 输入账密登录'],
      expected: ['1. 登录成功'],
      assertions: [{ assertion: 'contains', target: 'css=#toast-msg', expected: '登录成功' }],
    },
  }, execCtx());
  assert.equal(login1.request_state, 'completed', JSON.stringify(login1));
  assert.equal(login1.data.case_id, 'TC-UI-001');
  assert.equal(login1.data.deferred_verify, true);

  // Duplicate empty-draft login call -> returns reused_login without creating TC-UI-002
  const loginDup = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 's0-b',
    payload: { browser_session: browserSession, title: '账号登录', as_login: true, steps: ['1. 输入账密登录'], expected: ['1. 登录成功'] },
  }, execCtx());
  assert.equal(loginDup.request_state, 'completed', JSON.stringify(loginDup));
  assert.equal(loginDup.data.reused_login, true);
  assert.equal(loginDup.data.case_id, 'TC-UI-001');

  // Re-submitting updated login draft -> still updates TC-UI-001 in place
  paths.withWorkspace(workspace, () => {
    browserDraft.recordRawStep(browserSession, ['fill', '@e1', 'mock_user'], { projectId: proj.id, hostSessionId: hostSession, root: workspace });
    browserDraft.recordRawStep(browserSession, ['fill', '@e2', 'MockPass!001'], { isSecret: true, projectId: proj.id, hostSessionId: hostSession, root: workspace });
    browserDraft.recordRawStep(browserSession, ['click', '@e3'], { projectId: proj.id, hostSessionId: hostSession, root: workspace });
  });
  const login3 = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 's0-c',
    payload: {
      browser_session: browserSession,
      from_browser_draft: true,
      defer_verify: true,
      title: '账号登录',
      as_login: true,
      steps: ['1. 重新输入账密登录'],
      expected: ['1. 登录成功'],
      assertions: [{ assertion: 'contains', target: 'css=#toast-msg', expected: '登录成功' }],
    },
  }, execCtx());
  assert.equal(login3.data.case_id, 'TC-UI-001');

  // 3. Submit passing business case without plan
  paths.withWorkspace(workspace, () => {
    browserDraft.recordRawStep(browserSession, ['fill', '@e4', 'MockItemA'], { projectId: proj.id, hostSessionId: hostSession, root: workspace });
    browserDraft.recordRawStep(browserSession, ['click', '@e5'], { projectId: proj.id, hostSessionId: hostSession, root: workspace });
  });
  const bizPass = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 's1',
    payload: {
      browser_session: browserSession,
      from_browser_draft: true,
      defer_verify: true,
      module: '基础模块',
      title: '新增数据成功',
      steps: ['1. 输入名称并保存'],
      expected: ['1. 显示保存成功'],
      assertions: [{ assertion: 'contains', target: 'css=#toast-msg', expected: '保存成功' }],
    },
  }, execCtx());
  assert.equal(bizPass.request_state, 'completed', JSON.stringify(bizPass));
  assert.equal(bizPass.data.case_id, 'TC-UI-002');
  assert.equal(bizPass.data.deferred_verify, true);

  // 4. Submit failing product Bug case without plan
  paths.withWorkspace(workspace, () => {
    browserDraft.recordRawStep(browserSession, ['click', '@e6'], { projectId: proj.id, hostSessionId: hostSession, root: workspace });
  });
  const bizFail = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 's2',
    payload: {
      browser_session: browserSession,
      from_browser_draft: true,
      defer_verify: true,
      module: '基础模块',
      title: '触发扣减应成功',
      steps: ['1. 点击触发Bug按钮'],
      expected: ['1. 显示操作成功'],
      assertions: [{ assertion: 'contains', target: 'css=#toast-msg', expected: '操作成功' }],
    },
  }, execCtx());
  assert.equal(bizFail.request_state, 'completed', JSON.stringify(bizFail));
  assert.equal(bizFail.data.case_id, 'TC-UI-003');
  assert.equal(bizFail.data.deferred_verify, true);

  // Also test stale-login deduplication when listUnpublished sees multiple login candidates
  assert.equal((await (await fetch(`${origin}/api/runs`)).json()).total, 0);
  assert.equal(paths.withWorkspace(workspace, () => projects.cases(proj.id, { root: workspace }).length), 0);

  // 5. Call report.build ONCE at end
  const repRes = await service.task(agentObj, {
    operation: 'report.build',
    request_id: 'r-final',
    payload: { project_id: proj.id, browser_session: browserSession, verify: true, reason: '本用例只验证直测闭环，不走完增删改查' },
  }, new AbortController().signal);
  assert.equal(repRes.request_state, 'completed', JSON.stringify(repRes));
  assert.equal(repRes.data.verification.run_ids.length, 1, 'must run exactly 1 batch cold-start replay');
  const candRunRow = paths.withWorkspace(workspace, () => database.one('SELECT trigger FROM runs WHERE id = ?', [repRes.data.verification.run_ids[0]], workspace));
  assert.equal(candRunRow.trigger, 'candidate');
  assert.deepEqual(repRes.data.verification.published_ids, ['TC-UI-001', 'TC-UI-002']);
  assert.ok(repRes.data.verification.unpublished['TC-UI-003'], 'failed case must stay unpublished');

  // Simulate legacy stale login candidate existing in another project; listUnpublished must hide it when published login exists
  const legacyCheck = paths.withWorkspace(workspace, () => {
    const p2 = projects.create('LegacyLoginDedup', `${origin}/app`, '', 'legacy-dedup', workspace);
    const l1 = builder.ui_case('TC-UI-001', '旧登录1', { start_url: `${origin}/app`, actions: [], assertions: [{ assertion: 'contains', locators: [{ by: 'css', value: '#toast-msg' }], expected: 'ok' }] });
    const l2 = builder.ui_case('TC-UI-002', '新登录2', { start_url: `${origin}/app`, actions: [], assertions: [{ assertion: 'contains', locators: [{ by: 'css', value: '#toast-msg' }], expected: 'ok' }] });
    candidatePublication.stage(p2.id, [l1], { ui_case: 'TC-UI-001' }, { source: 'old-login' }, { root: workspace });
    projects.saveCases(p2.id, [l2], { root: workspace });
    projects.setAuth(p2.id, { ui_case: 'TC-UI-002' }, workspace);
    return candidatePublication.listUnpublished({ projectIds: [p2.id], root: workspace });
  });
  assert.equal(legacyCheck.length, 0, 'published login case must suppress older stale login candidates');

  // Check #/cases API shows 2 formal + 1 failed candidate (NOT 3 login cases!)
  const casesBody = await (await fetch(`${origin}/api/cases?projects=${encodeURIComponent(proj.id)}&include_candidates=1`)).json();
  assert.equal(casesBody.items.length, 2);
  assert.deepEqual(casesBody.items.map((i) => i.case_id), ['TC-UI-001', 'TC-UI-002']);
  assert.equal(casesBody.candidates.length, 1);
  assert.equal(casesBody.candidates[0].case_id, 'TC-UI-003');
  assert.equal(casesBody.candidates[0].candidate_status, 'failed');

  // Check #/runs & #/results remain completely empty!
  const runsAfter = await (await fetch(`${origin}/api/runs`)).json();
  const resultsAfter = await (await fetch(`${origin}/api/results`)).json();
  assert.equal(runsAfter.total, 0, '#/runs must remain empty');
  assert.equal(resultsAfter.total, 0, '#/results must remain empty');

  // Check 3 deliverables in autoSkill交付/
  assert.equal(repRes.data.report?.status, 'ready', JSON.stringify(repRes.data.report));
  const { excel, markdown, bugs } = repRes.data.delivery;
  assert.ok(excel && existsSync(excel), '14-column Excel workbook must be delivered');
  assert.ok(markdown && existsSync(markdown), 'Markdown test report must be delivered');
  assert.ok(bugs && existsSync(bugs), 'Markdown Bug list must be delivered');

  const book = loadWorkbook(excel);
  try {
    const sheet = book.getSheet('功能测试用例');
    assert.equal(sheet.row(1).length, 14, 'delivered workbook must have 14 columns');
    const sheetText = [];
    for (const row of sheet.iter_rows({ min_row: 1, values_only: true })) {
      sheetText.push(row.map((v) => String(v ?? '')).join('|'));
    }
    const joined = sheetText.join('\n');
    assert.match(joined, /账号登录/);
    assert.match(joined, /新增数据成功/);
    assert.match(joined, /触发扣减应成功/);
  } finally {
    book.close();
  }
  const mdText = readFileSync(markdown, 'utf8');
  assert.match(mdText, /通过 2/);
  assert.match(mdText, /失败 1/);
  const bugText = readFileSync(bugs, 'utf8');
  assert.match(bugText, /TC-UI-003/);
  assert.match(bugText, /产品缺陷候选/);
});
