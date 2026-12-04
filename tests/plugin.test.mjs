// Host-layer tests against a stub fetch: routes, methods, envelopes, error mapping and browser session naming.
// They do not replace loading the plugin in a real DSH host.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HostService, defaultBrowserSession, hostSessionId, problem } from '../plugin/service.mjs';
import { READ_RESOURCES, TASK_OPERATIONS, toolDefinitions } from '../plugin/tools.mjs';
import { pythonProxyEnvironment, runtimeSpec } from '../plugin/runtime.mjs';
import { COMMAND_NAME } from '../plugin/commands.mjs';
import { hostGuidance } from '../plugin/guidance.mjs';

const spec = { origin: 'http://127.0.0.1:8787', workspace: '/tmp/autoSkill-data', port: 8787 };

function stubFetch(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const call = { url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const result = handler(call);
    const status = result.status ?? 200;
    const body = typeof result.body === 'string' ? result.body : JSON.stringify(result.body ?? {});
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, calls };
}

function serviceWith(handler) {
  const stub = stubFetch(handler);
  return { service: new HostService(spec, { fetch: stub.fetch }), calls: stub.calls };
}

test('read routes map to the v3 host surface', async () => {
  const { service, calls } = serviceWith(() => ({ body: { ok: true } }));
  await service.state();
  await service.cases('verified');
  await service.caseStates({ status: 'fail', limit: 10 });
  await service.specs();
  await service.run('run-1');
  await service.report('run-1');
  await service.bugs({ status: 'open', limit: 5 });
  await service.schedules();
  await service.loadTests({ limit: 3 });
  assert.deepEqual(calls.map((call) => `${call.method} ${new URL(call.url).pathname}${new URL(call.url).search}`), [
    'GET /api/host/state',
    'GET /api/host/cases?scope=verified',
    'GET /api/host/case-states?status=fail&limit=10',
    'GET /api/host/specs',
    'GET /api/host/runs/run-1',
    'GET /api/host/runs/run-1/report',
    'GET /api/host/bugs?status=open&limit=5',
    'GET /api/host/schedules',
    'GET /api/host/load-tests?limit=3',
  ]);
});

test('write routes use POST/PATCH/DELETE with the payload body', async () => {
  const { service, calls } = serviceWith(() => ({ body: { ok: true } }));
  await service.initProject({ name: 'Demo', url: 'https://example.test' });
  await service.writeSpec({ spec: { module: 'm', cases: [] } });
  await service.startRun({ scope: 'draft', request_id: 'r1' }, 'session-1');
  await service.cancelRun('run-1');
  await service.addSchedule({ interval_min: 30 });
  await service.toggleSchedule('sch-1', false);
  await service.removeSchedule('sch-1');
  await service.exportBundle({});
  assert.deepEqual(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`), [
    'POST /api/host/project/init',
    'POST /api/host/specs',
    'POST /api/host/runs',
    'POST /api/host/runs/run-1/cancel',
    'POST /api/host/schedules',
    'PATCH /api/host/schedules/sch-1',
    'DELETE /api/host/schedules/sch-1',
    'POST /api/host/sync/export',
  ]);
  assert.equal(calls[2].body.scope, 'draft');
  assert.equal(calls[2].headers['X-Autoskill-Host-Session'], 'session-1');
  assert.equal(calls[5].body.enabled, false);
});

test('browser keeps one session per host session and forwards declared options only', async () => {
  const { service, calls } = serviceWith(() => ({ body: { ok: true, data: {} } }));
  const agent = { session: { id: 'session-abc' } };
  await service.browser(agent, { args: ['open', 'https://example.test'], headed: true, timeout: 30 });
  await service.browser(agent, { args: ['snapshot', '-i'] });
  assert.equal(calls[0].body.session, defaultBrowserSession(agent));
  assert.equal(calls[1].body.session, calls[0].body.session);
  assert.equal(calls[0].body.headed, true);
  assert.equal(calls[0].body.timeout, 30);
  assert.equal(calls[1].body.headed, undefined);
  assert.match(calls[0].url, /\/api\/host\/browser\/raw$/);
  await assert.rejects(() => service.browser(agent, { args: [] }), (error) => error.code === 'validation_error');
  await assert.rejects(() => service.browser(agent, { args: ['open'], project_id: 'x' }), (error) => error.code === 'validation_error');
});

test('non-ASCII host session ids travel base64url in a header', async () => {
  const { service, calls } = serviceWith(() => ({ body: { ok: true } }));
  await service.startRun({ scope: 'all' }, { session: { id: '会话-一' } });
  assert.equal(calls[0].headers['X-Autoskill-Host-Session'], undefined);
  assert.equal(Buffer.from(calls[0].headers['X-Autoskill-Host-Session-B64'], 'base64url').toString('utf8'), '会话-一');
});

test('server failures become coded problems, never silent successes', async () => {
  const { service } = serviceWith(() => ({ status: 400, body: { ok: false, code: 'run_rejected', message: '缺少 autoskill.yaml' } }));
  await assert.rejects(() => service.startRun({}, 's'), (error) => error.code === 'run_rejected' && /autoskill\.yaml/.test(error.message));
  const broken = serviceWith(() => ({ status: 200, body: 'not json' }));
  await assert.rejects(() => broken.service.state(), (error) => error.code === 'http_error');
});

test('read tool returns an envelope and reports business failures without throwing', async () => {
  const { service } = serviceWith((call) => {
    const path = new URL(call.url).pathname;
    if (path.endsWith('/state')) return { body: { version: 1, initialized: false } };
    if (path === '/api/host/runs' && call.method === 'POST') return { body: { ok: true, run_id: 'run-9', state: 'queued' } };
    if (path === '/api/host/browser/raw') return { body: { ok: true, data: { path: 'D:/a.png' } } };
    return { status: 404, body: { ok: false, code: 'run_not_found', message: '没有这个运行' } };
  });
  const [read, task, browser] = toolDefinitions(service);
  const exec = { agent: { session: { id: 's' } }, signal: undefined };
  const state = await read.execute({ resource: 'state' }, exec);
  assert.equal(state.ok, true);
  assert.equal(state.operation, 'read.state');
  assert.equal(state.data.initialized, false);
  const missing = await read.execute({ resource: 'run', run_id: 'nope' }, exec);
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'run_not_found');
  await assert.rejects(() => read.execute({ resource: 'nonsense' }, exec), (error) => error.code === 'validation_error');
  await assert.rejects(() => read.execute({ resource: 'state', binding_id: 'x' }, exec), (error) => error.code === 'validation_error');
  await assert.rejects(() => task.execute({ operation: 'run.start' }, exec), (error) => error.code === 'validation_error');
  const started = await task.execute({ operation: 'run.start', payload: { scope: 'all' } }, exec);
  assert.equal(started.ok, true);
  assert.equal(started.operation, 'run.start');
  assert.equal(started.data.run_id, 'run-9');
  const shot = await browser.execute({ args: ['screenshot', '--path', 'D:/a.png'] }, exec);
  assert.equal(shot.ok, true);
  assert.ok(READ_RESOURCES.includes('state') && TASK_OPERATIONS.includes('run.start'));
});

test('host identity and helper contracts', () => {
  assert.equal(hostSessionId({ session: { id: 'abc' } }), 'abc');
  assert.throws(() => hostSessionId({}), (error) => error.code === 'validation_error');
  assert.equal(problem('x', 'y').code, 'x');
  assert.equal(defaultBrowserSession({ session: { id: 'abc' } }), defaultBrowserSession({ session: { id: 'abc' } }));
  assert.notEqual(defaultBrowserSession({ session: { id: 'abc' } }), defaultBrowserSession({ session: { id: 'abd' } }));
});

test('runtime spec targets the v3 CLI and the configured data root', () => {
  const runtime = runtimeSpec({ port: 8790, python: 'python' });
  assert.deepEqual(runtime.args, ['-m', 'autoskill_v3.cli', '--project-dir', runtime.workspace, 'serve', '--port', '8790']);
  assert.equal(runtime.origin, 'http://127.0.0.1:8790');
  assert.equal(runtime.env.PYTHONPATH, runtime.cwd);
  assert.throws(() => runtimeSpec({ port: 80 }), /1024-65535/);
});

test('python proxy environment keeps IPv6 literals usable by httpx', () => {
  assert.deepEqual(pythonProxyEnvironment({}), {});
  const fixed = pythonProxyEnvironment({ no_proxy: 'localhost,[::1]:8080,[fe80::1],10.0.0.1' });
  assert.equal(fixed.NO_PROXY, 'localhost,all://[::1]:8080,fe80::1,10.0.0.1');
});

test('the human entry point and guidance describe v3, not the retired v2 contract', () => {
  assert.equal(COMMAND_NAME, 'autoskill-v3');
  for (const word of ['autoskill_read', 'autoskill_task', 'autoskill_browser', 'project.init', 'run.start', 'snapshot -i']) {
    assert.ok(hostGuidance.includes(word), `guidance should mention ${word}`);
  }
  for (const retired of ['binding.put', 'binding.select', 'workflow.next', 'host_files', 'report.retry', 'initial_excel']) {
    assert.ok(!hostGuidance.includes(retired), `guidance must not mention ${retired}`);
  }
});

test('nothing in the plugin or runtime mentions the retired v2 contract', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const retired = ['host/bindings', 'execution-requests', 'task-reports', 'host/deliveries', 'binding.put', 'binding.select',
    'workflow.next', 'host_files', 'initial_excel', 'report.retry', 'autoskill-use', '/api/schedules'];
  const files = [];
  for (const dir of ['plugin', 'autoskill_v3/autoskill_v3']) {
    for (const name of await readdir(dir)) {
      if (/\.(mjs|js|py|md)$/.test(name)) files.push(`${dir}/${name}`);
    }
  }
  const offenders = [];
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    for (const word of retired) {
      if (text.includes(word)) offenders.push(`${file}: ${word}`);
    }
  }
  assert.deepEqual(offenders, []);
});
