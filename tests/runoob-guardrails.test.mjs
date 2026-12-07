import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';
import * as cli from '../skills/autoskill/app/autoskill/cli.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as plan from '../skills/autoskill/app/autoskill/plan.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as qaCli from '../skills/autoskill/app/autoskill/qa-cli.mjs';
import * as session from '../skills/autoskill/app/autoskill/recorder/session.mjs';
import * as taskContext from '../skills/autoskill/app/autoskill/task-context.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
  });
}

function writePlanCases(root, projectId, rows) {
  const planFile = join(root, 'plan-cases.json');
  writeFileSync(planFile, JSON.stringify(rows), 'utf8');
  return plan.write(projectId, planFile, { delivery: false, root });
}

function makeFakeSvg(width = 849, height = 412) {
  return `<svg id="rag-flow" xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" style="display:block">`
    + `<rect width="${width}" height="${height}" fill="#f4f6f8"/><text x="20" y="40">RAG Flow</text></svg>`;
}

function renderRunoobFixture(reqUrl) {
  const parsed = new URL(reqUrl, 'http://127.0.0.1');
  const q = parsed.searchParams.get('s') || '';
  if (parsed.pathname === '/' && !q) {
    return '<!doctype html><html><head><title>菜鸟教程</title></head><body>'
      + '<form action="/"><input id="s" name="s" type="search" placeholder="搜索..."></form>'
      + '<nav><a href="/html">HTML 教程</a><a href="/python">Python 教程</a></nav>'
      + '</body></html>';
  }
  if (parsed.pathname === '/' && q.toUpperCase() === 'AI') {
    return '<!doctype html><html><head><title>搜索 AI</title></head><body>'
      + '<form action="/"><input id="s" name="s" type="search" placeholder="搜索..."></form>'
      + '<h1>AI 搜索结果</h1>'
      + '<ul class="results">'
      + '<li><a href="/ai-course">AI（人工智能）教程</a></li>'
      + '<li><a href="/ai-agent">AI Agent（智能体）</a></li>'
      + '<li><a href="/search?s=RAG">RAG 搜索入口</a></li>'
      + '</ul></body></html>';
  }
  if (parsed.pathname === '/ai-course') {
    return '<!doctype html><html><head><title>AI（人工智能）教程</title></head><body>'
      + '<h1>AI（人工智能）教程</h1>'
      + '<a href="/ai-rag-approx">RAG 检索增强生成入门教程</a>'
      + '</body></html>';
  }
  if (parsed.pathname === '/ai-rag-approx') {
    return '<!doctype html><html><head><title>RAG 检索增强生成入门教程</title></head><body>'
      + '<h1>RAG 检索增强生成入门教程</h1>'
      + '<h2>RAG 的完整工作流程</h2>'
      + '<p>这里是近似教程页面的工作流程描述。</p>'
      + '</body></html>';
  }
  if (parsed.pathname === '/ai-agent') {
    return '<!doctype html><html><head><title>AI Agent（智能体）</title></head><body>'
      + '<h1>AI Agent（智能体）</h1>'
      + '<a href="/ai-agent-rag">RAG 知识检索</a>'
      + '</body></html>';
  }
  if (parsed.pathname === '/ai-agent-rag') {
    return '<!doctype html><html><head><title>RAG 知识检索</title></head><body>'
      + '<h1>RAG 知识检索</h1>'
      + '<h2>RAG 的完整请求流程</h2>'
      + makeFakeSvg(849, 412)
      + '</body></html>';
  }
  if (parsed.pathname === '/dynamic-tab') {
    return '<!doctype html><html><head><title>动态展开页</title></head><body>'
      + '<button id="reveal-btn" onclick="document.getElementById(\'hidden-flow\').hidden=false">展开完整流程</button>'
      + '<section id="hidden-flow" hidden><h2>RAG 的完整请求流程</h2><p>动态展开后可见。</p></section>'
      + '</body></html>';
  }
  if (parsed.pathname === '/tall-page') {
    return '<!doctype html><html><head><title>超长文章容器</title></head><body>'
      + '<div id="giant-article" style="width:900px;height:5000px;background:#eee;">'
      + '<h1>超长容器</h1>'
      + makeFakeSvg(600, 3600)
      + '</div></body></html>';
  }
  return '<!doctype html><html><head><title>404</title></head><body>Not found</body></html>';
}

async function handleBridgeGet(page, cdpUrl, sub) {
  if (sub === 'cdp-url') return { cdpUrl };
  if (sub === 'url') return { url: page.url() };
  return { title: await page.title() };
}

async function handleBridgeScreenshot(page, args) {
  const outArg = args.find((a) => !a.startsWith('-'));
  const dirIdx = args.indexOf('--screenshot-dir');
  const dir = dirIdx !== -1 ? args[dirIdx + 1] : tmpdir();
  const outPath = outArg?.includes('capture') ? outArg : join(dir, 'shot.png');
  await page.screenshot({ path: outPath, fullPage: args.includes('--full') });
  return { path: outPath };
}

async function handleBridgeCommand(page, cdpUrl, targetId, { args, stdinText }) {
  const op = args[0];
  if (op === 'get') return handleBridgeGet(page, cdpUrl, args[1]);
  if (op === 'tab' && args[1] === 'list') {
    return { tabs: [{ tabId: 'tab-1', targetId, active: true, url: page.url(), title: await page.title() }] };
  }
  if (op === 'open') {
    await page.goto(args[1], { waitUntil: 'domcontentloaded' });
    return { url: page.url() };
  }
  if (op === 'set' && args[1] === 'viewport') {
    await page.setViewportSize({ width: Number(args[2]), height: Number(args[3]) });
    return { ok: true };
  }
  if (op === 'eval') return { result: await page.evaluate(stdinText || 'null') };
  if (op === 'press') {
    await page.keyboard.press(args[1]);
    await page.waitForLoadState('domcontentloaded').catch(() => null);
    return { ok: true };
  }
  if (op === 'snapshot') {
    if (args.includes('--delta') && !args.includes('--full')) {
      return {
        delta: '- link "AI（人工智能）教程" [ref=e2]',
        refs: { e2: { role: 'link', name: 'AI（人工智能）教程' } },
      };
    }
    return { snapshot: '- document', refs: { e1: { role: 'textbox', name: '搜索' } } };
  }
  if (op === 'screenshot') return handleBridgeScreenshot(page, args);
  return { ok: true };
}

function buildBridgeAgentSource(bridgeUrl) {
  const syncFetch = [
    'const [url, payload] = process.argv.slice(1);',
    'const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: payload });',
    'process.stdout.write(await res.text());',
  ].join(' ');
  return `
    import { execFileSync } from 'node:child_process';
    export class AgentError extends Error { constructor(m) { super(m); this.name = 'AgentError'; } }
    export const LAUNCH_SIGNS = [];
    export function launchProblem(e) { return String(e?.message ?? e); }
    export function launchArgs() { return []; }
    export const launch_problem = launchProblem;
    export const launch_args = launchArgs;
    export function call(_session, args, { stdinText = null } = {}) {
      const out = execFileSync(${JSON.stringify(process.execPath)}, ['--input-type=module', '-e', ${JSON.stringify(syncFetch)}, ${JSON.stringify(bridgeUrl)}, JSON.stringify({ args, stdinText })], { encoding: 'utf8', windowsHide: true });
      const parsed = JSON.parse(out);
      if (parsed.error) throw new AgentError(parsed.error);
      return parsed.data;
    }
  `;
}

function runChildScenario(env, scriptBody) {
  return new Promise((resolveChild, rejectChild) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', scriptBody], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.once('exit', (code) => {
      if (code !== 0) {
        rejectChild(new Error(`Child exited with ${code}:\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`));
        return;
      }
      resolveChild(JSON.parse(stdout.trim().split('\n').at(-1)));
    });
  });
}

test('qaCli.start auto-binds 1-case plans, rejects multi-case without --plan, and qaCli.verify blocks whole-page selectors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-runoob-unit-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  try {
    await paths.withWorkspace(root, async () => {
      database.init(root);
      await taskContext.withSession('runoob-unit-sess', async () => {
        const pid = projects.create('RunoobUnit', 'https://runoob.example', '', 'runoob-unit', root).id;
        writePlanCases(root, pid, [
          { id: 'TC-001', module: 'RAG', title: 'Case 1', expected: 'RAG 的完整请求流程' },
          { id: 'TC-002', module: 'RAG', title: 'Case 2', expected: 'Other flow' },
        ]);
        const doneSheetPlanMod = {
          ...plan,
          show: (opts) => {
            const sheet = plan.show(opts);
            return { ...sheet, cases: sheet.cases.map((r) => ({ ...r, status: '通过' })) };
          },
        };
        await assert.rejects(
          () => qaCli.start(pid, { noLogin: true, planMod: doneSheetPlanMod }),
          (err) => err instanceof session.RecordError && err.message.includes('--plan <用例编号>'),
        );

        const singlePid = projects.create('RunoobSingle', 'https://single.example', '', 'runoob-single', root).id;
        await taskContext.withSession('runoob-single-sess', async () => {
          writePlanCases(root, singlePid, [
            { id: 'TC-SOLO', module: 'RAG', title: 'Solo RAG', expected: 'RAG 的完整请求流程' },
          ]);
          // Passing a non-existent planCase checks auto-bind did NOT happen when explicit --plan is provided.
          await assert.rejects(
            () => qaCli.start(singlePid, { planCase: 'TC-MISSING', noLogin: true, planMod: plan }),
            (err) => err instanceof session.RecordError && err.message.includes('TC-SOLO'),
          );
        });

        for (const badTarget of ['body', 'html', 'css=body', 'css=html > body', 'xpath=//body[1]']) {
          await assert.rejects(
            () => qaCli.verify({ contains: ['RAG 的完整请求流程'], screenshot: badTarget }),
            (err) => err instanceof session.RecordError && err.code === 'screenshot_whole_page_selector',
          );
        }
      });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('session.stop and qaCli.finish preserve module/category/planCase and default candidate replay to headless', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-runoob-stop-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  const prevHeaded = process.env.AUTOSKILL_HEADED;
  delete process.env.AUTOSKILL_HEADED;
  try {
    await paths.withWorkspace(root, async () => {
      database.init(root);
      await taskContext.withSession('runoob-stop-sess', async () => {
        const pid = projects.create('RunoobStop', 'https://runoob.example', '', 'runoob-stop', root).id;
        writePlanCases(root, pid, [
          { id: 'TC-001', module: 'RAG模块', title: 'RAG 知识检索', expected: 'RAG 的完整请求流程' },
        ]);
        const sheet = plan.show({ recording: true, root });
        mkdirSync(session.recordingDir(), { recursive: true });
        const baseRec = {
          project_id: pid,
          session_id: 'runoob-stop-sess',
          started_at: database.now(),
          start_url: '/',
          steps: [
            { action: 'click', locators: [{ by: 'css', value: '#go' }] },
            { assertion: 'contains', locators: [{ by: 'css', value: 'body' }], expected: 'RAG 的完整请求流程', oracle: { source: 'explicit' }, recording_result: { passed: true } },
          ],
          refs: {},
          secrets: [],
          used_login: false,
          as_login: false,
          setup_cases: [],
          rand: 'a1b2c3',
          plan_at_start: sheet,
          headed: true,
        };
        const recordedHeaded = [];
        const stubCapture = {
          start: async () => null,
          stop: async () => ({ source: 'cdp_network', entries: [], available: false }),
          discard: () => null,
        };
        const stubAgent = {
          call: () => null,
        };
        const candUrl = pathToFileURL(join(ROOT, 'skills/autoskill/app/autoskill/candidate-publication.mjs')).href;
        const candRealUrl = `${candUrl}?real=1`;
        const candStub = [
          `export { identity, read, nextCaseId, next_case_id, unresolvedCredentials, stage, publish, publishAuth, completeRun, receipt, pendingCompletions, designBindings, bindRun } from ${JSON.stringify(candRealUrl)};`,
          'export async function queue(cid, opts) {',
          '  globalThis.__CAPTURED_HEADED__.push(opts.headed);',
          '  return { candidate_id: cid, batch_id: "b1", run_id: null, run_ids: [], status: "complete", complete: true, published_ids: [], unpublished: {} };',
          '}',
        ].join('\n');
        const loaderCode = [
          'export async function load(url, ctx, nextLoad) {',
          '  if (url.endsWith("/recorder/agent.mjs")) return { format: "module", shortCircuit: true, source: "export function call() { return null; } export class AgentError extends Error {} export const LAUNCH_SIGNS = []; export function launchProblem(e){return String(e);} export function launchArgs(){return [];} export const launch_problem=launchProblem; export const launch_args=launchArgs;" };',
          '  if (url.endsWith("/recorder/capture.mjs")) return { format: "module", shortCircuit: true, source: "export async function stop(){ return { source:\\"cdp_network\\", entries:[], available:false }; } export function discard(){}" };',
          `  if (url === ${JSON.stringify(candUrl)}) return { format: "module", shortCircuit: true, source: ${JSON.stringify(candStub)} };`,
          '  return nextLoad(url, ctx);',
          '}',
        ].join('\n');
        void stubCapture;
        void stubAgent;
        void recordedHeaded;
        const recPath = join(session.recordingDir(), 'recording.json');
        writeFileSync(recPath, JSON.stringify(baseRec), 'utf8');

        const childOut = await runChildScenario({ AUTOSKILL_WORKSPACE: root, AUTOSKILL_CASE_SKILL: plan._folder(root) }, `
          import { register } from 'node:module';
          import { writeFileSync } from 'node:fs';
          globalThis.__CAPTURED_HEADED__ = [];
          register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(loaderCode)}));
          const qaCli = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'skills/autoskill/app/autoskill/qa-cli.mjs')).href)});
          const session = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'skills/autoskill/app/autoskill/recorder/session.mjs')).href)});
          const taskContext = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'skills/autoskill/app/autoskill/task-context.mjs')).href)});
          const candPub = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'skills/autoskill/app/autoskill/candidate-publication.mjs')).href)});
          const res1 = await taskContext.withSession('runoob-stop-sess', () => qaCli.finish({
            title: 'RAG 知识检索',
            module: 'AI Agent',
            category: '黑盒验收',
            planCase: 'TC-001',
          }));
          const cand1 = candPub.read(res1.candidate_id);
          writeFileSync(${JSON.stringify(recPath)}, JSON.stringify({ ...${JSON.stringify(baseRec)}, started_at: '2026-12-06T00:00:01Z' }), 'utf8');
          const res2 = await taskContext.withSession('runoob-stop-sess', () => session.stop('Positional标题', 'PosModule', 'PosCat', 'TC-001'));
          const cand2 = candPub.read(res2.candidate_id);
          process.stdout.write(JSON.stringify({
            headed: globalThis.__CAPTURED_HEADED__,
            c1: { module: cand1.cases[0].module, category: cand1.cases[0].extensions?.category, plan: res1.plan?.case },
            c2: { module: cand2.cases[0].module, category: cand2.cases[0].extensions?.category, plan: res2.plan?.case },
          }));
        `);
        assert.deepEqual(childOut.headed, [false, true]);
        assert.equal(childOut.c1.module, 'AI Agent');
        assert.equal(childOut.c1.category, '黑盒验收');
        assert.equal(childOut.c1.plan, 'TC-001');
        assert.equal(childOut.c2.module, 'PosModule');
        assert.equal(childOut.c2.category, 'PosCat');
        assert.equal(childOut.c2.plan, 'TC-001');
        assert.ok(cli.parser());
      });
    });
  } finally {
    if (prevHeaded === undefined) delete process.env.AUTOSKILL_HEADED;
    else process.env.AUTOSKILL_HEADED = prevHeaded;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Runoob end-to-end guardrails: site-search hint, hub backtracking, sticky probe misses, and targeted diagram screenshot', async (t) => {
  const executablePath = process.env.AUTOSKILL_CHROMIUM || browserConfig.chrome() || browserConfig.systemChrome();
  if (!executablePath) {
    t.skip('未检测到可用 Chrome/Chromium 可执行文件');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'autoskill-runoob-e2e-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  const sitePort = await freePort();
  const siteBase = `http://127.0.0.1:${sitePort}`;
  const siteServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderRunoobFixture(req.url || '/'));
  });
  await new Promise((done) => siteServer.listen(sitePort, '127.0.0.1', done));

  const cdpPort = await freePort();
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu', `--remote-debugging-port=${cdpPort}`],
  });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(`${siteBase}/`, { waitUntil: 'domcontentloaded' });
  const cdp = await ctx.newCDPSession(page);
  const { targetInfo } = await cdp.send('Target.getTargetInfo');
  await cdp.detach();
  const verData = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();

  const bridgePort = await freePort();
  const bridgeUrl = `http://127.0.0.1:${bridgePort}/agent`;
  const bridgeCalls = [];
  const bridgeServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        bridgeCalls.push(body.args);
        const data = await handleBridgeCommand(page, verData.webSocketDebuggerUrl, targetInfo.targetId, body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data }));
      } catch (err) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || String(err) }));
      }
    });
  });
  await new Promise((done) => bridgeServer.listen(bridgePort, '127.0.0.1', done));

  t.after(async () => {
    try {
      await browser.close();
    } catch {
      // Ignore already-closed browser errors.
    }
    bridgeServer.closeAllConnections?.();
    await new Promise((done) => bridgeServer.close(done));
    siteServer.closeAllConnections?.();
    await new Promise((done) => siteServer.close(done));
    rmSync(root, { recursive: true, force: true });
  });

  await paths.withWorkspace(root, async () => {
    database.init(root);
    await taskContext.withSession('runoob-e2e-sess', async () => {
      const pid = projects.create('RunoobE2E', siteBase, '', 'runoob-e2e', root).id;
      const written = writePlanCases(root, pid, [
        { id: 'TC-001', module: 'AI Agent', title: 'RAG 知识检索', expected: '展示 RAG 的完整请求流程及流程示意图' },
      ]);
      const sheet = plan.show({ recording: true, root });
      mkdirSync(session.recordingDir(), { recursive: true });
      const recInit = {
        project_id: pid,
        session_id: 'runoob-e2e-sess',
        started_at: database.now(),
        start_url: '/',
        steps: [],
        refs: {},
        secrets: [],
        used_login: false,
        as_login: false,
        setup_cases: [],
        rand: 'r1u2n3',
        plan_at_start: sheet,
        planned_case: 'TC-001',
        planned_title: 'RAG 知识检索',
        planned_expected: '展示 RAG 的完整请求流程及流程示意图',
        approved_entry: siteBase,
        headed: false,
      };
      writeFileSync(join(session.recordingDir(), 'recording.json'), JSON.stringify(recInit), 'utf8');
      assert.ok(written.cases === 1);

      const agentSrc = buildBridgeAgentSource(bridgeUrl);
      const outcome = await runChildScenario({ AUTOSKILL_WORKSPACE: root, AUTOSKILL_CASE_SKILL: plan._folder(root) }, `
        import { registerHooks } from 'node:module';
        registerHooks({
          load(url, context, nextLoad) {
            if (url.endsWith('/recorder/agent.mjs')) {
              return { format: 'module', shortCircuit: true, source: ${JSON.stringify(agentSrc)} };
            }
            return nextLoad(url, context);
          },
        });
        const qaCli = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'skills/autoskill/app/autoskill/qa-cli.mjs')).href)});
        const session = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'skills/autoskill/app/autoskill/recorder/session.mjs')).href)});
        const taskContext = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'skills/autoskill/app/autoskill/task-context.mjs')).href)});
        const siteBase = ${JSON.stringify(siteBase)};

        const result = await taskContext.withSession('runoob-e2e-sess', async () => {
          const homeFind = await qaCli.find(['RAG', '知识检索']);
          if (!homeFind.search_input) {
            throw new Error('Expected search_input in homeFind, got: ' + JSON.stringify(homeFind));
          }
          await qaCli.act({ fill: homeFind.search_input, value: 'AI' });
          await qaCli.act({ press: 'Enter' });

          const searchFindRag = await qaCli.find(['RAG']);
          const searchFindAi = await qaCli.find(['AI']);
          await qaCli.act({ click: 'AI（人工智能）教程' });
          await qaCli.act({ click: 'RAG 检索增强生成入门教程' });

          const missProbe = await qaCli.probe(['RAG 的完整请求流程']);
          const reprobeApprox = await qaCli.probe(['RAG 的完整工作流程']);
          let approxCheckBlocked = false;
          try {
            await qaCli.verify({ contains: ['RAG 的完整工作流程'] });
          } catch (err) {
            approxCheckBlocked = err.message.includes('未命中');
          }

          const [batchProbeBlocked, batchProbeBlockedCode] = await session.browserBatch([
            { check: 'contains', target: 'body', expected: 'RAG 的完整工作流程' },
          ]);

          const [batchUnvisited, batchUnvisitedCode] = await session.browserBatch([
            { action: 'open', target: siteBase + '/never-visited-batch' },
          ]);

          let unvisitedBlocked = false;
          try {
            await qaCli.act({ openUrl: siteBase + '/never-visited-guess' });
          } catch (err) {
            unvisitedBlocked = err.message.includes('未授权');
          }

          await qaCli.act({ openUrl: missProbe.backtrack_url });
          await qaCli.act({ click: 'AI Agent（智能体）' });
          await qaCli.act({ click: 'RAG 知识检索' });

          const hitProbe = await qaCli.probe(['RAG 的完整请求流程']);
          const verified = await qaCli.verify({ contains: ['RAG 的完整请求流程'], screenshot: hitProbe.diagram_selectors[0] });
          const [batchFlow, batchFlowCode] = await session.browserBatch([
            { action: 'open', target: missProbe.backtrack_url },
            { action: 'click', target: 'text=AI（人工智能）教程' },
            { check: 'contains', target: 'body', expected: 'RAG 检索增强生成入门教程' },
          ]);

          const compactSnap = await session.browser(['snapshot', '-c', '-d', '3', '-s', '#hidden-flow']);
          await session.browser(['--no-snapshot', 'open', missProbe.backtrack_url]);
          const fullBaseSnap = await session.browser(['snapshot']);
          const deltaSnap = await session.browser(['snapshot', '--delta']);
          const mergedRefsAfterDelta = Object.keys(session.current().refs || {}).sort();
          const noSnapRefClick = await session.browser(['--no-snapshot', 'click', '@e2']);

          const [qaBatchRes, qaBatchCode] = await qaCli.batch([
            { action: 'open', target: missProbe.backtrack_url },
            { action: 'click', target: 'text=AI（人工智能）教程' },
            { check: 'contains', target: 'body', expected: 'RAG 检索增强生成入门教程' },
          ]);

          const [tailSnapBatch, tailSnapBatchCode] = await session.browserBatch([
            { action: 'open', target: missProbe.backtrack_url },
            { browser: ['snapshot', '-c'] },
          ]);
          return {
            homeFind,
            searchFindRag,
            searchFindAi,
            missProbe,
            reprobeApprox,
            approxCheckBlocked,
            unvisitedBlocked,
            hitProbe,
            verified,
            batchProbeBlockedCode,
            batchProbeBlockedErr: batchProbeBlocked.error || '',
            batchUnvisitedCode,
            batchUnvisitedErr: batchUnvisited.error || '',
            batchFlowCode,
            batchFlowPassed: batchFlow.passed,
            batchFlowDone: batchFlow.completed_count,
            compactSnap,
            deltaSnap,
            fullBaseSnap,
            mergedRefsAfterDelta,
            hasNoSnapSnapshotKey: Object.hasOwn(noSnapRefClick, 'snapshot'),
            qaBatchCode,
            qaBatchPassed: qaBatchRes.passed,
            qaBatchHasSnapshot: Object.hasOwn(qaBatchRes, 'snapshot'),
            qaBatchCheckNote: qaBatchRes.completed?.[2]?.note,
            tailSnapBatchCode,
            tailSnapBatchLast: tailSnapBatch.completed?.[1],
            tailSnapBatchSnapshot: tailSnapBatch.snapshot,
          };
        });
        process.stdout.write(JSON.stringify(result));
      `).catch((err) => {
        throw err;
      });

      assert.equal(outcome.homeFind.links.length, 0);
      assert.equal(outcome.homeFind.search_input, 'css=#s');
      assert.ok(outcome.homeFind.hint.includes('qa act --fill'));
      assert.ok(outcome.searchFindRag.links.some((l) => l.url.includes('?s=RAG')));
      assert.equal(outcome.searchFindAi.links.length, 2);

      assert.equal(outcome.missProbe.matched, false);
      assert.ok(outcome.missProbe.backtrack_url.includes('?s=AI'));
      assert.ok(outcome.missProbe.remaining_candidates.includes('AI Agent（智能体）'));
      assert.equal(outcome.reprobeApprox.matched, false);
      assert.deepEqual(outcome.reprobeApprox.prior_misses, ['RAG 的完整请求流程']);
      assert.equal(outcome.approxCheckBlocked, true);
      assert.equal(outcome.unvisitedBlocked, true);

      assert.equal(outcome.hitProbe.matched, true);
      assert.ok(outcome.hitProbe.diagram_selectors.some((s) => s.includes('rag-flow')));
      assert.equal(outcome.verified.passed, true);
      assert.equal(outcome.verified.screenshot_verified.width, 849);
      assert.ok(Math.abs(outcome.verified.screenshot_verified.height - 412) <= 2);
      assert.equal(outcome.batchProbeBlockedCode, 2);
      assert.ok(outcome.batchProbeBlockedErr.includes('未命中'));
      assert.equal(outcome.batchUnvisitedCode, 2);
      assert.ok(outcome.batchUnvisitedErr.includes('未授权'));
      assert.equal(outcome.batchFlowCode, 0);
      assert.equal(outcome.batchFlowPassed, true);
      assert.equal(outcome.batchFlowDone, 3);
      assert.ok(bridgeCalls.some((c) => c[0] === 'snapshot' && c.includes('-c') && c.includes('-d') && c.includes('3') && c.includes('-s') && c.includes('#hidden-flow')));
      assert.ok(bridgeCalls.some((c) => c[0] === 'snapshot' && c.includes('--delta')));
      assert.equal(bridgeCalls.some((c) => c[0] === 'get' && c[1] === 'box' && c[2] === '@e2'), false);
      assert.equal(outcome.deltaSnap.snapshot, '- link "AI（人工智能）教程" [ref=e2]');
      assert.deepEqual(outcome.mergedRefsAfterDelta, ['e1', 'e2']);
      assert.equal(outcome.hasNoSnapSnapshotKey, false);
      assert.equal(outcome.qaBatchCode, 0);
      assert.equal(outcome.qaBatchPassed, true);
      assert.equal(outcome.qaBatchHasSnapshot, false);
      assert.equal(outcome.qaBatchCheckNote, undefined);
      assert.equal(outcome.tailSnapBatchCode, 0);
      assert.deepEqual(outcome.tailSnapBatchLast, { index: 1, kind: 'browser', snapshot_returned: true });
      assert.equal(outcome.tailSnapBatchSnapshot, '- document');
    });
  });

  // Also test dynamic same-URL reveal clearing sticky probe + oversized wrapper vs tall <svg> + viewport/--full.
  const root2 = mkdtempSync(join(tmpdir(), 'autoskill-runoob-shot-'));
  mkdirSync(paths.localPath(root2), { recursive: true });
  try {
    await paths.withWorkspace(root2, async () => {
      database.init(root2);
      await taskContext.withSession('runoob-shot-sess', async () => {
        const pid = projects.create('RunoobShot', siteBase, '', 'runoob-shot', root2).id;
        mkdirSync(session.recordingDir(), { recursive: true });
        await page.goto(`${siteBase}/dynamic-tab`, { waitUntil: 'domcontentloaded' });
        writeFileSync(join(session.recordingDir(), 'recording.json'), JSON.stringify({
          project_id: pid,
          session_id: 'runoob-shot-sess',
          started_at: database.now(),
          start_url: '/dynamic-tab',
          steps: [],
          refs: {},
          secrets: [],
          used_login: false,
          as_login: false,
          setup_cases: [],
          rand: 's1h2o3',
          headed: false,
        }), 'utf8');
        const agentSrc = buildBridgeAgentSource(bridgeUrl);
        const extra = await runChildScenario({ AUTOSKILL_WORKSPACE: root2 }, `
          import { registerHooks } from 'node:module';
          registerHooks({
            load(url, context, nextLoad) {
              if (url.endsWith('/recorder/agent.mjs')) {
                return { format: 'module', shortCircuit: true, source: ${JSON.stringify(agentSrc)} };
              }
              return nextLoad(url, context);
            },
          });
          const qaCli = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'skills/autoskill/app/autoskill/qa-cli.mjs')).href)});
          const session = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'skills/autoskill/app/autoskill/recorder/session.mjs')).href)});
          const taskContext = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'skills/autoskill/app/autoskill/task-context.mjs')).href)});
          const siteBase = ${JSON.stringify(siteBase)};
          const res = await taskContext.withSession('runoob-shot-sess', async () => {
            const firstMiss = await qaCli.probe(['RAG 的完整请求流程']);
            await qaCli.act({ click: 'css=#reveal-btn' });
            const revealedHit = await qaCli.probe(['RAG 的完整请求流程']);
            const dynVerified = await qaCli.verify({ contains: ['RAG 的完整请求流程'] });

            await session.browser(['open', siteBase + '/tall-page']);
            let bodyCode = '';
            try {
              await session.browser(['screenshot', 'body']);
            } catch (err) {
              bodyCode = err.code;
            }
            let oversizedCode = '';
            try {
              await session.browser(['screenshot', '#giant-article']);
            } catch (err) {
              oversizedCode = err.code;
            }
            const tallSvg = await session.browser(['screenshot', '#rag-flow']);
            const viewportShot = await session.browser(['screenshot']);
            const fullShot = await session.browser(['screenshot', '--full']);
            return {
              firstMiss,
              revealedHit,
              dynVerified,
              bodyCode,
              oversizedCode,
              tallSvg: tallSvg.result,
              viewportShot: viewportShot.result,
              fullShot: fullShot.result,
            };
          });
          process.stdout.write(JSON.stringify(res));
        `);

        assert.equal(extra.firstMiss.matched, false);
        assert.equal(extra.revealedHit.matched, true);
        assert.equal(extra.dynVerified.passed, true);
        assert.equal(extra.bodyCode, 'screenshot_whole_page_selector');
        assert.equal(extra.oversizedCode, 'screenshot_container_oversized');
        assert.equal(extra.tallSvg.width, 600);
        assert.ok(Math.abs(extra.tallSvg.height - 3600) <= 2);
        assert.ok(extra.viewportShot.size > 0);
        assert.ok(extra.fullShot.size > 0);
      });
    });
  } finally {
    rmSync(root2, { recursive: true, force: true });
  }
});
