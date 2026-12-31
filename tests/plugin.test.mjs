import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  const routes = new Map();
  const cleanup=[];
  const ctx={
    effect(fn){cleanup.push(fn())},
    inject([dep],fn){
      const register=dep==='skills'
        ? x=>{skill=x;return ()=>{skill=null}}
        : x=>{routes.set(x.path, x); if (x.path === '/api/autoskill.host') route = x; return ()=>{routes.delete(x.path); if (x.path === '/api/autoskill.host') route = null;}};
      fn({effect:ctx.effect,[dep]:dep==='skills'?{register}:{fetch:{register}}});
    },
  };
  const demoWs = mkdtempSync(join(tmpdir(), 'autoskill-plugin-demo-'));
  t.after(() => rmSync(demoWs, { recursive: true, force: true }));
  const request=once(server,'request');
  apply(ctx,{port:server.address().port,workspace:demoWs});
  assert.equal(route.path,'/api/autoskill.host');
  assert.equal(routes.size, 1);
  assert.equal(skill.name,'autoskill');
  assert.match(skill.content,/AUTOSKILL_DATA_DIR/);
  await request;
  const makeReq = (headers = {}) => new Request('http://127.0.0.1/api/autoskill.host', { headers });
  assert.equal((await route.fetch()).status, 401);
  assert.equal((await route.fetch(makeReq())).status, 401);
  assert.equal((await route.fetch(makeReq({ Authorization: 'Bearer wrong-token-value' }))).status, 401);
  assert.equal((await route.fetch(makeReq({ Authorization: `Bearer ${tok}`, 'Sec-Fetch-Site': 'cross-site' }))).status, 403);
  const hostBody = await (await route.fetch(makeReq({ Authorization: `Bearer ${tok}` }))).json();
  assert.equal(hostBody.embed_path, '/autoskill-ui/?embed=1#/dashboard');
  const status=async()=> (await (await route.fetch(makeReq({ Authorization: `Bearer ${tok}` }))).json()).status;
  for(let i=0;i<30 && await status()==='starting';i++) await delay(10);
  assert.equal(await status(),'occupied');
  for(const dispose of cleanup.reverse()) dispose();
  assert.equal(route,null);
  assert.equal(routes.size,0);
  assert.equal(skill,null);
});

test('falls back to DSH 0.2/0.3 server.get registrar when connection service is absent', () => {
  const registeredPaths = [];
  const cleaned = [];
  const cleanup = [];
  const ctx = {
    effect(fn) { cleanup.push(fn()); },
    inject([dep], fn) {
      if (dep === 'server') {
        fn({
          effect: ctx.effect,
          server: {
            get(path, _handler) {
              registeredPaths.push(path);
              return () => { cleaned.push(path); };
            },
          },
        });
      }
    },
  };
  apply(ctx, { autoStart: false, port: 9123 });
  assert.ok(registeredPaths.includes('/api/autoskill.host'));
  assert.ok(registeredPaths.includes('/autoskill-ui'));
  assert.ok(registeredPaths.includes('/autoskill-ui/*'));
  for (const dispose of cleanup.reverse()) dispose();
  assert.equal(cleaned.length, registeredPaths.length);
});

test('client follows startup to full-bleed iframe dashboard with backoff and stops polling on disposal', async t => {
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
  const react = {
    createElement: (tag, attrs, ...children) => ({tag, attrs, children}),
    useSyncExternalStore: (_, read) => read(),
  };
  const findNode = (node, pred) => {
    if (!node || typeof node !== 'object') return null;
    if (pred(node)) return node;
    for (const ch of node.children || []) {
      const hit = findNode(ch, pred);
      if (hit) return hit;
    }
    return null;
  };
  const callbacks = new Map();
  const scheduledMs = [];
  const windows = [];
  let plugin, panel, requests = 0;
  const cleanups = [];
  const context = {
    URL, AbortController,
    window: {__ModuleLoader__: {load({factory}) { plugin = factory(() => react); }}},
    fetch: async () => Response.json({
      status: ++requests <= 3 ? 'starting' : 'ready',
      dashboard_origin: 'http://127.0.0.1:9812',
      embed_path: '/autoskill-ui/?embed=1#/dashboard',
    }),
    setTimeout(fn, ms) {
      callbacks.set(fn, ms);
      if (ms < 5000) scheduledMs.push(ms);
      return fn;
    },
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
  for (let i = 0; i < 3; i++) {
    const [retry] = callbacks.keys();
    callbacks.delete(retry);
    retry();
    await delay(0);
  }
  assert.deepEqual(scheduledMs, [120, 200, 350]);
  assert.equal(requests, 4);
  assert.equal(callbacks.size, 0);
  assert.deepEqual(windows, []);

  const tree = panel();
  const iframe = findNode(tree, (n) => n.tag === 'iframe');
  assert.ok(iframe, 'expected full-bleed iframe when ready with embed_path');
  assert.equal(iframe.attrs.src, '/autoskill-ui/?embed=1#/dashboard');
  assert.equal(iframe.attrs.title, 'autoSkill 仪表盘');
  assert.equal(iframe.attrs.referrerPolicy, 'no-referrer');
  assert.equal(iframe.attrs.style.flex, 1);

  assert.equal(findNode(tree, (n) => n.tag === 'button' && n.children.includes('在右侧栏打开')), null);
  const newTabLink = findNode(tree, (n) => n.tag === 'a' && n.children.includes('新标签页打开'));
  assert.ok(newTabLink);
  assert.equal(newTabLink.attrs.href, 'http://127.0.0.1:9812/#/dashboard');
  assert.equal(newTabLink.attrs.rel, 'noopener noreferrer');

  // Trigger iframe error fallback and verify fallback card renders cleanly.
  iframe.attrs.onError();
  const fallbackTree = panel();
  assert.equal(findNode(fallbackTree, (n) => n.tag === 'iframe'), null);
  assert.match(JSON.stringify(fallbackTree), /内嵌仪表盘加载失败/);
  const sidebarBtn = findNode(fallbackTree, (n) => n.tag === 'button' && n.children.includes('在右侧栏打开'));
  assert.ok(sidebarBtn);
  sidebarBtn.attrs.onClick();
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
        fn({ effect: ctx.effect, connection: { fetch: { register(r) { if (r.path === '/api/autoskill.host') route = r; return () => {}; } } } });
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
  const findNode = (node, pred) => {
    if (!node || typeof node !== 'object') return null;
    if (pred(node)) return node;
    for (const ch of node.children || []) {
      const hit = findNode(ch, pred);
      if (hit) return hit;
    }
    return null;
  };
  const sidebarBtn = findNode(panel(), (n) => n.tag === 'button' && n.children.includes('在右侧栏打开'));
  assert.ok(sidebarBtn);
  sidebarBtn.attrs.onClick();
  assert.deepEqual(opened, [{
    url: 'http://127.0.0.1:9812/#/dashboard',
    target: '_blank',
    features: 'noopener,noreferrer',
  }]);
});

test('host security helpers enforce loopback, token, scoped paths, and redaction', async () => {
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

  const { join, resolve } = await import('node:path');
  const tmpWs = resolve('/tmp/as-ws');
  const scoped = resolveScopedPath('/tmp/as-ws', 'artifacts/proj-1/logs/run.log');
  assert.equal(scoped, join(tmpWs, 'artifacts', 'proj-1', 'logs', 'run.log'));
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
  assert.equal(policy.screenshots_dir, join(tmpWs, 'artifacts', 'proj_alpha_1', 'screenshots'));
  assert.equal(policy.logs_dir, join(tmpWs, 'artifacts', 'proj_alpha_1', 'logs'));
  assert.equal(policy.traces_dir, join(tmpWs, 'artifacts', 'proj_alpha_1', 'traces'));

  assert.deepEqual(
    validateHostRequest({
      host: '127.0.0.1',
      origin: 'http://127.0.0.1:8787',
      token: 'tok-abc',
      expectedToken: 'tok-abc',
      targetPath: 'artifacts/proj_alpha_1/logs/a.log',
      workspace: '/tmp/as-ws',
    }),
    { ok: true, resolvedPath: join(tmpWs, 'artifacts', 'proj_alpha_1', 'logs', 'a.log') },
  );
  assert.equal(validateHostRequest({ allowExternal: true, token: 'a', expectedToken: 'a' }).reason, 'external_operation_denied');
  assert.equal(validateHostRequest({ origin: 'http://evil.example', token: 'a', expectedToken: 'a' }).reason, 'non_loopback_origin');
  assert.equal(validateHostRequest({ token: 'wrong', expectedToken: 'right' }).reason, 'invalid_host_token');
  assert.equal(validateHostRequest({ token: 'a', expectedToken: 'a', targetPath: '../escape', workspace: '/tmp/as-ws' }).reason, 'path_out_of_scope');
});

test('unset AUTOSKILL_HOST_TOKEN disables bearer gate while keeping loopback and cross-site guards', async t => {
  const prevToken = process.env.AUTOSKILL_HOST_TOKEN;
  delete process.env.AUTOSKILL_HOST_TOKEN;
  t.after(() => {
    if (prevToken === undefined) delete process.env.AUTOSKILL_HOST_TOKEN;
    else process.env.AUTOSKILL_HOST_TOKEN = prevToken;
  });

  const envNoToken = buildRuntimeEnv('/tmp/ws-no-token', '');
  assert.equal('AUTOSKILL_HOST_TOKEN' in envNoToken, false);

  const ws = mkdtempSync(join(tmpdir(), 'autoskill-plugin-notok-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  let receivedAuth = null;
  const server = createServer((req, res) => {
    receivedAuth = req.headers.authorization || '';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, store: 'bsqlite', root: ws, data_id: 'd1' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = server.address().port;

  assert.equal(await probeServer({ host: '127.0.0.1', port, workspace: ws }, 2000, 'tok-abc'), 'ready');
  assert.equal(receivedAuth, 'Bearer tok-abc');

  let route = null;
  const cleanup = [];
  const ctx = {
    effect(fn) { cleanup.push(fn()); },
    inject([dep], fn) {
      if (dep === 'connection') {
        fn({ effect: ctx.effect, connection: { fetch: { register(r) { if (r.path === '/api/autoskill.host') route = r; return () => {}; } } } });
      }
    },
  };
  apply(ctx, { autoStart: false, port, workspace: ws });
  const okRes = await route.fetch(new Request('http://127.0.0.1/api/autoskill.host'));
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(typeof okBody.log_path, 'string');
  assert.match(okBody.log_path, /autoskill-server\.jsonl$/);
  assert.equal(Array.isArray(okBody.recent_logs), true);
  const crossRes = await route.fetch(new Request('http://127.0.0.1/api/autoskill.host', {
    headers: { 'Sec-Fetch-Site': 'cross-site' },
  }));
  assert.equal(crossRes.status, 403);
  for (const dispose of cleanup.reverse()) dispose?.();
});

test('server log sink pipes stdout/stderr to redacted jsonl and exposes recent_logs', async t => {
  const { default: childProcess } = await import('node:child_process');
  const { EventEmitter } = await import('node:events');
  const { default: fs } = await import('node:fs');
  const { mkdtempSync, readFileSync, rmSync } = fs;
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { PassThrough } = await import('node:stream');
  const { syncBuiltinESMExports } = await import('node:module');

  const ws = mkdtempSync(join(tmpdir(), 'autoskill-log-sink-'));
  const fakeBin = join(ws, 'autoskill-blood.exe');
  const prevBin = process.env.AUTOSKILL_BLOOD_BIN;
  const prevTok = process.env.AUTOSKILL_HOST_TOKEN;
  delete process.env.AUTOSKILL_HOST_TOKEN;
  process.env.AUTOSKILL_BLOOD_BIN = fakeBin;

  const child = new EventEmitter();
  child.exitCode = null;
  child.killed = false;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => { child.exitCode = 0; child.killed = true; };

  let spawnedStdio = null;
  t.mock.method(fs, 'existsSync', (p) => p === fakeBin ? true : fs.statSync ? (() => { try { fs.statSync(p); return true; } catch { return false; } })() : false);
  t.mock.method(childProcess, 'spawn', (_cmd, _args, options) => {
    spawnedStdio = options.stdio;
    return child;
  });
  syncBuiltinESMExports();

  t.after(() => {
    if (prevBin === undefined) delete process.env.AUTOSKILL_BLOOD_BIN;
    else process.env.AUTOSKILL_BLOOD_BIN = prevBin;
    if (prevTok === undefined) delete process.env.AUTOSKILL_HOST_TOKEN;
    else process.env.AUTOSKILL_HOST_TOKEN = prevTok;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(ws, { recursive: true, force: true });
  });

  let route = null;
  const cleanup = [];
  const ctx = {
    effect(fn) { cleanup.push(fn()); },
    inject([dep], fn) {
      if (dep === 'connection') {
        fn({ effect: ctx.effect, connection: { fetch: { register(r) { if (r.path === '/api/autoskill.host') route = r; return () => {}; } } } });
      }
    },
    logger: { info() {}, warn() {} },
  };
  apply(ctx, { port: 19877, workspace: ws, startupTimeoutMs: 400 });
  await delay(60);
  child.stdout.write('{"event":"listening","port":19877}\n');
  child.stderr.write('Bearer supersecret1234567890 failed_connect\n');
  await delay(40);

  assert.deepEqual(spawnedStdio, ['ignore', 'pipe', 'pipe']);
  const res = await route.fetch(new Request('http://127.0.0.1/api/autoskill.host'));
  const body = await res.json();
  assert.equal(body.log_path, join(ws, 'logs', 'autoskill-server.jsonl'));
  assert.ok(body.recent_logs.some((l) => l.includes('listening')));
  assert.ok(body.recent_logs.some((l) => l.includes('Bearer [REDACTED]')));
  assert.ok(!body.recent_logs.some((l) => l.includes('supersecret1234567890')));

  const disk = readFileSync(body.log_path, 'utf8');
  assert.match(disk, /Bearer \[REDACTED\]/);
  assert.doesNotMatch(disk, /supersecret1234567890/);
  for (const dispose of cleanup.reverse()) dispose?.();
});

test('listening stdout event wakes startup probe immediately and injects AUTOSKILL_BLOOD_BIN for native exe', async t => {
  const { default: childProcess } = await import('node:child_process');
  const { EventEmitter } = await import('node:events');
  const { default: fs } = await import('node:fs');
  const { mkdtempSync, rmSync } = fs;
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { PassThrough } = await import('node:stream');
  const { syncBuiltinESMExports } = await import('node:module');

  const ws = mkdtempSync(join(tmpdir(), 'autoskill-wake-'));
  const repoRoot = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const exeName = process.platform === 'win32' ? 'autoskill-blood.exe' : 'autoskill-blood';
  const expectedBin = join(repoRoot, exeName);
  const prevBin = process.env.AUTOSKILL_BLOOD_BIN;
  const prevTok = process.env.AUTOSKILL_HOST_TOKEN;
  delete process.env.AUTOSKILL_BLOOD_BIN;
  delete process.env.AUTOSKILL_HOST_TOKEN;

  let backendListening = false;
  let probeCount = 0;
  let probeTimestamps = [];
  let spawnEnv = null;
  const server = createServer((req, res) => {
    probeCount += 1;
    probeTimestamps.push(Date.now());
    if (!backendListening) {
      res.writeHead(503);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, store: 'bsqlite', root: ws, data_id: 'wake-1' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;

  // Use a separate offline port initially by returning ECONNREFUSED on first probe only.
  const { default: http } = await import('node:http');
  const origRequest = http.request;
  let firstProbeDone = false;
  t.mock.method(http, 'request', (...args) => {
    if (!firstProbeDone) {
      firstProbeDone = true;
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.end = () => { process.nextTick(() => req.emit('error', { code: 'ECONNREFUSED' })); };
      return req;
    }
    return origRequest.apply(http, args);
  });

  const child = new EventEmitter();
  child.exitCode = null;
  child.killed = false;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => { child.exitCode = 0; child.killed = true; };

  const realExistsSync = fs.existsSync;
  t.mock.method(fs, 'existsSync', (p) => p === expectedBin ? true : realExistsSync(p));
  t.mock.method(childProcess, 'spawn', (_cmd, _args, options) => {
    spawnEnv = options.env;
    return child;
  });
  syncBuiltinESMExports();

  t.after(() => {
    server.closeAllConnections?.();
    server.close();
    if (prevBin === undefined) delete process.env.AUTOSKILL_BLOOD_BIN;
    else process.env.AUTOSKILL_BLOOD_BIN = prevBin;
    if (prevTok === undefined) delete process.env.AUTOSKILL_HOST_TOKEN;
    else process.env.AUTOSKILL_HOST_TOKEN = prevTok;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(ws, { recursive: true, force: true });
  });

  let hostRoute = null;
  const cleanup = [];
  const ctx = {
    effect(fn) { cleanup.push(fn()); },
    inject([dep], fn) {
      if (dep === 'connection') {
        fn({ effect: ctx.effect, connection: { fetch: { register(r) { if (r.path === '/api/autoskill.host') hostRoute = r; return () => {}; } } } });
      }
    },
    logger: { info() {}, warn() {} },
  };

  apply(ctx, { port, workspace: ws, startupTimeoutMs: 5000 });
  await delay(15);
  assert.ok(spawnEnv, 'expected child to be spawned');
  assert.equal(spawnEnv.AUTOSKILL_BLOOD_BIN, expectedBin);

  // Immediately emit listening while sleep interval is pending and verify fast wake (< 80ms).
  backendListening = true;
  const emitAt = Date.now();
  child.stdout.write(`{"event":"listening","port":${port}}\n`);
  let state = 'starting';
  for (let i = 0; i < 40; i++) {
    const body = await (await hostRoute.fetch(new Request('http://127.0.0.1/api/autoskill.host'))).json();
    state = body.status;
    if (state === 'ready') break;
    await delay(5);
  }
  const elapsed = Date.now() - emitAt;
  assert.equal(state, 'ready');
  assert.ok(probeCount >= 1);
  assert.ok(elapsed < 100, `expected listening event to wake probe fast, took ${elapsed}ms`);
  for (const dispose of cleanup.reverse()) dispose?.();
});

test('webServer prefix /autoskill-ui enforces owner auth, host boundary, traversal guards, binary fidelity, and CSP rewrite only on proxy', async t => {
  const prevTok = process.env.AUTOSKILL_HOST_TOKEN;
  const tok = 'test-webserver-proxy-token-0123456789';
  process.env.AUTOSKILL_HOST_TOKEN = tok;
  t.after(() => {
    if (prevTok === undefined) delete process.env.AUTOSKILL_HOST_TOKEN;
    else process.env.AUTOSKILL_HOST_TOKEN = prevTok;
  });

  let lastUpstreamAuth = '';
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x10]);
  const upstream = createServer((req, res) => {
    lastUpstreamAuth = req.headers.authorization || '';
    if (req.url === '/?embed=1' || req.url === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
        Connection: 'keep-alive, x-custom-hop',
        'X-Custom-Hop': 'should-be-stripped',
      });
      res.end('<html><body>dashboard</body></html>');
      return;
    }
    if (req.url === '/css/tokens.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(':root{}');
      return;
    }
    if (req.url === '/api/screenshot.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(pngBytes);
      return;
    }
    if (req.url === '/api/dashboard?limit=6') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: req.url }));
      return;
    }
    if (req.url === '/api/echo' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(Buffer.concat(chunks));
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => {
    upstream.closeAllConnections?.();
    upstream.close();
  });
  const port = upstream.address().port;

  // Verify direct upstream still enforces frame-ancestors 'none'.
  const directRes = await fetch(`http://127.0.0.1:${port}/`);
  assert.match(directRes.headers.get('content-security-policy'), /frame-ancestors 'none'/);

  let hostRoute = null;
  let webEntry = null;
  let webCleaned = false;
  const cleanup = [];
  const ctx = {
    effect(fn) { cleanup.push(fn()); },
    inject([dep], fn) {
      if (dep === 'connection') {
        fn({ effect: ctx.effect, connection: { fetch: { register(r) { hostRoute = r; return () => { hostRoute = null; }; } } } });
      }
      if (dep === 'webServer') {
        fn({ effect: ctx.effect, webServer: { register(entry) { webEntry = entry; return () => { webCleaned = true; webEntry = null; }; } } });
      }
    },
  };
  const proxyWs = mkdtempSync(join(tmpdir(), 'autoskill-plugin-proxy-'));
  t.after(() => rmSync(proxyWs, { recursive: true, force: true }));
  apply(ctx, { autoStart: false, port, workspace: proxyWs });
  assert.equal(hostRoute.path, '/api/autoskill.host');
  assert.equal(webEntry.kind, 'prefix');
  assert.equal(webEntry.path, '/autoskill-ui');
  assert.equal(webEntry.auth, 'required');

  const callWeb = (url, { method = 'GET', headers = {}, body = null, peer = { principal: { kind: 'owner' } } } = {}) =>
    new Promise((resolve) => {
      const resHeaders = new Map();
      const chunks = [];
      const req = Object.assign(new EventEmitter(), { method, url, headers, socket: { remoteAddress: '127.0.0.1' }, readableEnded: body === null });
      const res = {
        statusCode: 200,
        writeHead(code, hdrs = {}) {
          this.statusCode = code;
          for (const [k, v] of Object.entries(hdrs)) resHeaders.set(k.toLowerCase(), String(v));
        },
        setHeader(k, v) { resHeaders.set(k.toLowerCase(), String(v)); },
        end(data) {
          if (data !== undefined && data !== null) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
          const buf = Buffer.concat(chunks);
          resolve({ status: this.statusCode, headers: resHeaders, body: buf, text: () => buf.toString('utf8'), json: () => JSON.parse(buf.toString('utf8')) });
        },
      };
      const maybePromise = webEntry.handler(req, res, peer);
      if (body !== null) {
        process.nextTick(() => {
          req.emit('data', Buffer.isBuffer(body) ? body : Buffer.from(body));
          req.readableEnded = true;
          req.emit('end');
        });
      }
      Promise.resolve(maybePromise).catch(() => {});
    });

  // Import EventEmitter locally for mock IncomingMessage.
  const { EventEmitter } = await import('node:events');

  // Non-owner / missing peer rejected with 403.
  assert.equal((await callWeb('/autoskill-ui/?embed=1', { peer: null })).status, 403);
  assert.equal((await callWeb('/autoskill-ui/?embed=1', { peer: { principal: { kind: 'guest' } } })).status, 403);

  // Host boundary checks.
  assert.equal((await callWeb('/autoskill-ui/?embed=1', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await callWeb('/autoskill-ui/?embed=1', { headers: { 'sec-fetch-site': 'same-site' } })).status, 403);
  assert.equal((await callWeb('/autoskill-ui/?embed=1', { headers: { host: 'evil.example' } })).status, 403);
  assert.equal((await callWeb('/autoskill-ui/?embed=1', { headers: { origin: 'http://evil.example' } })).status, 403);

  // Trailing slash redirect preserves query string.
  const redirRes = await callWeb('/autoskill-ui?embed=1');
  assert.equal(redirRes.status, 302);
  assert.equal(redirRes.headers.get('location'), '/autoskill-ui/?embed=1');
  assert.equal(redirRes.headers.get('cache-control'), 'no-store');

  // Traversal & allowlist checks.
  for (const badPath of [
    '/autoskill-ui/../../etc/passwd',
    '/autoskill-ui/css/%2e%2e/%2e%2e/secret',
    '/autoskill-ui/css/%252e%252e/secret',
    '/autoskill-ui/css/a%2fb.css',
    '/autoskill-ui/css/a%5cb.css',
    '/autoskill-ui/css\\a.css',
    '/autoskill-ui/css/a\0b.css',
    '/autoskill-ui/css/a%00.css',
    '/autoskill-ui/secret/file',
  ]) {
    const r = await callWeb(badPath);
    assert.equal(r.status, 403, `expected 403 for ${JSON.stringify(badPath)}`);
  }

  // Owner request works WITHOUT browser sending bearer token, forwards bearer token upstream, rewrites CSP, strips hop-by-hop.
  const htmlRes = await callWeb('/autoskill-ui/?embed=1', { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(htmlRes.status, 200);
  assert.equal(lastUpstreamAuth, `Bearer ${tok}`);
  assert.equal(htmlRes.headers.get('content-security-policy'), "default-src 'self'; frame-ancestors 'self'");
  assert.equal(htmlRes.headers.get('x-custom-hop'), undefined);
  assert.equal(htmlRes.headers.get('connection'), undefined);
  assert.match(htmlRes.text(), /dashboard/);

  // Static CSS + API query forwarding.
  const cssRes = await callWeb('/autoskill-ui/css/tokens.css');
  assert.equal(cssRes.status, 200);
  assert.equal(cssRes.text(), ':root{}');
  const queryRes = await callWeb('/autoskill-ui/api/dashboard?limit=6');
  assert.equal(queryRes.status, 200);
  assert.deepEqual(queryRes.json(), { ok: true, url: '/api/dashboard?limit=6' });

  // Binary PNG body preserved byte-for-byte.
  const pngRes = await callWeb('/autoskill-ui/api/screenshot.png');
  assert.equal(pngRes.status, 200);
  assert.equal(pngRes.headers.get('content-type'), 'image/png');
  assert.deepEqual(pngRes.body, pngBytes);

  // POST body & non-200 status preserved.
  const postRes = await callWeb('/autoskill-ui/api/echo', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hello: 'world' }),
  });
  assert.equal(postRes.status, 201);
  assert.deepEqual(postRes.json(), { hello: 'world' });

  for (const dispose of cleanup.reverse()) dispose?.();
  assert.equal(hostRoute, null);
  assert.equal(webCleaned, true);
});



