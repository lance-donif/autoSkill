// End-to-end verification (real Chromium + real autoSkill dashboard process + real DSH HostService)
// proving every fixed user-triggerable bug works end-to-end without mocks.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { attachContext } from '../plugin/host-context.mjs';
import { HostService } from '../plugin/host-service.mjs';
import { toolDefinitions } from '../plugin/host-tools.mjs';
import { bundledSkills } from '../plugin/index.mjs';
import * as browserDraft from '../skills/autoskill/app/autoskill/browser-draft.mjs';
import { parseTarget } from '../skills/autoskill/app/autoskill/case-submission.mjs';
import * as jobs from '../skills/autoskill/app/autoskill/server/jobs.mjs';
import * as executionInputs from '../skills/autoskill/app/autoskill/execution-inputs.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as codegen from '../skills/autoskill/app/autoskill/replay/codegen.mjs';
import { parseTargetLocator } from '../skills/autoskill/app/autoskill/replay/ui.mjs';
import * as taskState from '../skills/autoskill/app/autoskill/task-state.mjs';

const MAIN_MJS = fileURLToPath(new URL('../skills/autoskill/app/autoskill/main.mjs', import.meta.url));

function findChromiumExecutable() {
  if (process.env.AUTOSKILL_CHROMIUM && existsSync(process.env.AUTOSKILL_CHROMIUM)) {
    return process.env.AUTOSKILL_CHROMIUM;
  }
  const pwDir = join(homedir(), '.local', 'pw-browsers');
  if (existsSync(pwDir)) {
    const dirs = readdirSync(pwDir).filter((d) => d.startsWith('chromium-')).sort().reverse();
    for (const d of dirs) {
      const bin = join(pwDir, d, 'chrome-linux64', 'chrome');
      if (existsSync(bin)) return bin;
    }
  }
  return null;
}

function findAgentBrowser() {
  const candidates = [
    process.env.AUTOSKILL_AGENT_BROWSER,
    join(homedir(), '.local', 'agent-browser', 'node_modules', '@agent-browser', 'cli-linux-x64-gnu', 'bin', 'agent-browser'),
  ].filter(Boolean);
  return candidates.find((c) => existsSync(c)) || null;
}

const CHROMIUM_BIN = findChromiumExecutable();
const AGENT_BROWSER_BIN = findAgentBrowser();
const LIVE_SKIP = !CHROMIUM_BIN || !AGENT_BROWSER_BIN
  ? 'Requires local Chromium and agent-browser binary'
  : false;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function startDashboardProcess(workspace) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [MAIN_MJS, 'dashboard', '--port', String(port)], {
    env: {
      ...process.env,
      AUTOSKILL_WORKSPACE: workspace,
      AUTOSKILL_CHROMIUM: CHROMIUM_BIN || '',
      AUTOSKILL_AGENT_BROWSER: AGENT_BROWSER_BIN || '',
      AUTOSKILL_HEADED: '0',
      AUTOSKILL_BROWSER_HEADED: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/api/status`);
      if (res.ok) return { child, port, origin };
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  child.kill('SIGKILL');
  throw new Error(`Dashboard failed to start on ${origin}: ${stderr}`);
}

function startMockLoginApp() {
  const items = [{ id: 1, name: '初始商品' }];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const cookie = req.headers.cookie || '';
    const authed = cookie.includes('sid=valid-token');
    if (req.method === 'GET' && url.pathname === '/login') {
      // Deliberately does NOT 302-redirect authenticated users away from /login.
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <h1>登录中心</h1>
        <form id="login-form">
          <input id="user" name="username" placeholder="用户名" />
          <input id="pass" name="password" type="password" placeholder="密码" />
          <button id="login-btn" type="submit">立即登录</button>
        </form>
        <script>
          document.getElementById('login-form').addEventListener('submit', (e) => {
            e.preventDefault();
            const u = document.getElementById('user').value;
            const p = document.getElementById('pass').value;
            if (u === 'demo_admin' && p === 'MockPass123!') {
              document.cookie = 'sid=valid-token; path=/';
              location.href = '/items';
            }
          });
        </script>
      </body></html>`);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/items') {
      if (!authed) {
        res.writeHead(302, { location: '/login' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <header><span>商品管理</span><button id="logout-btn" type="button">退出登录</button></header>
        <main>
          <input id="item-name" placeholder="商品名称" />
          <button id="add-btn" type="button">新增商品</button>
          <button id="ping-btn" type="button">刷新状态</button>
          <button id="bug-btn" type="button">计算VIP折扣</button>
          <div id="status-msg">就绪</div>
          <ul id="list">${items.map((it) => `<li>${it.name}</li>`).join('')}</ul>
        </main>
        <script>
          let clicks = 0;
          document.getElementById('add-btn').addEventListener('click', () => {
            const name = document.getElementById('item-name').value.trim();
            if (!name) return;
            const li = document.createElement('li');
            li.textContent = name;
            document.getElementById('list').appendChild(li);
            document.getElementById('status-msg').textContent = '已新增:' + name;
          });
          document.getElementById('ping-btn').addEventListener('click', () => {
            clicks += 1;
            document.getElementById('status-msg').textContent = '刷新次数:' + clicks;
          });
          document.getElementById('bug-btn').addEventListener('click', () => {
            document.getElementById('status-msg').textContent = '折后价:100';
          });
        </script>
      </body></html>`);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('E2E 1: Real Chromium DSH flow verifies BUG-00/01/02/03/04/05/06/07 & TOP-02', { skip: LIVE_SKIP, timeout: 120_000 }, async (t) => {
  const ws = mkdtempSync(join(tmpdir(), 'as-real-bugs-e2e-'));
  const mockApp = await startMockLoginApp();
  const dash = await startDashboardProcess(ws);
  const hostSession = 'dsh-real-bugs-e2e-session';
  const service = new HostService({ origin: dash.origin, port: dash.port, workspace: ws });
  const tools = Object.fromEntries(toolDefinitions(service).map((d) => [d.name, d]));
  const fakeAgent = { session: { id: hostSession, surface: { nodes: [] }, eventAt: () => null } };
  const execCtx = () => ({ agent: fakeAgent, signal: new AbortController().signal });

  t.after(async () => {
    await tools.autoskill_browser.execute({ args: ['close'] }, execCtx()).catch(() => { /* ignore cleanup error */ });
    dash.child.kill('SIGKILL');
    mockApp.server.closeAllConnections?.();
    mockApp.server.close();
    rmSync(ws, { recursive: true, force: true });
  });

  // 1. Open /login, login via real Chromium WITHOUT calling as_login:true first
  await tools.autoskill_browser.execute({ args: ['open', `${mockApp.origin}/login`], headed: false }, execCtx());
  await tools.autoskill_browser.execute({ args: ['snapshot', '-i'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['fill', '#user', 'demo_admin'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['fill', '#pass', 'MockPass123!'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', '#login-btn'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['snapshot', '-i'] }, execCtx());

  // BUG-00: draft.last_url updated to /items even when agent-browser omits url
  const prePlanDraft = paths.withWorkspace(ws, () => browserDraft.findDraftForHostSession(hostSession));
  assert.ok(prePlanDraft, 'browser draft must exist');
  assert.match(prePlanDraft.last_url, /\/items/, 'BUG-00: draft.last_url must reflect post-login /items URL');

  // 2. Call plan.write (triggers clearDraft keepContext:true) with 2 cases: 1 Pass + 1 real Bug Fail
  const planRes = await tools.autoskill_task.execute({
    operation: 'plan.write',
    request_id: 'plan-1',
    payload: {
      base_url: mockApp.origin,
      features: [{
        id: 'F-01',
        name: '商品管理',
        route: '/items',
        controls: [
          { name: '商品名称', kind: 'input' },
          { name: '新增商品', kind: 'button' },
          { name: '计算VIP折扣', kind: 'button' },
        ],
        scenarios: [
          { id: 'S-01', name: '新增商品成功', kind: 'normal' },
          { id: 'S-02', name: 'VIP折扣计算失败异常', kind: 'exception' },
        ],
      }],
      cases: [
        { id: 'TC-001', feature: 'F-01', scenario: 'S-01', title: '新增商品成功', route: '/items', priority: 'P0', steps: ['填写商品名称并点击新增'], expected: '显示已新增提示' },
        { id: 'TC-002', feature: 'F-01', scenario: 'S-02', title: 'VIP折扣计算正确', route: '/items', priority: 'P1', steps: ['点击计算VIP折扣'], expected: '显示折后价:90' },
      ],
      out_of_scope: [
        { target: '刷新状态', reason: '非核心业务操作' },
        { target: '退出登录', reason: '退出流程不在本轮验证范围' },
      ],
    },
  }, execCtx());
  assert.ok(planRes.data, `plan.write failed: ${JSON.stringify(planRes)}`);

  // BUG-01: saveDraft() persisted login_draft on disk across plan.write clearDraft
  const postPlanDraft = paths.withWorkspace(ws, () => browserDraft.readDraft(prePlanDraft.session));
  assert.ok(postPlanDraft.login_draft, 'BUG-01: login_draft must survive plan.write on disk');
  assert.match(postPlanDraft.login_draft.landed_url, /\/items/, 'BUG-00/01: login_draft.landed_url must be /items');

  // 3. Execute TC-001 and submit WITHOUT explicit as_login -> auto-publishes BOTH login + TC-001!
  await tools.autoskill_browser.execute({ args: ['fill', '#item-name', '自动化测试商品A'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', '#add-btn'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['assert', 'contains', '#status-msg', '已新增:自动化测试商品A'] }, execCtx());

  const sub1 = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 'sub-tc-001',
    payload: { title: '新增商品成功', plan: 'TC-001' },
  }, execCtx());
  assert.ok(sub1.data);
  assert.ok((sub1.data.published_ids || []).length >= 2, `BUG-01: auto-login + TC-001 must both publish, got ${JSON.stringify(sub1.data.published_ids)}`);

  // 4. BUG-02: 6 input writes still allow 1 closing submit click, while pure click sprees are blocked at >7 write ops
  for (let i = 0; i < 7; i += 1) {
    await tools.autoskill_browser.execute({ args: ['click', '#ping-btn'] }, execCtx());
  }
  // A hard stop here made the model submit filler cases just to get unblocked; unsaved steps are reminded about, never refused.
  const eighth = await tools.autoskill_browser.execute({ args: ['click', '#ping-btn'] }, execCtx());
  assert.equal(eighth.ok, true, 'BUG-02: a long run of unsaved clicks must not be refused');

  // 5. BUG-07: explicit-actions as_login submit does NOT wipe active business draft
  const subLoginExplicit = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 'sub-explicit-login-check',
    payload: {
      as_login: true,
      title: '显式登录检查',
      start_url: '/login',
      actions: [
        { action: 'fill', target: '#user', value: 'demo_admin' },
        { action: 'fill', target: '#pass', value: 'MockPass123!' },
        { action: 'click', target: '#login-btn' },
      ],
      assertions: [{ assertion: 'url_contains', expected: '/items' }],
    },
  }, execCtx());
  assert.ok(subLoginExplicit.data);
  const afterAsLoginSteps = paths.withWorkspace(ws, () => browserDraft.readDraft(prePlanDraft.session).steps.length);
  assert.equal(afterAsLoginSteps, 8, 'BUG-07: explicit as_login submit must not wipe unrelated active business draft (all eight unsaved clicks are kept)');

  // 6. TOP-02: submitting broken locator (non_product_issue:true) does NOT clear draft or unlock VERIFIED gate
  paths.withWorkspace(ws, () => browserDraft.clearDraft(prePlanDraft.session, { keepContext: true }));
  await tools.autoskill_browser.execute({ args: ['click', '#bug-btn'] }, execCtx());
  const subBrokenScript = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 'sub-tc-002-broken-locator',
    payload: {
      title: 'VIP折扣计算正确',
      plan: 'TC-002',
      actions: [{ action: 'click', target: '#non-existent-selector-xyz' }],
      assertions: [{ assertion: 'text_contains', target: '#status-msg', expected: '折后价:90' }],
    },
  }, execCtx());
  assert.ok(subBrokenScript.data);
  assert.equal(subBrokenScript.data.step_status.gate, 'PENDING_VERIFY', 'TOP-02: broken script (non_product_issue) must NOT flip gate to VERIFIED');
  assert.ok(paths.withWorkspace(ws, () => browserDraft.readDraft(prePlanDraft.session).steps.length) >= 1, 'TOP-02: broken script must preserve draft for retry');

  // 7. Submit real product Bug for TC-002 -> verifies BUG-06 (fast Fail, no bogus re-login) & BUG-03 (auto-close!)
  const failStart = Date.now();
  const sub2 = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 'sub-tc-002-real-bug',
    payload: {
      title: 'VIP折扣计算正确',
      plan: 'TC-002',
      assertions: [{ assertion: 'text_contains', target: '#status-msg', expected: '折后价:90' }],
    },
  }, execCtx());
  const failElapsedMs = Date.now() - failStart;
  assert.ok(sub2.data);
  assert.equal(sub2.data.runs?.[0]?.status, 'Fail', 'TC-002 must record real product bug as Fail');
  assert.deepEqual(sub2.data.published_ids || [], [], 'real product bug must not publish to case_definitions');
  assert.ok(failElapsedMs < 35_000, `BUG-06: Fail replay with valid session must avoid double 20s replay/bogus relogin (took ${failElapsedMs}ms)`);
  assert.equal(sub2.data.step_status.gate, 'VERIFIED', 'BUG-03: gate must be VERIFIED after all planned cases executed');
  assert.equal(sub2.data.step_status.browser_auto_closed, true, 'BUG-03: browser must auto-close even with 1 real Bug Fail');
  assert.equal(sub2.data.step_status.browser_open, false);
  const renderedSub2 = tools.autoskill_task.output.render({ operation: 'case.submit' }, sub2)[0].text;
  assert.match(renderedSub2, /全部已验真入库，核对报告交付/, 'BUG-03: nextActionHint must report completion');

  // 8. BUG-04: context.reports exposes design_* summary report & autoskill_read(report) works without report_id
  const ctxRes = await service.context(fakeAgent);
  assert.ok(ctxRes.reports.length > 0 && ctxRes.reports[0].report_id.startsWith('design_'),
    `BUG-04: context.reports[0] must expose design_* report, got ${JSON.stringify(ctxRes.reports)}`);
  const reportRes = await tools.autoskill_read.execute({ resource: 'report' }, execCtx());
  assert.ok(reportRes.data);
  assert.ok(reportRes.data.report_id.startsWith('design_'), 'BUG-04: autoskill_read(report) without report_id must return latest design_* report');

  // 9. BUG-05: attachContext replaces previous autoskill-context snapshot instead of stacking duplicates
  let preStepHandler = null;
  const fakeCtx = { on: (_ev, fn) => { preStepHandler = fn; }, logger: { warn: () => { /* ignore */ } } };
  attachContext(fakeCtx, service);
  const baseUserMsg = { role: 'user', content: [{ type: 'text', text: 'user prompt' }], source: { kind: 'user' } };
  const d1 = await preStepHandler(
    { agent: fakeAgent, turn: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [baseUserMsg] }),
  );
  const d2 = await preStepHandler(
    { agent: fakeAgent, turn: 2, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: d1.messages }),
  );
  const ctxMsgs = d2.messages.filter((m) => m.source?.kind === 'autoskill-context');
  assert.equal(ctxMsgs.length, 1, `BUG-05: decision.messages must keep only 1 autoskill-context snapshot, got ${ctxMsgs.length}`);
});

test('E2E 2: BUG-08 (YAML quotes & invocation), TOP-03 (engineIdentity cache), TOP-04 (watched FIFO), TOP-10 (role bracket & codegen declaredTotal)', async () => {
  // BUG-08: bundledSkills strips YAML quotes and parses user-invocable / disable-model-invocation
  const dir = mkdtempSync(join(tmpdir(), 'as-skill-yaml-'));
  try {
    writeFileSync(join(dir, 'SKILL.md'), [
      '---',
      'name: quoted-skill',
      'description: "Quoted description text"',
      'user-invocable: false',
      'disable-model-invocation: true',
      '---',
      'Body text',
    ].join('\n'), 'utf8');
    mkdirSync(join(dir, 'references', 'test-cases'), { recursive: true });
    writeFileSync(join(dir, 'references', 'test-cases', 'SKILL.md'), '---\nname: test-cases\ndescription: "Sub skill"\nuser-invocable: false\n---\nBody', 'utf8');
    const skills = await bundledSkills(dir, null);
    const loaded = skills.find((s) => s.name === 'quoted-skill');
    assert.ok(loaded);
    assert.equal(loaded.description, 'Quoted description text');
    assert.equal(loaded.invocation?.userInvocable, false);
    assert.equal(loaded.invocation?.modelInvocable, false);
    assert.equal('disableModelInvocation' in (loaded.invocation || {}), false);
    const sub = skills.find((s) => s.name === 'test-cases');
    assert.deepEqual(sub?.invocation, { userInvocable: false, modelInvocable: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // TOP-03: repeated engineIdentity calls are fast & identical
  const id1 = executionInputs.engineIdentity('playwright', false);
  const t0 = performance.now();
  for (let i = 0; i < 50; i += 1) executionInputs.engineIdentity('playwright', false);
  const elapsed = performance.now() - t0;
  assert.ok(id1.implementation['runner.mjs'], 'engineIdentity must hash runner.mjs');
  assert.ok(elapsed < 100, `TOP-03: 50 cached engineIdentity calls must be <100ms (took ${elapsed.toFixed(1)}ms)`);

  // TOP-04: watching >4096 files does NOT switch artifactStamps to monotonic hrtime clock
  const ws = mkdtempSync(join(tmpdir(), 'as-watch-fifo-'));
  try {
    paths.withWorkspace(ws, () => {
      for (let i = 0; i < 4200; i += 1) taskState._watch(join(ws, `f-${i}.json`));
      const s1 = JSON.stringify(taskState.artifactStamps());
      const s2 = JSON.stringify(taskState.artifactStamps());
      assert.equal(s1, s2, 'TOP-04: artifactStamps must stay stable instead of ticking hrtime');
    });
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }

  // TOP-10: replay/ui.mjs parses role=button[name="提交"] & codegen emits null-safe parseDeclaredTotalVal
  const loc = parseTargetLocator('role=button[name="提交"]');
  assert.deepEqual(loc, { by: 'role', role: 'button', name: '提交' });
  const generated = codegen.script(
    [{ id: 'T1', title: 'Sum', kind: 'ui', extensions: { automation: { start_url: '/', actions: [], assertions: [{ assertion: 'table_sum_equals', target: 'table', sum_target: '#sum', column: 1 }] } } }],
    'playwright',
    'http://127.0.0.1:3000',
  );
  assert.match(generated, /if \(!m\) return null;/, 'TOP-10: generated parseDeclaredTotalVal must return null on no match');
  assert.match(generated, /if \(parsedTotal !== null\) declaredTotal = parsedTotal;/, 'TOP-10: must not overwrite declaredTotal with null/0');
});

test('E2E 3: BUG-11 Real Chromium Dashboard UI verifies B06 (side-more no jump) and B07 (schedules keyboard focusable)', { skip: LIVE_SKIP, timeout: 60_000 }, async (t) => {
  const ws = mkdtempSync(join(tmpdir(), 'as-ui-bugs-e2e-'));
  const dash = await startDashboardProcess(ws);
  const browser = await chromium.launch({ executablePath: CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });

  t.after(async () => {
    await browser.close().catch(() => { /* ignore cleanup error */ });
    dash.child.kill('SIGKILL');
    rmSync(ws, { recursive: true, force: true });
  });

  const demoRes = await fetch(`${dash.origin}/api/demo`, { method: 'POST' });
  assert.equal(demoRes.status, 200);
  const schedRes = await fetch(`${dash.origin}/api/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      title: '键盘可达定时巡检',
      project_id: 'ticket-desk',
      case_ids: [],
      rule: { kind: 'interval', minutes: 60 },
      enabled: true,
    }),
  });
  assert.equal(schedRes.status, 200);

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${dash.origin}/`, { waitUntil: 'networkidle' });

  // B06: clicking sidebar "更多" summary does not shift summary's position
  const summary = page.locator('.side-more summary');
  await summary.waitFor({ state: 'visible' });
  const beforeBox = await summary.boundingBox();
  await summary.click();
  const afterBox = await summary.boundingBox();
  assert.ok(beforeBox && afterBox);
  assert.ok(Math.abs(afterBox.y - beforeBox.y) < 1, `B06: summary shifted by ${afterBox.y - beforeBox.y}px on open`);

  // B07: /#/schedules row title is a keyboard-focusable button that opens edit dialog
  await page.goto(`${dash.origin}/#/schedules`, { waitUntil: 'networkidle' });
  const titleBtn = page.locator('tbody button.title.case-title', { hasText: '键盘可达定时巡检' });
  await titleBtn.waitFor({ state: 'visible' });
  const rowCursor = await page.locator('tbody tr').first().evaluate((el) => getComputedStyle(el).cursor);
  assert.notEqual(rowCursor, 'pointer', 'B07: non-focusable <tr> must not have cursor: pointer');
  await titleBtn.focus();
  await page.keyboard.press('Enter');
  await page.locator('.drawer, [role="dialog"]').first().waitFor({ state: 'visible', timeout: 5000 });
});

test('E2E 4: Wave-2 BUG-15/16/17/18/19/20/21/23/25 real dashboard + DSH E2E verification', { skip: LIVE_SKIP, timeout: 120_000 }, async (t) => {
  const ws = mkdtempSync(join(tmpdir(), 'as-wave2-bugs-e2e-'));
  const appA = await startMockLoginApp();
  const appB = await startMockLoginApp();
  const dash = await startDashboardProcess(ws);
  const hostSession = 'dsh-wave2-e2e-session';
  const service = new HostService({ origin: dash.origin, port: dash.port, workspace: ws });
  const tools = Object.fromEntries(toolDefinitions(service).map((d) => [d.name, d]));
  const fakeAgent = { session: { id: hostSession, surface: { nodes: [] }, eventAt: () => null } };
  const execCtx = () => ({ agent: fakeAgent, signal: new AbortController().signal });

  t.after(async () => {
    await tools.autoskill_browser.execute({ args: ['close'] }, execCtx()).catch(() => { /* ignore cleanup error */ });
    dash.child.kill('SIGKILL');
    appA.server.closeAllConnections?.();
    appA.server.close();
    appB.server.closeAllConnections?.();
    appB.server.close();
    rmSync(ws, { recursive: true, force: true });
  });

  // BUG-15: Locator parser consistency across parseTarget, browserDraft, replay/ui, and codegen (bare XPath + whitespace text= + role bracket)
  assert.deepEqual(parseTarget('//button[@id="login-btn"]'), { by: 'xpath', value: '//button[@id="login-btn"]' }, 'BUG-15: case-submission must parse bare // XPath');
  assert.deepEqual(parseTargetLocator('text= 确认 '), { by: 'text', value: ' 确认 ' }, 'BUG-15: replay/ui must preserve intentional spaces in text=');
  paths.withWorkspace(ws, () => {
    browserDraft.recordRawStep('xpath-probe', ['click', '//button[@id="ok"]']);
    const d = browserDraft.readDraft('xpath-probe');
    assert.equal(d.steps[0].locators[0].by, 'xpath', 'BUG-15: browserDraft must parse bare // XPath as xpath, not css');
  });

  // BUG-20: resetAfterSubmit calculates exact remainingWrites (0 for assertion-only tail instead of inflating to >=1)
  paths.withWorkspace(ws, () => {
    browserDraft.recordRawStep('tail-probe', ['fill', '#user', 'a']);
    browserDraft.appendStep('tail-probe', { assertion: 'text_contains', locators: [{ by: 'css', value: '#msg' }], expected: 'ok' });
    const afterPartial = browserDraft.resetAfterSubmit('tail-probe', { consumedSteps: 1 });
    assert.equal(afterPartial.steps.length, 1);
    assert.equal(afterPartial.write_ops, 0, 'BUG-20: assertion-only remaining steps must have write_ops === 0');
  });

  // BUG-21: bundled sub-skill test-cases has user-invocable: false, and screenshot response never leaks forbidden read_image token
  const realBundled = await bundledSkills();
  const subSkill = realBundled.find((sk) => sk.name === 'test-cases');
  assert.ok(subSkill, 'test-cases sub-skill must exist');
  assert.equal(typeof subSkill.invocation?.userInvocable, 'boolean', 'BUG-21: userInvocable must be boolean');
  assert.equal(typeof subSkill.invocation?.modelInvocable, 'boolean', 'BUG-21: modelInvocable must be boolean');
  assert.equal(subSkill.invocation?.userInvocable, false, 'BUG-21: test-cases sub-skill must have userInvocable === false');
  assert.equal(subSkill.invocation?.modelInvocable, true, 'BUG-21: test-cases sub-skill must default modelInvocable === true');

  // BUG-17: Project A -> Project B -> Project A switching via open + binding.select updates selection cleanly without revision_conflict or stale project lock
  await tools.autoskill_browser.execute({ args: ['open', `${appA.origin}/login`], headed: false }, execCtx());
  const ctxA1 = await service.context(fakeAgent);
  const projA = ctxA1.binding?.project_id;
  const bindA = ctxA1.binding?.id;
  assert.ok(projA && bindA, 'Project A must auto-bind');

  // Verify BUG-21 live screenshot response contains zero read_image substring
  const shotRes = await tools.autoskill_browser.execute({ args: ['screenshot'] }, execCtx());
  assert.equal(JSON.stringify(shotRes).includes('read_image'), false, 'BUG-21: screenshot response must never emit read_image');

  await tools.autoskill_browser.execute({ args: ['open', `${appB.origin}/login`], headed: false }, execCtx());
  const ctxB = await service.context(fakeAgent);
  const projB = ctxB.binding?.project_id;
  assert.ok(projB && projB !== projA, 'Project B must auto-bind distinctly');

  // Switch back to Project A (A -> B -> A) both via open URL and binding.select
  await tools.autoskill_browser.execute({ args: ['open', `${appA.origin}/login`], headed: false }, execCtx());
  const ctxA2 = await service.context(fakeAgent);
  assert.equal(ctxA2.binding?.project_id, projA, 'BUG-17: switching back A -> B -> A via open must update selected binding without revision_conflict');

  await tools.autoskill_task.execute({
    operation: 'binding.select',
    request_id: 'sel-proj-b',
    payload: { binding_id: ctxB.binding.id, expected_revision: ctxA2.selection.revision },
  }, execCtx());
  assert.equal(service.browserContext.get(hostSession)?.projectId, projB, 'BUG-17: binding.select must update HostService browserContext to Project B');

  // Switch back to Project A, login, write plan, then append subpage plan and verify BUG-18 (exploratory write_ops cleared on plan.append)
  const ctxBeforeBack = await service.context(fakeAgent);
  await tools.autoskill_task.execute({
    operation: 'binding.select',
    request_id: 'sel-proj-a-again',
    payload: { binding_id: bindA, expected_revision: ctxBeforeBack.selection.revision },
  }, execCtx());
  await tools.autoskill_browser.execute({ args: ['open', `${appA.origin}/login`], headed: false }, execCtx());
  await tools.autoskill_browser.execute({ args: ['fill', '#user', 'demo_admin'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['fill', '#pass', 'MockPass123!'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', '//button[@id="login-btn"]'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['snapshot', '-i'] }, execCtx());

  const planA = await tools.autoskill_task.execute({
    operation: 'plan.write',
    request_id: 'w2-plan-a',
    payload: {
      project_id: projA,
      base_url: appA.origin,
      features: [{
        id: 'F-01',
        name: '商品管理',
        route: '/items',
        controls: [{ name: '商品名称', kind: 'input' }, { name: '新增商品', kind: 'button' }],
        scenarios: [{ id: 'S-01', name: '新增成功', kind: 'normal' }, { id: 'S-02', name: '空名拦截', kind: 'exception' }],
      }],
      cases: [
        { id: 'TC-001', feature: 'F-01', scenario: 'S-01', title: '填写商品名称并点击新增商品成功', route: '/items', priority: 'P0', steps: ['填写商品名称并点击新增商品'], expected: '显示已新增' },
        { id: 'TC-002', feature: 'F-01', scenario: 'S-02', title: '商品名称为空点击新增商品不新增', route: '/items', priority: 'P1', steps: ['不填商品名称直接点击新增商品'], expected: '保持就绪' },
      ],
      out_of_scope: [
        { target: '计算VIP折扣', reason: '单列子功能' },
        { target: '刷新状态', reason: '辅助按钮' },
        { target: '退出登录', reason: '退出不测' },
      ],
    },
  }, execCtx());
  assert.ok(planA.data, `w2-plan-a failed: ${JSON.stringify(planA)}`);

  // Perform 2 exploratory clicks before plan.append, then verify plan.append resets write_ops to 0 (BUG-18)
  await tools.autoskill_browser.execute({ args: ['click', '#ping-btn'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', '#ping-btn'] }, execCtx());
  const appendA = await tools.autoskill_task.execute({
    operation: 'plan.append',
    request_id: 'w2-plan-append',
    payload: {
      project_id: projA,
      route: '/items',
      cases: [
        { id: 'TC-003', feature: 'F-01', scenario: 'S-01', title: '二次新增商品', route: '/items', priority: 'P1', steps: ['输入商品B并新增'], expected: '显示已新增' },
      ],
    },
  }, execCtx());
  assert.ok(appendA.data, `w2-plan-append failed: ${JSON.stringify(appendA)}`);
  assert.equal(appendA.data.step_status.unverified_writes, 0, 'BUG-18: plan.append must reset exploratory navigation write_ops to 0');

  // BUG-19: Explicit distinct session plan does not hijack blank-session historical rows
  const isoHost = 'dsh-wave2-isolated-session';
  const isoAgent = { session: { id: isoHost, surface: { nodes: [] }, eventAt: () => null } };
  const isoPlan = await tools.autoskill_task.execute({
    operation: 'plan.write',
    request_id: 'w2-iso-plan',
    payload: {
      project_id: projB,
      base_url: appB.origin,
      features: [{
        id: 'FB-01',
        name: '独立会话登录页',
        route: '/login',
        controls: [{ name: '用户名', kind: 'input' }, { name: '密码', kind: 'input' }, { name: '立即登录', kind: 'button' }],
        scenarios: [{ id: 'SB-01', name: '正常登录', kind: 'normal' }, { id: 'SB-02', name: '错误密码', kind: 'exception' }],
      }],
      cases: [
        { id: 'TC-B01', feature: 'FB-01', scenario: 'SB-01', title: '输入用户名和密码点击立即登录成功', route: '/login', priority: 'P0', steps: ['输入用户名与密码后点击立即登录'], expected: '进入主页' },
        { id: 'TC-B02', feature: 'FB-01', scenario: 'SB-02', title: '输入用户名与错误密码点击立即登录停留', route: '/login', priority: 'P1', steps: ['输入用户名与错误密码后点击立即登录'], expected: '停留登录页' },
      ],
      out_of_scope: [],
    },
  }, { agent: isoAgent, signal: new AbortController().signal });
  assert.ok(isoPlan.data);
  assert.equal(isoPlan.data.executed_cases, 0, 'BUG-19: distinct explicit session must start clean with 0 hijacked executions');

  // BUG-23: wakeWorkers() wakes sleeping Worker loop immediately (<30ms instead of 200ms polling lag)
  const w = new jobs.Worker();
  w.start();
  try {
    await new Promise((r) => setTimeout(r, 20));
    const tWake = performance.now();
    jobs.wakeWorkers();
    const wakeCost = performance.now() - tWake;
    assert.ok(wakeCost < 30, `BUG-23: wakeWorkers must notify immediately (<30ms, got ${wakeCost.toFixed(2)}ms)`);
  } finally {
    await w.close();
  }

  // BUG-16 & BUG-25: Seed demo + run API cases, then benchmark GET /api/cases (<80ms cached/batched) and GET /api/status (<25ms cached)
  const demoRes = await fetch(`${dash.origin}/api/demo`, { method: 'POST' });
  assert.equal(demoRes.status, 200);
  const runRes = await fetch(`${dash.origin}/api/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project_id: 'ticket-desk', api_only: true }),
  });
  assert.equal(runRes.status, 200);
  const runData = await runRes.json();
  const waitDeadline = Date.now() + 15_000;
  while (Date.now() < waitDeadline) {
    const r = await (await fetch(`${dash.origin}/api/runs/${runData.id}`)).json();
    if (['Pass', 'Fail', 'Blocked', 'Cancelled'].includes(r.status)) break;
    await new Promise((res) => setTimeout(res, 100));
  }
  // Warm first call, then measure second GET /api/cases and 10x GET /api/status
  const firstCases = await fetch(`${dash.origin}/api/cases`);
  assert.equal(firstCases.status, 200);
  const tCases0 = performance.now();
  const secondCases = await (await fetch(`${dash.origin}/api/cases`)).json();
  const casesMs = performance.now() - tCases0;
  assert.ok(secondCases.items.length >= 11, 'demo cases must load');
  assert.ok(casesMs < 80, `BUG-16: cached/batched GET /api/cases must respond in <80ms, took ${casesMs.toFixed(2)}ms`);

  const tStatus0 = performance.now();
  for (let i = 0; i < 10; i += 1) {
    const st = await fetch(`${dash.origin}/api/status`);
    assert.equal(st.status, 200);
  }
  const avgStatusMs = (performance.now() - tStatus0) / 10;
  assert.ok(avgStatusMs < 30, `BUG-25: cached GET /api/status average must be <30ms, took ${avgStatusMs.toFixed(2)}ms`);
});

test('E2E 5: Wave-2 BUG-24 Real Chromium verifies dark-mode .btn.primary WCAG AA contrast (>=4.5), 390px mobile no page overflow on /#/schedules, and >=24px touch targets', { skip: LIVE_SKIP, timeout: 60_000 }, async (t) => {
  const ws = mkdtempSync(join(tmpdir(), 'as-wave2-ui-e2e-'));
  const dash = await startDashboardProcess(ws);
  const browser = await chromium.launch({ executablePath: CHROMIUM_BIN, headless: true, args: ['--no-sandbox'] });

  t.after(async () => {
    await browser.close().catch(() => { /* ignore cleanup error */ });
    dash.child.kill('SIGKILL');
    rmSync(ws, { recursive: true, force: true });
  });

  await fetch(`${dash.origin}/api/demo`, { method: 'POST' });
  await fetch(`${dash.origin}/api/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      title: '移动端390px不溢出巡检任务',
      project_id: 'ticket-desk',
      case_ids: [],
      rule: { kind: 'interval', minutes: 30 },
      enabled: true,
    }),
  });

  // 1. Mobile 390px dark-mode check on /#/schedules
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
  await page.goto(`${dash.origin}/#/schedules`, { waitUntil: 'networkidle' });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });

  const uiMetrics = await page.evaluate(() => {
    const parseRgb = (str) => {
      const m = str.match(/\d+(\.\d+)?/g);
      return m ? m.slice(0, 3).map(Number) : [0, 0, 0];
    };
    const lum = ([r, g, b]) => {
      const f = (c) => {
        const v = c / 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const btn = document.querySelector('button.btn.primary');
    const cs = getComputedStyle(btn);
    const l1 = lum(parseRgb(cs.color));
    const l2 = lum(parseRgb(cs.backgroundColor));
    const contrast = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);

    const sw = document.querySelector('button.switch');
    const swRect = sw.getBoundingClientRect();
    const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const hasTableScroll = Boolean(document.querySelector('.table-scroll .table'));
    return { contrast, swWidth: swRect.width, swHeight: swRect.height, docOverflow, hasTableScroll };
  });

  assert.ok(uiMetrics.contrast >= 4.5, `BUG-24 (R09): dark-mode .btn.primary contrast must be >= 4.5, got ${uiMetrics.contrast.toFixed(2)}`);
  assert.equal(uiMetrics.hasTableScroll, true, 'BUG-24 (R11): ScheduleTable must be wrapped in .table-scroll');
  assert.ok(uiMetrics.docOverflow <= 1, `BUG-24 (R11): 390px /#/schedules page must not overflow horizontally (overflow=${uiMetrics.docOverflow}px)`);
  assert.ok(uiMetrics.swWidth >= 24 && uiMetrics.swHeight >= 24, `BUG-24 (R10): .switch touch target must be >=24x24px, got ${uiMetrics.swWidth}x${uiMetrics.swHeight}`);

  // 2. Check .check checkbox touch target >=24x24px on /#/cases
  await page.goto(`${dash.origin}/#/cases`, { waitUntil: 'networkidle' });
  const checkRect = await page.locator('input.check').first().boundingBox();
  assert.ok(checkRect && checkRect.width >= 24 && checkRect.height >= 24,
    `BUG-24 (R10): .check touch target must be >=24x24px, got ${checkRect?.width}x${checkRect?.height}`);
});
