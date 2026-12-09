// Exercise real local HTTP and filesystem transport; SDK execution is tested separately.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HostService } from '../plugin/host-service.mjs';
import { registerRoutes } from '../plugin/host-routes.mjs';
import { prepareSources, reportFiles } from '../plugin/host-files.mjs';
import { toolDefinitions } from '../plugin/host-tools.mjs';
import { runtimeContext } from '../plugin/index.mjs';
import { HostAdapter } from '../plugin/host-adapter.mjs';

function contextFor(id) {
  return { status: 'ready', context_revision: 'rev:' + id, binding: { id: 'binding:' + id, task_session_id: '任务:' + id, project_id: 'project', workflow_id: 'wf:' + id },
    selection: { binding_id: 'binding:' + id, revision: 1 }, bindings: { items: [], page: { total: 1 } }, runs: { items: [], page: { total: 0 } }, reports: [] };
}

async function bodyOf(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString();
  return text ? JSON.parse(text) : null;
}

function application(state, url, body) {
  if (url.pathname === '/api/host/context') return ['1', 'true'].includes(url.searchParams.get('revision_only'))
    ? { host_session_id: url.searchParams.get('host_session_id'), state_revision: 'opaque-workspace-revision' }
    : contextFor(url.searchParams.get('host_session_id'));
  if (url.pathname === '/api/host/requests') return state.receipt;
  if (url.pathname === '/api/execution-requests') return body ? { ...state.execution, scope: body.scope, idempotency_key: body.idempotency_key } : state.execution;
  if (url.pathname === '/api/host/bindings') return { binding: { id: 'new', ...body }, selection: { binding_id: null, revision: 0 } };
  if (url.pathname === '/api/judgements/next') return state.judge;
  return { ok: true };
}

async function fixture(t, options = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'autoskill host backend-'));
  const state = { requests: [], receipt: { state: 'completed', response: { task: { id: 'leased-item' } } },
    judge: { task: { id: 'leased-item' } }, execution: { state: 'accepted', request_id: 'execution-1', run_id: 'run-1', run: { id: 'run-1', status: 'Queued' } } };
  const server = createServer((request, response) => {
    void (async () => {
      const body = await bodyOf(request);
      const url = new URL(request.url, 'http://localhost');
      state.requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), headers: request.headers, body });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(application(state, url, body)));
    })().catch((error) => { response.writeHead(500); response.end(JSON.stringify({ error: error.message })); });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(async () => { server.closeAllConnections(); await new Promise((done) => server.close(done)); await rm(workspace, { recursive: true, force: true }); });
  const spec = { workspace, cwd: join(workspace, 'program'), env: { AUTOSKILL_WORKSPACE: join(workspace, 'wrong') }, origin: 'http://127.0.0.1:' + server.address().port };
  return { state, workspace, spec, service: new HostService(spec, options) };
}

const agent = (id) => ({ session: { id } });
const start = (requestId, extra = {}) => ({ operation: 'run.start', request_id: requestId, payload: { request: { family: 'replay', project_id: 'project', engine: 'playwright', ...extra } } });
const writes = (state, path) => state.requests.filter((request) => request.path === path && request.body);

test('confirmed data root wins over program location and inherited workspace in every host adapter', async (t) => {
  const { spec, workspace, service } = await fixture(t);
  const adapter = new HostAdapter({ controller: {}, sessions: {} }, spec);
  assert.equal(adapter.workspace, workspace);
  assert.equal(service.workspace, workspace);
  assert.equal(JSON.parse(Buffer.from(runtimeContext(spec), 'base64url').toString()).workspace, workspace);
});

test('two host sessions retain separate task identities through concurrent real HTTP calls', async (t) => {
  const { service, state, workspace } = await fixture(t);
  const outputs = await Promise.all([service.task(agent('甲'), start('same-id')), service.task(agent('乙/../../'), start('same-id'))]);
  assert.deepEqual(outputs.map((output) => output.identity.task_session_id), ['任务:甲', '任务:乙/../../']);
  const sent = writes(state, '/api/execution-requests');
  assert.deepEqual(sent.map((request) => request.body.request.session_id).sort(), ['任务:乙/../../', '任务:甲'].sort());
  assert.ok(sent.every((request) => !('host' in request.body.request)));
  const files = await readdir(join(workspace, '.local', 'host-operations', 'dsh'));
  assert.equal(files.length, 2);
  assert.ok(files.every((file) => /^[a-f0-9]{64}\.json$/.test(file)));
});

test('opaque revision reads retain the owning session through the same host transport', async (t) => {
  const { service, state } = await fixture(t);
  const revision = await service.context(agent('session-A'), { revision_only: true, url: 'https://unrelated.invalid' });
  assert.deepEqual(revision, { version: 1, host_session_id: 'session-A', state_revision: 'opaque-workspace-revision' });
  assert.deepEqual(state.requests[0].query, { revision_only: '1', host: 'dsh', host_session_id: 'session-A' });
  assert.equal(state.requests[0].body, null);
  assert.ok(!('binding' in revision) && !('runs' in revision) && !('reports' in revision));
});

test('concurrent retries and reordered object keys retain one accepted request', async (t) => {
  const { service, state } = await fixture(t);
  const one = start('repeat');
  const two = { payload: { request: { engine: 'playwright', project_id: 'project', family: 'replay' } }, request_id: 'repeat', operation: 'run.start' };
  const [a, b] = await Promise.all([service.task(agent('session'), one), service.task(agent('session'), two)]);
  assert.equal(a.data.run_id, b.data.run_id);
  assert.equal(writes(state, '/api/execution-requests').length, 1);
  await assert.rejects(service.task(agent('session'), start('repeat', { engine: 'selenium' })), { code: 'idempotency_conflict' });
});

test('lost enqueue response is recovered by GET and never reenqueued', async (t) => {
  let lost = false;
  const { service, state } = await fixture(t, { fetch: async (url, options) => {
    const response = await fetch(url, options);
    if (!lost && options.method === 'POST') { lost = true; await response.arrayBuffer(); throw new Error('synthetic disconnected response'); }
    return response;
  } });
  const unknown = await service.task(agent('session'), start('lost'));
  assert.equal(unknown.request_state, 'unknown');
  const recovered = await service.read(agent('session'), { resource: 'operation', query: { request_id: 'lost' } });
  assert.equal(recovered.data.request_state, 'completed');
  assert.equal(recovered.data.data.run_id, 'run-1');
  await service.task(agent('session'), start('lost'));
  assert.equal(writes(state, '/api/execution-requests').length, 1);
});

test('a deleted or missing accepted run is reported without recreating its request', async (t) => {
  const { service, state } = await fixture(t);
  const args = start('removed');
  await service.task(agent('A'), args);
  state.execution = { ...state.execution, state: 'deleted', run: null };
  assert.equal((await service.task(agent('A'), args)).data.state, 'deleted');
  state.execution = { ...state.execution, state: 'missing' };
  assert.equal((await service.read(agent('A'), { resource: 'operation', query: { request_id: 'removed' } })).data.data.state, 'missing');
  assert.equal(writes(state, '/api/execution-requests').length, 1);
});

test('an aborted or unsupported execution sends no write', async (t) => {
  const { service, state } = await fixture(t);
  await assert.rejects(service.task(agent('A'), start('cancelled'), AbortSignal.abort()));
  assert.equal(state.requests.length, 0);
  const result = await service.task(agent('A'), { operation: 'run.start', request_id: 'unsupported',
    payload: { request: { family: 'native', project_id: 'project' } } });
  assert.equal(result.error.code, 'validation_error');
  assert.equal(writes(state, '/api/execution-requests').length, 0);
});

function filesystem() {
  return { processPathFromHostPath: (path) => path, processPath: (target) => target,
    lstat: async (path) => ({ type: (await stat(path)).isFile() ? 'file' : 'directory' }),
    resolve: (path, options) => Promise.resolve(resolve(options.cwd ?? '.', path)),
    stat: async (path) => ({ type: 'file', size: (await stat(path)).size }), readBytes: (path) => readFile(path) };
}

test('report parameters require actual host-readable bytes and never claim present delivery', async (t) => {
  const { workspace } = await fixture(t);
  const receipt = { status: 'ready' };
  for (const format of ['excel', 'markdown', 'bugs']) {
    const content = 'real bytes ' + format;
    const file = join(workspace, format);
    await writeFile(file, content);
    receipt[format] = file;
    receipt[format === 'excel' ? 'sha256' : format + '_sha256'] = createHash('sha256').update(content).digest('hex');
  }
  const actual = await reportFiles(receipt, { fs: filesystem(), cwd: workspace });
  assert.equal(actual.status, 'verified');
  assert.equal(actual.presented, false);
  assert.equal(actual.present_input.files.length, 3);
  const legacy = await reportFiles({ ...receipt, bugs: undefined }, { fs: filesystem(), cwd: workspace });
  assert.equal(legacy.status, 'unavailable');
  assert.equal(legacy.present_input, undefined);
  await writeFile(receipt.excel, 'changed');
  const unavailable = await reportFiles(receipt, { fs: filesystem(), cwd: workspace });
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.present_input, undefined);
});

test('initial delivery reads only the immutable workbook named by the original task receipt', async (t) => {
  const { workspace } = await fixture(t);
  const first = join(workspace, 'initial.xlsx');
  const current = join(workspace, 'current.xlsx');
  const bytes = Buffer.from('first complete design');
  await writeFile(first, bytes);
  await writeFile(current, 'results added later');
  const receipt = { kind: 'design', task_id: 'plan-A', status: 'ready', initial_excel: first,
    delivery_excel: current, sha256: createHash('sha256').update(bytes).digest('hex') };
  const host = { fs: filesystem(), cwd: workspace };
  const initial = { delivery: 'initial', task_id: 'plan-A' };
  const result = await reportFiles(receipt, host, { ...initial, path: current });
  assert.equal(result.status, 'verified');
  assert.equal(result.presented, false);
  assert.deepEqual(result.present_input.files.map((file) => file.path), [first]);
  assert.equal((await reportFiles(receipt, host)).status, 'unavailable', 'the final delivery still requires all three files');
  await assert.rejects(reportFiles(receipt, host, { ...initial, task_id: 'plan-B' }), /任务编号/);
  await assert.rejects(reportFiles(receipt, host, { delivery: '../current.xlsx' }), /交付阶段/);
  for (const variant of [{ kind: 'recording' }, { initial_excel: undefined }, { status: 'failed' }, { initial_excel: current }, { delivery_excel: first }]) {
    const denied = await reportFiles({ ...receipt, ...variant }, host, initial);
    assert.equal(denied.presented, false);
    assert.equal(denied.present_input, undefined);
  }
  await rm(first);
  assert.equal((await reportFiles(receipt, host, initial)).status, 'unavailable');
});

test('explicit source files retain bytes in the selected data directory and unrelated file keys stay unchanged', async (t) => {
  const { workspace } = await fixture(t);
  const input = join(workspace, '原始需求.txt');
  await writeFile(input, '保留原始事实\n第二行');
  const output = await prepareSources({ spec: { sources: [{ file: input }], custom: { file: 'business data' } } },
    { fs: filesystem(), cwd: workspace, folder: join(workspace, '.local', 'inputs') });
  assert.equal(await readFile(output.spec.sources[0].file, 'utf8'), '保留原始事实\n第二行');
  assert.equal(output.spec.sources[0].uri, input);
  assert.equal(output.spec.custom.file, 'business data');
});

function rangedFilesystem() {
  const fs = filesystem();
  fs.readBytes = () => assert.fail('range-capable hosts must not buffer the whole file');
  fs.readByteRange = async (path, { offset, length }) => {
    assert.ok(length > 0 && length <= 1024 * 1024);
    const file = await open(path, 'r');
    try {
      const bytes = Buffer.alloc(length);
      const { bytesRead } = await file.read(bytes, 0, length, offset);
      return bytes.subarray(0, bytesRead);
    } finally { await file.close(); }
  };
  return fs;
}

test('bounded host reads verify and stage the exact bytes across window boundaries and at EOF', async (t) => {
  const { workspace } = await fixture(t);
  const fs = rangedFilesystem();
  const input = join(workspace, '原始.xlsx');
  const folder = join(workspace, 'inputs');
  for (const size of [0, 2 * 1024 * 1024, 2 * 1024 * 1024 + 17]) {
    const bytes = Buffer.alloc(size, 'ABCDEFG');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    await writeFile(input, bytes);
    const receipt = { status: 'ready', kind: 'design', task_id: 'A', initial_excel: input, delivery_excel: input + '.final', sha256 };
    const read = await reportFiles(receipt, { fs, cwd: workspace }, { delivery: 'initial' });
    assert.equal(read.status, 'verified');
    assert.equal(read.presented, false);
    const payload = { spec: { artifacts: [{ file: input, uri: 'artifact:original' }] } };
    const staged = await prepareSources(payload, { fs, cwd: workspace, folder });
    const [artifact] = staged.spec.artifacts;
    assert.equal(artifact.uri, 'artifact:original');
    assert.equal(artifact.file, join(folder, sha256, '原始.xlsx'));
    assert.deepEqual(await readFile(artifact.file), bytes);
    assert.equal(payload.spec.artifacts[0].file, input);
  }
});

test('short reads, changed versions and cancellation leave no staged partial file', async (t) => {
  const { workspace } = await fixture(t);
  const input = join(workspace, 'source');
  await writeFile(input, Buffer.alloc(2 * 1024 * 1024 + 17, 'abc'));
  for (const failure of ['short', 'changed', 'aborted']) {
    const fs = rangedFilesystem();
    const controller = new AbortController();
    const folder = join(workspace, failure);
    const read = fs.readByteRange;
    const statFile = fs.stat;
    let version = 'v1';
    fs.stat = async (...args) => ({ ...await statFile(...args), version });
    fs.readByteRange = async (path, range, signal) => {
      const bytes = await read(path, range, signal);
      if (range.offset > 0) {
        if (failure === 'short') return bytes.subarray(0, 1);
        if (failure === 'aborted') controller.abort(new Error('cancelled transfer'));
        if (failure === 'changed') version = 'v2';
      }
      return bytes;
    };
    await assert.rejects(prepareSources({ spec: { sources: [{ file: input }] } },
      { fs, cwd: workspace, folder, signal: controller.signal }), failure === 'aborted' ? /cancelled transfer/ : /文件已变化/);
    assert.deepEqual(await readdir(folder), []);
  }
});

test('same-origin routes pass explicit session identity and expose no arbitrary URL proxy', async () => {
  const routes = new Map();
  const calls = [];
  const ctx = { effect: (create) => create(), connection: { fetch: { register: (route) => { routes.set(route.path, route); return () => Promise.resolve(); } } } };
  registerRoutes(ctx, { spec: { origin: 'http://127.0.0.1:38817' }, context: (id, query) => { calls.push({ id, query }); return Promise.resolve(contextFor(id)); },
    read: (_id, args) => Promise.resolve(args), download: (_id, _report, format) => Promise.resolve(new Response(format)),
    task: (id, args) => { calls.push({ id, args }); return Promise.resolve({ request_state: 'unknown' }); } });
  const response = await routes.get('/api/autoskill.context').fetch(new Request('https://host/api/autoskill.context?session_id=A&runs_limit=3'));
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(calls[0], { id: 'A', query: { runs_limit: 3 } });
  await routes.get('/api/autoskill.context').fetch(new Request('https://host/api/autoskill.context?session_id=B&revision_only=true'));
  assert.deepEqual(calls[1], { id: 'B', query: { revision_only: true } });
  const metadata = await routes.get('/api/autoskill.host').fetch(new Request('https://host/api/autoskill.host'));
  assert.deepEqual(await metadata.json(), { version: 1, dashboard_origin: 'http://127.0.0.1:38817' });
  assert.ok([...routes.values()].every((route) => route.path.startsWith('/api/') && route.requestBody === 'buffered'));
  const invalid = await routes.get('/api/autoskill.read').fetch(new Request('https://host/api/autoskill.read?resource=report'));
  assert.equal(invalid.status, 400);
});

test('native tool definitions require an owning Agent and keep business failure in the service result', async () => {
  const definitions = toolDefinitions({ read: () => Promise.resolve({ version: 1, operation: 'run', request_state: 'completed', identity: { run_id: 'run' }, data: { status: 'Fail' } }) });
  const read = definitions[0];
  await assert.rejects(read.execute({ resource: 'run' }, { signal: new AbortController().signal }), /会话身份/);
  const result = await read.execute({ resource: 'run' }, { agent: agent('A'), signal: new AbortController().signal });
  assert.equal(result.data.status, 'Fail');
  assert.equal(read.output.presentationMeta({}, result).autoskill.run_id, 'run');
  assert.match(read.output.render({}, result)[0].text, /Fail/);
});

test('autoskill_browser forwards directly to /api/browser/raw without journaling', async (t) => {
  const { service, state, workspace } = await fixture(t);
  const definitions = toolDefinitions(service);
  const browser = definitions.find((item) => item.name === 'autoskill_browser');
  assert.ok(browser, 'autoskill_browser tool must be registered');
  assert.deepEqual(browser.parameters.required, ['args']);
  await assert.rejects(browser.execute({ args: ['snapshot', '-i'] }, { signal: new AbortController().signal }), /会话身份/);
  await assert.rejects(browser.execute({ args: [] }, { agent: agent('A'), signal: new AbortController().signal }), /args/);
  const result = await browser.execute(
    { args: ['snapshot', '-i'], session: 's1', headed: false, timeout: 30, insecure_tls: true, project_id: 'proj-1' },
    { agent: agent('A'), signal: new AbortController().signal },
  );
  assert.equal(result.ok, true);
  assert.equal(state.requests.length, 1);
  assert.equal(state.requests[0].path, '/api/browser/raw');
  assert.equal(state.requests[0].headers['x-autoskill-host'], 'dsh');
  assert.deepEqual(state.requests[0].body, {
    args: ['snapshot', '-i'],
    session: 's1',
    headed: false,
    timeout: 30,
    insecure_tls: true,
    project_id: 'proj-1',
  });
  assert.equal(browser.output.presentationMeta({ args: ['snapshot'] }, result).autoskill.operation, 'browser.snapshot');
  const journalRoot = join(workspace, '.local', 'host-operations');
  await assert.rejects(readdir(journalRoot), { code: 'ENOENT' });
});

test('HostService.browser assigns a stable per-conversation dsh session when omitted and preserves explicit session', async (t) => {
  const { service, state } = await fixture(t);
  await service.browser(agent('conv-alpha'), { args: ['open', 'https://example.invalid'] });
  await service.browser(agent('conv-alpha'), { args: ['snapshot', '-i'] });
  await service.browser(agent('conv-beta'), { args: ['open', 'https://example.invalid'] });
  await service.browser(agent('conv-alpha'), { args: ['snapshot', '-i'], session: 'custom-session' });
  const sessions = state.requests.map((entry) => entry.body.session);
  assert.match(sessions[0], /^dsh-[a-f0-9]{12}$/);
  assert.equal(sessions[1], sessions[0], 'same DSH conversation must reuse its default browser session');
  assert.match(sessions[2], /^dsh-[a-f0-9]{12}$/);
  assert.notEqual(sessions[2], sessions[0], 'distinct DSH conversations must isolate browser sessions');
  assert.equal(sessions[3], 'custom-session', 'explicit session must be preserved');
});

test('HostService.request and browser format structured, non-JSON, and non-Error failures without [object Object]', async (t) => {
  const cases = [
    {
      name: 'FastAPI 422 array detail',
      fetch: () => Promise.resolve(new Response(JSON.stringify({ detail: [{ loc: ['body', 'args'], msg: 'field required' }] }), { status: 422 })),
      expect: /field required/,
      status: 422,
    },
    {
      name: 'structured error object',
      fetch: () => Promise.resolve(new Response(JSON.stringify({ code: 'browser_failed', error: { reason: 'daemon crashed', exit_code: 2 } }), { status: 500 })),
      expect: /daemon crashed/,
      code: 'browser_failed',
      status: 500,
    },
    {
      name: 'plain text non-JSON error body',
      fetch: () => Promise.resolve(new Response('Bad Gateway from proxy', { status: 502 })),
      expect: /Bad Gateway from proxy/,
      status: 502,
    },
    {
      name: 'empty non-JSON error body',
      fetch: () => Promise.resolve(new Response('', { status: 503 })),
      expect: /autoSkill HTTP 503/,
      status: 503,
    },
    {
      name: 'non-Error plain object thrown by fetch',
      fetch: () => Promise.reject({ reason: 'socket hang up', port: 8787 }),
      expect: /socket hang up/,
      code: 'transport_error',
    },
    {
      name: 'AbortError with object message uses the cancellation contract',
      fetch: () => Promise.reject({ name: 'AbortError', code: 'ABORT_ERR', message: { reason: 'caller cancelled' } }),
      expect: /操作已取消/,
      nameProp: 'AbortError',
      code: 'ABORTED',
    },
  ];
  for (const item of cases) {
    const { service } = await fixture(t, { fetch: item.fetch });
    await assert.rejects(
      service.browser(agent('conv-err'), { args: ['snapshot', '-i'] }),
      (error) => {
        assert.ok(error instanceof Error, item.name);
        assert.equal(typeof error.message, 'string', item.name);
        assert.ok(!error.message.includes('[object Object]'), `${item.name}: ${error.message}`);
        assert.match(error.message, item.expect, item.name);
        if (item.status !== undefined) assert.equal(error.status, item.status, item.name);
        if (item.code !== undefined) assert.equal(error.code, item.code, item.name);
        if (item.nameProp !== undefined) assert.equal(error.name, item.nameProp, item.name);
        return true;
      },
    );
  }
});

test('HostService normalizes user cancellation during fetch and response reading', async (t) => {
  const { service } = await fixture(t);
  const cancelled = (error) => {
    assert.equal(error.name, 'AbortError');
    assert.equal(error.code, 'ABORTED');
    assert.equal(error.message, '操作已取消');
    return true;
  };
  await assert.rejects(
    service.browser(agent('cancelled'), { args: ['snapshot', '-i'] }, AbortSignal.abort({ kind: 'user' })),
    cancelled,
  );
  for (const reason of [{ kind: 'user' }, { code: 'ABORTED' }, new DOMException('aborted', 'AbortError')]) {
    for (const duringBody of [false, true]) {
      service.fetch = () => duringBody
        ? Promise.resolve({ ok: true, status: 200, text: () => Promise.reject(reason) })
        : Promise.reject(reason);
      await assert.rejects(service.browser(agent('cancelled'), { args: ['snapshot'] }), cancelled);
    }
  }
  const controller = new AbortController();
  service.fetch = () => Promise.resolve({
    ok: true, status: 200, text: () => {
      controller.abort({ kind: 'user' });
      return Promise.reject(new Error('stream closed'));
    },
  });
  await assert.rejects(service.request('/api/browser/raw', { signal: controller.signal }), cancelled);
});

test('repeated browser failures suggest recovery without replaying commands or leaking between sessions', async (t) => {
  let requests = 0;
  let failing = true;
  const { service } = await fixture(t, { fetch: () => {
    requests += 1;
    return Promise.resolve(new Response(JSON.stringify(failing
      ? { error: '验证码识别超时', code: 'browser_error' } : { ok: true, data: {} }), { status: failing ? 400 : 200 }));
  } });
  const captchaArgs = { args: ['captcha', 'auto', '@e14'] };
  await assert.rejects(service.browser(agent('A'), captchaArgs), { message: '验证码识别超时' });
  await assert.rejects(service.browser(agent('A'), captchaArgs), /连续两次.*停止原样重试/);
  assert.equal(requests, 2);
  await assert.rejects(service.browser(agent('B'), captchaArgs), { message: '验证码识别超时' });
  await assert.rejects(service.browser(agent('A'), { ...captchaArgs, session: 'other-task' }), { message: '验证码识别超时' });
  failing = false;
  await service.browser(agent('A'), { args: ['snapshot', '-i'] });
  failing = true;
  await assert.rejects(service.browser(agent('A'), captchaArgs), { message: '验证码识别超时' });
  assert.equal(requests, 6);
});

test('HostService.browser remembers sticky session and bound project_id across subsequent calls', async (t) => {
  const { service, state } = await fixture(t);
  await service.context(agent('conv-sticky'));
  await service.browser(agent('conv-sticky'), { args: ['open', 'https://example.invalid'], session: 'xzb-test' });
  await service.browser(agent('conv-sticky'), { args: ['click', '@e1'] });
  const browserReqs = state.requests.filter((entry) => entry.path === '/api/browser/raw');
  assert.equal(browserReqs.length, 2);
  assert.equal(browserReqs[0].body.session, 'xzb-test');
  assert.equal(browserReqs[0].body.project_id, 'project');
  assert.equal(browserReqs[1].body.session, 'xzb-test', 'omitted session must reuse remembered active session');
  assert.equal(browserReqs[1].body.project_id, 'project', 'omitted project_id must keep bound project_id');
});

test('HostService.task supports native case.submit and forwards active browser_session and bound project_id', async (t) => {
  const { service, state } = await fixture(t);
  await service.context(agent('conv-submit'));
  await service.browser(agent('conv-submit'), { args: ['open', 'https://example.invalid'], session: 'draft-sess' });
  const res = await service.task(agent('conv-submit'), {
    operation: 'case.submit',
    request_id: 'req-submit-1',
    payload: {
      from_browser_draft: true,
      case: { title: '发送消息对话正常', assertions: [{ assertion: 'visible', target: 'testid=reply' }] },
    },
  });
  assert.equal(res.operation, 'case.submit');
  const submitReq = state.requests.find((entry) => entry.path === '/api/cases/submit');
  assert.ok(submitReq, 'expected POST /api/cases/submit');
  assert.equal(submitReq.body.project_id, 'project');
  assert.equal(submitReq.body.browser_session, 'draft-sess');
  assert.equal(submitReq.body.from_browser_draft, true);
});

test('same-operation validation_error allows retry under the same request_id while preserving cross-op and completed conflicts', async (t) => {
  let planWrites = 0;
  let caseSubmits = 0;
  const { service } = await fixture(t, {
    fetch: (url, options) => {
      const pathname = new URL(url).pathname;
      if (pathname === '/api/plans/write' && options.method === 'POST') {
        planWrites += 1;
        if (planWrites === 1) {
          return new Response(JSON.stringify({ code: 'validation_error', error: '覆盖率不足' }), { status: 400 });
        }
        return new Response(JSON.stringify({ ok: true, cases: 2 }), { status: 200 });
      }
      if (pathname === '/api/cases/submit' && options.method === 'POST') {
        caseSubmits += 1;
        if (caseSubmits === 1) {
          return new Response(JSON.stringify({ code: 'validation_error', error: '缺少业务断言 assertions' }), { status: 400 });
        }
        return new Response(JSON.stringify({ ok: true, published_ids: ['TC-001'] }), { status: 200 });
      }
      return fetch(url, options);
    },
  });

  // 1. plan.write fails with validation_error, then retries with modified payload on same request_id
  const firstPlan = await service.task(agent('retry-sess'), {
    operation: 'plan.write',
    request_id: 'p1',
    payload: { features: [], cases: [] },
  });
  assert.equal(firstPlan.request_state, 'failed');
  assert.equal(firstPlan.error.code, 'validation_error');

  const fixedPlan = await service.task(agent('retry-sess'), {
    operation: 'plan.write',
    request_id: 'p1',
    payload: { features: [{ id: 'F1' }], cases: [{ id: 'TC-001' }] },
  });
  assert.equal(fixedPlan.request_state, 'completed');
  assert.equal(fixedPlan.data.cases, 2);

  // Completed request_id still rejects different parameters
  await assert.rejects(
    service.task(agent('retry-sess'), { operation: 'plan.write', request_id: 'p1', payload: { features: [{ id: 'F2' }], cases: [] } }),
    { code: 'idempotency_conflict' },
  );

  // 2. case.submit fails with validation_error (e.g. missing assertions in draft), then retries with identical payload on same request_id
  const submitArgs = { operation: 'case.submit', request_id: 's1', payload: { plan: 'TC-001', title: '登录' } };
  const firstSubmit = await service.task(agent('retry-sess'), submitArgs);
  assert.equal(firstSubmit.request_state, 'failed');
  const secondSubmit = await service.task(agent('retry-sess'), submitArgs);
  assert.equal(secondSubmit.request_state, 'completed');
  assert.deepEqual(secondSubmit.data.published_ids, ['TC-001']);

  // 3. Reusing a failed request_id for a DIFFERENT operation must still conflict
  planWrites = 0; // reset so next POST /api/plans/write returns 400 again
  const crossFirst = await service.task(agent('retry-sess'), { operation: 'plan.write', request_id: 'p-cross', payload: { features: [] } });
  assert.equal(crossFirst.request_state, 'failed');
  await assert.rejects(
    service.task(agent('retry-sess'), { operation: 'case.submit', request_id: 'p-cross', payload: { title: 'x' } }),
    { code: 'idempotency_conflict' },
  );
});

