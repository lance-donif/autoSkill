// Real DSH SDK integration without a remote model or DSH Web UI.
// The original suite targets rc.1. Set AUTOSKILL_DSH_DESKTOP_SDK_ROOT for the separate rc.5 checks.
// Set AUTOSKILL_DSH_SDK_ROOT to a provisioned directory containing node_modules.
// This file also exports fixtures for dsh-session-context.test.mjs; imports do not rerun its tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const executeFile = promisify(execFile);
const sdkRequire = createRequire(process.env.AUTOSKILL_DSH_SDK_ROOT
  ? join(resolve(process.env.AUTOSKILL_DSH_SDK_ROOT), 'package.json') : import.meta.url);
export let sdkSkip;
try { sdkRequire.resolve('@deepseek-ai/dsh-tools'); }
catch (error) {
  if (process.env.AUTOSKILL_DSH_SDK_ROOT) throw error;
  sdkSkip = 'Real DSH SDK unavailable; set AUTOSKILL_DSH_SDK_ROOT. This skip is not SDK acceptance.';
}
export async function sdk(name) {
  const id = '@deepseek-ai/' + name;
  if (name.startsWith('dsh-')) {
    const manifest = JSON.parse(await readFile(sdkRequire.resolve(id + '/package.json'), 'utf8'));
    assert.equal(manifest.version, '0.2.2-rc.1', `${id}: this acceptance is pinned to the reviewed SDK`);
  }
  return import(pathToFileURL(sdkRequire.resolve(id)).href);
}

export async function sdkHost(t, cwd, sandboxMode = 'danger-full-access') {
  const { Context } = await sdk('cordis');
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  for (const name of ['dsh-system-prompt', 'dsh-tools', 'dsh-session-projection', 'dsh-agent',
    'dsh-session', 'dsh-llm', 'dsh-agent-loop', 'dsh-fs-local', 'dsh-working-directory',
    'dsh-subprocess-local', 'dsh-sandbox-local', 'dsh-sandbox-policy', 'dsh-ptc-runtime-node',
    'dsh-tool-executor-native', 'dsh-commands', 'dsh-tool-present', 'dsh-skill']) {
    const module = await sdk(name);
    const config = name === 'dsh-sandbox-policy' ? { mode: sandboxMode, workspaceRoot: cwd }
      : name === 'dsh-fs-local' ? { cwd }
      : name === 'dsh-working-directory' ? { defaultDirectory: cwd } : {};
    await ctx.plugin(module.default ?? module, config);
  }
  async function agent(id) {
    const handle = await ctx.agents.create({ sessionId: id, meta: { cwd } });
    assert.equal(handle.agent.constructor.name, 'ReactLoopAgent');
    assert.equal(ctx.agents.get(id), handle.agent);
    return handle.agent;
  }
  let callSequence = 0;
  async function call(owner, name, args, options = {}) {
    const callId = options.callId ?? `autoskill-sdk-${++callSequence}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool_call', id: callId, name, arguments: JSON.stringify(args) }],
      signal: options.signal ?? new AbortController().signal,
      ...(owner ? { agent: owner } : {}), ...(options.log ? { log: options.log } : {}),
    });
    assert.equal(batch.results.length, 1);
    assert.equal(batch.results[0].callId, callId);
    return batch.results[0].result;
  }
  async function ptc(owner) {
    return owner.ctx.plugin(await sdk('dsh-tool-executor-ptc'));
  }
  return { ctx, agent, call, ptc };
}

const KERNEL_FIXTURE = `
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import * as builder from './skills/autoskill/app/autoskill/builder.mjs';
import * as db from './skills/autoskill/app/autoskill/database.mjs';
import * as hostBindings from './skills/autoskill/app/autoskill/host-bindings.mjs';
import * as projects from './skills/autoskill/app/autoskill/projects.mjs';
import * as runner from './skills/autoskill/app/autoskill/runner.mjs';
import * as jobs from './skills/autoskill/app/autoskill/server/jobs.mjs';
import { createApp } from './skills/autoskill/app/autoskill/server/app.mjs';

const business = createServer((req, res) => {
  const body = Buffer.from('{"priority":"medium"}');
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(body.length) });
  res.end(body);
});
await new Promise((done) => business.listen(0, '127.0.0.1', done));
const businessPort = business.address().port;
const project = projects.createProject('DSH SDK fixture', \`http://127.0.0.1:\${businessPort}\`, '', 'dsh-sdk').id;
const testCase = builder.api_case('TC-SDK-001', 'Priority must be high', 'GET', '/priority', { status: 200, json_equals: { '/priority': 'high' } });
projects.saveCases(project, [testCase]);
const created = await runner.create(project, [testCase.id]);
const run = await runner.execute(created.id);
assert.equal(run.status, 'Fail');
assert.equal(run.test_report?.status, 'ready');
const bindings = {};
for (const label of ['A', 'B']) {
  bindings[label] = hostBindings.upsert({
    host: 'dsh', host_session_id: 'dsh-sdk-' + label, task_session_id: 'task-' + label,
    project_id: project, label: 'Session ' + label, idempotency_key: 'fixture-bind-' + label,
  }).binding;
}
bindings.report = hostBindings.upsert({
  host: 'dsh', host_session_id: 'dsh-sdk-A', task_session_id: 'task-report',
  run_id: run.id, label: 'Existing failed report', idempotency_key: 'fixture-bind-report',
}).binding;
hostBindings.select({
  host: 'dsh', host_session_id: 'dsh-sdk-B', binding_id: bindings.B.id,
  expected_revision: 0, idempotency_key: 'fixture-select-B',
});

let app;
const server = createServer((req, res) => {
  void app.handle(req, res);
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const port = server.address().port;
app = createApp(port, { startWorker: false });
const teardown = await app.lifespan();
process.stdout.write(JSON.stringify({ origin: \`http://127.0.0.1:\${port}\`, project, run, bindings }) + '\\n');

async function shutdown() {
  await new Promise((done) => {
    server.close(() => done());
    server.closeIdleConnections?.();
  });
  for (const dispatcher of [...jobs._dispatchers.values()]) {
    if (dispatcher.exitCode === null) {
      dispatcher.kill('SIGTERM');
    }
  }
  const executors = new Set(db.rows('SELECT DISTINCT pid FROM runs WHERE pid IS NOT NULL').map((row) => row.pid));
  executors.delete(process.pid);
  const deadline = Date.now() + 5000;
  while ([...executors].some((pid) => runner.processAlive(pid)) && Date.now() < deadline) {
    await delay(20);
  }
  assert.ok(![...executors].some((pid) => runner.processAlive(pid)), 'A fixture executor still owns its reports');
  await new Promise((done) => {
    business.close(() => done());
    business.closeIdleConnections?.();
  });
  await teardown();
  process.exit(0);
}
process.once('SIGTERM', () => { void shutdown(); });
process.once('SIGINT', () => { void shutdown(); });
`;

async function listRelativeFiles(root, dir = root, out = {}) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await listRelativeFiles(root, full, out);
    } else if (entry.isFile() && !entry.name.startsWith('autoskill.db')) {
      out[relative(root, full)] = createHash('sha256').update(await readFile(full)).digest('hex');
    }
  }
  return out;
}

function workspaceSnapshot(workspace) {
  const dbPath = join(workspace, '.local', 'autoskill.db');
  const connection = new DatabaseSync(dbPath, { readOnly: true });
  connection.exec('PRAGMA query_only=ON');
  const tables = {};
  try {
    const names = connection.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
    for (const { name } of names) {
      const quoted = `"${name.replaceAll('"', '""')}"`;
      const rows = connection.prepare(`SELECT * FROM ${quoted}`).all();
      const matrix = rows.map((row) => Object.values(row));
      matrix.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
      tables[name] = matrix;
    }
  } finally {
    connection.close();
  }
  return listRelativeFiles(workspace).then((files) => ({ tables, files }));
}

export async function kernelFixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'autoskill-dsh-sdk-'));
  const node = process.execPath;
  const env = { ...process.env, AUTOSKILL_WORKSPACE: workspace,
    AUTOSKILL_CASE_SKILL: join(workspace, 'plans'), AUTOSKILL_BRIDGE: 'off', AUTOSKILL_HEADED: '0',
    AUTOSKILL_QUEUE_IDLE_SECONDS: '0.1',
    AUTOSKILL_SESSION: '', AUTOSKILL_WORKFLOW_BINDING: '' };
  const child = spawn(node, ['--input-type=module', '-e', KERNEL_FIXTURE], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const exited = new Promise((done) => child.once('exit', done));
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
      timer.unref();
      await exited;
      clearTimeout(timer);
    }
    await rm(workspace, { recursive: true, force: true });
  });
  const data = await new Promise((done, fail) => {
    let stdout = '';
    const timer = setTimeout(() => fail(new Error('Node fixture did not start: ' + stderr)), 30000);
    const onData = (chunk) => {
      stdout += chunk.toString();
      const end = stdout.indexOf('\n');
      if (end < 0) return;
      clearTimeout(timer);
      child.stdout.off('data', onData);
      try { done(JSON.parse(stdout.slice(0, end))); } catch (error) { fail(error); }
    };
    child.stdout.on('data', onData);
    child.once('error', (error) => { clearTimeout(timer); fail(error); });
    child.once('exit', (code) => { clearTimeout(timer); fail(new Error(`Node fixture exited ${code}: ${stderr}`)); });
  });
  let ready = false;
  for (let attempt = 0; attempt < 100 && !ready; attempt++) {
    try { ready = (await fetch(data.origin + '/api/status', { signal: AbortSignal.timeout(250) })).ok; }
    catch { /* The fixture prints its port immediately before HTTP listening starts. */ }
    if (!ready) await delay(50);
  }
  assert.ok(ready, 'real Node API became available: ' + stderr);
  const spec = { cwd: join(ROOT, 'skills', 'autoskill'), env: { AUTOSKILL_WORKSPACE: workspace },
    origin: data.origin, port: Number(new URL(data.origin).port), node };
  async function snapshot() {
    return await workspaceSnapshot(workspace);
  }
  return { ...data, workspace, spec, snapshot };
}

export function resultText(result) {
  return result.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
}

async function toolFixture(t, options = {}) {
  const kernel = await kernelFixture(t);
  const host = await sdkHost(t, options.cwd ?? kernel.workspace, options.sandboxMode);
  const { HostService } = await import('../plugin/host-service.mjs');
  const { attachHostBackend } = await import('../plugin/host-backend.mjs');
  const requests = [];
  const service = new HostService(kernel.spec, { fs: host.ctx.fs, workingDirectory: host.ctx.workingDirectory,
    fetch: async (url, init) => {
      requests.push({ path: new URL(url).pathname, method: init.method, body: init.body ? JSON.parse(init.body) : null });
      const response = await fetch(url, init);
      await options.afterResponse?.(url, init, response);
      return response;
    } });
  await host.ctx.plugin((backend) => { attachHostBackend(backend, kernel.spec, { service }); });
  assert.ok(host.ctx.tools.get('autoskill_task'), 'the production backend registered its tools through Cordis injection');
  return { kernel, ...host, service, requests, owner: await host.agent('dsh-sdk-A') };
}

async function finishedRun(service, owner, runId) {
  let finished;
  for (let attempt = 0; attempt < 100; attempt++) {
    finished = (await service.read(owner, { resource: 'run', query: { run_id: runId } })).data;
    if (['Pass', 'Fail', 'Blocked', 'Cancelled'].includes(finished.status) && finished.test_report?.status === 'ready') return finished;
    await delay(100);
  }
  assert.fail('the real queued run did not finish with a ready report: ' + JSON.stringify({ id: runId, status: finished?.status }));
}

// Export a disposable local plugin only when requested. The test runner never installs it.
async function writeDesktopProbe() {
  const id = 'dsh-plugin-mock-host-probe';
  const root = await mkdtemp(join(tmpdir(), id + '-'));
  const manifest = {
    name: id, version: '0.0.3', private: true, type: 'module', main: './index.mjs',
    exports: { '.': './index.mjs', './client': './client.js', './package.json': './package.json',
      './cordis.patch.yml': './cordis.patch.yml' },
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web', inject: [
      '@deepseek-ai/dsh-client-ui-sidebar-right', '@deepseek-ai/dsh-client-ui-subagent', '@deepseek-ai/dsh-client-ui-tool',
    ] } },
  };
  function apply(ctx) {
    ctx.skills.register({ name: 'mock-other', description: '只读调用来源探针', source: 'mock-probe', content: '只回复 mock。' });
    ctx.tools.register({
      name: 'mock_host_probe', description: '读取当前测试会话的结构化标识，显示右栏与成员入口。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { schema: { type: 'object', properties: {}, additionalProperties: true },
        render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      execute(_args, { agent }) {
        const events = agent.session.snapshotEvents();
        const children = events.filter((e) => e.type === 'subagent/catalog' && e.data.mode !== 'external')
          .map(({ data }) => ({ childSessionId: data.childId, parentSessionId: agent.id, mode: data.mode }));
        const signals = [];
        for (const event of events) {
          const { type, seq, data } = event;
          if (type === 'tool/call' && data.name === 'skill') {
            let skill;
            try { skill = JSON.parse(data.arguments).name; } catch { /* Incomplete tool arguments. */ }
            signals.push({ seq, type, callId: data.callId, skill: skill ?? null });
          } else if (type === 'tool/result') {
            signals.push({ seq, type, callId: data.callId, isError: data.result?.isError ?? null });
          } else if (type === 'user/message') {
            const source = data.source;
            if (source?.kind === 'skill-invocation' || source?.kind === 'user') {
              signals.push({ seq, type, id: data.id, origin: source.kind, skill: source.name ?? null, rpcId: source.rpcId ?? null });
            }
          } else if (type === 'agent/inbox/spliced') {
            for (const m of data.inserted ?? []) {
              if (m.source.kind === 'agent-message') signals.push({ seq, id: m.id, sender: m.source.senderSessionId });
            }
          } else if (type === 'turn/end') signals.push({ seq, type, reason: data.reason.kind });
        }
        return { sessionId: agent.id, rootId: ctx.subagents.rootOf(agent).id, status: agent.status,
          parentSession: agent.session.header.parentSession ?? null, children, signals: signals.slice(-40) };
      },
    });
  }
  function clientFactory(require) {
    const React = require('react');
    const h = React.createElement;
    return { inject: ['slots', 'sidebarRight', 'sidebarRightTabs', 'uiWorkspace', 'sessions'], apply(ctx) {
      function MemberPanel({ sessionId, useCatalog }) {
        const catalog = useCatalog((state) => state.projectionsBySession[sessionId]);
        const [attempt, setAttempt] = React.useState(0);
        const [error, setError] = React.useState('');
        React.useEffect(() => {
          let mounted = true;
          setError('');
          ctx.sessions.refreshProjections(sessionId).catch(() => {
            if (mounted) setError('成员列表读取失败');
          });
          return () => { mounted = false; };
        }, [sessionId, attempt]);
        let rows;
        if (error || catalog?.state === 'error' || catalog?.state === 'migration-required') {
          rows = h('p', null, error || '此会话的成员列表暂不可用', ' ',
            h('button', { type: 'button', onClick: () => setAttempt(attempt + 1) }, '重试'));
        } else if (catalog?.state !== 'ready') {
          rows = h('p', { role: 'status' }, '正在读取成员…');
        } else {
          const members = (catalog.values.subagentCatalog ?? []).filter((entry) => entry.mode !== 'external');
          rows = members.length ? h('ul', null, ...members.map((entry) =>
            h('li', { key: entry.id }, h('button', {
              type: 'button',
              onClick: () => ctx.uiWorkspace.openSession({
                parentSessionId: sessionId, childSessionId: entry.id, mode: entry.mode,
              }),
            }, entry.name || entry.label || entry.id), ' ', h('code', null, entry.id)))) : h('p', null, '暂无成员');
        }
        return h('section', null, h('p', null, '右栏探针 · ' + sessionId), h('h3', null, '本地成员'), rows);
      }
      const kind = 'mock-host-probe';
      const id = 'dsh-plugin-mock-host-probe';
      const title = () => 'autoSkill 宿主探针';
      ctx.effect(() => ctx.sidebarRightTabs.register({
        id, kind, title, multiple: false,
        guide: [{ id: 'open', order: 30, title }],
      }));
      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
        { name: 'sidebar.right.pane.tab', key: id, inject: (sessionId) => ({ sessionId, hooks: { catalog: ctx.sessions.list } }) },
        (props) => h(MemberPanel, { ...props, key: props.sessionId }),
      )));
      ctx.effect(() => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register(
        { name: 'tool.call.toolview', key: 'mock_host_probe' }, ({ phase, block }) => {
          if (phase !== 'result') return h('span', null, '正在读取探针');
          const part = block?.content?.find((item) => item.type === 'text');
          let receipt;
          try { receipt = JSON.parse(part?.text); } catch { return h('span', null, '探针回执不可解析'); }
          return h('section', null,
            h('button', { onClick: () => ctx.sidebarRight.openTabIn(receipt.sessionId, kind) }, '打开测试右栏'),
            ...receipt.children.map((address) => h('button', { key: address.childSessionId,
              onClick: () => ctx.uiWorkspace.openSession(address) }, '打开成员 ' + address.childSessionId)),
            h('pre', null, JSON.stringify(receipt, null, 2)));
        },
      )));
    } };
  }
  await Promise.all([
    writeFile(join(root, 'package.json'), JSON.stringify(manifest, null, 2)),
    writeFile(join(root, 'cordis.patch.yml'), '- insert:\n    - id: mock-host-probe\n      name: ' + id + '\n'),
    writeFile(join(root, 'index.mjs'), "export const inject = ['tools', 'skills', 'subagents'];\nexport " + apply.toString()),
    writeFile(join(root, 'client.js'), 'window.__ModuleLoader__.load({id:' + JSON.stringify(id) + ',factory:' + clientFactory.toString() + '});'),
  ]);
  return root;
}

const direct = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct && process.argv[2] === '--write-desktop-probe') {
  console.log(await writeDesktopProbe());
} else if (direct) {
  test('空白会话：探针启用时注册右栏开始页入口及对应页面', async (t) => {
    const root = await writeDesktopProbe();
    t.after(() => rm(root, { recursive: true, force: true }));
    const source = await readFile(join(root, 'client.js'), 'utf8');
    const tabs = [];
    const slots = [];
    const refreshes = [];
    const opened = [];
    const state = { projectionsBySession: {
      'mock-empty': { state: 'ready', values: {} },
      'mock-parent': { state: 'ready', values: { subagentCatalog: [
        { id: 'mock-child', name: '成员 A', mode: 'continuable' }, { id: 'mock-external', mode: 'external' },
      ] } },
    } };
    const react = {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useEffect: (effect) => effect(),
      useState: (value) => [value, () => {}],
    };
    const context = {
      effect: (register) => register(),
      sidebarRightTabs: { register: (tab) => tabs.push(tab) },
      sessions: { list: { getSnapshot: () => state }, refreshProjections: async (id) => { refreshes.push(id); } },
      uiWorkspace: { openSession: (address) => opened.push({ ...address }) },
      slots: {
        inject: (_name, register) => register(),
        register: (definition, render) => slots.push({ definition, render }),
      },
    };
    runInNewContext(source, {
      window: { __ModuleLoader__: { load: ({ factory }) => factory(() => react).apply(context) } },
    });
    assert.equal(tabs.length, 1);
    const [tab] = tabs;
    assert.equal(tab.guide[0].title(), 'autoSkill 宿主探针');
    const body = slots.find(({ definition }) => definition.name === 'sidebar.right.pane.tab' && definition.key === tab.id);
    assert.ok(body);
    function panel(sessionId) {
      const { hooks } = body.definition.inject(sessionId);
      const view = body.render({ sessionId, useCatalog: (select) => select(hooks.catalog.getSnapshot()) });
      return view.type(view.props);
    }
    assert.match(JSON.stringify(panel('mock-empty')), /暂无成员/);
    assert.match(JSON.stringify(panel('mock-loading')), /正在读取成员/);
    const view = panel('mock-parent');
    assert.doesNotMatch(JSON.stringify(view), /mock-external/);
    const button = view.children[2].children[0].children[0];
    assert.equal(button.children[0], '成员 A');
    button.props.onClick();
    assert.deepEqual(opened, [{ parentSessionId: 'mock-parent', childSessionId: 'mock-child', mode: 'continuable' }]);
    assert.deepEqual(refreshes, ['mock-empty', 'mock-loading', 'mock-parent']);
  });

  // The desktop probes have their own SDK pin. The rc.1 acceptance above remains independent.
  const desktopRoot = process.env.AUTOSKILL_DSH_DESKTOP_SDK_ROOT;
  const desktopSkip = desktopRoot ? false : '请指定解包后的 rc.5 dsh 目录，以运行桌面 SDK 探针。';
  async function desktopSdk(name) {
    const requireDesktop = createRequire(join(resolve(desktopRoot), 'package.json'));
    const id = '@deepseek-ai/' + name;
    if (name.startsWith('dsh-')) {
      const manifest = requireDesktop(id + '/package.json');
      assert.equal(manifest.version, '0.2.2-rc.5', id);
    }
    return import(pathToFileURL(requireDesktop.resolve(id)).href);
  }

  test('rc.5 桌面 SDK：用户手势、模型工具及重复执行的消息身份', { skip: desktopSkip }, async (t) => {
    const workspace = await mkdtemp(join(tmpdir(), 'mock-skill-probe-'));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const { Context } = await desktopSdk('cordis');
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    for (const name of ['dsh-session-projection', 'dsh-system-prompt', 'dsh-tools', 'dsh-agent',
      'dsh-session', 'dsh-llm', 'dsh-agent-loop', 'dsh-fs-local', 'dsh-working-directory',
      'dsh-skill', 'dsh-tool-skill', 'dsh-tool-executor-native']) {
      const module = await desktopSdk(name);
      await ctx.plugin(module.default ?? module, name === 'dsh-fs-local' ? { cwd: workspace }
        : name === 'dsh-working-directory' ? { defaultDirectory: workspace } : {});
    }
    const { agent } = await ctx.agents.create({ sessionId: 'mock-lead', meta: { cwd: workspace } });
    const { createUserMessage } = await desktopSdk('dsh-llm');
    const signal = new AbortController().signal;
    for (const name of ['autoskill', 'mock-other']) {
      ctx.skills.register({ name, source: 'mock-probe', description: 'Mock probe', content: 'mock instructions' });
    }
    const gesture = (name) => createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: '/' + name }],
    });
    async function prepare(...messages) {
      const decision = await agent.dispatch.waterfall('agent/pre-step', {
        messages, turn: 1, step: 1, signal,
      }, async () => ({ kind: 'enter', messages }));
      return decision.messages.filter((item) => item.source.kind === 'skill-invocation');
    }
    const original = gesture('autoskill');
    const first = await prepare(original);
    const repeated = await prepare(original);
    assert.equal((await prepare(original, gesture('autoskill'))).length, 1);
    assert.deepEqual(first.map((m) => m.source.name), ['autoskill']);
    assert.deepEqual(repeated.map((m) => m.source.name), ['autoskill']);
    assert.notEqual(repeated[0].id, first[0].id);
    assert.notEqual(gesture('autoskill').id, original.id);
    assert.deepEqual((await prepare(gesture('mock-other'))).map((m) => m.source.name), ['mock-other']);
    const callId = 'mock-skill-call';
    const batch = await ctx.tools.execute({ agent, signal, calls: [
      { type: 'tool_call', id: callId, name: 'skill', arguments: JSON.stringify({ name: 'autoskill' }) },
    ] });
    assert.equal(batch.results[0].callId, callId);
    assert.equal(batch.results[0].result.value.name, 'autoskill');
  });

  test('rc.5 正式 Swarm：调用、真实成员、定向派工和公开消息', {skip:desktopSkip}, async (t) => {
    const kernel = await kernelFixture(t);
    const {Context} = await desktopSdk('cordis');
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    for (const name of ['dsh-session-projection','dsh-system-prompt','dsh-tools','dsh-agent','dsh-session',
      'dsh-llm','dsh-agent-loop','dsh-fs-local','dsh-working-directory','dsh-session-persistence-jsonl',
      'dsh-session-query','dsh-subagent','dsh-agent-team','dsh-skill','dsh-tool-executor-native','dsh-subagent-spawn-in-process']) {
      const mod = await desktopSdk(name);
      const config = name === 'dsh-subagent-spawn-in-process' ? {providerName:'spawn'}
        : name === 'dsh-session-persistence-jsonl' ? {root:kernel.workspace}
        : name === 'dsh-working-directory' ? {defaultDirectory:kernel.workspace}
        : name === 'dsh-fs-local' ? {cwd:kernel.workspace} : {};
      await ctx.plugin(mod.default ?? mod,config);
    }
    const {HostService} = await import('../plugin/host-service.mjs');
    const {attachSwarmLifecycle} = await import('../plugin/swarm-lifecycle.mjs');
    const {registerSwarmTool} = await import('../plugin/host-swarm-tool.mjs');
    const svc = new HostService({origin:kernel.origin,workspace:kernel.workspace});
    attachSwarmLifecycle(ctx,svc);
    registerSwarmTool(ctx,svc);
    const {agent} = await ctx.agents.create({sessionId:'mock-team-root',meta:{cwd:kernel.workspace}});
    const {createUserMessage} = await desktopSdk('dsh-llm');
    const inject = (name) => createUserMessage({source:{kind:'skill-invocation',name,form:'instructions'},content:[{type:'text',text:'mock instructions'}]});
    agent.session.append('user/message',inject('mock-other'),{surfaceOp:'append'});
    assert.equal((await svc.swarm(agent,{op:'lookup'})).team,null);
    const invocation = inject('autoskill');
    agent.session.append('user/message',invocation,{surfaceOp:'append'});
    await svc.waitForSwarm(agent.id);
    const lookup = await svc.swarm(agent,{op:'lookup'});
    assert.equal(lookup.team?.status,'active',JSON.stringify(lookup));
    assert.equal(lookup.members.length,4);
    assert.equal(agent.session.snapshotEvents().filter((e) => e.type === 'subagent/catalog').length,3);
    agent.session.append('user/message',invocation,{surfaceOp:'append'});
    await svc.waitForSwarm(agent.id);
    assert.equal((await svc.swarm(agent,{op:'lookup'})).teams.length,1);
    const signal = new AbortController().signal;
    const send = async (owner,input) => {
      const batch = await ctx.tools.execute({agent:owner,signal,calls:[{type:'tool_call',id:'mock-'+input.request_id,name:'autoskill_swarm',arguments:JSON.stringify(input)}]});
      assert.equal(Boolean(batch.results[0].result.isError),false,JSON.stringify(batch.results[0]));
      return batch.results[0].result.value;
    };
    const task = await send(agent,{op:'assign',request_id:'mock-assign',item_id:'mock-item',assignee:'worker-a',title:'mock title',expected:'mock expected'});
    assert.equal(task.items[0].assignee,'worker-a');
    assert.ok(!task.warnings?.length,JSON.stringify(task.warnings));
    const target = task.members.find((m) => m.id === 'worker-a');
    const childSnapshot = await svc.swarm(target.session_id,{op:'lookup'});
    assert.equal(childSnapshot.team.id,task.team.id);
    assert.ok(childSnapshot.posts.some((p) => p.author === 'coordinator' && p.mentions.includes('worker-a')));
    const repeated = await send(agent,{op:'assign',request_id:'mock-assign',item_id:'mock-item',assignee:'worker-a',title:'mock title',expected:'mock expected'});
    assert.equal(repeated.posts.length,task.posts.length);
    agent.session.append('user/message',inject('autoskill'),{surfaceOp:'append'});
    await svc.waitForSwarm(agent.id);
    assert.equal((await svc.swarm(agent,{op:'lookup'})).teams.length,2);
  });

  test('rc.5 桌面 SDK：团队投影、任务读取及额度分类', { skip: desktopSkip }, async (t) => {
    const { Context } = await desktopSdk('cordis');
    const workspace = await mkdtemp(join(tmpdir(), 'mock-team-probe-'));
    const ctx = new Context();
    t.after(async () => {
      await ctx.fiber.dispose();
      await rm(workspace, { recursive: true, force: true, maxRetries: 3 });
    });
    for (const name of ['dsh-session-projection', 'dsh-system-prompt', 'dsh-tools', 'dsh-agent',
      'dsh-session', 'dsh-llm', 'dsh-agent-loop', 'dsh-fs-local', 'dsh-working-directory',
      'dsh-session-persistence-jsonl', 'dsh-subagent', 'dsh-agent-team', 'dsh-skill', 'dsh-tool-executor-native']) {
      const module = await desktopSdk(name);
      const config = name === 'dsh-session-persistence-jsonl' ? { root: workspace }
        : name === 'dsh-fs-local' ? { cwd: workspace }
          : name === 'dsh-working-directory' ? { defaultDirectory: workspace } : {};
      await ctx.plugin(module.default ?? module, config);
    }
    const { agent } = await ctx.agents.create({ sessionId: 'mock-root', meta: { cwd: workspace } });
    assert.equal(ctx.subagents.rootOf(agent).id, agent.id);
    assert.equal(agent.status, 'idle');
    await ctx.agentTeams.setEnabled(agent, true);
    assert.equal(ctx.agentTeams.isEnabled(agent), true);
    assert.deepEqual(ctx.agentTeams.listTasks(agent), []);
    const signal = new AbortController().signal;
    await ctx.agentTeams.createTask(agent, { subject: 'mock-task', description: 'mock check' }, signal);
    assert.deepEqual(ctx.agentTeams.listTasks(agent).map((task) => task.subject), ['mock-task']);
    const spawnProvider = await desktopSdk('dsh-subagent-spawn-in-process');
    await ctx.plugin(spawnProvider, { providerName: 'mock-spawn' });
    const worker = await ctx.subagents.startActivation({
      parent: agent, provider: 'mock-spawn', name: 'mock-worker', label: 'mock worker',
      childId: 'mock-child', prompt: [{ type: 'text', text: 'mock task' }], signal, delivery: 'parent',
    });
    assert.equal(worker.name, 'mock-worker');
    const child = ctx.agents.get('mock-child');
    async function waitForIdle() {
      const deadline = Date.now() + 3000;
      while (child.status !== 'idle' && Date.now() < deadline) await delay(10);
      assert.equal(child.status, 'idle');
    }
    await waitForIdle();
    const before = child.session.snapshotEvents().length;
    assert.equal(ctx.subagents.rootOf(child), agent);
    const delivery = await ctx.subagents.sendMessage(agent, child.id, [{ type: 'text', text: 'mock-relay' }], { signal });
    assert.equal(typeof delivery, 'string');
    await waitForIdle();
    const events = child.session.snapshotEvents().slice(before);
    const relay = events.flatMap((event) => event.data.inserted ?? []).find((message) => message.id === delivery);
    assert.equal(relay.source.senderSessionId, agent.id);
    assert.equal(relay.source.kind, 'agent-message');
    assert.ok(relay.content.some((block) => block.text === 'mock-relay'));
    assert.ok(events.some((event) => event.type === 'turn/start'));
    assert.ok(events.some((event) => event.type === 'turn/end'));
    assert.equal(ctx.agentTeams.listTasks(agent).length, 1);
    const request = { childSessionId: child.id, requestId: 'mock-repeat', delivery: 'queue',
      content: [{ type: 'text', text: 'mock repeat' }] };
    const copies = await Promise.all([ctx.subagents.prompt(request, signal), ctx.subagents.prompt(request, signal)]);
    assert.notEqual(copies[0].messageId, copies[1].messageId);
    const { isQuotaExceededError } = await desktopSdk('dsh-llm');
    assert.equal(isQuotaExceededError('insufficient quota'), true);
    assert.equal(isQuotaExceededError('rate limit'), false);

    const probeDir = await writeDesktopProbe();
    t.after(() => rm(probeDir, { recursive: true, force: true }));
    const probe = await import(pathToFileURL(join(probeDir, 'index.mjs')).href);
    await ctx.plugin(probe);
    const batch = await ctx.tools.execute({ agent, signal, calls: [
      { type: 'tool_call', id: 'mock-probe-call', name: 'mock_host_probe', arguments: '{}' },
    ] });
    const receipt = batch.results[0].result.value;
    assert.ok(receipt, JSON.stringify(batch.results[0]));
    assert.equal(receipt.rootId, agent.id);
    assert.ok(receipt.children.some((address) => address.childSessionId === child.id && address.parentSessionId === agent.id));
  });

  test('real DSH native and Node PTC run_code share one kernel request and preserve business failure', { skip: sdkSkip }, async (t) => {
    const { kernel, ctx, owner, call, ptc, requests, agent } = await toolFixture(t);
    for (const name of ['autoskill_read', 'autoskill_task']) {
      const definition = ctx.tools.get(name, owner);
      assert.equal(typeof definition.output.render, 'function');
      assert.equal(definition.output.schema.type, 'object');
    }
    const before = await kernel.snapshot();
    const args = { operation: 'binding.put', request_id: 'native-ptc-same-request',
      payload: { project_id: kernel.project, task_session_id: '同一内核任务', label: 'Same native and PTC request' } };
    const native = await call(owner, 'autoskill_task', args);
    assert.equal(native.isError, false, resultText(native));
    assert.equal(native.value.request_state, 'completed');
    assert.equal(native.value.identity.host_session_id, owner.session.id);
    assert.equal(native.value.identity.task_session_id, '同一内核任务');
    assert.equal(native.meta.autoskill.request_id, args.request_id);
    const afterNative = await kernel.snapshot();
    assert.equal(afterNative.tables.host_task_bindings.length, before.tables.host_task_bindings.length + 1);
    assert.equal(afterNative.tables.host_task_requests.length, before.tables.host_task_requests.length + 1);
    const conflict = await call(owner, 'autoskill_task', { ...args, payload: { ...args.payload, label: 'A different intent' } });
    assert.equal(conflict.isError, true, 'the request ID must remain bound to its original payload');
    assert.deepEqual(await kernel.snapshot(), afterNative);
    await ptc(owner);
    const direct = await call(owner, 'autoskill_task', args);
    assert.equal(direct.isError, true, 'the real PTC executor must reject a native name at the root');
    const nested = await call(owner, 'run_code', {
      code: `return await tools.autoskill_task(${JSON.stringify(args)});`, description: 'Replay one existing autoSkill request through PTC',
    });
    assert.equal(nested.isError, false, resultText(nested));
    assert.deepEqual(nested.value.result, native.value);
    assert.deepEqual(await kernel.snapshot(), afterNative, 'PTC replay must not repeat a kernel mutation or write another receipt');
    assert.equal(requests.filter((request) => request.method === 'POST' && request.path === '/api/host/bindings').length, 1);
    const dispatches = owner.session.snapshotEvents().filter((event) => event.type === 'tool/ptc-dispatch' && event.data.name === 'autoskill_task');
    assert.equal(dispatches.length, 1, 'the real run_code transport records its nested dispatch');
    assert.equal(dispatches[0].data.arguments.request_id, args.request_id);
    assert.equal(dispatches[0].data.isError, false);
    const nativeReader = await ctx.agents.create({ sessionId: 'dsh-sdk-reader', meta: { cwd: kernel.workspace } });
    const read = await call(nativeReader.agent, 'autoskill_read', { resource: 'run', query: { run_id: kernel.run.id } });
    assert.equal(read.isError, false, resultText(read));
    assert.equal(read.value.data.status, 'Fail', 'business failure is data, not a transport error or a success claim');
    assert.equal(read.value.data.failed, 1);
    const report = await call(owner, 'run_code', {
      code: `return await tools.autoskill_read(${JSON.stringify({ resource: 'report', query: { report_id: kernel.run.test_report.report_id } })});`,
      description: 'Verify the existing failed task report through PTC',
    });
    assert.equal(report.isError, false, resultText(report));
    assert.equal(report.value.result.data.host_files.status, 'verified');
    assert.equal(report.value.result.data.host_files.presented, false);
    assert.equal(report.value.result.data.host_files.present_input.files.length, 3);
    assert.deepEqual(new Set(report.value.result.data.host_files.present_input.files.map((file) => file.path)),
      new Set([kernel.run.test_report.excel, kernel.run.test_report.markdown, kernel.run.test_report.bugs]));
    assert.equal(owner.session.snapshotEvents().some((event) => event.type === 'deliverables/presented' || event.type === 'turn/start'), false);
    assert.deepEqual(await kernel.snapshot(), afterNative, 'reading an existing report cannot generate another task or report');
    const ownerB = await agent('dsh-sdk-乙');
    const independent = await call(ownerB, 'autoskill_task', args);
    assert.equal(independent.isError, false, resultText(independent));
    assert.equal(independent.value.identity.host_session_id, ownerB.session.id);
    assert.notEqual(independent.value.data.binding.id, native.value.data.binding.id, 'the same request ID in another host Session is independent');
  });

  test('real DSH run.start enqueues and executes one frozen run across native and PTC retries', { skip: sdkSkip }, async (t) => {
    const { kernel, owner, call, ptc, requests, service } = await toolFixture(t);
    const before = await kernel.snapshot();
    const args = { operation: 'run.start', request_id: 'one-real-run', binding_id: kernel.bindings.report.id,
      payload: { request: { family: 'replay', case_ids: ['TC-SDK-001'], headed: false } } };
    const native = await call(owner, 'autoskill_task', args);
    assert.equal(native.isError, false, resultText(native));
    assert.equal(native.value.request_state, 'completed', resultText(native));
    assert.equal(native.value.data.state, 'accepted');
    const runId = native.value.data.run_id;
    assert.notEqual(runId, kernel.run.id);
    await ptc(owner);
    const nested = await call(owner, 'run_code', {
      code: `return await tools.autoskill_task(${JSON.stringify(args)});`, description: 'Recover the same queued autoSkill execution request',
    });
    assert.equal(nested.isError, false, resultText(nested));
    assert.deepEqual(nested.value.result.identity, native.value.identity);
    assert.equal(nested.value.result.request_id, native.value.request_id);
    for (const field of ['request_id', 'scope', 'idempotency_key', 'payload_hash', 'run_id', 'created_at']) {
      assert.equal(nested.value.result.data[field], native.value.data[field], 'the immutable execution receipt must match: ' + field);
    }
    const finished = await finishedRun(service, owner, runId);
    assert.equal(finished.status, 'Fail', 'the unchanged business oracle still fails in the newly executed task');
    assert.equal(finished.test_report.status, 'ready');
    assert.notEqual(finished.test_report.excel, kernel.run.test_report.excel);
    const after = await kernel.snapshot();
    assert.equal(after.tables.runs.length, before.tables.runs.length + 1);
    assert.equal(after.tables.execution_requests.length, before.tables.execution_requests.length + 1);
    assert.equal(after.tables.results.length, before.tables.results.length + 1);
    assert.equal(requests.filter((request) => request.method === 'POST' && request.path === '/api/execution-requests').length, 1);
  });

  test('real DSH CommandsService exposes only parameterless skill activation and queues full instructions without waking a model', { skip: sdkSkip }, async (t) => {
    const { kernel, ctx, owner, service } = await toolFixture(t);
    const before = await kernel.snapshot();
    const signal = new AbortController().signal;
    const { bundledSkills } = await import('../plugin/index.mjs');
    const skill = (await bundledSkills())[0];
    ctx.skills.register(skill);
    const commands = await ctx.commands.list(owner);
    const entries = commands.filter((entry) => entry.name.startsWith('autoskill'));
    assert.deepEqual(entries.map((entry) => entry.name), ['autoskill-use']);
    assert.equal(entries[0].input, undefined);
    const activated = await ctx.commands.execute(owner, '/autoskill-use', [], signal);
    assert.equal(activated.result.kind, 'success', activated.result.text);
    assert.equal(owner.inbox.nextStep.length, 1);
    assert.equal(owner.inbox.nextStep[0].source.kind, 'skill-invocation');
    assert.equal(owner.inbox.nextStep[0].source.name, 'autoskill');
    assert.equal(owner.inbox.nextStep[0].content[0].text, skill.content);
    assert.equal(owner.status, 'idle');
    assert.deepEqual(await kernel.snapshot(), before, 'skill activation must not create kernel work or reports');
    assert.equal((await service.context(owner)).status, 'selection_required');
    const invalid = await ctx.commands.execute(owner, '/autoskill-use status', [], signal);
    assert.equal(invalid.result.kind, 'error');
    assert.equal(owner.inbox.nextStep.length, 1, 'rejected arguments never enqueue another invocation');
    const events = owner.session.snapshotEvents();
    assert.equal(events.filter((event) => event.type === 'command/run').length, 2);
    assert.equal(events.filter((event) => event.type === 'command/done').length, 2);
    assert.equal(events.some((event) => ['turn/start', 'model/request', 'deliverables/presented', 'user/message'].includes(event.type)), false);
  });

  test('real DSH Connection Fetch registry routes an owner peer to this kernel and exact report', { skip: sdkSkip }, async (t) => {
    const { kernel, ctx, owner, requests } = await toolFixture(t);
    const credentials = await sdk('dsh-credentials-local');
    await ctx.plugin(credentials.default, { path: join(kernel.workspace, '.sdk-credentials.yaml'), dshHome: kernel.workspace, watch: false });
    await ctx.plugin(await sdk('dsh-client-connection'));
    const peer = ctx.connection.createPeer({ principal: { kind: 'owner' } });
    const handler = ctx.connection.createSharedFetchHandler('/api');
    const request = (path, init) => handler.fetch(new Request('http://127.0.0.1:9876' + path, init), peer);
    const before = await kernel.snapshot();
    const hostConfig = await request('/api/autoskill.host');
    assert.equal(hostConfig.status, 200);
    assert.equal((await hostConfig.json()).dashboard_origin, kernel.origin, 'the active custom dashboard port comes from this backend');
    const context = await request('/api/autoskill.context?session_id=' + owner.session.id);
    assert.equal(context.status, 200);
    assert.equal(context.headers.get('cache-control'), 'no-store');
    assert.equal((await context.json()).status, 'selection_required');
    const other = await request('/api/autoskill.context?session_id=dsh-sdk-B&binding_id=' + kernel.bindings.A.id);
    assert.equal(other.status, 400, 'the proxy preserves the kernel BindingError HTTP contract');
    assert.equal((await other.json()).code, 'not_found');
    const read = await request('/api/autoskill.read?session_id=' + owner.session.id + '&resource=run&run_id=' + kernel.run.id);
    assert.equal(read.status, 200);
    assert.equal((await read.json()).data.status, 'Fail');
    const download = await request('/api/autoskill.report?session_id=' + owner.session.id + '&format=excel&report_id=' + kernel.run.test_report.report_id);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('cache-control'), 'no-store');
    assert.equal(Buffer.compare(Buffer.from(await download.arrayBuffer()), await readFile(kernel.run.test_report.excel)), 0);
    const callsBeforeInvalid = requests.length;
    assert.equal((await request('/api/autoskill.context')).status, 400);
    assert.equal((await request('/api/autoskill.task')).status, 404, 'GET must not dispatch the task route');
    assert.equal((await request('/api/autoskill.report?session_id=' + owner.session.id + '&format=../../arbitrary&report_id=' + kernel.run.test_report.report_id)).status, 400);
    assert.equal(requests.length, callsBeforeInvalid);
    assert.equal(owner.session.snapshotEvents().some((event) => event.type === 'turn/start' || event.type === 'deliverables/presented'), false);
    assert.deepEqual(await kernel.snapshot(), before);
    const task = { session_id: owner.session.id, operation: 'binding.select', request_id: 'connection-select',
      payload: { binding_id: kernel.bindings.A.id, expected_revision: 0 } };
    const submit = () => request('/api/autoskill.task', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(task) });
    const selected = await submit();
    assert.equal(selected.status, 200);
    assert.equal((await selected.json()).data.selection.binding_id, kernel.bindings.A.id);
    const afterSelection = await kernel.snapshot();
    const repeated = await submit();
    assert.equal(repeated.status, 200);
    await repeated.json();
    assert.equal(requests.filter((entry) => entry.method === 'POST' && entry.path === '/api/host/bindings/select').length, 1);
    assert.deepEqual(await kernel.snapshot(), afterSelection);
  });

  test('real DSH rejects invalid arguments and pre-dispatch abort without touching the kernel', { skip: sdkSkip }, async (t) => {
    const { kernel, owner, call, ptc, requests } = await toolFixture(t);
    const before = await kernel.snapshot();
    for (const args of [null, [], {}, { operation: 'not-an-operation', request_id: 'invalid' },
      { operation: 'binding.put' }, { operation: 'binding.put', request_id: 'invalid', payload: [] },
      { operation: 'binding.put', request_id: 'invalid', extra: true }]) {
      const result = await call(owner, 'autoskill_task', args);
      assert.equal(result.isError, true, JSON.stringify(args));
    }
    const args = { operation: 'binding.put', request_id: 'aborted-before-dispatch', payload: { task_session_id: 'never-created' } };
    assert.equal((await call(null, 'autoskill_task', args)).isError, true, 'Agent ownership comes from exec.agent');
    const controller = new AbortController();
    controller.abort(new Error('caller stopped before dispatch'));
    const aborted = await call(owner, 'autoskill_task', args, { signal: controller.signal });
    assert.equal(aborted.isError, true);
    await ptc(owner);
    const invalidPtc = await call(owner, 'run_code', {
      code: 'return await tools.autoskill_task({operation:"binding.put"});', description: 'Reject an incomplete autoSkill task request',
    });
    assert.equal(invalidPtc.isError, true);
    const abortedPtc = await call(owner, 'run_code', {
      code: `return await tools.autoskill_task(${JSON.stringify(args)});`, description: 'Abort before a nested autoSkill request',
    }, { signal: controller.signal });
    assert.equal(abortedPtc.isError, true);
    assert.equal(requests.length, 0, 'invalid or pre-aborted work must never reach the HTTP transport');
    assert.deepEqual(await kernel.snapshot(), before);
  });

  test('real DSH abort after kernel acceptance retains an honest recovery receipt and does not repeat work', { skip: sdkSkip }, async (t) => {
    const controller = new AbortController();
    let committedResponse;
    const { kernel, owner, call, requests, service } = await toolFixture(t, {
      afterResponse: async (url, init, response) => {
        if (init.method === 'POST' && new URL(url).pathname === '/api/execution-requests') {
          assert.equal(response.ok, true);
          committedResponse = await response.clone().json();
          controller.abort(new Error('caller stopped after the kernel accepted the request'));
        }
      },
    });
    const before = await kernel.snapshot();
    const args = { operation: 'run.start', request_id: 'accepted-then-aborted', binding_id: kernel.bindings.report.id,
      payload: { request: { family: 'replay', case_ids: ['TC-SDK-001'], headed: false } } };
    const result = await call(owner, 'autoskill_task', args, { signal: controller.signal });
    assert.equal(committedResponse.state, 'accepted', 'the real kernel committed before cancellation');
    assert.ok(committedResponse.run_id);
    assert.equal(result.isError, true, 'the SDK still reports caller cancellation');
    assert.match(resultText(result), /不代表业务已取消|业务状态未被改变为取消/);
    assert.match(resultText(result), /accepted-then-aborted/);
    const finished = await finishedRun(service, owner, committedResponse.run_id);
    assert.equal(finished.status, 'Fail', 'cancelling the host wait must not cancel the accepted business run');
    const accepted = await kernel.snapshot();
    assert.equal(accepted.tables.runs.length, before.tables.runs.length + 1);
    assert.equal(accepted.tables.execution_requests.length, before.tables.execution_requests.length + 1);
    const lookup = await call(owner, 'autoskill_read', { resource: 'operation', query: { request_id: args.request_id } });
    assert.equal(lookup.isError, false, resultText(lookup));
    assert.equal(lookup.value.data.request_state, 'completed', 'a read must recover the actual accepted execution receipt');
    assert.equal(lookup.value.data.data.run_id, committedResponse.run_id);
    const replay = await call(owner, 'autoskill_task', args);
    assert.equal(replay.isError, false, resultText(replay));
    assert.deepEqual(replay.value, lookup.value.data);
    assert.equal(requests.filter((request) => request.method === 'POST').length, 1);
    assert.deepEqual((await kernel.snapshot()).tables, accepted.tables, 'an uncertain accepted request must never be re-POSTed automatically');
  });

  test('workspace-write SDK presents the frozen design before bridge execution and the same task final reports afterward', { skip: sdkSkip }, async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'autoskill DSH caller-'));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const { kernel, ctx, owner, call } = await toolFixture(t, { cwd, sandboxMode: 'workspace-write' });
    const policy = ctx.sandboxPolicy.resolve({ session: owner.session });
    assert.deepEqual([policy.mode, policy.workspaceRoot], ['workspace-write', cwd]);
    assert.notEqual(kernel.workspace, cwd);
    const { runtimeContext } = await import('../plugin/index.mjs');
    const env = { ...process.env, AUTOSKILL_BRIDGE: 'on', AUTOSKILL_CASE_SKILL: join(kernel.workspace, 'plans'), AUTOSKILL_WORKFLOW_BINDING: '' };
    const cli = (...args) => executeFile(kernel.spec.node, [join(ROOT, 'skills', 'autoskill', 'app', 'autoskill', 'main.mjs'),
      '--runtime-context', runtimeContext(kernel.spec), '--host-session', owner.session.id, '--session', 'initial-delivery', ...args], { cwd, env });
    const source = join(cwd, '完整 设计.json');
    await writeFile(source, JSON.stringify({
      features: [{
        id: 'F-DSH',
        module: 'Core',
        name: 'Priority and owner',
        kind: 'display',
        scenarios: [
          { id: 'F-DSH-S1', type: '正常', name: 'Priority high' },
          { id: 'F-DSH-S2', type: '正常', name: 'Owner present' },
        ],
      }],
      cases: [
        { id: 'DESIGN-9', scenario: 'F-DSH-S1', title: 'Priority must be high', steps: ['Read priority'], expected: ['high'] },
        { id: 'DESIGN-2', scenario: 'F-DSH-S2', title: 'Another design', steps: ['Read owner'], expected: ['Owner is present'] },
      ],
    }));
    const first = JSON.parse((await cli('plan', 'write', kernel.project, '--file', source)).stdout);
    assert.equal(first.test_report.status, 'ready');
    assert.equal(first.test_report.report_id, first.initial_report_id);
    assert.deepEqual(first.test_report.summary_counts, { Pass: 0, Fail: 0, NotRun: 2 });
    const initialBytes = await readFile(first.initial_excel);
    assert.deepEqual(initialBytes, await readFile(first.delivery_excel));
    const query = { report_id: first.initial_report_id, delivery: 'initial', task_id: first.task_id };
    const prepared = await call(owner, 'autoskill_read', { resource: 'report', query });
    assert.equal(prepared.isError, false, resultText(prepared));
    const initial = prepared.value.data.host_files;
    assert.equal(initial.status, 'verified');
    assert.equal(initial.presented, false);
    assert.deepEqual(initial.present_input.files.map((file) => file.path), [first.initial_excel]);
    const presented = () => owner.session.snapshotEvents().filter((event) => event.type === 'deliverables/presented');
    assert.equal(presented().length, 0);
    owner.session.append('turn/start', { turn: 1 });
    const initialDelivery = await call(owner, 'present', initial.present_input);
    assert.equal(initialDelivery.isError, false, resultText(initialDelivery));
    assert.deepEqual(presented().map((event) => event.data.files), [initial.present_input.files]);

    await cli('plan', 'link', 'DESIGN-9', 'TC-SDK-001');
    let runId;
    await assert.rejects(cli('run', kernel.project, '--case', 'TC-SDK-001'), (error) => {
      assert.equal(error.code, 1);
      const failed = JSON.parse(error.stdout);
      assert.equal(failed.failed, 1);
      assert.equal(failed.plan.task_id, first.task_id);
      runId = failed.run_id;
      return true;
    });
    const run = await (await fetch(kernel.origin + '/api/runs/' + runId)).json();
    const { detail } = run.results.find((item) => item.case_id === 'TC-SDK-001');
    const check = detail.assertions.find((item) => item.name === '字段 /priority');
    assert.deepEqual([detail.response.status, check.expected, check.actual, check.passed], [200, 'high', 'medium', false]);
    assert.deepEqual(detail.screenshots ?? [], []);
    const last = JSON.parse((await cli('plan', 'show')).stdout);
    assert.equal(last.task_id, first.task_id);
    assert.equal(last.initial_report_id, first.initial_report_id);
    assert.equal(last.delivery_excel, first.delivery_excel);
    assert.deepEqual(last.cases.map(({ id, status }) => [id, status]), [['DESIGN-9', '失败'], ['DESIGN-2', '未执行']]);
    const report = last.test_report;
    assert.equal(report.status, 'ready');
    assert.deepEqual(report.summary_counts, { Pass: 0, Fail: 1, NotRun: 1 });
    assert.notEqual(report.report_id, first.initial_report_id);
    assert.deepEqual(initialBytes, await readFile(first.initial_excel));
    assert.notDeepEqual(initialBytes, await readFile(last.delivery_excel));
    const finished = await call(owner, 'autoskill_read', { resource: 'report', query: { report_id: report.report_id, task_id: first.task_id } });
    assert.equal(finished.isError, false, resultText(finished));
    const final = finished.value.data.host_files;
    assert.equal(final.status, 'verified');
    assert.equal(final.presented, false);
    assert.deepEqual(final.present_input.files.map((file) => file.path), [report.excel, report.markdown, report.bugs]);
    assert.equal(presented().length, 1);
    const finalDelivery = await call(owner, 'present', final.present_input);
    assert.equal(finalDelivery.isError, false, resultText(finalDelivery));
    assert.deepEqual(presented().map((event) => event.data.files), [initial.present_input.files, final.present_input.files]);
    owner.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  });

  test('real DSH present commits only accessible reports in an owning Agent open turn', { skip: sdkSkip }, async (t) => {
    const fixture = await kernelFixture(t);
    const { ctx, agent, call } = await sdkHost(t, fixture.workspace);
    const owner = await agent('dsh-sdk-present');
    const report = fixture.run.test_report;
    assert.ok(report.bugs && report.bugs_download_url && report.bugs_sha256 && report.bugs_size);
    const files = [{ path: report.excel, description: '真实失败任务 Excel' },
      { path: report.markdown, description: '同一任务 Markdown' }, { path: report.bugs, description: '同一任务 Bug 清单' }];
    const events = () => owner.session.snapshotEvents().filter((event) => event.type === 'deliverables/presented');
    const before = await fixture.snapshot();
    const { reportFiles } = await import('../plugin/host-files.mjs');
    const legacy = { ...report, bugs: undefined, bugs_download_url: undefined, bugs_sha256: undefined, bugs_size: undefined };
    const missingBugs = { ...report, bugs: join(fixture.workspace, 'missing-bugs.md') };
    for (const receipt of [legacy, missingBugs]) {
      const unavailable = await reportFiles(receipt, { fs: ctx.fs, cwd: fixture.workspace, signal: new AbortController().signal });
      assert.equal(unavailable.status, 'unavailable');
      assert.equal(unavailable.presented, false);
      assert.equal(unavailable.present_input, undefined, 'an incomplete old receipt cannot invent a third deliverable');
    }
    assert.equal((await call(null, 'present', { files })).isError, true);
    assert.equal(events().length, 0);
    const closed = await call(owner, 'present', { files });
    assert.equal(closed.isError, true);
    assert.match(resultText(closed), /open turn/);
    assert.equal(events().length, 0);
    owner.session.append('turn/start', { turn: 1 });
    const incomplete = files.map((file, index) => index === 2 ? { ...file, path: missingBugs.bugs } : file);
    assert.equal((await call(owner, 'present', { files: incomplete })).isError, true);
    assert.equal(events().length, 0, 'two accessible files plus a missing Bug list must not publish a partial delivery');
    for (const path of [join(fixture.workspace, 'missing.xlsx'), fixture.workspace]) {
      assert.equal((await call(owner, 'present', { files: [{ path }] })).isError, true);
      assert.equal(events().length, 0);
    }
    const removeBlock = ctx.on('tools/post-execute', async (_exec, _result, next) => {
      await next();
      return { kind: 'block', feedback: [{ type: 'text', text: 'Acceptance policy rejects this result.' }] };
    });
    const blocked = await call(owner, 'present', { files });
    assert.equal(blocked.isError, true);
    assert.equal(events().length, 0);
    removeBlock();
    const accepted = await call(owner, 'present', { files });
    assert.equal(accepted.isError, false, resultText(accepted));
    assert.deepEqual(accepted.value.files, files);
    assert.equal(events().length, 1);
    assert.deepEqual(events()[0].data.files, files);
    owner.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    assert.equal((await call(owner, 'present', { files })).isError, true);
    assert.equal(events().length, 1);
    assert.deepEqual(await fixture.snapshot(), before, 'present declares files; it must not regenerate reports or alter kernel state');
  });
}
