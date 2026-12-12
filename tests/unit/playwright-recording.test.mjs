import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const chrome = process.env.AUTOSKILL_CHROMIUM || '/usr/bin/chromium';
test('Playwright CLI rejects gateway errors, then records and cold-replays in the same session', {
  skip: !existsSync(chrome) && '需安装 Chromium', timeout: 90000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'as-pw-'));
  const received = Promise.withResolvers();
  const release = Promise.withResolvers();
  let available = false;
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    if (!available) {
      received.resolve();
      release.promise.then(() => { res.writeHead(503); res.end('Service unavailable'); });
      return;
    }
    if (_req.url === '/api/list') {
      res.setHeader('content-type', 'application/json');
      res.end('{"items":[1,2,3]}');
      return;
    }
    if (_req.url.startsWith("/home")) return res.end('<body><script>if(localStorage.signed) document.body.innerText=123</script>');
    res.end('<script>fetch("/api/list")</script><title>Demo</title><button onclick="localStorage.signed=1;location.href=&quot;/home?temporary=hidden&quot;">Start</button>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  const cli = async (...args) => {
    t.diagnostic(args.slice(0, 2).join(' '));
    const { stdout } = await promisify(execFile)(process.execPath,
      ['skills/autoskill/app/autoskill/main.mjs', '--session', 'demo', ...args],
      { timeout: 45000, env: { ...process.env, AUTOSKILL_CHROMIUM: chrome, AUTOSKILL_BROWSER: 'system', AUTOSKILL_HEADED: '0',
        AUTOSKILL_WORKSPACE: root, AUTOSKILL_DELIVERY_DIR: join(root, 'delivery'), AUTOSKILL_BRIDGE: 'off' } });
    return JSON.parse(stdout);
  };
  t.after(async () => {
    release.resolve();
    await cli('record', 'cancel').catch(() => null);
    server.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 6 });
  });
  await cli('project', 'create', '--name', 'offline', '--url', url + '/down');
  const blocked = assert.rejects(cli('record', 'start', 'offline'), e => /HTTP 503/.test(e.stdout + e.stderr));
  const watchdog = setTimeout(release.resolve, 15000);
  try {
    await Promise.race([received.promise, blocked]);
    assert.equal((await cli('record', 'status')).busy, true);
  } finally {
    clearTimeout(watchdog);
    release.resolve();
    await blocked;
  }
  available = true;
  const start = await cli("record", "start", "offline", "--as-login");
  assert.match((await cli('browser', 'snapshot', '--help')).help, /--all/);
  const ref = start.snapshot.match(/button "Start".*ref=(e\d+)/)[1];
  assert.equal((await cli('browser', 'click', '@' + ref)).recorded, 1);
  assert.equal((await cli('check', 'contains', 'body:has-text("123")', '123')).passed, true);
  await assert.rejects(cli('record', 'stop', '--title', 'start'), e => /--design/.test(e.stdout + e.stderr));
  const design = { module: '登录', preconditions: '访客未登录', steps: ['选择开始进入首页'], expected: '首页显示 123' };
  const result = await cli('record', 'stop', '--title', 'start', '--design', JSON.stringify(design), '--wait');
  assert.ok(result.api_compile_scope.generated_api_cases > 0);
  assert.equal(result.run_ids.length, 1);
  assert.match(JSON.stringify(result), /published_ids":\["[^"]+"/);
  const resumed = await cli("record", "start", "offline");
  assert.equal(resumed.url, url + "/home");
  const close = () => cli('record', 'stop', '--title', '查看首页', '--design', JSON.stringify(design));
  await cli('browser', 'reload');
  await assert.rejects(close(), e => /check/.test(e.stdout + e.stderr));
  await cli('record', 'cancel');
  const file = join(root, 'design.json');
  const title = '登录后首页显示用户编号';
  writeFileSync(file, JSON.stringify({
    features: [{ id: 'F1', name: '登录后首页编号', module: '首页', controls: ['Start'], kind: 'display',
      scenarios: [{ id: 'S1', type: '正常', name: '已登录用户可见自己的编号' }] }],
    cases: [{ id: 'TC-001', title, scenario: 'S1', module: '首页', preconditions: '演示用户已登录',
      steps: ['刷新首页'], expected: ['页面显示用户编号 123'] }], out_of_scope: [],
  }));
  await cli('plan', 'write', 'offline', '--file', file);
  await cli('record', 'start', 'offline');
  await cli('browser', 'reload');
  await cli('check', 'contains', 'body', '123');
  await cli('record', 'stop', '--title', title, '--plan', 'TC-001', '--wait');
  const report = await cli('report', 'offline', '--full');
  assert.equal(report.scope.complete, true);
  assert.deepEqual(report.scope.incomplete_ids, []);
  assert.equal(report.passed, 2);
  const objects = join(root, 'projects/offline/domain/objects');
  const frozen = join(root, '.local/execution-inputs/objects');
  const shared = readdirSync(objects).filter(name => existsSync(join(frozen, name)));
  assert.ok(shared.length);
  if (process.platform === 'linux') assert.ok(shared.every(name => statSync(join(objects, name)).ino === statSync(join(frozen, name)).ino));
});

test('HTTP/2 pseudo-headers stay in capture evidence but never enter API replay headers', async () => {
  const { Compiler } = await import('../../skills/autoskill/app/autoskill/recorder/compile.mjs');
  const { validateHeaderName } = await import('node:http');
  const headers = { ':authority': 'shop.test', ':path': '/admin', ':scheme': 'https', ':method': 'GET',
    'content-type': 'application/json', 'x-medusa-locale': 'en' };
  const replay = Compiler.prototype._businessHeaders.call({ scrub: value => value }, { headers }, new Set());
  for (const name of Object.keys(replay)) validateHeaderName(name);
  assert.deepEqual(replay, { 'Content-Type': 'application/json', 'X-Medusa-Locale': 'en' });
  assert.equal(headers[':path'], '/admin');
});
