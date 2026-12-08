import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { HostService } from '../plugin/host-service.mjs';
import { toolDefinitions } from '../plugin/host-tools.mjs';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as candidatePublication from '../skills/autoskill/app/autoskill/candidate-publication.mjs';
import * as contextService from '../skills/autoskill/app/autoskill/context-service.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import { tryLock } from '../skills/autoskill/app/autoskill/native-locks.mjs';
import * as observedTestIds from '../skills/autoskill/app/autoskill/observed-testids.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as plan from '../skills/autoskill/app/autoskill/plan.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as runner from '../skills/autoskill/app/autoskill/runner.mjs';
import { createApp } from '../skills/autoskill/app/autoskill/server/app.mjs';
import * as taskContext from '../skills/autoskill/app/autoskill/task-context.mjs';
import { loadWorkbook } from '../skills/autoskill/app/autoskill/xlsx.mjs';
import { makeServer as makeStudioServer } from '../skills/autoskill/examples/agent-studio/server.mjs';
import { validateSheet } from '../skills/autoskill/references/test-cases/scripts/validate-test-cases.mjs';

function findLocalPlaywrightChromes() {
  const found = [];
  const home = homedir();
  for (const base of [join(home, '.local', 'pw-browsers'), join(home, '.cache', 'ms-playwright')]) {
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base).sort().reverse()) {
      if (!entry.startsWith('chromium')) continue;
      for (const sub of [
        join(base, entry, 'chrome-linux64', 'chrome'),
        join(base, entry, 'chrome-linux', 'chrome'),
        join(base, entry, 'chrome-win64', 'chrome.exe'),
        join(base, entry, 'chrome-win', 'chrome.exe'),
      ]) {
        if (existsSync(sub)) found.push(sub);
      }
    }
  }
  return found;
}

function resolveWorkingChromium() {
  const candidates = [
    process.env.AUTOSKILL_CHROMIUM,
    ...findLocalPlaywrightChromes(),
    browserConfig.chrome(),
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) || null;
}

const SNAPSHOT_EXTRACTOR_JS = `(() => {
  const refs = {};
  const lines = [];
  let seq = 1;
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const nodes = document.querySelectorAll('a[href],button,input,select,textarea,[role="button"],[role="switch"],[role="tab"],[role="menuitem"]');
  for (const el of nodes) {
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'hidden' || type === 'file') continue;
    const cs = window.getComputedStyle(el);
    if (el.getClientRects().length === 0 || cs.display === 'none' || cs.visibility === 'hidden') continue;
    const explicitRole = (el.getAttribute('role') || '').trim().split(/\\s+/)[0];
    let role = explicitRole;
    if (!role) {
      if (el.tagName === 'A') role = 'link';
      else if (el.tagName === 'BUTTON') role = 'button';
      else if (el.tagName === 'SELECT') role = 'combobox';
      else if (el.tagName === 'TEXTAREA') role = 'textbox';
      else if (el.tagName === 'INPUT') {
        if (type === 'checkbox') role = 'checkbox';
        else if (type === 'radio') role = 'radio';
        else if (type === 'search') role = 'searchbox';
        else if (type === 'button' || type === 'submit') role = 'button';
        else role = 'textbox';
      }
    }
    if (!role) continue;
    let name = norm(el.getAttribute('aria-label'));
    if (!name && el.labels && el.labels.length) {
      name = norm(Array.from(el.labels).map((l) => l.textContent).join(' '));
    }
    if (!name && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
      name = norm(el.getAttribute('placeholder') || el.getAttribute('title') || el.value);
    }
    if (!name) name = norm(el.textContent || el.getAttribute('title'));
    if (!name) continue;
    const key = 'e' + seq;
    seq += 1;
    const rect = el.getBoundingClientRect();
    refs[key] = {
      role,
      name: name.slice(0, 80),
      ...(el.getAttribute('data-testid') ? { testid: el.getAttribute('data-testid') } : {}),
      box: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
    };
    lines.push('- ' + role + ' "' + name.slice(0, 80) + '" [ref=' + key + ']');
  }
  return { url: window.location.href, snapshot: lines.join('\\n'), refs };
})()`;

function buildRealChromiumAgentScript(nodeExecPath, bridgeUrl) {
  return `#!${nodeExecPath}
import { readFileSync } from 'node:fs';

const VALUE_FLAGS = new Set(['--session', '--executable-path', '--state', '--args', '--allowed-domains']);
const BOOL_FLAGS = new Set(['--headed', '--ignore-https-errors', '--json']);

let session = 'default';
const cmd = [];
const argv = process.argv.slice(2);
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

let stdinText = '';
if (cmd[0] === 'eval' && cmd[1] === '--stdin') {
  stdinText = readFileSync(0, 'utf8');
}

const res = await fetch(${JSON.stringify(`${bridgeUrl}/exec`)}, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    session,
    cmd,
    stdinText,
    sockDir: process.env.AGENT_BROWSER_SOCKET_DIR || '',
  }),
});
const payload = await res.json();
process.stdout.write(JSON.stringify(payload));
process.exit(payload.success ? 0 : 1);
`;
}

async function createPlaywrightAgentBridge(browser, workspace) {
  const sessions = new Map();
  const defaultSockDir = join(workspace, '.local', 'browser-control');

  async function ensureSession(name, sockDir) {
    let entry = sessions.get(name);
    if (!entry) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      entry = { context, page, refs: {} };
      sessions.set(name, entry);
    }
    const dir = sockDir || defaultSockDir;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.pid`), String(process.pid), 'ascii');
    return entry;
  }

  function resolveLocator(page, entry, rawTarget) {
    const token = String(rawTarget || '');
    if (token.startsWith('@')) {
      const refInfo = entry.refs[token.slice(1)];
      if (!refInfo) throw new Error(`Unknown ref ${token}`);
      return page.getByRole(refInfo.role, { name: refInfo.name, exact: true }).first();
    }
    return page.locator(token).first();
  }

  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk.toString('utf8'); });
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
    req.on('end', async () => {
      const reply = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      try {
        const { session, cmd, stdinText, sockDir } = JSON.parse(raw || '{}');
        const op = cmd[0] || '';
        if (op === 'close') {
          const entry = sessions.get(session);
          if (entry) {
            sessions.delete(session);
            await entry.context.close().catch(() => { /* ignore close error */ });
          }
          const pidFile = join(sockDir || defaultSockDir, `${session}.pid`);
          if (existsSync(pidFile)) unlinkSync(pidFile);
          reply(200, { success: true, data: { closed: true } });
          return;
        }
        const entry = await ensureSession(session, sockDir);
        const { page } = entry;

        if (op === 'open' || op === 'goto' || op === 'navigate') {
          await page.goto(cmd[1], { waitUntil: 'networkidle' });
          reply(200, { success: true, data: { url: page.url(), title: await page.title() } });
          return;
        }
        if (op === 'reload') {
          await page.reload({ waitUntil: 'networkidle' });
          reply(200, { success: true, data: { url: page.url() } });
          return;
        }
        if (op === 'set' && cmd[1] === 'viewport') {
          await page.setViewportSize({ width: Number(cmd[2] || 1440), height: Number(cmd[3] || 900) });
          reply(200, { success: true, data: { ok: true } });
          return;
        }
        if (op === 'get') {
          if (cmd[1] === 'url') {
            reply(200, { success: true, data: { url: page.url() } });
            return;
          }
          if (cmd[1] === 'title') {
            reply(200, { success: true, data: { title: await page.title() } });
            return;
          }
          if (cmd[1] === 'count') {
            const cnt = await page.locator(cmd[2]).count();
            reply(200, { success: true, data: { count: cnt } });
            return;
          }
          if (cmd[1] === 'box') {
            const loc = resolveLocator(page, entry, cmd[2]);
            const box = (await loc.boundingBox()) || { x: 0, y: 0, width: 0, height: 0 };
            reply(200, { success: true, data: box });
            return;
          }
        }
        if (op === 'snapshot') {
          const snap = await page.evaluate(SNAPSHOT_EXTRACTOR_JS);
          entry.refs = snap.refs || {};
          reply(200, { success: true, data: snap });
          return;
        }
        if (op === 'eval') {
          const expr = cmd[1] === '--stdin' ? stdinText : String(cmd[1] || '');
          const evaluated = await page.evaluate(expr);
          reply(200, { success: true, data: { result: evaluated } });
          return;
        }
        if (op === 'hover') {
          const loc = resolveLocator(page, entry, cmd[1]);
          await loc.hover({ timeout: 3000 });
          await page.waitForTimeout(40);
          reply(200, { success: true, data: { hovered: true } });
          return;
        }
        if (op === 'click' || op === 'dblclick') {
          const loc = resolveLocator(page, entry, cmd[1]);
          if (op === 'dblclick') await loc.dblclick({ timeout: 1500 });
          else await loc.click({ timeout: 1500 });
          await page.waitForLoadState('networkidle').catch(() => { /* ignore idle timeout */ });
          await page.waitForTimeout(50);
          reply(200, { success: true, data: { clicked: true, url: page.url() } });
          return;
        }
        if (op === 'check' || op === 'uncheck') {
          const loc = resolveLocator(page, entry, cmd[1]);
          if (op === 'check') await loc.check({ timeout: 1500 });
          else await loc.uncheck({ timeout: 1500 });
          reply(200, { success: true, data: { checked: op === 'check' } });
          return;
        }
        if (op === 'fill' || op === 'type') {
          const loc = resolveLocator(page, entry, cmd[1]);
          await loc.fill(String(cmd[2] ?? ''), { timeout: 3000 });
          reply(200, { success: true, data: { filled: true } });
          return;
        }
        if (op === 'select') {
          const loc = resolveLocator(page, entry, cmd[1]);
          await loc.selectOption(String(cmd[2] ?? ''), { timeout: 3000 });
          reply(200, { success: true, data: { selected: true } });
          return;
        }
        if (op === 'upload') {
          const loc = resolveLocator(page, entry, cmd[1]);
          await loc.setInputFiles(cmd.slice(2));
          await page.waitForTimeout(40);
          reply(200, { success: true, data: { uploaded: true } });
          return;
        }
        if (op === 'press') {
          await page.keyboard.press(String(cmd[1] || 'Enter'));
          reply(200, { success: true, data: { pressed: true } });
          return;
        }
        reply(400, { success: false, error: `Unknown command: ${op}` });
      } catch (err) {
        reply(400, { success: false, error: String(err?.message || err) });
      }
    });
  });

  await new Promise((done) => srv.listen(0, '127.0.0.1', done));
  return {
    bridgeUrl: `http://127.0.0.1:${srv.address().port}`,
    isOpen: (name) => sessions.has(name),
    closeAll: async () => {
      for (const entry of sessions.values()) {
        await entry.context.close().catch(() => { /* ignore close error */ });
      }
      sessions.clear();
      await new Promise((done) => {
        srv.close(() => done());
        srv.closeIdleConnections?.();
      });
    },
  };
}

function seedThousandPageEnterpriseHistory(workspace, projectId, studioOrigin) {
  const globalMenus = [
    '工作台概览',
    '智能体管理',
    '模型仓库',
    '数据标注中心',
    '评测基准库',
    '提示词模板',
    '账单与配额',
    '租户与权限',
  ];
  const historicalModules = [
    ['overview', '工作台概览'],
    ['models', '模型仓库'],
    ['labeling', '数据标注中心'],
    ['benchmarks', '评测基准库'],
    ['prompts', '提示词模板'],
    ['billing', '账单与配额'],
    ['tenants', '租户与权限'],
    ['orders', '订单管理'],
    ['invoices', '发票中心'],
    ['audit', '审计日志'],
    ['webhooks', 'Webhook推送'],
    ['datasets', '数据集管理'],
    ['pipelines', '训练流水线'],
    ['clusters', '算力集群'],
    ['alerts', '监控告警'],
    ['members', '成员与部门'],
    ['roles', '角色权限'],
    ['keys', 'API密钥'],
    ['quotas', '额度审批'],
    ['notices', '站内通知'],
  ];

  paths.withWorkspace(workspace, () => {
    for (const [slug, modName] of historicalModules) {
      const refs = {};
      globalMenus.forEach((menu, idx) => {
        refs[`g${idx}`] = { role: 'menuitem', name: menu };
      });
      refs.b1 = { role: 'button', name: `新建${modName}` };
      refs.b2 = { role: 'searchbox', name: `搜索${modName}` };
      refs.b3 = { role: 'button', name: `导出${modName}` };
      observedTestIds.recordObservedControls(
        projectId,
        `${studioOrigin}/${slug}.html`,
        refs,
        { root: workspace, session: `hist-sess-${slug}` },
      );
    }

    const seededCases = [];
    historicalModules.slice(0, 15).forEach(([slug, modName], idx) => {
      const id = `TC-HIST-${String(idx + 1).padStart(3, '0')}`;
      const c = builder.ui_case(id, `${modName}列表基础巡检`, {
        start_url: `/${slug}.html`,
        actions: [{ action: 'goto', url: `/${slug}.html` }],
        assertions: [{ assertion: 'visible', locators: [{ by: 'css', value: 'body' }] }],
      });
      c.module = modName;
      seededCases.push(c);
    });
    const agentExisting = builder.ui_case('TC-HIST-099', '智能体管理首页可达性基线', {
      start_url: '/',
      actions: [{ action: 'goto', url: '/' }],
      assertions: [{ assertion: 'contains', locators: [{ by: 'css', value: 'h1' }], expected: '智能体管理' }],
    });
    agentExisting.module = '智能体管理';
    seededCases.push(agentExisting);
    projects.saveCases(projectId, seededCases, workspace);
  });
}

test('Swarm full lifecycle E2E: thousand-page scope isolation, discover playbooks, progressive plan.append across 3 tiers, obscured checkbox fallback, cold replay publication, and auto-close', async (t) => {
  const chromePath = resolveWorkingChromium();
  assert.ok(chromePath, 'Playwright Chromium binary is required for Swarm E2E verification');

  const execTempBase = join(homedir(), '.cache', 'autoskill-test-sandboxes');
  mkdirSync(execTempBase, { recursive: true });
  const workspace = mkdtempSync(join(execTempBase, 'swarm-e2e-'));
  const uploadFixturesDir = join(workspace, 'upload-fixtures');
  mkdirSync(uploadFixturesDir, { recursive: true });
  const badExeFile = join(uploadFixturesDir, 'malware.exe');
  const validDocFile = join(uploadFixturesDir, 'agent-sop.txt');
  writeFileSync(badExeFile, 'MZ-mock-executable', 'utf8');
  writeFileSync(validDocFile, 'Standard operating procedure for Agent Studio Swarm E2E.', 'utf8');

  const studioServer = await makeStudioServer(0, '127.0.0.1');
  const studioOrigin = `http://127.0.0.1:${studioServer.serverPort}`;

  const liveBrowser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  const agentBridge = await createPlaywrightAgentBridge(liveBrowser, workspace);

  const binDir = join(workspace, '.agent-bin');
  mkdirSync(binDir, { recursive: true });
  const agentBinPath = join(binDir, 'agent-browser');
  writeFileSync(agentBinPath, buildRealChromiumAgentScript(process.execPath, agentBridge.bridgeUrl), 'utf8');
  chmodSync(agentBinPath, 0o755);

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
  process.env.AUTOSKILL_AGENT_BROWSER = agentBinPath;
  process.env.AUTOSKILL_CHROMIUM = chromePath;
  process.env.AUTOSKILL_HEADED = '0';
  process.env.AUTOSKILL_QUEUE_IDLE_SECONDS = '0.1';

  let app;
  const apiServer = createServer((req, res) => {
    paths.withWorkspace(workspace, () => {
      void app.handle(req, res);
    });
  });
  await new Promise((done) => apiServer.listen(0, '127.0.0.1', done));
  const apiPort = apiServer.address().port;
  const apiOrigin = `http://127.0.0.1:${apiPort}`;
  app = paths.withWorkspace(workspace, () => createApp(apiPort, { startWorker: false, role: 'dev' }));
  const teardownApp = await paths.withWorkspace(workspace, () => app.lifespan());

  const localDir = paths.localPath(workspace);
  mkdirSync(localDir, { recursive: true });
  const releaseWorkerLock = tryLock(join(localDir, 'queue-worker.lock'), true);
  assert.equal(typeof releaseWorkerLock, 'function');
  writeFileSync(join(localDir, 'queue-worker.json'), JSON.stringify({ pid: process.pid, token: 'swarm-in-proc' }), 'utf8');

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
  }, 30);
  poller.unref();

  t.after(async () => {
    stopped = true;
    clearInterval(poller);
    if (activeDrain) await activeDrain.catch(() => { /* ignore drain error */ });
    await new Promise((done) => {
      apiServer.close(() => done());
      apiServer.closeIdleConnections?.();
    });
    await paths.withWorkspace(workspace, () => teardownApp());
    releaseWorkerLock();
    await agentBridge.closeAll();
    await liveBrowser.close();
    await new Promise((done) => {
      studioServer.close(() => done());
      studioServer.closeIdleConnections?.();
    });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
    }
    await rm(workspace, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  const project = paths.withWorkspace(workspace, () => {
    const created = projects.create('企业千页门户', studioOrigin, '企业级门户测试项目', 'enterprise-portal', workspace);
    projects.updateProject(created.id, { timeout_seconds: 8 }, workspace);
    return created;
  });
  seedThousandPageEnterpriseHistory(workspace, project.id, studioOrigin);

  const hostSession = 'dsh-swarm-01';
  const service = new HostService({ workspace, origin: apiOrigin }, { runtimeContext: 'swarm-rt-01' });
  const tools = Object.fromEntries(toolDefinitions(service).map((d) => [d.name, d]));
  const dshAgent = { session: { id: hostSession, surface: { nodes: [] }, eventAt: (node) => node } };
  const execCtx = () => ({ agent: dshAgent, signal: new AbortController().signal });

  const scopedCtx = paths.withWorkspace(workspace, () => (
    taskContext.withSession(hostSession, () => contextService.context(project.id, {
      prompt: '测试智能体管理功能，覆盖创建上传、配置编排与渠道发布全流程',
      targetUrl: `${studioOrigin}/`,
    }))
  ));
  assert.equal(scopedCtx.target_scope.total_project_cases, 16);
  assert.equal(scopedCtx.target_scope.omitted_unrelated_cases, 15);
  assert.equal(scopedCtx.cases.length, 1);
  assert.equal(scopedCtx.cases[0].id, 'TC-HIST-099');
  assert.ok(scopedCtx.target_scope.scope_fence_rule);

  const openOut = await tools.autoskill_browser.execute({ args: ['open', `${studioOrigin}/`] }, execCtx());
  const openRender = tools.autoskill_browser.output.render({ args: ['open', `${studioOrigin}/`] }, openOut)[0].text;
  assert.match(openRender, /\[步骤状态\] 项目:enterprise-portal/);

  await tools.autoskill_browser.execute({ args: ['snapshot', '-i'] }, execCtx());
  const activeCtxAfterSnap = await service.context(dshAgent);
  const activeTaskSess = activeCtxAfterSnap.binding.task_session_id;
  const isolatedObserved = observedTestIds.loadObservedControls(project.id, {
    root: workspace,
    session: activeTaskSess,
  });
  assert.deepEqual(Object.keys(isolatedObserved.controls), ['/'], '20 historical modules must not leak into active DSH session');
  assert.ok(isolatedObserved.global_chrome_controls.length >= 8, '8 global portal menus must be recognized as global chrome');
  const discList = await tools.autoskill_browser.execute({ args: ['discover'] }, execCtx());
  assert.equal(discList.ok, true);
  assert.equal(discList.data.summary.global_nav_count, 8);
  assert.ok(discList.data.summary.custom_clickable_count >= 3, 'must discover non-ARIA .version-tab clickables');
  assert.ok(discList.data.summary.hover_revealed_count >= 2, 'must hover .agent-card and reveal hidden card-actions');

  await tools.autoskill_browser.execute({ args: ['click', 'css=#open-create-modal'] }, execCtx());
  const discModal = await tools.autoskill_browser.execute({ args: ['discover'] }, execCtx());
  assert.equal(discModal.data.summary.file_input_count, 1, 'must discover hidden 1x1 #knowledge-file upload input');
  const tier1PlaybookIds = discModal.data.required_playbooks.map((p) => p.id);
  assert.ok(tier1PlaybookIds.includes('file_upload_matrix'));
  assert.ok(tier1PlaybookIds.includes('form_input_validation'));
  assert.ok(tier1PlaybookIds.includes('hover_and_full_lifecycle'));
  await tools.autoskill_browser.execute({ args: ['click', 'css=#cancel-create'] }, execCtx());

  const tier1PlanRes = await tools.autoskill_task.execute({
    operation: 'plan.write',
    request_id: 'req-tier1-plan',
    payload: {
      features: [
        {
          id: 'F01',
          module: '智能体管理',
          name: '列表检索与创建智能体上传校验',
          kind: 'flow',
          route: '/',
          controls: ['创建智能体', '智能体名称', '所属领域', '功能简介', '确认创建', '取消', '清除', '按智能体名称搜索', '去配置', '去发布', '停用', '删除'],
          scenarios: [
            { id: 'F01-S1', type: 'invalid', name: '上传非法exe后缀与必填名称留空拦截' },
            { id: 'F01-S2', type: 'normal', name: '上传合法知识文档并创建智能体自动跳转配置页' },
          ],
        },
      ],
      cases: [
        {
          id: 'TC-001',
          feature_id: 'F01',
          scenario_id: 'F01-S1',
          module: '智能体管理',
          title: '创建智能体上传非法exe后缀与空名称拦截',
          priority: 'P0',
          preconditions: '已打开智能体管理列表页',
          steps: '1. 点击创建智能体\n2. 上传 malware.exe 校验格式报错\n3. 不填名称点击确认创建校验必填报错',
          expected: '提示不支持的文件格式，且提示智能体名称不能为空',
        },
        {
          id: 'TC-002',
          feature_id: 'F01',
          scenario_id: 'F01-S2',
          module: '智能体管理',
          title: '上传合法知识文档创建智能体并进入配置编排页',
          priority: 'P0',
          preconditions: '已打开智能体管理列表页',
          steps: '1. 点击创建智能体\n2. 填写动态名称、领域、简介并上传 agent-sop.txt\n3. 点击确认创建',
          expected: '创建成功并自动跳转到配置编排子页 /config.html',
        },
      ],
      out_of_scope: [
        { target: '搜索智能体名称或简介', reason: '检索框在列表巡检基线覆盖' },
        { target: 'safe_delete_confirmation', reason: '默认保留业务测试数据，不执行删除清理' },
      ],
    },
  }, execCtx());
  assert.equal(tier1PlanRes.request_state, 'completed', JSON.stringify(tier1PlanRes));
  assert.equal(tier1PlanRes.data.cases, 2);
  assert.ok(tier1PlanRes.data.playbook_audit, 'plan.write must return playbook_audit against discovered controls');

  await tools.autoskill_browser.execute({ args: ['open', `${studioOrigin}/#billing`] }, execCtx());
  const horizOut = await tools.autoskill_browser.execute({ args: ['snapshot', '-i'] }, execCtx());
  const horizText = tools.autoskill_browser.output.render({ args: ['snapshot', '-i'] }, horizOut)[0].text;
  assert.equal(horizText.includes('检测到进入新子页'), false, 'horizontal unrelated route must NOT trigger unplanned_route');

  await tools.autoskill_browser.execute({ args: ['open', `${studioOrigin}/`] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', 'css=#open-create-modal'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['upload', 'css=#knowledge-file', badExeFile] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['assert', 'contains', 'css=#upload-error', '不支持'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', 'css=#confirm-create'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['assert', 'contains', 'css=#create-error', '不能为空'] }, execCtx());

  const sub1 = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 'req-sub-tc001',
    payload: {
      title: '创建智能体上传非法exe后缀与空名称拦截',
      plan: 'TC-001',
      no_login: true,
      wait_seconds: 25,
    },
  }, execCtx());
  assert.equal(sub1.request_state, 'completed', JSON.stringify(sub1));
  assert.deepEqual(sub1.data.published_ids, ['TC-UI-001']);
  assert.equal(sub1.data.step_status.executed_cases, 1);

  await tools.autoskill_browser.execute({ args: ['open', `${studioOrigin}/`] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', 'css=#open-create-modal'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['fill', 'css=#agent-name', 'Swarm质检助手_{{random:6}}'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['select', 'css=#agent-domain', '智能制造域'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['fill', 'css=#agent-desc', 'Swarm端到端多智能体联合验收测试'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['upload', 'css=#knowledge-file', validDocFile] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['assert', 'contains', 'css=#file-preview-name', 'agent-sop.txt'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', 'css=#confirm-create'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['assert', 'contains', 'css=#config-status-badge', '草稿'] }, execCtx());

  const discConfig = await tools.autoskill_browser.execute({ args: ['discover'] }, execCtx());
  const configStepText = tools.autoskill_browser.output.render({ args: ['discover'] }, discConfig)[0].text;
  assert.match(configStepText, /检测到进入新子页\(\/config\.html\)/, 'vertical sub-page /config.html MUST trigger unplanned_route hint');
  assert.match(configStepText, /plan\.append/);

  const sub2 = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 'req-sub-tc002',
    payload: {
      title: '上传合法知识文档创建智能体并进入配置编排页',
      plan: 'TC-002',
      no_login: true,
      wait_seconds: 25,
    },
  }, execCtx());
  assert.equal(sub2.request_state, 'completed', JSON.stringify(sub2));
  assert.deepEqual(sub2.data.published_ids, ['TC-UI-002']);

  const appendConfigRes = await tools.autoskill_task.execute({
    operation: 'plan.append',
    request_id: 'req-append-config',
    payload: {
      features: [
        {
          id: 'F02',
          module: '智能体管理',
          name: '配置编排与调试预览',
          kind: 'flow',
          route: '/config.html',
          controls: ['请输入系统提示词，约束回答风格、领域边界与输出格式...', '知识库检索开关', '保存配置', '调试问题输入框', '发送', '进入发布页'],
          scenarios: [
            { id: 'F02-S1', type: 'normal', name: '修改提示词与检索开关并保存配置及发送调试对话' },
            { id: 'F02-S2', type: 'invalid', name: '调试消息留空点击发送不产生脏消息拦截' },
          ],
        },
      ],
      cases: [
        {
          id: 'TC-003',
          feature_id: 'F02',
          scenario_id: 'F02-S1',
          covers: ['F02-S1', 'F02-S2'],
          module: '智能体管理',
          title: '配置页保存系统提示词切换知识库开关并完成调试对话',
          priority: 'P0',
          preconditions: '已进入智能体配置编排页',
          steps: '1. 切换知识库检索开关并填写系统提示词\n2. 点击保存配置\n3. 发送调试消息并点击去发布',
          expected: '提示配置已保存，调试窗口返回响应，并进入渠道发布页',
        },
      ],
    },
  }, execCtx());
  assert.equal(appendConfigRes.request_state, 'completed', JSON.stringify(appendConfigRes));
  assert.equal(appendConfigRes.data.cases, 3);
  assert.equal(appendConfigRes.data.executed_cases, 2, 'plan.append must preserve TC-001 and TC-002 passed statuses');
  assert.equal(appendConfigRes.data.step_status.unplanned_route, undefined, 'plan.append must clear unplanned_route for /config.html');

  const configUrlRes = await tools.autoskill_browser.execute({ args: ['get', 'url'] }, execCtx());
  const activeConfigUrl = configUrlRes.data.url;
  assert.match(activeConfigUrl, /\/config\.html\?id=app-\d+/);

  await tools.autoskill_browser.execute({ args: ['open', activeConfigUrl] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', 'css=#knowledge-switch'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', 'css=#knowledge-switch'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['fill', 'css=#system-prompt', '你是产线高级质检顾问，输出结构化排查步骤。'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', 'css=#save-config'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['assert', 'contains', 'css=#config-notice', '配置已保存'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['fill', 'css=#debug-input', '请检查A3工位焊点异常'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', 'css=#debug-send'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['assert', 'contains', 'css=#debug-messages', '已收到您的调试消息'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', 'css=#go-publish'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['assert', 'visible', 'css=#confirm-publish'] }, execCtx());

  const discPublish = await tools.autoskill_browser.execute({ args: ['discover'] }, execCtx());
  const publishStepText = tools.autoskill_browser.output.render({ args: ['discover'] }, discPublish)[0].text;
  assert.match(publishStepText, /检测到进入新子页\(\/publish\.html\)/, 'vertical sub-page /publish.html MUST trigger unplanned_route hint');

  const sub3 = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 'req-sub-tc003',
    payload: {
      title: '配置页保存系统提示词切换知识库开关并完成调试对话',
      plan: 'TC-003',
      no_login: true,
      wait_seconds: 25,
    },
  }, execCtx());
  assert.equal(sub3.request_state, 'completed', JSON.stringify(sub3));
  assert.deepEqual(sub3.data.published_ids, ['TC-UI-003']);

  const appendPublishRes = await tools.autoskill_task.execute({
    operation: 'plan.append',
    request_id: 'req-append-publish',
    payload: {
      features: [
        {
          id: 'F03',
          module: '智能体管理',
          name: '渠道发布与列表悬停停用启用全状态闭环',
          kind: 'flow',
          route: '/publish.html',
          controls: ['发布版本号', '版本更新说明', 'Web网页端', 'API接口调用', '确认发布', '停用', '启用'],
          scenarios: [
            { id: 'F03-S1', type: 'invalid', name: '未勾选渠道直接发布拦截' },
            { id: 'F03-S2', type: 'normal', name: '勾选隐藏0x0渠道复选框完成发布并在列表悬停停用与重新启用' },
          ],
        },
      ],
      cases: [
        {
          id: 'TC-004',
          feature_id: 'F03',
          scenario_id: 'F03-S1',
          covers: ['F03-S1', 'F03-S2'],
          module: '智能体管理',
          title: '发布渠道必选校验、隐藏复选框勾选上架与列表悬停停用启用闭环',
          priority: 'P0',
          preconditions: '已进入智能体发布上架页',
          steps: '1. 未选渠道点击确认发布验证拦截\n2. 点击勾选 0x0 Web网页端渠道并填写版本号确认发布\n3. 返回列表悬停卡片点击停用，再悬停点击启用',
          expected: '未选渠道时拦截提示；发布后状态为已发布，悬停停用变为已停用，重新启用恢复已发布',
        },
      ],
    },
  }, execCtx());
  assert.equal(appendPublishRes.request_state, 'completed', JSON.stringify(appendPublishRes));
  assert.equal(appendPublishRes.data.cases, 4);
  assert.equal(appendPublishRes.data.executed_cases, 3);

  const publishUrlRes = await tools.autoskill_browser.execute({ args: ['get', 'url'] }, execCtx());
  const activePublishUrl = publishUrlRes.data.url;
  assert.match(activePublishUrl, /\/publish\.html\?id=app-\d+/);
  const publishedAppId = new URL(activePublishUrl).searchParams.get('id');
  assert.ok(publishedAppId);
  const cardSel = `.agent-card[data-app-id="${publishedAppId}"]`;

  await tools.autoskill_browser.execute({ args: ['open', activePublishUrl] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['fill', 'css=#release-version', 'v1.2.0'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['fill', 'css=#release-notes', '首发上线质检协同能力'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', 'css=#confirm-publish'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['assert', 'contains', 'css=#publish-error', '至少勾选 1 个发布渠道'] }, execCtx());

  const obscuredCheckboxClick = await tools.autoskill_browser.execute({
    args: ['click', 'css=input[name="channel"][value="web"]'],
  }, execCtx());
  assert.equal(obscuredCheckboxClick.ok, true);
  assert.ok(obscuredCheckboxClick.data.fallback, 'obscured 0x0 input[type=checkbox] must succeed via fallbackDomToggleClick');

  await tools.autoskill_browser.execute({ args: ['click', 'css=#confirm-publish'] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['assert', 'visible', `css=${cardSel}`] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['hover', `css=${cardSel}`] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', `css=${cardSel} .action-disable`] }, execCtx());
  await tools.autoskill_browser.execute({
    args: ['assert', 'contains', `css=${cardSel} .status-badge`, '已停用'],
  }, execCtx());
  await tools.autoskill_browser.execute({ args: ['hover', `css=${cardSel}`] }, execCtx());
  await tools.autoskill_browser.execute({ args: ['click', `css=${cardSel} .action-enable`] }, execCtx());
  await tools.autoskill_browser.execute({
    args: ['assert', 'contains', `css=${cardSel} .status-badge`, '已发布'],
  }, execCtx());

  const sub4 = await tools.autoskill_task.execute({
    operation: 'case.submit',
    request_id: 'req-sub-tc004',
    payload: {
      title: '发布渠道必选校验、隐藏复选框勾选上架与列表悬停停用启用闭环',
      plan: 'TC-004',
      no_login: true,
      wait_seconds: 30,
    },
  }, execCtx());
  assert.equal(sub4.request_state, 'completed', JSON.stringify(sub4));
  assert.deepEqual(sub4.data.published_ids, ['TC-UI-004']);
  assert.equal(sub4.data.step_status.design_cases, 4);
  assert.equal(sub4.data.step_status.executed_cases, 4);
  assert.equal(sub4.data.step_status.gate, 'VERIFIED');
  assert.equal(sub4.data.step_status.can_stop, true);
  assert.equal(sub4.data.step_status.browser_auto_closed, true, 'browser MUST auto-close immediately upon VERIFIED');
  assert.equal(sub4.data.step_status.browser_open, false);

  const shownPlan = paths.withWorkspace(workspace, () => (
    taskContext.withSession(hostSession, () => plan.show({ projectId: project.id, strict: true, root: workspace }))
  ));
  assert.equal(shownPlan.execution_gate, 'COMPLETE');
  assert.equal(shownPlan.can_claim_done, true);
  assert.equal(shownPlan.cases.length, 4);
  assert.ok(shownPlan.cases.every((c) => c.status === '通过'));
  assert.deepEqual(shownPlan.visited_routes.sort(), ['/', '/config.html', '/publish.html']);

  const deliveryExcel = appendPublishRes.data.delivery_excel;
  assert.ok(deliveryExcel && existsSync(deliveryExcel), '14-column delivery Excel must exist on disk');
  const book = loadWorkbook(deliveryExcel);
  try {
    const sheet = book.getSheet('功能测试用例');
    const validated = validateSheet(sheet, { expectedCases: 4 });
    assert.equal(validated.ok, true, `14-column Excel validation failed: ${validated.errors.join('; ')}`);
  } finally {
    book.close();
  }
});
