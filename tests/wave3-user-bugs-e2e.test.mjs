import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as replayApi from '../skills/autoskill/app/autoskill/replay/api.mjs';
import { PlaywrightDriver } from '../skills/autoskill/app/autoskill/replay/playwright-driver.mjs';
import { Tabs } from '../skills/autoskill/app/autoskill/replay/tabs.mjs';
import * as replayUi from '../skills/autoskill/app/autoskill/replay/ui.mjs';

const REPO_ROOT = resolve('.');
const MAIN_MJS = join(REPO_ROOT, 'skills/autoskill/app/autoskill/main.mjs');
const CHROMIUM_BIN = process.env.AUTOSKILL_CHROMIUM || '';

async function startHttpServer(handler) {
  const server = http.createServer(handler);
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const { port } = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((res) => server.close(res)),
  };
}

async function getFreePort() {
  const srv = http.createServer();
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const { port } = srv.address();
  await new Promise((res) => srv.close(res));
  return port;
}

async function startDashboard(workspaceDir) {
  const port = await getFreePort();
  const child = spawn(process.execPath, [MAIN_MJS, 'dashboard', '--port', String(port)], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      AUTOSKILL_WORKSPACE: workspaceDir,
      AUTOSKILL_NO_OPEN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/status`);
      if (res.ok) return { child, baseUrl, stop: () => { try { child.kill('SIGTERM'); } catch { /* ignore */ } } };
    } catch {
      // Wait until server is ready.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  child.kill('SIGKILL');
  throw new Error(`Dashboard failed to start on ${baseUrl}: ${stderr}`);
}

test('BUG-26: replay/api merge_cookies preserves fresh login session cookie over stale recorded Cookie header', async (t) => {
  const seenCookies = [];
  const srv = await startHttpServer((req, res) => {
    if (req.url === '/login') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'sid=fresh-live-session; Path=/',
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/profile') {
      const cookie = String(req.headers.cookie || '');
      seenCookies.push(cookie);
      const hasFresh = cookie.includes('sid=fresh-live-session');
      const hasTheme = cookie.includes('theme=dark');
      res.writeHead(hasFresh && hasTheme ? 200 : 401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: hasFresh && hasTheme, cookie }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  t.after(() => srv.close());

  const config = { base_url: srv.baseUrl, allowed_origins: [srv.baseUrl], timeout_seconds: 10 };
  const client = replayApi.newClient(config);
  t.after(() => client.close());

  const loginRes = await client.request('POST', `${srv.baseUrl}/login`, { json: {} });
  assert.equal(loginRes.statusCode, 200);

  const profileCase = builder.api_case('API-MERGE-001', '获取个人资料', 'GET', '/profile', { status: 200, json_equals: { '/ok': true } }, {
    headers: { Cookie: 'sid=expired-recorded-session; theme=dark' },
  });
  profileCase.extensions.execution = { merge_cookies: true };
  const outcome = await replayApi.runCase(client, profileCase, config, {});
  assert.equal(outcome.status, 'Pass', `expected Pass with fresh session cookie, got ${outcome.status}: ${outcome.reason} (sent: ${seenCookies.join(' | ')})`);
});

test('Wave-3 Chromium UI replay suite (BUG-27, BUG-28, BUG-29, BUG-30, BUG-33)', async (t) => {
  const html = `<!doctype html>
  <html lang="zh-CN"><head><meta charset="utf-8"><title>订单核算</title></head><body>
    <h1>订单核算表</h1>
    <table id="orders">
      <tbody>
        <tr><td class="amt">128.50元</td><td class="qty">2件</td></tr>
        <tr><td class="amt">71.50元</td><td class="qty">3件</td></tr>
      </tbody>
    </table>
    <div id="sum-amt">200.00元</div>
    <div id="sum-qty">5件</div>

    <form id="invoice">
      <input id="unit-price" type="text" value="25.50" />
      <input id="item-count" type="number" value="4" />
      <input id="invoice-total" type="text" value="102.00" readonly />
    </form>

    <input id="search-box" type="text" />
    <div id="enter-status">idle</div>
    <input id="file-input" type="file" />
    <div id="spinner">加载中...</div>

    <script>
      document.getElementById('search-box').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') document.getElementById('enter-status').textContent = 'submitted';
      });
    </script>
  </body></html>`;

  const srv = await startHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  t.after(() => srv.close());

  const config = { base_url: srv.baseUrl, allowed_origins: [srv.baseUrl], timeout_seconds: 5, page_load_seconds: 20 };
  const driver = await PlaywrightDriver.create(config, true);
  t.after(() => driver.close());
  await driver.reset(null, { targetUrl: srv.baseUrl });
  await driver.goto(srv.baseUrl);

  await t.test('BUG-27: table_sum_equals parses Chinese currency and count unit suffixes', async () => {
    const sumAmt = await replayUi.check(driver, {
      assertion: 'table_sum_equals',
      locators: [{ by: 'css', value: '#orders td.amt' }],
      summary_target: '#sum-amt',
      value_kind: 'currency',
      timeout_seconds: 1,
    }, 1);
    assert.equal(sumAmt.passed, true, `BUG-27 currency unit failed: ${JSON.stringify(sumAmt)}`);

    const sumQty = await replayUi.check(driver, {
      assertion: 'table_sum_equals',
      locators: [{ by: 'css', value: '#orders td.qty' }],
      summary_target: '#sum-qty',
      value_kind: 'integer',
      timeout_seconds: 1,
    }, 1);
    assert.equal(sumQty.passed, true, `BUG-27 count unit failed: ${JSON.stringify(sumQty)}`);
  });

  await t.test('BUG-28: formula_equals reads <input> values on order/invoice forms', async () => {
    const formulaRes = await replayUi.check(driver, {
      assertion: 'formula_equals',
      locators: [{ by: 'css', value: '#invoice-total' }],
      expression: 'price * count',
      variables_targets: { price: '#unit-price', count: '#item-count' },
      value_kind: 'currency',
      timeout_seconds: 1,
    }, 1);
    assert.equal(formulaRes.passed, true, `BUG-28 input formula_equals failed: ${JSON.stringify(formulaRes)}`);
  });

  await t.test('BUG-29: settleFocus matches focusHint() array immediately without 1.5s stall', async () => {
    await driver.page.focus('#search-box');
    const t0 = performance.now();
    await replayUi.perform(driver, {
      action: 'press',
      key: 'Enter',
      key_target: 'active',
      focus_hint: ['id', 'search-box'],
      timeout_seconds: 3,
    }, srv.baseUrl, [srv.baseUrl], 3);
    const pressElapsed = performance.now() - t0;
    assert.equal(await driver.page.textContent('#enter-status'), 'submitted');
    assert.ok(pressElapsed < 800, `BUG-29 settleFocus stalled for ${Math.round(pressElapsed)}ms`);
  });

  await t.test('BUG-30: wait_hidden treats element detaching between count() and read(visible) as hidden', async () => {
    let spinnerCounts = 0;
    const origCount = driver.count.bind(driver);
    driver.count = async (loc) => {
      const n = await origCount(loc);
      if (loc?.value === '#spinner' && n > 0) {
        spinnerCounts += 1;
        if (spinnerCounts === 3) {
          await driver.page.evaluate(() => document.getElementById('spinner')?.remove());
        }
      }
      return n;
    };
    try {
      await replayUi.perform(driver, {
        action: 'wait_hidden',
        locators: [{ by: 'css', value: '#spinner' }],
        timeout_seconds: 2,
      }, srv.baseUrl, [srv.baseUrl], 2);
    } finally {
      driver.count = origCount;
    }
  });

  await t.test('BUG-33: upload step reports missing_variable for unresolved {{var}} paths', async () => {
    await assert.rejects(
      () => replayUi.perform(driver, {
        action: 'upload',
        locators: [{ by: 'css', value: '#file-input' }],
        files: ['{{doc_path}}'],
        timeout_seconds: 2,
      }, srv.baseUrl, [srv.baseUrl], 2),
      (err) => err instanceof replayUi.StepError && err.category === replayUi.MISSING_VARIABLE,
      'BUG-33 upload should throw StepError(missing_variable)',
    );
  });
});

test('BUG-34: Tabs.sync tolerates transient empty URL on newly opened tab and keeps polling', async () => {
  const tab1 = { id: 'p1', url: 'http://127.0.0.1:8080/home' };
  const tab2 = { id: 'p2', polls: 0 };
  const tabs = new Tabs(
    async () => [tab1, tab2],
    async () => {},
    async () => tab2,
    async () => {},
    async (h) => {
      if (h === tab1) return h.url;
      h.polls += 1;
      return h.polls === 1 ? '' : 'http://127.0.0.1:8080/report?id=1';
    },
    async () => {},
    tab1,
  );
  const active = await tabs.sync({
    opened: [{ id: 't2', url: 'http://127.0.0.1:8080/report?id=1' }],
    closed: [],
    active: 't2',
  }, 2);
  assert.equal(active, tab2);
});

test('Wave-3 Dashboard E2E suite (BUG-31 & BUG-32)', async (t) => {
  const ws = mkdtempSync(join(tmpdir(), 'autoskill-wave3-e2e-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const targetSrv = await startHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  t.after(() => targetSrv.close());

  await paths.withWorkspace(ws, async () => {
    projects.create('Wave3项目', targetSrv.baseUrl, '', 'wave3');
    const uiCase = builder.ui_case('TC-W3-UI-001', '上传与弹窗校验', {
      start_url: targetSrv.baseUrl,
      actions: [
        { action: 'dialog', response: 'accept', prompt_text: 'ok' },
        { action: 'upload', locators: [{ by: 'css', value: '#file-input' }], files: ['sample.txt'] },
      ],
      assertions: [
        { assertion: 'not_contains', locators: [{ by: 'css', value: 'body' }], expected: '错误' },
        { assertion: 'enabled', locators: [{ by: 'css', value: '#submit' }] },
        { assertion: 'disabled', locators: [{ by: 'css', value: '#locked' }] },
      ],
    });
    const apiCase = builder.api_case('TC-W3-API-001', '健康检查', 'GET', '/health', { status: 200, json_equals: { '/ok': true } });
    projects.saveCases('wave3', [uiCase, apiCase]);
  });

  const dash = await startDashboard(ws);
  t.after(() => dash.stop());

  await t.test('BUG-32: POST /api/load-tests accepts mode=performance with iterations', async () => {
    const loadRes = await fetch(`${dash.baseUrl}/api/load-tests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ project_id: 'wave3', case_ids: ['TC-W3-API-001'] }],
        mode: 'performance',
        concurrency: 1,
        iterations: 2,
      }),
    });
    const loadJson = await loadRes.json();
    assert.equal(loadRes.status, 200, `BUG-32 expected 200 for mode=performance+iterations, got ${loadRes.status}: ${JSON.stringify(loadJson)}`);
    assert.equal(loadJson.runs?.length, 1);
  });

  await t.test('BUG-31: Dashboard UI Case Editor preserves upload/dialog/not_contains/enabled/disabled', async () => {
    const browser = await chromium.launch({ headless: true, ...(CHROMIUM_BIN ? { executablePath: CHROMIUM_BIN } : {}) });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`${dash.baseUrl}/#/cases`, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=上传与弹窗校验');

    await page.locator('button[aria-label="更多操作 TC-W3-UI-001"]').click();
    await page.locator('[role="menuitem"]', { hasText: '编辑' }).click();
    await page.waitForSelector('.case-editor');

    const step1Kind = await page.locator('select[aria-label="步骤 1 操作类型"]').inputValue();
    const step2Kind = await page.locator('select[aria-label="步骤 2 操作类型"]').inputValue();
    const a1Kind = await page.locator('select[aria-label="结束断言 1 断言类型"]').inputValue();
    const a2Kind = await page.locator('select[aria-label="结束断言 2 断言类型"]').inputValue();
    const a3Kind = await page.locator('select[aria-label="结束断言 3 断言类型"]').inputValue();

    assert.equal(step1Kind, 'dialog', `BUG-31 step 1 should be dialog, got ${step1Kind}`);
    assert.equal(step2Kind, 'upload', `BUG-31 step 2 should be upload, got ${step2Kind}`);
    assert.equal(a1Kind, 'not_contains', `BUG-31 assertion 1 should be not_contains, got ${a1Kind}`);
    assert.equal(a2Kind, 'enabled', `BUG-31 assertion 2 should be enabled, got ${a2Kind}`);
    assert.equal(a3Kind, 'disabled', `BUG-31 assertion 3 should be disabled, got ${a3Kind}`);
  });
});
