import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import {
  apply,
  buildArtifactRetentionPolicy,
  buildRuntimeEnv,
  Config,
  isLoopbackAddress,
  probeServer,
  redactSensitiveText,
  resolveScopedPath,
  stopChild,
  validateHostRequest,
  verifyHostToken,
} from '../plugin/index.js';

test('host values support DSH refs, reject invalid ports and non-loopback endpoints', () => {
  assert.equal(Config({port:{get:()=>9012}}).port,9012);
  assert.equal(Config({port:{get:()=>undefined}}).port,8787);
  assert.throws(()=>Config({port:70000}));
  assert.throws(()=>Config({host:'remote.invalid'}));
});

test('connection route, Skill, occupied port and lifecycle', async t => {
  const prevToken = process.env.AUTOSKILL_HOST_TOKEN;
  const tok = 'test-plugin-host-token-0123456789';
  process.env.AUTOSKILL_HOST_TOKEN = tok;
  t.after(() => {
    if (prevToken === undefined) delete process.env.AUTOSKILL_HOST_TOKEN;
    else process.env.AUTOSKILL_HOST_TOKEN = prevToken;
  });
  const server=createServer((req,res)=>{res.writeHead(404);res.end()});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  let route,skill;
  const cleanup=[];
  const ctx={
    effect(fn){cleanup.push(fn())},
    inject([dep],fn){
      const register=dep==='skills'
        ? x=>{skill=x;return ()=>{skill=null}}
        : x=>{route=x;return ()=>{route=null}};
      fn({effect:ctx.effect,[dep]:dep==='skills'?{register}:{fetch:{register}}});
    },
  };
  const request=once(server,'request');
  apply(ctx,{port:server.address().port,workspace:'demo'});
  assert.equal(route.path,'/api/autoskill.host');
  assert.equal(skill.name,'autoskill');
  assert.match(skill.content,/AUTOSKILL_DATA_DIR/);
  await request;
  const makeReq = (headers = {}) => new Request('http://127.0.0.1/api/autoskill.host', { headers });
  assert.equal((await route.fetch()).status, 401);
  assert.equal((await route.fetch(makeReq())).status, 401);
  assert.equal((await route.fetch(makeReq({ Authorization: 'Bearer wrong-token-value' }))).status, 401);
  assert.equal((await route.fetch(makeReq({ Authorization: `Bearer ${tok}`, 'Sec-Fetch-Site': 'cross-site' }))).status, 403);
  const status=async()=> (await (await route.fetch(makeReq({ Authorization: `Bearer ${tok}` }))).json()).status;
  for(let i=0;i<30 && await status()==='starting';i++) await delay(10);
  assert.equal(await status(),'occupied');
  for(const dispose of cleanup.reverse()) dispose();
  assert.equal(route,null);
  assert.equal(skill,null);
});

test('falls back to DSH 0.2/0.3 server.get registrar when connection service is absent', () => {
  let registeredPath = null;
  let cleaned = false;
  const cleanup = [];
  const ctx = {
    effect(fn) { cleanup.push(fn()); },
    inject([dep], fn) {
      if (dep === 'server') {
        fn({
          effect: ctx.effect,
          server: {
            get(path, _handler) {
              registeredPath = path;
              return () => { cleaned = true; };
            },
          },
        });
      }
    },
  };
  apply(ctx, { autoStart: false, port: 9123 });
  assert.equal(registeredPath, '/api/autoskill.host');
  for (const dispose of cleanup.reverse()) dispose();
  assert.equal(cleaned, true);
});

test('client follows startup to a verified dashboard and stops polling on disposal', async t => {
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
  const react = {
    createElement: (tag, attrs, ...children) => ({tag, attrs, children}),
    useSyncExternalStore: (_, read) => read(),
  };
  const callbacks = new Map();
  const windows = [];
  let plugin, panel, requests = 0;
  const cleanups = [];
  const context = {
    URL, AbortController,
    window: {__ModuleLoader__: {load({factory}) { plugin = factory(() => react); }}},
    fetch: async () => Response.json({
      status: ++requests === 1 ? 'starting' : 'ready', dashboard_origin: 'http://127.0.0.1:9812',
    }),
    setTimeout(fn, ms) { callbacks.set(fn, ms); return fn; },
    clearTimeout(fn) { callbacks.delete(fn); },
  };
  runInNewContext(readFileSync(new URL('../plugin/client.js', import.meta.url), 'utf8'), context);
  plugin.apply({
    effect(fn) { cleanups.push(fn()); },
    sidebarRight: {openTab(_type, {params}) { windows.push(params.url); }},
    slots: {
      inject(_slot, fn) { return fn(); },
      register({name}, view) { if (name === 'main') panel = view; return () => {}; },
    },
  });
  t.after(() => cleanups.reverse().forEach(dispose => dispose()));
  await delay(0);
  assert.match(JSON.stringify(panel()), /启动中/);
  assert.equal(callbacks.size, 1);
  const [retry] = callbacks.keys();
  callbacks.delete(retry);
  retry();
  await delay(0);
  assert.equal(requests, 2);
  assert.equal(callbacks.size, 0);
  assert.deepEqual(windows, []);
  panel().children[2].children[0].attrs.onClick();
  assert.deepEqual(windows, ['http://127.0.0.1:9812/#/dashboard']);
});

test('buildRuntimeEnv enforces allowlist and sets AUTOSKILL_HOST_TOKEN', t => {
  const prevEnv = process.env;
  t.after(() => { process.env = prevEnv; });
  process.env = {
    PATH: '/usr/bin',
    HOME: '/tmp/home',
    AUTOSKILL_RG_BIN: '/usr/bin/rg',
    AUTOSKILL_AI_MODE: 'off',
    AUTOSKILL_AI_BASE_URL: 'http://127.0.0.1:11434',
    AUTOSKILL_AI_MODEL: 'local-m',
    AUTOSKILL_AI_TIMEOUT_MS: '5000',
    AUTOSKILL_AI_ALLOWED_HOSTS: 'llm.internal',
    AUTOSKILL_STORE_MODE: 'legacy_v1',
    AUTOSKILL_VERSION_READ_MODE: 'legacy_v1',
    AUTOSKILL_EVIDENCE_VIEW_MODE: 'legacy',
    AUTOSKILL_TASK_WORKER_MODE: 'sync_legacy',
    AUTOSKILL_BROWSER_CLI_BIN: '/opt/agent-browser',
    AUTOSKILL_PW_SESSION: 'sess-1',
    HTTP_PROXY: 'http://proxy.internal:8080',
    HTTPS_PROXY: 'http://proxy.internal:8443',
    ALL_PROXY: 'socks5://proxy.internal:1080',
    http_proxy: 'http://proxy.internal:8080',
    https_proxy: 'http://proxy.internal:8443',
    all_proxy: 'socks5://proxy.internal:1080',
    NO_PROXY: 'corp.internal',
    AUTOSKILL_AI_API_KEY: 'sk-env-only-never-forwarded',
    OPENAI_API_KEY: 'sk-should-not-leak',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    UNRELATED_TOKEN: 'secret-token',
  };

  const generated = buildRuntimeEnv('/tmp/ws-a');
  assert.equal(generated.PATH, '/usr/bin');
  assert.equal(generated.HOME, '/tmp/home');
  assert.equal(generated.AUTOSKILL_DATA_DIR, '/tmp/ws-a');
  assert.equal(generated.AUTOSKILL_RG_BIN, '/usr/bin/rg');
  assert.equal(generated.AUTOSKILL_AI_MODE, 'off');
  assert.equal(generated.AUTOSKILL_AI_BASE_URL, 'http://127.0.0.1:11434');
  assert.equal(generated.AUTOSKILL_AI_MODEL, 'local-m');
  assert.equal(generated.AUTOSKILL_AI_TIMEOUT_MS, '5000');
  assert.equal(generated.AUTOSKILL_AI_ALLOWED_HOSTS, 'llm.internal');
  assert.equal(generated.AUTOSKILL_STORE_MODE, 'legacy_v1');
  assert.equal(generated.AUTOSKILL_VERSION_READ_MODE, 'legacy_v1');
  assert.equal(generated.AUTOSKILL_EVIDENCE_VIEW_MODE, 'legacy');
  assert.equal(generated.AUTOSKILL_TASK_WORKER_MODE, 'sync_legacy');
  assert.equal(generated.AUTOSKILL_BROWSER_CLI_BIN, '/opt/agent-browser');
  assert.equal(generated.AUTOSKILL_PW_SESSION, 'sess-1');
  for (const pk of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    assert.equal(pk in generated, false);
  }
  for (const lb of ['corp.internal', '127.0.0.1', 'localhost', '::1']) {
    assert.ok(generated.NO_PROXY.split(',').includes(lb));
    assert.ok(generated.no_proxy.split(',').includes(lb));
  }
  assert.equal('AUTOSKILL_AI_API_KEY' in generated, false);
  assert.equal('OPENAI_API_KEY' in generated, false);
  assert.equal('AWS_SECRET_ACCESS_KEY' in generated, false);
  assert.equal('UNRELATED_TOKEN' in generated, false);
  assert.match(generated.AUTOSKILL_HOST_TOKEN, /^[0-9a-f]{64}$/);

  process.env.AUTOSKILL_ALLOW_PROXY = '1';
  const withProxy = buildRuntimeEnv('/tmp/ws-proxy');
  assert.equal(withProxy.HTTP_PROXY, 'http://proxy.internal:8080');
  assert.equal(withProxy.HTTPS_PROXY, 'http://proxy.internal:8443');
  assert.equal(withProxy.ALL_PROXY, 'socks5://proxy.internal:1080');
  assert.equal(withProxy.http_proxy, 'http://proxy.internal:8080');
  assert.equal(withProxy.https_proxy, 'http://proxy.internal:8443');
  assert.equal(withProxy.all_proxy, 'socks5://proxy.internal:1080');
  delete process.env.AUTOSKILL_ALLOW_PROXY;

  const explicit = buildRuntimeEnv('/tmp/ws-b', 'session-token-123');
  assert.equal(explicit.AUTOSKILL_HOST_TOKEN, 'session-token-123');

  process.env.AUTOSKILL_HOST_TOKEN = 'env-token-456';
  const fromEnv = buildRuntimeEnv('/tmp/ws-c');
  assert.equal(fromEnv.AUTOSKILL_HOST_TOKEN, 'env-token-456');
});

test('probeServer strictly verifies workspace ownership', async t => {
  const { resolve } = await import('node:path');
  const expected = resolve('/tmp/autoskill-expected-ws');
  const other = resolve('/tmp/autoskill-other-ws');
  let reportedRoot = expected;
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, store: 'bsqlite', root: reportedRoot, data_id: 'id-1' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = server.address().port;

  // Missing workspace must never silently reuse an existing server.
  assert.equal(await probeServer({ host: '127.0.0.1', port }), 'occupied');
  assert.equal(await probeServer({ host: '127.0.0.1', port, workspace: '   ' }), 'occupied');

  // Matching workspace succeeds.
  assert.equal(await probeServer({ host: '127.0.0.1', port, workspace: expected }), 'ready');

  // Mismatched workspace must be rejected as occupied.
  reportedRoot = other;
  assert.equal(await probeServer({ host: '127.0.0.1', port, workspace: expected }), 'occupied');
});

test('startup probe loop enforces hard timeout and stops stalled child', async t => {
  const { default: childProcess } = await import('node:child_process');
  const { EventEmitter } = await import('node:events');
  const { default: fs } = await import('node:fs');
  const { default: http } = await import('node:http');
  const { syncBuiltinESMExports } = await import('node:module');
  const { join, resolve } = await import('node:path');

  const prevEnv = process.env;
  const repoRoot = resolve(new URL('..', import.meta.url).pathname);
  const fakeBin = join(repoRoot, 'fake-autoskill-blood');
  t.after(() => {
    process.env = prevEnv;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const tok = 'test-startup-probe-token-0123456789';
  process.env = { ...prevEnv, AUTOSKILL_BLOOD_BIN: fakeBin, AUTOSKILL_HOST_TOKEN: tok };

  const child = new EventEmitter();
  child.exitCode = null;
  child.killed = false;
  let killCount = 0;
  let spawnOptions = null;
  child.kill = () => { killCount += 1; child.exitCode = 0; child.killed = true; };

  t.mock.method(fs, 'existsSync', (p) => p === fakeBin);
  t.mock.method(childProcess, 'spawn', (_cmd, _args, options) => {
    spawnOptions = options;
    return child;
  });
  t.mock.method(http, 'request', () => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.end = () => { req.emit('error', { code: 'ECONNREFUSED' }); };
    return req;
  });
  syncBuiltinESMExports();

  let route = null;
  const warnings = [];
  const cleanups = [];
  const ctx = {
    effect(fn) { cleanups.push(fn()); },
    inject([dep], fn) {
      if (dep === 'connection') {
        fn({ effect: ctx.effect, connection: { fetch: { register(r) { route = r; return () => {}; } } } });
      }
    },
    logger: { warn(msg) { warnings.push(String(msg)); }, info() {} },
  };
  apply(ctx, { port: 9129, workspace: '/tmp/autoskill-timeout-ws', startupTimeoutMs: 50 });
  await delay(120);

  assert.equal(spawnOptions.detached, process.platform !== 'win32');
  assert.equal(spawnOptions.env.AUTOSKILL_HOST_TOKEN, tok);
  assert.equal(killCount, 1);
  assert.ok(warnings.some((m) => /timed out/i.test(m)));
  const res = await route.fetch(new Request('http://127.0.0.1/api/autoskill.host', {
    headers: { Authorization: `Bearer ${tok}` },
  }));
  assert.equal((await res.json()).status, 'offline');
  for (const dispose of cleanups.reverse()) dispose?.();
});

test('stopChild signals process group on POSIX when pid is available', t => {
  if (process.platform === 'win32') return;
  const sent = [];
  t.mock.method(process, 'kill', (pid, signal) => { sent.push({ pid, signal }); });
  const child = { pid: 43210, exitCode: null, killed: false, kill() { sent.push({ fallback: true }); } };
  stopChild(child, 5000);
  assert.deepEqual(sent, [{ pid: -43210, signal: 'SIGTERM' }]);
});

test('client has no hard sidebarRight dependency or closest(button) DOM hijacking', async t => {
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
  const src = readFileSync(new URL('../plugin/client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /closest\(\s*['"]button['"]\s*\)/);
  assert.doesNotMatch(src, /addEventListener\(\s*['"]click['"]\s*,[^,]+,\s*true\s*\)/);

  const react = {
    createElement: (tag, attrs, ...children) => ({ tag, attrs, children }),
    useSyncExternalStore: (_, read) => read(),
  };
  const opened = [];
  let plugin, panel;
  const cleanups = [];
  const context = {
    URL, AbortController,
    window: {
      __ModuleLoader__: { load({ factory }) { plugin = factory(() => react); } },
      open(url, target, features) { opened.push({ url, target, features }); },
    },
    fetch: async () => Response.json({ status: 'ready', dashboard_origin: 'http://127.0.0.1:9812' }),
    setTimeout: (fn) => fn,
    clearTimeout: () => {},
  };
  runInNewContext(src, context);
  assert.equal(plugin.inject.includes('sidebarRight'), false);
  plugin.apply({
    effect(fn) { cleanups.push(fn()); },
    slots: {
      inject(_slot, fn) { return fn(); },
      register({ name }, view) { if (name === 'main') panel = view; return () => {}; },
    },
  });
  t.after(() => cleanups.reverse().forEach(dispose => dispose?.()));
  await delay(0);
  panel().children[2].children[0].attrs.onClick();
  assert.deepEqual(opened, [{
    url: 'http://127.0.0.1:9812/#/dashboard',
    target: '_blank',
    features: 'noopener,noreferrer',
  }]);
});

test('host security helpers enforce loopback, token, scoped paths, and redaction', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('localhost'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('http://127.0.0.1:8787'), true);
  assert.equal(isLoopbackAddress('https://127.0.0.1:8787'), false);
  assert.equal(isLoopbackAddress('http://evil.example:8787'), false);

  assert.equal(verifyHostToken('secret-123', 'secret-123'), true);
  assert.equal(verifyHostToken('secret-124', 'secret-123'), false);
  assert.equal(verifyHostToken('', 'secret-123'), false);
  assert.equal(verifyHostToken('short', 'secret-123'), false);

  const scoped = resolveScopedPath('/tmp/as-ws', 'artifacts/proj-1/logs/run.log');
  assert.equal(scoped, '/tmp/as-ws/artifacts/proj-1/logs/run.log');
  assert.throws(() => resolveScopedPath('/tmp/as-ws', '../../etc/passwd'));
  assert.throws(() => resolveScopedPath('/tmp/as-ws', '/etc/passwd'));
  assert.throws(() => resolveScopedPath('/tmp/as-ws', 'bad\0path'));

  const redacted = redactSensitiveText(
    'Authorization: Bearer abc.def AUTOSKILL_HOST_TOKEN=topsecret http://127.0.0.1/?api_key=k123 sk-1234567890abcdef',
  );
  assert.doesNotMatch(redacted, /abc\.def|topsecret|k123|sk-1234567890abcdef/);
  assert.match(redacted, /\[REDACTED\]/);

  const policy = buildArtifactRetentionPolicy('proj/alpha:1', '/tmp/as-ws', 30);
  assert.equal(policy.project_id, 'proj_alpha_1');
  assert.equal(policy.retention_days, 30);
  assert.equal(policy.redact, true);
  assert.equal(policy.screenshots_dir, '/tmp/as-ws/artifacts/proj_alpha_1/screenshots');
  assert.equal(policy.logs_dir, '/tmp/as-ws/artifacts/proj_alpha_1/logs');
  assert.equal(policy.traces_dir, '/tmp/as-ws/artifacts/proj_alpha_1/traces');

  assert.deepEqual(
    validateHostRequest({
      host: '127.0.0.1',
      origin: 'http://127.0.0.1:8787',
      token: 'tok-abc',
      expectedToken: 'tok-abc',
      targetPath: 'artifacts/proj_alpha_1/logs/a.log',
      workspace: '/tmp/as-ws',
    }),
    { ok: true, resolvedPath: '/tmp/as-ws/artifacts/proj_alpha_1/logs/a.log' },
  );
  assert.equal(validateHostRequest({ allowExternal: true, token: 'a', expectedToken: 'a' }).reason, 'external_operation_denied');
  assert.equal(validateHostRequest({ origin: 'http://evil.example', token: 'a', expectedToken: 'a' }).reason, 'non_loopback_origin');
  assert.equal(validateHostRequest({ token: 'wrong', expectedToken: 'right' }).reason, 'invalid_host_token');
  assert.equal(validateHostRequest({ token: 'a', expectedToken: 'a', targetPath: '../escape', workspace: '/tmp/as-ws' }).reason, 'path_out_of_scope');
});


