import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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
    res.end('<title>Demo</title><button onclick="this.innerText=123">Start</button>');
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
  const start = await cli('record', 'start', 'offline');
  const ref = start.snapshot.match(/button "Start".*ref=(e\d+)/)[1];
  assert.equal((await cli('browser', 'click', '@' + ref)).recorded, 1);
  assert.equal((await cli('check', 'contains', 'body', '123')).passed, true);
  const result = await cli('record', 'stop', '--title', 'start', '--wait');
  assert.match(JSON.stringify(result), /published_ids":\["[^"]+"/);
});
