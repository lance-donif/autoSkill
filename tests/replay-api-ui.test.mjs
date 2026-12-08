import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as api from '../skills/autoskill/app/autoskill/replay/api.mjs';
import * as codegen from '../skills/autoskill/app/autoskill/replay/codegen.mjs';
import * as ir from '../skills/autoskill/app/autoskill/replay/ir.mjs';
import { PlaywrightDriver } from '../skills/autoskill/app/autoskill/replay/playwright-driver.mjs';
import * as postman from '../skills/autoskill/app/autoskill/replay/postman.mjs';
import { Tabs } from '../skills/autoskill/app/autoskill/replay/tabs.mjs';
import * as ui from '../skills/autoskill/app/autoskill/replay/ui.mjs';
import * as secrets from '../skills/autoskill/app/autoskill/secrets.mjs';
import { LocatorSite } from './locator-acceptance-fixture.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const LOCATOR = { by: 'css', value: '#a' };
const SAMPLE = {
  url: '/x',
  tab: 't1',
  active: 't1',
  tabs: { active: 't1', opened: [], closed: [] },
  value: 'v',
  key: 'Enter',
  image: [LOCATOR],
  files: ['/tmp/demo.txt'],
  response: 'accept',
  expected: 1,
  attribute: 'class',
  summary_target: '#total',
  expression: '10 + 20',
};

function makeSampleStep(kind, table, key) {
  const [needsTarget, required] = table[kind];
  const step = { [key]: kind };
  for (const field of required) step[field] = SAMPLE[field];
  if (needsTarget) step.locators = [LOCATOR];
  return step;
}

test('codegen covers every IR action and assertion and emits valid Node 24 ESM scripts', () => {
  const steps = [];
  for (const [table, names, key] of [
    [ir.ACTIONS, ir.ACTION_NAMES, 'action'],
    [ir.ASSERTIONS, ir.ASSERTION_NAMES, 'assertion'],
  ]) {
    for (const kind of Object.keys(table)) {
      assert.ok(Object.hasOwn(names, kind));
      const step = makeSampleStep(kind, table, key);
      assert.ok(ir.describe(step));
      assert.ok(codegen.pwStep(step).length > 0);
      assert.ok(codegen.seStep(step).length > 0);
      steps.push(step);
    }
  }

  const chain = [
    builder.ui_case('TC-UI-001', '全步骤脚本验证', {
      start_url: '/login',
      actions: [
        { action: 'fill', locators: [LOCATOR], value: '${ENV:USER_PASS}-{{RAND}}' },
        ...steps.filter((s) => Object.hasOwn(s, 'action')),
      ],
      assertions: steps.filter((s) => Object.hasOwn(s, 'assertion')),
    }),
  ];

  const dir = mkdtempSync(join(tmpdir(), 'autoskill-codegen-'));
  try {
    for (const engine of ['playwright', 'selenium']) {
      const source = codegen.script(chain, 'https://example.test', engine);
      assert.ok(source.includes('TC-UI-001'));
      assert.ok(source.includes('USER_PASS'));
      const file = join(dir, `script_${engine}.mjs`);
      writeFileSync(file, source, 'utf-8');
      const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf-8' });
      assert.equal(check.status, 0, `${engine} syntax check failed: ${check.stderr}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('replay/api executes requests, validates Draft 2020-12 schema, redacts secrets, and never follows redirects', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/final' });
      res.end();
      return;
    }
    if (req.url === '/login' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        const payload = JSON.stringify({ token: 'mock-tok-999', user: body.user, secret: 'mock-secret' });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': 'sid=cookie-1; Path=/; HttpOnly',
        });
        res.end(payload);
      });
      return;
    }
    if (req.url === '/items?tag=a' && req.method === 'GET') {
      const ok = req.headers.authorization === 'Bearer mock-tok-999' && req.headers.cookie?.includes('sid=cookie-1');
      const payload = JSON.stringify({ items: [{ id: 1, name: req.headers['x-rand'] }], ok });
      res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
      res.end(payload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const config = { base_url: baseUrl, allowed_origins: [baseUrl], timeout_seconds: 5 };
  const client = api.newClient(config);
  const variables = {};

  try {
    await secrets.withValues({ API_PASS: 'top-secret-pw' }, async () => {
      const loginCase = builder.api_case('API-1', '登录', 'POST', '/login', {
        status: 200,
        json_equals: { '/user': 'alice' },
      }, {
        json: { user: 'alice', password: '${ENV:API_PASS}' },
        extract: { token: '/token' },
      });
      const loginOut = await api.runCase(client, loginCase, config, variables);
      assert.equal(loginOut.status, 'Pass');
      assert.equal(variables.token, 'mock-tok-999');
      assert.equal(loginOut.request.json.password, '<已隐藏>');
      assert.equal(JSON.parse(loginOut.response.body).secret, '<已隐藏>');

      const itemCase = builder.api_case('API-2', '查询', 'GET', '/items', {
        status: 200,
        json_equals: { '/ok': true, '/items/0/name': '{{RAND}}' },
        schema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          required: ['items', 'ok'],
          properties: {
            items: { type: 'array', minItems: 1 },
            ok: { type: 'boolean' },
          },
        },
      }, {
        params: { tag: 'a' },
        headers: { authorization: 'Bearer {{token}}', 'x-rand': '{{RAND}}' },
      });
      const itemOut = await api.runCase(client, itemCase, config, variables);
      assert.equal(itemOut.status, 'Pass');
      assert.equal(itemOut.request.headers.authorization, '<已隐藏>');

      const redirectCase = builder.api_case('API-3', '不跟随重定向', 'GET', '/redirect', { status: 302 });
      const redirectOut = await api.runCase(client, redirectCase, config, variables);
      assert.equal(redirectOut.status, 'Pass');

      const missingVarCase = builder.api_case('API-4', '缺变量', 'GET', '/items', { status: 200 }, {
        params: { q: '{{MISSING_X}}' },
      });
      const missingOut = await api.runCase(client, missingVarCase, config, variables);
      assert.equal(missingOut.status, 'Blocked');
      assert.equal(missingOut.category, 'missing_variable');
    });
  } finally {
    await client.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('replay/ui runs actions, assertions, fallback locators, and tab tracking via driver contract', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-ui-'));
  let currentUrl = 'http://example.test/start';
  let value = '';
  let stage = 0;

  const mockDriver = {
    name: 'mock',
    cancel_requested: () => false,
    url: () => currentUrl,
    title: async () => '测试页面',
    goto: (u) => { currentUrl = u; },
    reload: () => Promise.resolve(),
    screenshot: async (p) => writeFileSync(p, Buffer.from('fake-png')),
    count: (loc) => {
      if (loc.value === '#primary-missing') return 0;
      return 1;
    },
    read: (_loc, what) => {
      if (what === 'visible') return true;
      if (what === 'value') return value;
      stage += 1;
      return stage >= 2 ? '已完成' : '处理中';
    },
    act: (_loc, op, val) => {
      if (op === 'fill') value = val;
    },
    press: () => Promise.resolve(),
    focusHint: async () => null,
    tabAction: () => Promise.resolve(),
    syncTabs: () => Promise.resolve(),
  };

  try {
    const c = builder.ui_case('TC-UI-100', '提交并等待转换', {
      start_url: '/start',
      actions: [
        { action: 'fill', locators: [{ by: 'css', value: '#primary-missing' }, { by: 'css', value: '#input' }], value: 'hello-{{RAND}}' },
        { action: 'click', locators: [{ by: 'css', value: '#submit' }] },
      ],
      assertions: [
        {
          assertion: 'text',
          locators: [{ by: 'css', value: '#status' }],
          expected: '已完成',
          transition_from: { assertion: 'text', expected: '处理中' },
          timeout_seconds: 2,
          stable_for_seconds: 0.05,
        },
      ],
    });
    const out = await ir.with_expansion_scope(() => {
      ir.set_rand('r123');
      return ui.runCase(mockDriver, c, { base_url: 'http://example.test', allowed_origins: ['http://example.test'], timeout_seconds: 2 }, dir, 'shot.png');
    });
    assert.equal(out.status, 'Pass');
    assert.equal(value, 'hello-r123');
    assert.ok(out.fallbacks >= 1);
    assert.equal(out.assertions[0].source_observation.observed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Tabs strips sensitive query parameters and manages popup lifecycle', async () => {
  assert.equal(
    Tabs.destination('https://mock-user:mock-pass@example.test/cb?token=secret&page=2&code=123#frag'),
    'https://example.test/cb?page=2',
  );
  const handles = ['h1'];
  let active = 'h1';
  const urls = { h1: 'https://example.test/home', h2: 'https://example.test/popup?state=abc&id=9' };
  const tabs = new Tabs(
    () => [...handles],
    (h) => { active = h; },
    (u) => { const h = `h${handles.length + 1}`; handles.push(h); urls[h] = u; return h; },
    (h) => { handles.splice(handles.indexOf(h), 1); },
    async (h) => urls[h],
    () => Promise.resolve(),
    'h1',
  );
  handles.push('h2');
  await tabs.sync({ opened: [{ id: 't2', url: 'https://example.test/popup?id=9' }], closed: [], active: 't2' }, 1);
  assert.equal(active, 'h2');
  assert.equal(tabs.known.t2, 'h2');
  await tabs.action({ action: 'tab_close', tab: 't2', active: 't1' }, 1);
  assert.equal(active, 'h1');
});

test('postman exports v2.1 collection and environment without leaking secrets', () => {
  const c1 = builder.api_case('API-1', '登录', 'POST', '/login', { status: 200 }, {
    headers: { authorization: 'Bearer ${ENV:MY_TOKEN}' },
    json: { user: 'bob' },
    extract: { sid: '/sid' },
  });
  const c2 = builder.api_case('API-2', '查询', 'GET', '/me', { status: 200, max_ms: 500 }, {
    params: { sid: '{{sid}}', tag: ['a', 'b'] },
    depends_on: ['API-1'],
  });
  const [collection, env] = postman.export('演示项目', [c1, c2], 'https://api.example.test/');
  assert.equal(collection.info.schema, postman.SCHEMA);
  assert.equal(collection.item.length, 2);
  assert.ok(!JSON.stringify(collection).includes('${ENV:'));
  assert.deepEqual(env.values, [
    { key: 'base_url', value: 'https://api.example.test', type: 'default', enabled: true },
    { key: 'MY_TOKEN', value: '', type: 'secret', enabled: true },
  ]);
});

test('todomvc-site files match source-manifest.json git blob SHA-1 digests byte-for-byte', () => {
  const siteDir = join(REPO_ROOT, 'skills', 'autoskill', 'examples', 'todomvc-site');
  const manifest = JSON.parse(readFileSync(join(siteDir, 'source-manifest.json'), 'utf-8'));
  assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0);
  for (const item of manifest.files) {
    const raw = readFileSync(join(siteDir, item.file));
    const header = Buffer.from(`blob ${raw.length}\0`, 'utf-8');
    const digest = createHash('sha1').update(header).update(raw).digest('hex');
    assert.equal(digest, item.source_blob, item.file);
  }
});

test('PlaywrightDriver, replay/ui, and replay/tabs execute LocatorSite mixed shadow+iframe and XPath fallback against live Chromium', async (t) => {
  const executablePath = process.env.AUTOSKILL_CHROMIUM || browserConfig.chrome() || browserConfig.systemChrome();
  if (!executablePath) {
    t.skip('未检测到可用 Chrome/Chromium 可执行文件');
    return;
  }
  const prevChromium = process.env.AUTOSKILL_CHROMIUM;
  process.env.AUTOSKILL_CHROMIUM = executablePath;
  const site = await new LocatorSite().start();
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-pw-live-'));
  let driver = null;

  try {
    const config = site.config(5);
    driver = await PlaywrightDriver.create(config, true);

    // 1. Primary mixed cross-origin iframe + nested open shadow DOM locator resolution.
    await driver.reset(null, { targetUrl: `${site.base_url}/mixed` });
    const mixedCase = builder.ui_case('TC-MIXED-001', '混合上下文定位', site.automation('Alpha-{{RAND}}', { mixed: true }));
    const out1 = await ir.with_expansion_scope(() => {
      ir.set_rand('77');
      return ui.runCase(driver, mixedCase, config, dir, 'mixed.png');
    });
    assert.equal(out1.status, 'Pass', out1.reason);
    assert.deepEqual(site.hits, [{ where: 'leaf', value: 'Alpha-77' }]);

    // 2. Fallback to anchored XPath inside the deepest shadow root.
    await driver.reset(null, { targetUrl: `${site.base_url}/mixed` });
    const xpathCase = builder.ui_case('TC-MIXED-002', 'XPath 备选回退', site.automation('Beta', { mixed: true, forceXpath: true }));
    const out2 = await ui.runCase(driver, xpathCase, config, dir, 'xpath.png');
    assert.equal(out2.status, 'Pass', out2.reason);
    assert.ok(out2.fallbacks >= 1);
    assert.deepEqual(site.hits, [
      { where: 'leaf', value: 'Alpha-77' },
      { where: 'leaf', value: 'Beta' },
    ]);

    // 3. Real multi-tab open/switch/close on PlaywrightDriver.
    await driver.tabAction({ action: 'tab_new', url: `${site.other_url}/decoy`, tab: 't2' }, 5);
    assert.ok(driver.url().includes('/decoy'));
    await driver.tabAction({ action: 'tab_switch', tab: 't1' }, 5);
    assert.ok(driver.url().includes('/mixed'));
    await driver.tabAction({ action: 'tab_close', tab: 't2', active: 't1' }, 5);
  } finally {
    if (driver) await driver.close();
    await site.close();
    rmSync(dir, { recursive: true, force: true });
    if (prevChromium === undefined) delete process.env.AUTOSKILL_CHROMIUM;
    else process.env.AUTOSKILL_CHROMIUM = prevChromium;
  }
});
