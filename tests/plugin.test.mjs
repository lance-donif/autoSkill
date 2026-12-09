// Contract tests for the DeepSeek Harness plugin. They prove the entry points have the expected
// shape; they do not prove the plugin loads inside a real DSH host (none is available here).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { bundledSkills, registerSkills, runtimeSpec, runtimeContext, proxyEnvironment, findSkillDir, PACKAGE_ROOT, SKILL_DIR } from '../plugin/index.mjs';
import { toolDefinitions } from '../plugin/host-tools.mjs';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';

test('registers autoSkill and case-writing rules with independent resource bases', async () => {
  const skills = await bundledSkills();
  assert.equal(skills.length, 2);
  assert.equal(skills[0].name, 'autoskill');
  assert.equal(skills[0].resourceBase.kind, 'directory');
  assert.equal(skills[0].resourceBase.path, SKILL_DIR);
  assert.match(skills[0].content, /autoskill record start/);
  assert.ok(skills[0].description.length > 40);
  assert.equal(skills[1].name, 'test-cases');
  assert.equal(skills[1].resourceBase.kind, 'directory');
  assert.equal(skills[1].resourceBase.path, join(SKILL_DIR, 'references', 'test-cases'));
  assert.match(skills[1].content, /至少三位序号/);
  assert.match(skills[1].content, /内核报告渲染器/);
  for (const resource of ['references/workbook-rules.md', 'scripts/validate-test-cases.mjs', 'agents/openai.yaml', 'assets/icon.svg', 'source.json', 'upstream/test-cases.rar']) {
    assert.ok(existsSync(join(skills[1].resourceBase.path, resource)), resource);
  }
});

test('dashboard is started by argv with offline switches, never through a shell', () => {
  assert.throws(() => runtimeSpec({ port: 80 }));
  assert.throws(() => runtimeSpec({ port: 8787.5 }));
  const spec = runtimeSpec({ port: 8788, node: 'C:/node/node.exe', workspace: './ws' });
  assert.equal(spec.node, 'C:/node/node.exe');
  assert.equal(spec.origin, 'http://127.0.0.1:8788');
  assert.deepEqual(spec.args, ['app/autoskill/main.mjs', 'dashboard', '--port', '8788']);
  assert.equal(spec.cwd, SKILL_DIR);
  assert.ok(existsSync(join(spec.cwd, 'app', 'autoskill', 'cli.mjs')));
  for (const key of ['DO_NOT_TRACK', 'OTEL_SDK_DISABLED', 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD', 'SE_AVOID_STATS', 'SE_OFFLINE']) assert.ok(spec.env[key], key);
  assert.ok(spec.env.AUTOSKILL_WORKSPACE.endsWith('ws'));
});

test('Node proxy spelling preserves host policy, domain ports and lowercase precedence', () => {
  const host = { NO_PROXY: 'ignored.invalid', no_proxy: 'localhost,::1,[::1],.business.invalid,exact.invalid:8443,[2001:db8::2]:8443' };
  const before = { ...host };
  assert.deepEqual(proxyEnvironment(host), {
    NO_PROXY: 'localhost,::1,.business.invalid,exact.invalid:8443,[2001:db8::2]:8443',
    no_proxy: 'localhost,::1,.business.invalid,exact.invalid:8443,[2001:db8::2]:8443',
  });
  assert.deepEqual(host, before);
  assert.deepEqual(proxyEnvironment({ NO_PROXY: 'business.invalid', no_proxy: '' }), { NO_PROXY: '', no_proxy: '' });
});

test('runtimeSpec applies Node proxy environment without mutating host process env', () => {
  const original = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
  try {
    process.env.NO_PROXY = process.env.no_proxy = 'localhost,127.0.0.1,::1,[::1],business.invalid:8443';
    const spec = runtimeSpec({ node: process.execPath });
    assert.equal(spec.node, process.execPath);
    assert.equal(spec.env.no_proxy, 'localhost,127.0.0.1,::1,business.invalid:8443');
    assert.equal(spec.env.NO_PROXY, 'localhost,127.0.0.1,::1,business.invalid:8443');
    assert.equal(process.env.no_proxy, 'localhost,127.0.0.1,::1,[::1],business.invalid:8443');
  } finally {
    for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test('registered commands bind the same custom workspace and port as the service', async () => {
  const spec = runtimeSpec({ workspace: './a workspace/资料', port: 8876 });
  const token = runtimeContext(spec);
  const binding = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  assert.equal(binding.workspace, spec.env.AUTOSKILL_WORKSPACE);
  assert.equal(binding.port, 8876);
  assert.equal(binding.host, 'dsh');
  const skills = await bundledSkills(SKILL_DIR, spec);
  assert.ok(skills[0].content.includes(`autoskill --runtime-context=${token} record start`));
  assert.ok(!skills[0].content.includes('autoskill record start'));
  assert.match(token, /^[a-zA-Z0-9_-]+$/);
});

test('the registered skill resumes manual login with the original runtime and browser task', async () => {
  const spec = runtimeSpec({ workspace: join(tmpdir(), 'autoskill manual-login-contract'), port: 8876 });
  const token = runtimeContext(spec);
  const [skill] = await bundledSkills(SKILL_DIR, spec);
  const login = skill.content.slice(skill.content.indexOf('## 登录：'), skill.content.indexOf('## 接口候选'));
  assert.ok(login.includes(`autoskill --runtime-context=${token} browser snapshot`));
  assert.ok(login.includes(`autoskill --runtime-context=${token} browser tab list`));
  assert.match(login, /保持原.*--host-session.*--session/);
  assert.match(login, /browser_session.*不能拿它替换.*--session/);
  assert.match(login, /手工登录只恢复当前浏览器/);
  const blocked = skill.content.split('\n').find((line) => line.startsWith('- `needs_login`'));
  assert.match(blocked, /保持打开.*原.*--session/);
  assert.match(blocked, /不要 `record cancel` \/ 再 `record start`/);
  assert.match(skill.content, /用户最新明确要求显示浏览器.*--headed/);
  assert.match(skill.content, /payload.request.*headed:true/);
  assert.match(skill.content, /临时覆盖不改写保存的窗口偏好/);
});

test('host guidance accompanies the entry skill without rewriting a user case skill', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill host-guidance-'));
  try {
    const skill = join(root, 'autoskill');
    const cases = join(root, 'autoskill-cases');
    mkdirSync(skill);
    mkdirSync(cases);
    cpSync(join(SKILL_DIR, 'references', 'test-cases'), join(skill, 'references', 'test-cases'), { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: autoskill\ndescription: 测试系统\n---\n运行测试。\n');
    writeFileSync(join(cases, 'SKILL.md'), '---\nname: autoskill-cases\ndescription: 用户用例格式\n---\n保留用户模板。\n');
    const skills = await bundledSkills(skill);
    assert.equal(skills.length, 3);
    const entry = skills[0].content;
    assert.match(entry, /用户明确要求多智能体协作时[^\n]+先调用 DSH 原生 subagent/);
    assert.ok(entry.indexOf('先调用 DSH 原生 subagent') < entry.indexOf('运行测试。'));
    assert.match(skills[0].content, /不要为 autoSkill 自动创建宿主待办/);
    assert.match(skills[0].content, /不调用 todo_write 展示测试计划/);
    assert.match(skills[0].content, /report.build 返回 status 为 complete/);
    assert.match(skills[0].content, /present 工具/);
    assert.equal(skills[1].name, 'test-cases');
    assert.equal(skills[1].resourceBase.path, join(skill, 'references', 'test-cases'));
    assert.match(skills[2].content, /保留用户模板。/);
    assert.ok(!skills[2].content.includes('todo_write'));
    assert.ok(!skills[2].content.includes('subagent'));
    assert.equal(skills[2].resourceBase.path, cases);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('portable and registered skills retain project coverage, continuation and honest completion rules', async () => {
  const portable = await readFile(join(SKILL_DIR, 'SKILL.md'), 'utf8');
  const spec = runtimeSpec({ workspace: join(tmpdir(), 'autoskill-project-coverage'), port: 8876 });
  const [registered] = await bundledSkills(SKILL_DIR, spec);
  for (const content of [portable, registered.content]) {
    const workflow = content.slice(content.indexOf('## 主工作流'), content.indexOf('## 登录：'));
    assert.match(workflow, /正常与异常分支/);
    assert.match(workflow, /继续不依赖该失败的功能/);
    assert.match(workflow, /交付已有成果并如实说明/);
    assert.match(workflow, /case submit.*--wait/);
  }
  const token = runtimeContext(spec);
  assert.ok(registered.content.includes(`autoskill --runtime-context=${token} knowledge write`));
  assert.match(registered.content, /正常、异常、边界、权限及跨模块依赖/);
  assert.match(registered.content, /不逐模块等待用户回复/);
  assert.match(registered.content, /有受阻或未验证项时明确交付“未完成”/);
  assert.match(registered.content, /报告 ready 只表示文件就绪/);
  assert.ok(!registered.content.includes('探页确认核心交互后立即'));
});

test('a missing runtime points source developers and offline users to the right setup', async () => {
  const before = process.env.AUTOSKILL_DEV_NODE;
  delete process.env.AUTOSKILL_DEV_NODE;
  const temp = mkdtempSync(join(tmpdir(), 'autoskill-no-runtime-'));
  try {
    const root = join(temp, 'package');
    const sourceDir = join(root, 'skills', 'autoskill');
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, 'SKILL.md'), '');
    writeFileSync(join(root, 'package-lock.json'), '{}');
    cpSync(join(PACKAGE_ROOT, 'plugin'), join(root, 'plugin'), { recursive: true });
    const entry = pathToFileURL(join(root, 'plugin', 'index.mjs'));
    const source = await import(entry.href);
    assert.equal(source.runtimeSpec().node, null);
    await assert.rejects(source.apply({}), /源码开发请在仓库根目录安装 Node 24 依赖（node_modules）/);

    mkdirSync(join(root, 'autoskill'));
    writeFileSync(join(root, 'autoskill', 'SKILL.md'), '');
    entry.search = 'layout=bundle';
    const bundle = await import(entry.href);
    await assert.rejects(bundle.apply({}), /缺少 .+node.+请选择匹配当前平台的完整离线包/);
  } finally {
    if (before !== undefined) process.env.AUTOSKILL_DEV_NODE = before;
    rmSync(temp, { recursive: true, force: true });
  }
});

test('Linux source deployment uses repo node_modules and keeps paths with spaces as argv', { skip: process.platform !== 'linux' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill linux-'));
  const before = process.env.AUTOSKILL_DEV_NODE;
  delete process.env.AUTOSKILL_DEV_NODE;
  try {
    writeFileSync(join(root, 'package-lock.json'), '{}');
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    mkdirSync(join(root, 'skills', 'autoskill'), { recursive: true });
    const spec = runtimeSpec({}, join(root, 'skills', 'autoskill'));
    assert.equal(spec.node, process.execPath);
    assert.equal(spec.cwd, join(root, 'skills', 'autoskill'));
  } finally {
    rmSync(root, { recursive: true, force: true });
    if (before !== undefined) process.env.AUTOSKILL_DEV_NODE = before;
  }
});

test('client registers dashboard and schedules panels pointing at the loopback dashboard', async () => {
  let registration;
  const window = { __ModuleLoader__: { load: (r) => { registration = r; } } };
  const forbidStorage = () => { throw new Error('Plugin activation must not touch user storage'); };
  Object.defineProperties(window, { localStorage: { get: forbidStorage }, sessionStorage: { get: forbidStorage } });
  const document = {};
  Object.defineProperty(document, 'cookie', { get: forbidStorage, set: forbidStorage });
  const clock = { now: 1700000000000, random: 0.5 };
  vm.runInNewContext(await readFile(new URL('../plugin/client.js', import.meta.url), 'utf8'), {
    window, document, Date: { now: () => clock.now }, Math: { random: () => clock.random },
    URL, URLSearchParams, AbortController, AbortSignal, fetch: () => Promise.resolve({ ok: true,
      json: () => Promise.resolve({ version: 1, dashboard_origin: 'http://127.0.0.1:8788' }) }),
  });
  assert.equal(registration.id, 'dsh-plugin-autoskill');
  const plugin = registration.factory((name) => { assert.equal(name, 'react'); return {
    createElement: (tag, props) => ({ tag, props }), useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }; });
  const records = [];
  const ctx = { effect: (fn) => fn(), on: () => () => undefined,
    slots: { inject: (_, fn) => fn(), register: (options, component) => { records.push({ options, component }); return () => undefined; } } };
  plugin.apply(ctx, { port: 8788 });
  assert.equal(records.length, 7);
  assert.equal(records.some((entry) => entry.options.name === 'conversation.input.dock'), false);
  await records.find((entry) => entry.options.key === 'autoskill_read').options.inject('session-a').autoskill.navigation.refreshHost();
  const panels = records.filter((r) => r.options.name === 'main');
  const urls = panels.map((panel) => new URL(panel.component().props.src));
  assert.deepEqual(urls.map((url) => url.origin), ['http://127.0.0.1:8788', 'http://127.0.0.1:8788']);
  assert.deepEqual(urls.map((url) => url.searchParams.get('embed')), ['1', '1']);
  assert.deepEqual(urls.map((url) => url.hash), ['#/dashboard', '#/schedules']);
  const loadId = urls[0].searchParams.get('activation');
  assert.ok(loadId);
  assert.equal(urls[1].searchParams.get('activation'), loadId);
  for (let render = 0; render < 3; render++) {
    clock.now += 1000;
    clock.random += 0.01;
    assert.deepEqual(panels.map((panel) => panel.component().props.src), urls.map((url) => url.href));
  }
  clock.now = 1700000000000;
  clock.random = 0.5;
  const previousCount = records.length;
  plugin.apply(ctx, { port: 8788 });
  await records.slice(previousCount).find((entry) => entry.options.key === 'autoskill_read').options.inject('session-a').autoskill.navigation.refreshHost();
  const reactivated = records.slice(previousCount).filter((r) => r.options.name === 'main').map((panel) => new URL(panel.component().props.src));
  assert.notEqual(reactivated[0].searchParams.get('activation'), loadId);
  assert.equal(reactivated[0].searchParams.get('activation'), reactivated[1].searchParams.get('activation'));
  assert.deepEqual(reactivated.map((url) => [url.origin, url.searchParams.get('embed'), url.hash]),
    [['http://127.0.0.1:8788', '1', '#/dashboard'], ['http://127.0.0.1:8788', '1', '#/schedules']]);
  assert.deepEqual(panels.map((panel) => panel.component().props.src), urls.map((url) => url.href));
  assert.throws(() => plugin.apply(ctx, { port: 1 }));
});

test('the skill is found in both the offline package layout and a source checkout', () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-layout-'));
  try {
    mkdirSync(join(root, 'skills', 'autoskill'), { recursive: true });
    writeFileSync(join(root, 'skills', 'autoskill', 'SKILL.md'), 'x');
    assert.equal(findSkillDir(root), join(root, 'skills', 'autoskill'));
    mkdirSync(join(root, 'autoskill'));
    writeFileSync(join(root, 'autoskill', 'SKILL.md'), 'x');
    assert.equal(findSkillDir(root), join(root, 'autoskill'));
    const spec = runtimeSpec({}, join(root, 'autoskill'));
    assert.equal(spec.bundled, process.platform === 'linux'
      ? join(root, 'autoskill', 'vendor', `linux-${process.arch}`, 'node', 'bin', 'node')
      : join(root, 'autoskill', 'vendor', 'windows-x64', 'node', 'node.exe'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Linux offline bundle takes its native Node before the source checkout runtime', { skip: process.platform !== 'linux' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill native-'));
  const before = process.env.AUTOSKILL_DEV_NODE;
  delete process.env.AUTOSKILL_DEV_NODE;
  try {
    const skill = join(root, 'autoskill');
    const nodeBin = join(skill, 'vendor', `linux-${process.arch}`, 'node', 'bin', 'node');
    mkdirSync(join(nodeBin, '..'), { recursive: true });
    writeFileSync(nodeBin, '');
    const spec = runtimeSpec({}, skill);
    assert.equal(spec.node, nodeBin);
  } finally {
    rmSync(root, { recursive: true, force: true });
    if (before !== undefined) process.env.AUTOSKILL_DEV_NODE = before;
  }
});

test('package manifest points at files that exist', async () => {
  const manifest = JSON.parse(await readFile(join(PACKAGE_ROOT, 'package.json'), 'utf8'));
  for (const target of [manifest.main, manifest.exports['./client'], manifest.dsh.bundle.patch]) assert.ok(existsSync(join(PACKAGE_ROOT, target)), target);
  for (const entry of manifest.files) assert.ok(existsSync(join(PACKAGE_ROOT, entry)), entry);
});

test('bundledSkills emit DSH boolean invocation flags and registerSkills rolls back on partial failure', async () => {
  const skills = await bundledSkills();
  for (const skill of skills) {
    if (skill.invocation === undefined) continue;
    assert.equal(typeof skill.invocation.userInvocable, 'boolean', skill.name + ': userInvocable must be boolean');
    assert.equal(typeof skill.invocation.modelInvocable, 'boolean', skill.name + ': modelInvocable must be boolean');
    assert.equal('disableModelInvocation' in skill.invocation, false, skill.name + ': must not emit disableModelInvocation');
  }
  const active = [];
  const ctx = {
    effect: (fn) => fn(),
    skills: {
      register: (skill) => {
        if (skill.name === 'bad') throw new Error('boom');
        active.push(skill.name);
        return () => { active.splice(active.indexOf(skill.name), 1); };
      },
    },
  };
  assert.throws(() => registerSkills(ctx, [{ name: 'first' }, { name: 'bad' }]), /boom/);
  assert.deepEqual(active, []);
});

test('main SKILL.md and host-tools enforce planless direct test workflow with unique login and report.build', async () => {
  const mainSkill = await readFile(join(SKILL_DIR, 'SKILL.md'), 'utf8');
  const hostToolsSrc = await readFile(join(PACKAGE_ROOT, 'plugin', 'host-tools.mjs'), 'utf8');
  assert.match(mainSkill, /无需先写计划/);
  assert.match(mainSkill, /as_login:true/);
  assert.match(mainSkill, /operation:"report\.build"/);
  assert.equal(mainSkill.includes('plan.write'), false, 'main SKILL.md must not instruct AI to call plan.write');
  assert.match(hostToolsSrc, /"operation":"report\.build"/);
  assert.equal(hostToolsSrc.includes('必须调 autoskill_task(operation="plan.write")'), false);
});

test('autoskill_task exposes shallow payload schema, inline fix_example on validation_error, and step templates', () => {
  const defs = toolDefinitions({ read: async () => ({}), task: async () => ({}), browser: async () => ({}) });
  const taskTool = defs.find((d) => d.name === 'autoskill_task');
  assert.ok(taskTool);
  assert.equal(taskTool.parameters.properties.payload.properties.plan, undefined, 'legacy plan fields are no longer advertised to the model');
  assert.ok(taskTool.parameters.properties.payload.properties.expected);
  assert.match(taskTool.parameters.properties.payload.properties.project_id.description, /dsh-*/);
  assert.match(taskTool.parameters.properties.request_id.description, /request_id|p2/);

  const errRendered = taskTool.output.render(
    { operation: 'case.submit' },
    { version: 1, request_state: 'failed', operation: 'case.submit', identity: {}, error: { code: 'validation_error', message: 'bad' } },
  );
  assert.match(errRendered[0].text, /[最小合法示例]/);
  assert.match(errRendered[0].text, /"operation":"case\.submit"/);
  assert.match(errRendered[0].text, /按报错修正后直接重试/);

  const deferredRendered = taskTool.output.render(
    { operation: 'case.submit' },
    { version: 1, operation: 'case.submit', request_id: 's0', request_state: 'completed', identity: {}, data: { status: 'staged', deferred_verify: true, published_ids: [] } },
  );
  assert.equal(deferredRendered[0].text.includes('[未入库告警]'), false, 'deferred staging must not trigger failure warning');

  const unpubRendered = taskTool.output.render(
    { operation: 'case.submit' },
    {
      version: 1,
      operation: 'case.submit',
      request_id: 's1',
      request_state: 'completed',
      identity: {},
      data: {
        status: 'complete',
        published_ids: [],
        runs: [{ status: 'Blocked', failed_cases: [{ status: 'Blocked', reason: '找不到随包浏览器' }] }],
      },
    },
  );
  assert.match(unpubRendered[0].text, /\[未入库告警\]/);
  assert.match(unpubRendered[0].text, /找不到随包浏览器/);

  const zeroRendered = taskTool.output.render(
    { operation: 'binding.select' },
    { version: 1, request_state: 'settled', operation: 'binding.select', identity: { project_id: 'demo' },
      _step_status: { project_id: 'demo', design_cases: 0, published_cases: 0, staged_cases: 0, unverified_writes: 0 } },
  );
  assert.match(zeroRendered[0].text, /暂存:0条/);
  assert.match(zeroRendered[0].text, /report\.build/);

  const stagedRendered = taskTool.output.render(
    { operation: 'case.submit' },
    { version: 1, request_state: 'completed', operation: 'case.submit', identity: { project_id: 'demo' },
      data: { status: 'staged', deferred_verify: true, published_ids: [],
        step_status: { project_id: 'demo', design_cases: 0, published_cases: 0, staged_cases: 2, unverified_writes: 0, gate: 'PENDING_VERIFY', can_stop: false } } },
  );
  assert.match(stagedRendered[0].text, /暂存:2条/);
  assert.match(stagedRendered[0].text, /operation="report\.build"/);

  const writeRendered = taskTool.output.render(
    { operation: 'binding.select' },
    { version: 1, request_state: 'settled', operation: 'binding.select', identity: { project_id: 'demo' },
      _step_status: { project_id: 'demo', design_cases: 0, published_cases: 0, staged_cases: 0, unverified_writes: 2 } },
  );
  assert.match(writeRendered[0].text, /"operation":"case.submit"/);
});

test('browserConfig.chrome falls back to systemChrome when bundled Chrome is absent unless bundled=true', () => {
  const ws = mkdtempSync(join(tmpdir(), 'autoskill-chrome-fallback-'));
  mkdirSync(join(ws, '.local'), { recursive: true });
  writeFileSync(join(ws, '.local', 'settings.json'), JSON.stringify({ browser: 'bundled' }));
  const oldChromium = process.env.AUTOSKILL_CHROMIUM;
  const oldBrowser = process.env.AUTOSKILL_BROWSER;
  try {
    delete process.env.AUTOSKILL_CHROMIUM;
    delete process.env.AUTOSKILL_BROWSER;
    const bundledOnly = browserConfig.chrome({ bundled: true, root: ws });
    const using = browserConfig.chrome({ root: ws });
    const sys = browserConfig.systemChrome();
    if (!existsSync(browserConfig.bundledChromePath())) {
      assert.equal(bundledOnly, null);
      assert.equal(using, sys);
    } else {
      assert.equal(using, bundledOnly);
    }
  } finally {
    if (oldChromium === undefined) delete process.env.AUTOSKILL_CHROMIUM;
    else process.env.AUTOSKILL_CHROMIUM = oldChromium;
    if (oldBrowser === undefined) delete process.env.AUTOSKILL_BROWSER;
    else process.env.AUTOSKILL_BROWSER = oldBrowser;
    rmSync(ws, { recursive: true, force: true });
  }
});
