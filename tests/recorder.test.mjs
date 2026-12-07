import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import jpeg from 'jpeg-js';
import { chromium } from 'playwright-core';
import { PNG } from 'pngjs';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as cli from '../skills/autoskill/app/autoskill/cli.mjs';
import * as commandInput from '../skills/autoskill/app/autoskill/command-input.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as plan from '../skills/autoskill/app/autoskill/plan.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as qaCli from '../skills/autoskill/app/autoskill/qa-cli.mjs';
import * as runner from '../skills/autoskill/app/autoskill/runner.mjs';
import { Observer } from '../skills/autoskill/app/autoskill/recorder/capture.mjs';
import * as compile from '../skills/autoskill/app/autoskill/recorder/compile.mjs';
import { AttachedPage } from '../skills/autoskill/app/autoskill/recorder/context.mjs';
import * as harlib from '../skills/autoskill/app/autoskill/recorder/har.mjs';
import * as networkEvidence from '../skills/autoskill/app/autoskill/recorder/network-evidence.mjs';
import * as screenshots from '../skills/autoskill/app/autoskill/recorder/screenshots.mjs';
import * as session from '../skills/autoskill/app/autoskill/recorder/session.mjs';
import * as traffic from '../skills/autoskill/app/autoskill/recorder/traffic.mjs';
import * as taskContext from '../skills/autoskill/app/autoskill/task-context.mjs';
import { LocatorSite } from './locator-acceptance-fixture.mjs';

test('traffic classification and redirect-chain selection separate business from telemetry/resources', () => {
  const entries = [
    {
      _resourceType: 'script',
      request: { method: 'GET', url: 'https://app.test/app.js', headers: [] },
      response: { status: 200, headers: [{ name: 'content-type', value: 'application/javascript' }], content: { mimeType: 'application/javascript' } },
    },
    {
      _resourceType: 'ping',
      request: { method: 'POST', url: 'https://telemetry.example.test/g/collect', headers: [] },
      response: { status: 204, headers: [], content: {} },
    },
    {
      _resourceType: 'xhr',
      request: { method: 'OPTIONS', url: 'https://app.test/api/orders', headers: [{ name: 'access-control-request-method', value: 'POST' }] },
      response: { status: 204, headers: [], content: {} },
    },
    {
      _resourceType: 'xhr',
      _cdp: { session_id: 's1', request_id: 'r1' },
      request: { method: 'POST', url: 'https://app.test/api/orders', headers: [] },
      response: { status: 302, redirectURL: 'https://app.test/api/orders/42', headers: [] },
    },
    {
      _resourceType: 'document',
      _cdp: { session_id: 's1', request_id: 'r2' },
      request: { method: 'GET', url: 'https://app.test/api/orders/42', headers: [] },
      response: { status: 200, headers: [{ name: 'content-type', value: 'text/html' }], content: { mimeType: 'text/html' } },
    },
  ];

  assert.equal(traffic.category(entries[0]), 'page_resource');
  assert.equal(traffic.category(entries[1]), 'telemetry');
  assert.equal(traffic.category(entries[2]), 'cors_preflight');
  assert.equal(traffic.category(entries[3]), 'business');

  const [kept, scope] = traffic.selected(entries);
  assert.equal(kept.length, 2);
  assert.equal(kept[0].request.url, 'https://app.test/api/orders');
  assert.equal(kept[1].request.url, 'https://app.test/api/orders/42');
  assert.equal(scope.policy, traffic.POLICY);
  assert.equal(scope.excluded_entries, 3);
});

test('har entries, schema inference, stable fields, correlatable values, and typeahead drop', () => {
  const har = {
    log: {
      entries: [
        {
          _resourceType: 'xhr',
          request: {
            method: 'POST',
            url: 'https://app.test/api/tickets?source=web',
            headers: [{ name: 'content-type', value: 'application/json' }],
            postData: { mimeType: 'application/json', text: JSON.stringify({ title: 'Refund' }) },
          },
          response: {
            status: 201,
            headers: [{ name: 'content-type', value: 'application/json' }],
            content: {
              mimeType: 'application/json',
              text: JSON.stringify({ id: 42, status: 'open', title: 'Refund', token: 'mock-tok-123456' }),
            },
          },
        },
        {
          _resourceType: 'xhr',
          request: { method: 'GET', url: 'https://other.test/api/ping', headers: [] },
          response: { status: 200, headers: [], content: { mimeType: 'application/json', text: '{}' } },
        },
      ],
    },
  };
  const [found, notes] = harlib.entries(har, 'https://app.test');
  assert.equal(found.length, 1);
  assert.equal(notes.length, 1);
  assert.deepEqual(harlib.stableFields(found[0].response, found[0].json), { '/status': 'open', '/title': 'Refund' });
  const corr = harlib.correlatable(found[0].response);
  assert.ok(corr.some(([ptr, , val]) => ptr === '/id' && val === 42));
  assert.ok(corr.some(([ptr, , val]) => ptr === '/token' && val === 'mock-tok-123456'));
  const schema = harlib.inferSchema({ id: 1, items: [{ name: 'a' }, { name: 'b', extra: 1 }] });
  assert.deepEqual(schema.properties.items.items.required, ['name']);
});

test('screenshots validates real PNG CRCs and JPEG dimensions and rejects corrupted images', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-shot-'));
  try {
    const png = new PNG({ width: 12, height: 8 });
    png.data.fill(255);
    const pngBytes = PNG.sync.write(png);
    const pngPath = join(dir, 'ok.png');
    writeFileSync(pngPath, pngBytes);
    const info = screenshots.inspect(pngPath);
    assert.equal(info.width, 12);
    assert.equal(info.height, 8);
    assert.equal(info.format, 'png');
    assert.equal(info.sha256.length, 64);

    // Corrupt a byte inside the PNG IDAT chunk to break CRC-32.
    const badPng = Buffer.from(pngBytes);
    badPng[badPng.length - 10] ^= 0xff;
    const badPngPath = join(dir, 'bad.png');
    writeFileSync(badPngPath, badPng);
    assert.throws(() => screenshots.inspect(badPngPath));

    const jpg = jpeg.encode({ width: 10, height: 6, data: new Uint8Array(10 * 6 * 4).fill(200) }, 80);
    const jpgPath = join(dir, 'ok.jpg');
    writeFileSync(jpgPath, jpg.data);
    const jpgInfo = screenshots.inspect(jpgPath);
    assert.equal(jpgInfo.width, 10);
    assert.equal(jpgInfo.height, 6);
    assert.equal(jpgInfo.format, 'jpeg');

    const truncatedJpg = join(dir, 'bad.jpg');
    writeFileSync(truncatedJpg, jpg.data.subarray(0, jpg.data.length - 4));
    assert.throws(() => screenshots.inspect(truncatedJpg));

    assert.deepEqual(screenshots.target(['#btn']), ['#btn', null]);
    assert.deepEqual(screenshots.target(['out.png']), [null, 'out.png']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('capture Observer processes CDP events, decodes response bodies, and produces filtered events.business.jsonl', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-cdp-'));
  try {
    const obs = new Observer('', dir, 'tok-1', { connect: false });
    obs.receive({
      method: 'Target.attachedToTarget',
      params: { sessionId: 's1', targetInfo: { type: 'page', targetId: 't1' } },
    });
    obs.receive({ id: 1, result: {} });
    assert.equal(obs.ready, true);
    assert.equal(JSON.parse(readFileSync(join(dir, 'ready.json'), 'utf-8')).ready, true);

    obs.receive({
      method: 'Network.requestWillBeSent',
      sessionId: 's1',
      params: {
        requestId: 'req-1',
        type: 'XHR',
        wallTime: 1700000000,
        request: { method: 'POST', url: 'https://app.test/api/save', headers: { 'Content-Type': 'application/json' }, hasPostData: true },
      },
    });
    obs.receive({
      method: 'Network.responseReceived',
      sessionId: 's1',
      params: {
        requestId: 'req-1',
        response: { status: 200, statusText: 'OK', mimeType: 'application/json', headers: { 'Content-Type': 'application/json' } },
      },
    });
    obs.receive({
      method: 'Network.loadingFinished',
      sessionId: 's1',
      params: { requestId: 'req-1' },
    });
    const postReplyId = obs.entries[0]._capture_reply_ids[0];
    const bodyReplyId = obs.entries[0]._capture_reply_ids[1];
    obs.receive({ id: postReplyId, result: { postData: '{"title":"hello"}' } });
    obs.receive({ id: bodyReplyId, result: { body: '{"id":99,"ok":true}', base64Encoded: false } });

    const out = obs.finish();
    assert.equal(out.available, true);
    assert.equal(out.entries.length, 1);
    assert.equal(out.entries[0].response.content.text, '{"id":99,"ok":true}');
    const filteredLines = readFileSync(out.events_path, 'utf-8').trim().split('\n');
    assert.ok(filteredLines.length >= 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compile.build and networkEvidence.capture correlate variables, redact secrets, and archive sources', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-compile-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  await paths.withWorkspace(root, () => {
    projects.create('编译测试', 'https://app.test', '', 'comp');
    const rec = {
      session_id: 'sess-1',
      started_at: '2026-01-01T00:00:00Z',
      start_url: '/login',
      rand: 'abc123',
      as_login: false,
      used_login: false,
      secrets: [],
      steps: [
        { action: 'fill', locators: [{ by: 'css', value: '#title' }], value: '工单-abc123' },
        { action: 'click', locators: [{ by: 'css', value: '#create' }] },
        { assertion: 'visible', locators: [{ by: 'css', value: '#done' }], oracle: { source: 'explicit' } },
      ],
    };
    const har = {
      log: {
        entries: [
          {
            _resourceType: 'xhr',
            startedDateTime: '2026-01-01T00:00:01+00:00',
            request: {
              method: 'POST',
              url: 'https://app.test/api/orders',
              headers: [{ name: 'content-type', value: 'application/json' }],
              postData: { mimeType: 'application/json', text: JSON.stringify({ title: '工单-abc123' }) },
            },
            response: {
              status: 201,
              headers: [{ name: 'content-type', value: 'application/json' }],
              content: { mimeType: 'application/json', text: JSON.stringify({ order_id: 'ORD-7788', status: 'created' }) },
            },
          },
          {
            _resourceType: 'xhr',
            startedDateTime: '2026-01-01T00:00:02+00:00',
            request: {
              method: 'GET',
              url: 'https://app.test/api/orders/ORD-7788',
              headers: [],
            },
            response: {
              status: 200,
              headers: [{ name: 'content-type', value: 'application/json' }],
              content: { mimeType: 'application/json', text: JSON.stringify({ order_id: 'ORD-7788', status: 'created' }) },
            },
          },
        ],
      },
    };

    const captured = networkEvidence.capture('comp', rec, har);
    assert.equal(captured.requests, 2);
    const loadedDoc = networkEvidence.get('comp', captured.id);
    assert.equal(loadedDoc.requests.length, 2);

    const summary = compile.build('comp', rec, har, null, '创建并查看订单');
    assert.equal(summary.api_cases.length, 2);
    const createCase = summary.candidates[1];
    const getCase = summary.candidates[2];
    assert.equal(createCase.json.title, '工单-{{RAND}}');
    assert.equal(createCase.extensions.extract.order_id, '/order_id');
    assert.equal(getCase.path, '/api/orders/{{order_id}}');
    assert.deepEqual(getCase.extensions.depends_on, [createCase.id]);

    const compacted = session.compactReplaySteps({
      start_url: '/login',
      steps: [
        { action: 'goto', url: '/login' },
        { assertion: 'visible', locators: [{ by: 'css', value: '#bad' }], recording_result: { passed: false } },
        { action: 'click', locators: [{ by: 'css', value: '#go' }] },
        { assertion: 'visible', locators: [{ by: 'css', value: '#ok' }], recording_result: { passed: true } },
      ],
    });
    assert.equal(compacted.length, 2);

    // Compiler.addBusiness accepts plain object {} and null for `existing` as well as Map.
    const compiler = new compile.Compiler('comp', { secrets: [] }, null, null);
    const entry = {
      method: 'GET',
      path: '/api/ping',
      params: {},
      headers: {},
      json: null,
      form: null,
      status: 200,
      mime: 'application/json',
      response: { status: 200, ok: true },
    };
    assert.equal(compiler.addBusiness(entry, '健康', {}), 'new');
    const compilerNull = new compile.Compiler('comp', { secrets: [] }, null, null);
    assert.equal(compilerNull.addBusiness(entry, '健康', null), 'new');
    const reusedSig = compilerNull.signature(compilerNull.cases[0]);
    const compilerObj = new compile.Compiler('comp', { secrets: [] }, null, null);
    assert.equal(compilerObj.addBusiness(entry, '健康', { [reusedSig]: compilerNull.cases[0] }), 'reused');
  });
  rmSync(root, { recursive: true, force: true });
});

test('session.runManagedLogin awaits runner.create and persists recording-state.json', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-managed-login-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ token: 'mock-managed-tok-1' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await paths.withWorkspace(root, async () => {
      await taskContext.withSession('managed-login-sess', async () => {
        projects.create('登录测试', baseUrl, '', 'mlog');
        const loginCase = builder.api_case('LOGIN', '登录', 'POST', '/login', { status: 200 }, { extract: { token: '/token' } });
        projects.saveCases('mlog', [loginCase]);
        projects.setAuth('mlog', { api_case: 'LOGIN' });
        mkdirSync(session.recordingDir(), { recursive: true });

        const stateFile = await session.runManagedLogin('mlog', 'LOGIN', projects.config('mlog'), {
          create: runner.create,
          execute: (runId) => runner.execute(runId, false, { taskReportsMod: { forRun: () => ({ status: 'ready' }) } }),
        });
        assert.equal(stateFile, join(session.recordingDir(), 'recording-state.json'));
        assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf-8')), {});
      });
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test('AttachedPage inspects and acts inside mixed cross-origin iframe and nested shadow DOM via live CDP', async (t) => {
  const executablePath = process.env.AUTOSKILL_CHROMIUM || browserConfig.chrome() || browserConfig.systemChrome();
  if (!executablePath) {
    t.skip('未检测到可用 Chrome/Chromium 可执行文件');
    return;
  }
  const site = await new LocatorSite().start();
  let browser = null;
  try {
    const cdpPort = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const port = srv.address().port;
        srv.close(() => resolve(port));
      });
    });
    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: [`--remote-debugging-port=${cdpPort}`],
    });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await page.goto(`${site.base_url}/mixed`, { waitUntil: 'domcontentloaded' });
    const cdp = await ctx.newCDPSession(page);
    const { targetInfo } = await cdp.send('Target.getTargetInfo');
    await cdp.detach();

    const verResp = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
    const verData = await verResp.json();
    const fakeAgent = {
      call: (_sess, args) => {
        if (args[0] === 'get' && args[1] === 'cdp-url') return { cdpUrl: verData.webSocketDebuggerUrl };
        if (args[0] === 'tab' && args[1] === 'list') return { tabs: [{ tabId: 'tab-1', targetId: targetInfo.targetId, active: true }] };
        return {};
      },
    };
    const rec = { active_tab: 'tab-1', context: site.context };
    await AttachedPage.open('cdp-sess', rec, async (attached) => {
      const [textSnap, refs] = await attached.snapshot(true);
      assert.ok(textSnap.includes('项目名称'));
      assert.ok(Object.keys(refs).length >= 2);
      await attached.act({ by: 'testid', value: 'name' }, 'fill', 'CDP-Alpha');
      await attached.act({ by: 'testid', value: 'save' }, 'click');
      let resultText = '';
      const deadline = performance.now() + 2000;
      while (performance.now() < deadline) {
        resultText = await attached.read({ by: 'testid', value: 'result' }, 'text');
        if (resultText === '保存成功：CDP-Alpha') break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(resultText, '保存成功：CDP-Alpha');
    }, { agentMod: fakeAgent });

    assert.equal(site.hits.length, 1);
    assert.deepEqual(site.hits[0], { where: 'leaf', value: 'CDP-Alpha' });
  } finally {
    if (browser) await browser.close();
    await site.close();
  }
});

test('session.start allows planCase with saved auth.ui_case (managedLogin) while rejecting reuse or asLogin', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-plan-login-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  try {
    await paths.withWorkspace(root, async () => {
      await taskContext.withSession('plan-login-sess', async () => {
        projects.create('电商', 'http://127.0.0.1:8792', 'ui', 'shop-p');
        const loginCase = builder.ui_case('TC-UI-001', '登录', {
          start_url: '/',
          actions: [],
          assertions: [{ assertion: 'visible', locators: [{ by: 'css', value: 'body' }] }],
        }, { module: '登录', category: '登录' });
        projects.saveCases('shop-p', [loginCase]);
        projects.setAuth('shop-p', { ui_case: 'TC-UI-001' });

        const planFile = join(root, 'plan.json');
        writeFileSync(planFile, JSON.stringify([{
          id: 'TC-001',
          module: '购物车',
          title: '加购测试',
          preconditions: '已登录',
          steps: '加购',
          expected: '成功',
        }]), 'utf8');
        plan.write('shop-p', planFile, { delivery: false, root });

        await assert.rejects(
          () => session.start('shop-p', { planCase: 'TC-001', asLogin: true, planMod: plan }),
          /不能同时使用 --reuse 或 --as-login/,
        );
        await assert.rejects(
          () => session.start('shop-p', { planCase: 'TC-001', reuse: 'TC-UI-001', planMod: plan }),
          /不能同时使用 --reuse 或 --as-login/,
        );
        let enteredManagedLogin = false;
        await assert.rejects(
          () => session.start('shop-p', {
            planCase: 'TC-001',
            planMod: plan,
            runnerMod: {
              create: () => {
                enteredManagedLogin = true;
                throw new Error('REACHED_MANAGED_LOGIN');
              },
            },
          }),
          /REACHED_MANAGED_LOGIN/,
        );
        assert.equal(enteredManagedLogin, true);
      });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('session.launchBrowserArgs skips --allowed-domains when --state is supplied and capture spawns detached', () => {
  const withEntryOnly = session.launchBrowserArgs({ allowed_origins: [] }, null, 'http://127.0.0.1:8792/', null);
  assert.equal(withEntryOnly.launch.includes('--allowed-domains'), true);
  assert.equal(withEntryOnly.launch.includes('--state'), false);
  assert.deepEqual(withEntryOnly.initial, ['tab', 'list']);

  const withStateAndEntry = session.launchBrowserArgs({ allowed_origins: [] }, 'C:\\tmp\\state.json', 'http://127.0.0.1:8792/', null);
  assert.equal(withStateAndEntry.launch.includes('--allowed-domains'), false);
  assert.equal(withStateAndEntry.launch.includes('--state'), true);
  assert.deepEqual(withStateAndEntry.initial, ['tab', 'list']);

  const captureSrc = readFileSync('skills/autoskill/app/autoskill/recorder/capture.mjs', 'utf8');
  assert.match(captureSrc, /detached:\s*true/);
  assert.match(captureSrc, /child\.unref\(\)/);
});
test('session.checkPageScope distinguishes about:blank reset from off-origin and assertCheckAllowed guards batch checks', () => {
  const rec = {
    approved_entry: 'http://127.0.0.1:8792/',
    start_url: '/',
    visited_urls: ['http://127.0.0.1:8792'],
    last_probe: { url: 'http://127.0.0.1:8792/approx', matched: false, misses: ['目标短语'] },
  };
  assert.throws(
    () => session.checkPageScope(rec, 'about:blank'),
    (err) => err?.code === 'browser_session_lost' && err.message.includes('dashboard') && err.message.includes('browser batch'),
  );
  assert.throws(
    () => session.checkPageScope(rec, 'https://evil.example.test/'),
    (err) => err?.message.includes('当前页面已超出录制授权站点'),
  );
  assert.throws(
    () => session.assertCheckAllowed(rec, 'http://127.0.0.1:8792/approx'),
    (err) => err?.message.includes('未命中'),
  );
  session.assertCheckAllowed(rec, 'http://127.0.0.1:8792/other');
  const sessionSrc = readFileSync('skills/autoskill/app/autoskill/recorder/session.mjs', 'utf8');
  assert.equal(sessionSrc.includes('按授权入口录制时请逐条执行 browser 或 check'), false);
});

test('session.parseSnapshotArgs, qa batch CLI parsing, and commandInput.forBridge support compact/delta flags', () => {
  assert.deepEqual(session.parseSnapshotArgs().argv, ['snapshot', '-i']);
  assert.deepEqual(session.parseSnapshotArgs(false).argv, ['snapshot']);
  assert.deepEqual(session.parseSnapshotArgs(['--all']).argv, ['snapshot']);
  assert.deepEqual(session.parseSnapshotArgs(['-c']).argv, ['snapshot', '-c']);
  assert.deepEqual(
    session.parseSnapshotArgs(['-i', '-c', '-u', '-d', '3', '-s', '#main-content', '--delta']).argv,
    ['snapshot', '-i', '-c', '-u', '-d', '3', '-s', '#main-content', '--delta'],
  );
  assert.deepEqual(
    session.parseSnapshotArgs(['--depth=5', '--selector=.card', '--full']).argv,
    ['snapshot', '-i', '-d', '5', '-s', '.card', '--full'],
  );
  for (const bad of [['-d', '0'], ['-s', ''], ['--unknown-flag']]) {
    assert.throws(() => session.parseSnapshotArgs(bad), (err) => err instanceof session.RecordError);
  }

  assert.equal(typeof qaCli.batch, 'function');
  const parser = cli.parser();
  const qaParsed = parser.parseArgs(['qa', 'batch', '--file', '-', '--delta']);
  assert.equal(qaParsed.command, 'qa');
  assert.equal(qaParsed.action, 'batch');
  assert.equal(qaParsed.file, '-');
  assert.equal(qaParsed.delta, true);

  const [qaFwd, qaStdin] = commandInput.forBridge(
    { command: 'qa', action: 'batch', file: '-' },
    ['qa', 'batch', '--file', '-', '--delta'],
    () => '[{"action":"click","target":"@e1"}]',
  );
  assert.deepEqual(qaFwd, ['qa', 'batch', '--file', '-', '--delta']);
  assert.equal(qaStdin, '[{"action":"click","target":"@e1"}]');

  const [brFwd, brStdin] = commandInput.forBridge(
    { command: 'browser', args: ['batch', '--no-snapshot', '--file', '-'] },
    ['browser', 'batch', '--no-snapshot', '--file', '-'],
    () => '[{"action":"press","target":"Enter"}]',
  );
  assert.deepEqual(brFwd, ['browser', 'batch', '--no-snapshot', '--file', '-']);
  assert.equal(brStdin, '[{"action":"press","target":"Enter"}]');

  const domSrc = readFileSync('skills/autoskill/app/autoskill/replay/dom.js', 'utf8');
  assert.match(domSrc, /href:\s*el\.closest\('a\[href\]'\)\?\.href \|\| ''/);
  assert.match(domSrc, /if \(ref\.strictBox && !ref\.box\) return null;/);
});
