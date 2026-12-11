// Regression tests for the blind-test replay/recorder fixes:
// 1) Overlay-blocked clicks must not falsely succeed via DOM el.click() fallback (while 0x0 checkboxes still work).
// 2) enterFrame must never fall back into an unrelated single iframe when @src/frame_url/@id/@name is specified.
// 3) dom.js xpathLocators strips icon-font glyphs (e.g. Layui close icon / PUA) from text predicates cleanly.
// 4) Cold-start runner reuses the live post-login page on matching start_url (avoiding modal re-popup) and dismisses
//    known post-login landing modals on subsequent batch cases without colliding with cases that click the modal directly.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as executionInputs from '../skills/autoskill/app/autoskill/execution-inputs.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import { DOM_JS } from '../skills/autoskill/app/autoskill/recorder/context.mjs';
import * as codegen from '../skills/autoskill/app/autoskill/replay/codegen.mjs';
import { PlaywrightDriver } from '../skills/autoskill/app/autoskill/replay/playwright-driver.mjs';
import * as runner from '../skills/autoskill/app/autoskill/runner.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import { withWorkspace } from '../skills/autoskill/app/autoskill/paths.mjs';

const execFileAsync = promisify(execFile);

function chromeSkip() {
  try {
    return browserConfig.chrome() ? false : '缺少 Chromium 浏览器';
  } catch (error) {
    return `缺少 Chromium 浏览器：${error.message}`;
  }
}

function makeSandbox(prefix) {
  const sandboxes = join(homedir(), '.cache', 'autoskill-test-sandboxes');
  mkdirSync(sandboxes, { recursive: true });
  return mkdtempSync(join(sandboxes, prefix));
}

async function startAdminPopupServer() {
  const loginHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Mock Admin Login</title></head>
<body>
  <input id="user" placeholder="请输入账号">
  <input id="pass" type="password" placeholder="请输入密码">
  <button id="login-btn" type="button">登录</button>
  <script>
    document.getElementById('login-btn').addEventListener('click', () => {
      document.cookie = 'mock_sid=mock-session-001; path=/';
      window.location.href = '/admin/';
    });
  </script>
</body></html>`;

  const adminHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Mock Admin</title>
<style>
  .layui-layer-shade { position: fixed; inset: 0; background: rgba(0,0,0,.3); z-index: 1000; }
  .layui-layer { position: fixed; left: 40%; top: 35%; z-index: 1001; background: #fff; padding: 16px; border: 1px solid #ccc; }
  .sr-check { position: absolute; width: 0; height: 0; opacity: 0; }
  .layui-icon { font-family: "layui-icon"; }
</style></head>
<body>
  <header><a href="#profile">账号1（系统管理员）</a></header>
  <nav>
    <ul id="side-menu">
      <li><a href="#goods"><i class="layui-icon">\uE61A</i><cite>商品</cite></a></li>
      <li><a href="#brands"><cite>品牌管理</cite></a></li>
    </ul>
  </nav>
  <ul class="layui-tab-title">
    <li class="layui-this">商品管理<i class="layui-icon layui-tab-close">\u1006</i></li>
    <li>商品分类<i class="layui-icon layui-tab-close">\u1006</i></li>
  </ul>
  <label class="el-checkbox"><input id="agree-box" class="sr-check" type="checkbox"><span>同意协议</span></label>
  <div id="frame-host">
    <iframe src="/admin/index/stat.html" width="400" height="200"></iframe>
  </div>
  <div id="modal-shade" class="layui-layer-shade"></div>
  <div id="modal-box" class="layui-layer">
    <div>演示提示</div>
    <a id="confirm-popup" href="javascript:void(0)">确定</a>
  </div>
  <script>
    const shade = document.getElementById('modal-shade');
    const box = document.getElementById('modal-box');
    document.getElementById('confirm-popup').addEventListener('click', () => {
      shade.remove();
      box.remove();
    });
    document.querySelector('#side-menu a[href="#goods"]').addEventListener('click', () => {
      if (document.getElementById('modal-shade')) return;
      const host = document.getElementById('frame-host');
      const f = document.createElement('iframe');
      f.src = '/admin/goods/lists.html';
      host.appendChild(f);
    });
  </script>
</body></html>`;

  const statHtml = `<!doctype html><html><body><h2>工作台统计</h2></body></html>`;
  const goodsHtml = `<!doctype html><html><body><button type="button">发布商品</button></body></html>`;

  const server = createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/admin/login.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(loginHtml);
      return;
    }
    if (pathname === '/admin/' || pathname === '/admin') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(adminHtml);
      return;
    }
    if (pathname === '/admin/index/stat.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(statHtml);
      return;
    }
    if (pathname === '/admin/goods/lists.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(goodsHtml);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const close = async () => {
    server.closeAllConnections?.();
    await new Promise((done) => server.close(done));
  };
  return { server, baseUrl, close };
}

test('act blocks overlay-intercepted non-toggle click, enterFrame rejects wrong single iframe, and dom cleans icon text', { skip: chromeSkip(), timeout: 60000 }, async (t) => {
  const site = await startAdminPopupServer();
  const sandbox = makeSandbox('blind-fixes-driver-');
  let driver = null;
  t.after(async () => {
    if (driver) await driver.close().catch(() => {});
    await site.close();
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const config = { base_url: site.baseUrl, allowed_origins: [site.baseUrl], timeout_seconds: 2, browser_headless: true };
  driver = await PlaywrightDriver.create(config, true);
  await driver.reset(null, { targetUrl: `${site.baseUrl}/admin/` });
  await driver.goto(`${site.baseUrl}/admin/`);

  // 1) Overlay blocks click on <cite>商品</cite>; must throw instead of silently succeeding via el.click().
  await assert.rejects(
    () => driver.act({ by: 'xpath', value: "//cite[normalize-space(.)='商品']" }, 'click', null, performance.now() + 1200),
    /Timeout|intercepts pointer events/i,
    'overlay-blocked click must fail rather than falling back to el.click()',
  );

  // 2) enterFrame with @src=/admin/goods/lists.html must NOT fall back into unrelated single /admin/index/stat.html iframe.
  await assert.rejects(
    () => driver.enterFrame({ by: 'xpath', value: "//iframe[contains(@src,'/admin/goods/lists.html')]" }, 800),
    /找不到目标 iframe/,
    'enterFrame must not jump into unrelated single iframe when @src path does not match',
  );

  // 3) dom.js xpathLocators strips Layui icon-font glyph (\u1006) and PUA icon (\uE61A) cleanly.
  const domResults = await driver.page.evaluate((domSource) => {
    const dom = new Function('root', `return (${domSource})(root);`)(document);
    const tab = document.querySelector('ul.layui-tab-title li.layui-this');
    const menuLink = document.querySelector('#side-menu a[href="#goods"]');
    return {
      tabLocs: dom.xpathLocators(tab),
      linkLocs: dom.xpathLocators(menuLink),
    };
  }, DOM_JS);

  assert.ok(
    domResults.tabLocs.some((loc) => loc.value === "//li[contains(normalize-space(.), '商品管理')]"),
    `expected clean contains(normalize-space(.), '商品管理') without \\u1006, got: ${JSON.stringify(domResults.tabLocs)}`,
  );
  assert.ok(
    domResults.tabLocs.every((loc) => !loc.value.includes('\u1006')),
    `icon glyph \\u1006 leaked into XPath locators: ${JSON.stringify(domResults.tabLocs)}`,
  );
  assert.ok(
    domResults.linkLocs.some((loc) => loc.value.includes("contains(normalize-space(.), '商品')")),
    `expected clean contains(normalize-space(.), '商品') without PUA char, got: ${JSON.stringify(domResults.linkLocs)}`,
  );

  // 4) After dismissing the overlay, 0x0 hidden checkbox inside <label> still recovers via labelEl.click(),
  //    and codegen script exports extractFrameIdentity cleanly.
  await driver.act({ by: 'xpath', value: "//a[@id='confirm-popup']" }, 'click', null);
  await driver.act({ by: 'css', value: '#agree-box' }, 'click', null, performance.now() + 2000);
  assert.equal(await driver.read({ by: 'css', value: '#agree-box' }, 'checked'), true);

  const exported = codegen.script(
    [{
      id: 'TC-CODEGEN-001',
      title: 'iframe 身份校验导出',
      extensions: {
        automation: {
          start_url: `${site.baseUrl}/admin/`,
          actions: [
            { action: 'click', locators: [{ by: 'xpath', value: "//cite[normalize-space(.)='商品']" }] },
            { action: 'frame_enter', locators: [{ by: 'xpath', value: "//iframe[contains(@src,'/admin/goods/lists.html')]" }] },
          ],
          assertions: [{ assertion: 'contains', locators: [{ by: 'xpath', value: "//button[normalize-space(.)='发布商品']" }], expected: '发布商品' }],
        },
      },
    }],
    site.baseUrl,
    'playwright',
  );
  assert.ok(exported.includes('extractFrameIdentity('));
  const outFile = join(sandbox, 'exported-frame-guard.mjs');
  writeFileSync(outFile, exported, 'utf8');
  await execFileAsync(process.execPath, ['--check', outFile]);
});

test('cold-start runner reuses post-login page state and dismisses known modal tail cleanly', { skip: chromeSkip(), timeout: 60000 }, async (t) => {
  const site = await startAdminPopupServer();
  const sandbox = makeSandbox('blind-fixes-runner-');
  t.after(async () => {
    await site.close();
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  await withWorkspace(sandbox, async () => {
    const proj = projects.createProject('Mock Admin Demo', site.baseUrl, '', null, sandbox);
    const loginCase = builder.ui_case(
      'TC-UI-001',
      '账号登录',
      {
        start_url: `${site.baseUrl}/admin/login.html`,
        actions: [
          { action: 'fill', locators: [{ by: 'css', value: '#user' }], value: 'mock_user' },
          { action: 'fill', locators: [{ by: 'css', value: '#pass' }], value: 'MockPass!001' },
          { action: 'click', locators: [{ by: 'css', value: '#login-btn' }] },
          { action: 'click', locators: [{ by: 'xpath', value: "//a[normalize-space(.)='确定']" }] },
        ],
        assertions: [
          { assertion: 'contains', locators: [{ by: 'xpath', value: "//a[normalize-space(.)='账号1（系统管理员）']" }], expected: '系统管理员' },
        ],
      },
      { module: '登录' },
    );

    // Case A: recorded directly on /admin/ after TC-UI-001 closed the popup (does NOT click 确定).
    const goodsNavCase = builder.ui_case(
      'TC-UI-002',
      '进入商品管理页',
      {
        start_url: `${site.baseUrl}/admin/`,
        actions: [
          { action: 'click', locators: [{ by: 'xpath', value: "//cite[normalize-space(.)='商品']" }] },
          { action: 'frame_enter', locators: [{ by: 'xpath', value: "//iframe[contains(@src,'/admin/goods/lists.html')]" }] },
        ],
        assertions: [
          { assertion: 'contains', locators: [{ by: 'xpath', value: "//button[normalize-space(.)='发布商品']" }], expected: '发布商品' },
        ],
      },
      { module: '商品管理', depends_on: ['TC-UI-001'] },
    );

    // Case B: recorded after `restart` (starts by clicking 确定 itself).
    const restartModalCase = builder.ui_case(
      'TC-UI-003',
      '弹窗确认后进入商品管理页',
      {
        start_url: `${site.baseUrl}/admin/`,
        actions: [
          { action: 'click', locators: [{ by: 'xpath', value: "//a[normalize-space(.)='确定']" }] },
          { action: 'click', locators: [{ by: 'xpath', value: "//cite[normalize-space(.)='商品']" }] },
          { action: 'frame_enter', locators: [{ by: 'xpath', value: "//iframe[contains(@src,'/admin/goods/lists.html')]" }] },
        ],
        assertions: [
          { assertion: 'contains', locators: [{ by: 'xpath', value: "//button[normalize-space(.)='发布商品']" }], expected: '发布商品' },
        ],
      },
      { module: '商品管理', depends_on: ['TC-UI-001'] },
    );

    // Case C: subsequent batch case reusing TC-UI-002 as setup_cases (runs after TC-UI-002 in same batch).
    const goodsCheckCase = builder.ui_case(
      'TC-UI-004',
      '验证商品页发布按钮可见',
      {
        start_url: `${site.baseUrl}/admin/`,
        setup_cases: [{
          case_id: goodsNavCase.id,
          revision: goodsNavCase.revision,
          content_hash: executionInputs.contentHash(goodsNavCase),
          automation: structuredClone(goodsNavCase.extensions.automation),
        }],
        actions: [
          { action: 'frame_enter', locators: [{ by: 'xpath', value: "//iframe[contains(@src,'/admin/goods/lists.html')]" }] },
        ],
        assertions: [
          { assertion: 'contains', locators: [{ by: 'xpath', value: "//button[normalize-space(.)='发布商品']" }], expected: '发布商品' },
        ],
      },
      { module: '商品管理', depends_on: ['TC-UI-001', 'TC-UI-002'] },
    );

    projects.saveCases(proj.id, [loginCase, goodsNavCase, restartModalCase, goodsCheckCase], { root: sandbox });
    projects.setAuth(proj.id, { ui_case: 'TC-UI-001' }, sandbox);

    // 1) Batch 1: run TC-UI-002, TC-UI-003, TC-UI-004 together (cold start, forceLogin=true).
    const run1 = await runner.create(
      proj.id,
      ['TC-UI-002', 'TC-UI-003', 'TC-UI-004'],
      'playwright',
      { trigger: 'manual', headed: false, forceLogin: true },
    );
    await runner.execute(run1.id, true);
    const run1After = database.one('SELECT status, reason FROM runs WHERE id = ?', [run1.id], sandbox);
    const rows1 = database.rows('SELECT case_id, status, reason, detail FROM results WHERE run_id = ? ORDER BY id', [run1.id], sandbox);
    assert.ok(rows1.length >= 3, `expected >=3 results for run1 (${JSON.stringify(run1After)}), got ${rows1.length}: ${JSON.stringify(rows1.map((r) => r.case_id))}`);
    for (const row of rows1) {
      assert.equal(row.status, 'Pass', `batch1 ${row.case_id} failed: ${row.reason}`);
    }
    const ui2Detail = JSON.parse(rows1.find((r) => r.case_id === 'TC-UI-002').detail);
    assert.match(ui2Detail.steps?.[0]?.text || '', /^接续 /, 'first post-login business case should reuse live login page without reload');

    // 2) Single run directly on TC-UI-003 (forceLogin=true): must NOT skip reload since TC-UI-003 starts by clicking 确定.
    const run2 = await runner.create(
      proj.id,
      ['TC-UI-003'],
      'playwright',
      { trigger: 'candidate', headed: false, forceLogin: true },
    );
    await runner.execute(run2.id, true);
    const rows2 = database.rows('SELECT case_id, status, reason FROM results WHERE run_id = ? ORDER BY id', [run2.id], sandbox);
    for (const row of rows2) {
      assert.equal(row.status, 'Pass', `single TC-UI-003 run failed on ${row.case_id}: ${row.reason}`);
    }
  });
});
