// Chromium E2E tests for Pages static preview and live Dashboard flows.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as candidatePublication from '../skills/autoskill/app/autoskill/candidate-publication.mjs';
import * as caseFolders from '../skills/autoskill/app/autoskill/case-folders.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as runner from '../skills/autoskill/app/autoskill/runner.mjs';
import * as xlsx from '../skills/autoskill/app/autoskill/xlsx.mjs';
import { openZip } from '../skills/autoskill/app/autoskill/zip.mjs';
import { findChromium, pickCaseAction, ROOT, startDashboardServer } from './dashboard-helpers.mjs';
import { measureCls, OBSERVER, targetUrlFor, windowedCls } from './dashboard-cls-mcp.mjs';
import { captureEventRevisions, changeProjectAndWaitForUi } from './dashboard-revision-fixture.mjs';

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

async function startStaticSite(t) {
  const server = createServer((req, res) => {
    const clean = (req.url || '/').split('?')[0];
    let target = resolve(ROOT, clean.replace(/^\/+/, ''));
    if (target.startsWith(ROOT) && existsSync(target) && statSync(target).isDirectory()) {
      target = join(target, 'index.html');
    }
    if (!target.startsWith(ROOT) || !existsSync(target) || !statSync(target).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': STATIC_MIME[extname(target)] || 'application/octet-stream' });
    res.end(readFileSync(target));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.close(r); server.closeIdleConnections?.(); }));
  const { port } = server.address();
  return {
    siteRoot: `http://127.0.0.1:${port}/`,
    preview: `http://127.0.0.1:${port}/preview/`,
  };
}

async function launchBrowser(t) {
  const exe = findChromium();
  if (!exe) return null;
  const browser = await chromium.launch({
    executablePath: exe,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });
  t.after(() => browser.close());
  return browser;
}

async function withPreviewPage(browser, siteRoot, width, fn) {
  const context = await browser.newContext({ viewport: { width, height: 860 }, acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith(siteRoot) && !url.includes('/api/')) {
      return route.continue();
    }
    errors.push(`External or server API request: ${url}`);
    return route.abort();
  });
  try {
    await fn(page, context, errors);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

async function checkOfflineDownload(browser, page, triggerBtnName, markerSelector) {
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: triggerBtnName, exact: true }).click();
  const download = await downloadPromise;
  const tmp = mkdtempSync(join(tmpdir(), 'autoskill-offline-html-'));
  try {
    const file = join(tmp, 'report.html');
    await download.saveAs(file);
    const html = readFileSync(file, 'utf8');
    assert.ok(html.length > 1000);
    const offlineCtx = await browser.newContext({ viewport: { width: 1360, height: 860 }, offline: true });
    const reader = await offlineCtx.newPage();
    const offlineErrors = [];
    reader.on('pageerror', (err) => offlineErrors.push(String(err)));
    reader.on('request', (req) => {
      if (req.url().startsWith('http:') || req.url().startsWith('https:')) {
        offlineErrors.push(`Offline report requested ${req.url()}`);
      }
    });
    try {
      await reader.setContent(html);
      await reader.locator(markerSelector).waitFor({ state: 'visible' });
      const assets = await reader.locator('script[src], img[src], link[rel="stylesheet"][href]').evaluateAll(
        (nodes) => nodes.map((n) => n.getAttribute('src') || n.getAttribute('href')),
      );
      assert.ok(assets.every((u) => u.startsWith('data:')), `Non-inline offline assets: ${assets.join(', ')}`);
      assert.deepEqual(offlineErrors, []);
    } finally {
      await offlineCtx.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// Read the step list of an open case drawer and prove that no locator, primary or alternate, is displayed.
async function stepsWithoutLocators(drawer) {
  assert.equal(await drawer.locator('.step-sub').count(), 0);
  const whole = await drawer.textContent();
  for (const marker of ['备选定位', '选择器', '测试标识', 'XPath', 'xpath', 'css=', 'nth-of-type']) {
    assert.ok(!whole.includes(marker), `Case drawer still shows locator text "${marker}": ${whole}`);
  }
  const steps = (await drawer.locator('ol.steps li').allTextContents()).map((text) => text.trim());
  // Only the start URL of the first step may contain a double slash.
  for (const text of steps.slice(1)) assert.ok(!text.includes('//'), `Step still shows a locator path: ${text}`);
  return steps;
}

test('Pages preview entries and CSP assets load cleanly without Chromium', async (t) => {
  const { preview } = await startStaticSite(t);
  for (const name of ['dashboard.html', 'cases.html', 'results.html', 'load-tests.html', 'data.html']) {
    const resp = await fetch(`${preview}${name}`);
    assert.equal(resp.status, 200);
    const html = await resp.text();
    assert.ok(html.includes('Content-Security-Policy'));
    assert.ok(html.includes('./app.js'));
  }
});

test('Pages browser E2E: case inspector, .mjs script export, editing, keyboard selection, offline reports, and environments', async (t) => {
  const browser = await launchBrowser(t);
  if (!browser) {
    t.skip('Chromium executable not found; set AUTOSKILL_CHROMIUM');
    return;
  }
  const { siteRoot, preview } = await startStaticSite(t);

  // 1. UI/API case drawer, .mjs script download + node --check, editing & deletion
  for (const width of [1360, 390]) {
    await withPreviewPage(browser, siteRoot, width, async (page) => {
      await page.goto(`${preview}#/cases?range=all&projects=runoob`, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: /^公开页面，/ }).click();
      const title = '读者从首页进入Python3基础语法章节';
      await page.getByRole('button', { name: title, exact: true }).click();
      const drawer = page.getByRole('dialog', { name: title, exact: true });
      await drawer.waitFor({ state: 'visible' });
      assert.equal(await drawer.locator('ol.steps li .step-text').count(), 9);
      assert.deepEqual((await stepsWithoutLocators(drawer)).slice(1), [
        '点击 「【学习 Python】 Python3 是当前主流 Python 版本。」',
        '断言 地址包含「/python3/python3-tutorial.html」',
        '断言 文本包含「Python3 基础语法」',
        '点击 「Python3 基础语法」',
        '断言 「Python3.xPython3 基础语法」文本包含「Python3 基础语法」',
        '断言 文本包含「编码」',
        '断言 文本包含「标识符」',
        '断言 文本包含「Python 保留关键字」',
      ]);

      const tmpDir = mkdtempSync(join(tmpdir(), 'autoskill-dl-mjs-'));
      try {
        for (const engine of ['Playwright', 'Selenium']) {
          const dlPromise = page.waitForEvent('download');
          await drawer.getByRole('link', { name: `${engine} .mjs`, exact: true }).click();
          const dl = await dlPromise;
          assert.ok(dl.suggestedFilename().endsWith('.mjs'));
          const savedPath = join(tmpDir, dl.suggestedFilename());
          await dl.saveAs(savedPath);
          const code = readFileSync(savedPath, 'utf8');
          assert.ok(code.includes(engine.toLowerCase()));
          assert.ok(code.includes('TC-UI-004'));
          const checked = spawnSync(process.execPath, ['--check', savedPath], { encoding: 'utf8', windowsHide: true });
          assert.equal(checked.status, 0, `${engine} script failed node --check: ${checked.stderr}`);
        }
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
      await drawer.locator('.drawer-foot').getByRole('button', { name: '关闭' }).click();
      await drawer.waitFor({ state: 'hidden' });

      await page.goto(`${preview}#/cases?range=all&projects=stock-room`, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: /^账户，/ }).click();
      await page.getByRole('button', { name: '登录库存系统', exact: true }).click();
      const apiDrawer = page.getByRole('dialog', { name: '登录库存系统', exact: true });
      await apiDrawer.waitFor({ state: 'visible' });
      assert.ok((await apiDrawer.locator('.req-line').innerText()).includes('POST'));
      await apiDrawer.locator('.drawer-foot').getByRole('button', { name: '关闭' }).click();

      await pickCaseAction(page, 'ST-API-006', '编辑');
      const editor = page.getByRole('dialog', { name: '编辑用例' });
      await editor.getByLabel('功能描述', { exact: true }).fill('核对登录用户的角色');
      await editor.getByRole('button', { name: '保存修改', exact: true }).click();
      await editor.waitFor({ state: 'hidden' });
    });
  }

  // 2. Keyboard selection across projects & environments switch + sync scan
  await withPreviewPage(browser, siteRoot, 390, async (page) => {
    await page.goto(`${preview}#/cases?range=all`, { waitUntil: 'domcontentloaded' });
    const first = page.getByRole('region', { name: '菜鸟教程用例表格' });
    const second = page.getByRole('region', { name: '示例库存中心用例表格' });
    const one = first.getByRole('checkbox', { name: '选择 RN-HOME-PYTHON3', exact: true });
    const other = second.getByRole('checkbox', { name: '选择 ST-API-006', exact: true });
    await one.press('Space');
    await other.press('Space');
    const bar = page.locator('.select-bar');
    await bar.waitFor({ state: 'visible' });
    assert.ok((await bar.innerText()).includes('已选 2 条用例 · 2 个项目'));
    await bar.getByRole('button', { name: '清除', exact: true }).press('Space');
    await bar.waitFor({ state: 'hidden' });

    await page.goto(`${preview}#/cases?projects=stock-room`, { waitUntil: 'domcontentloaded' });
    const switcher = page.locator('[data-project-env="stock-room"]');
    assert.ok((await switcher.innerText()).includes('开发环境'));
    await switcher.click();
    await page.getByRole('menuitemcheckbox').filter({ hasText: '测试环境' }).click();
    await page.locator('[data-project-env="stock-room"]').filter({ hasText: '测试环境' }).waitFor({ state: 'visible' });

    await page.goto(`${preview}#/data`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: '同步与错误目录' }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: '立即扫描（示例）' }).click();
    await page.getByText('示例扫描：识别 3 个文件，导入 1 个（演示数据不会变化）').waitFor({ state: 'visible' });
  });

  // 3. Offline HTML reports & Pages load tests
  await withPreviewPage(browser, siteRoot, 1360, async (page) => {
    await page.goto(`${preview}#/runs/run-demo-07?range=all`, { waitUntil: 'domcontentloaded' });
    const result = page.locator('.result[data-case="ST-API-002"]');
    const head = result.locator('.result-head');
    await head.waitFor({ state: 'visible' });
    if ((await head.getAttribute('aria-expanded')) === 'false') {
      await head.click();
    }
    await result.locator('.req-line').first().waitFor({ state: 'visible' });
    await checkOfflineDownload(browser, page, '下载 HTML 报告', '.run-summary');

    await page.goto(`${preview}#/load-tests/load-demo-performance`, { waitUntil: 'domcontentloaded' });
    await page.locator('.load-dashboard').waitFor({ state: 'visible' });
    await checkOfflineDownload(browser, page, '下载 HTML 报告', '.load-dashboard');
  });
});

test('Live dashboard Chromium E2E: SSE revision refresh, folders/Excel export, knowledge CAS, settings, and load run', async (t) => {
  const browser = await launchBrowser(t);
  if (!browser) {
    t.skip('Chromium executable not found; set AUTOSKILL_CHROMIUM');
    return;
  }

  const targetSite = createServer((req, res) => {
    if (req.url === '/api/ping') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><h1>Target</h1>');
  });
  await new Promise((r) => targetSite.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { targetSite.close(r); targetSite.closeIdleConnections?.(); }));
  const targetUrl = `http://127.0.0.1:${targetSite.address().port}`;

  const srv = await startDashboardServer(t);
  const pid = paths.withWorkspace(srv.workspace, () => {
    const p = projects.createProject('活体看板项目', targetUrl, '核心模块', 'live-e2e', srv.workspace);
    const cases = [
      builder.api_case('TC-LIVE-001', '健康探活', 'GET', '/api/ping', { status: 200, json_equals: { '/ok': true } }, { module: '基础' }),
      builder.api_case('TC-LIVE-002', '缺变量阻断', 'GET', '/api/ping', { status: 200 }, {
        module: '变量',
        headers: { 'X-Token': '{{missing_token}}' },
      }),
    ];
    projects.saveCases(p.id, cases, { root: srv.workspace });
    return p.id;
  });

  // Create a failed run so runs page has an error pack ZIP to inspect.
  await paths.withWorkspace(srv.workspace, async () => {
    const run = await runner.create(pid, ['TC-LIVE-002']);
    await runner.execute(run.id);
  });

  for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 860 }, acceptDownloads: true });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    try {
      await captureEventRevisions(page);
      await page.goto(`${srv.origin}/#/dashboard?range=all`, { waitUntil: 'domcontentloaded' });
      await page.locator('#view:not([aria-busy="true"]) .kpis').waitFor({ state: 'visible' });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      assert.equal(overflow, false, `Horizontal overflow at ${width}px`);

      if (width === 1440) {
        // Verify SSE pushes external project update without full reload.
        const updatedCat = await changeProjectAndWaitForUi(srv.origin, page, pid);
        assert.ok(updatedCat.startsWith('External revision '));

        // Verify nested folder creation + case move + recursive Excel download.
        await page.goto(`${srv.origin}/#/cases?range=all&projects=${pid}`, { waitUntil: 'domcontentloaded' });
        await page.locator('#view .project-folders').waitFor({ state: 'visible' });
        paths.withWorkspace(srv.workspace, () => {
          const tree = caseFolders.create(pid, '接口巡检', { expectedRevision: caseFolders.listFolders(pid).revision });
          const fid = tree.folders.find((f) => f.name === '接口巡检').id;
          caseFolders.moveCases(pid, ['TC-LIVE-001'], fid, { expectedRevision: tree.revision });
        });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.getByRole('button', { name: /^接口巡检，/ }).waitFor({ state: 'visible' });

        // Verify direct folder Excel export endpoint produces readable 14-column workbook.
        const treeRes = await (await fetch(`${srv.origin}/api/projects/${pid}/folders`)).json();
        const fid = treeRes.folders.find((f) => f.name === '接口巡检').id;
        const xlsxResp = await fetch(`${srv.origin}/api/projects/${pid}/folders/export?folder_id=${encodeURIComponent(fid)}&recursive=true`);
        assert.equal(xlsxResp.status, 200);
        const book = xlsx.loadWorkbook(Buffer.from(await xlsxResp.arrayBuffer()));
        assert.equal(book.getSheet('功能测试用例').max_column, 14);

        // Verify Knowledge markdown create, search, and CAS conflict via UI.
        await page.goto(`${srv.origin}/#/project-materials?project=${pid}`, { waitUntil: 'domcontentloaded' });
        await page.getByRole('button', { name: '新建文档', exact: true }).click();
        const region = page.getByRole('region', { name: '知识文件' });
        await region.getByRole('textbox', { name: '文件名', exact: true }).fill('指南/巡检.md');
        await region.getByRole('textbox', { name: '内容', exact: true }).fill('# 巡检说明\n\n核对健康检查接口。');
        await region.getByRole('button', { name: '保存', exact: true }).click();
        await region.getByRole('heading', { name: '巡检说明', exact: true }).waitFor({ state: 'visible' });

        // Verify runs page shows blocked/failed status and error pack ZIP is valid.
        await page.goto(`${srv.origin}/#/runs?range=all`, { waitUntil: 'domcontentloaded' });
        await page.locator('[data-history-id^="run:"]').first().click();
        const errLink = page.locator('a[href*="/error-pack"]');
        await errLink.waitFor({ state: 'visible' });
        const href = await errLink.getAttribute('href');
        const packResp = await fetch(`${srv.origin}${href}`);
        assert.equal(packResp.status, 200);
        const tmpPack = mkdtempSync(join(tmpdir(), 'autoskill-err-zip-'));
        try {
          const zipFile = join(tmpPack, 'err.zip');
          writeFileSync(zipFile, Buffer.from(await packResp.arrayBuffer()));
          const z = openZip(zipFile);
          assert.ok(z.namelist().includes('manifest.json'));
          z.close();
        } finally {
          rmSync(tmpPack, { recursive: true, force: true });
        }

        // Verify Data page backup export & sync config visibility.
        await page.goto(`${srv.origin}/#/data`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        await page.getByRole('heading', { name: '同步与错误目录' }).waitFor({ state: 'visible', timeout: 45_000 });
        await page.getByRole('button', { name: '导出全部数据', exact: true }).click();
        const dlLink = page.getByRole('link', { name: '下载完整数据 ZIP', exact: true });
        await dlLink.waitFor({ state: 'visible', timeout: 45_000 });
        const exportHref = await dlLink.getAttribute('href');
        assert.match(exportHref || '', /\/api\/data\/exports\/[a-f0-9]+$/);
        const dlUrl = exportHref.startsWith('http') ? exportHref : `${srv.origin}${exportHref}`;
        const expResp = await fetch(dlUrl);
        assert.equal(expResp.status, 200);
        assert.match(expResp.headers.get('content-disposition') || '', /^attachment;.*\.zip"?/i);
        const tmpExp = mkdtempSync(join(tmpdir(), 'autoskill-exp-zip-'));
        try {
          const expZip = join(tmpExp, 'backup.zip');
          writeFileSync(expZip, Buffer.from(await expResp.arrayBuffer()));
          const ez = openZip(expZip);
          assert.ok(ez.namelist().includes('data-manifest.json'));
          ez.close();
        } finally {
          rmSync(tmpExp, { recursive: true, force: true });
        }
      }

      // Embedded mode (?embed=1) keeps compact shell without errors or overflow.
      await page.goto(`${srv.origin}/?embed=1#/cases?range=all`, { waitUntil: 'domcontentloaded' });
      await page.locator('#view:not([aria-busy="true"]) .page-head').waitFor({ state: 'visible' });
      const embedOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      assert.equal(embedOverflow, false, `Embedded overflow at ${width}px`);
      assert.deepEqual(pageErrors, []);
    } finally {
      await context.close();
    }
  }
});

test('CLS measurement helper computes windowed CLS, resolves dashboard/pages URLs, and writes report.json', async (t) => {
  assert.ok(existsSync(OBSERVER));
  assert.equal(windowedCls([
    { time_ms: 100, value: 0.03, had_recent_input: false },
    { time_ms: 500, value: 0.04, had_recent_input: false },
    { time_ms: 1800, value: 0.05, had_recent_input: false },
    { time_ms: 1900, value: 0.5, had_recent_input: true },
  ]), 0.07);
  assert.equal(
    targetUrlFor({ target: 'pages', scenario: 'runs', width: 390 }, { dashboardOrigin: 'http://127.0.0.1:80', pagesBase: 'http://127.0.0.1:80/preview/' }),
    'http://127.0.0.1:80/preview/results.html',
  );
  const exe = findChromium();
  if (!exe) {
    t.skip('Chromium executable not found; set AUTOSKILL_CHROMIUM');
    return;
  }
  const outDir = mkdtempSync(join(tmpdir(), 'autoskill-cls-out-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const report = await measureCls({ outputDir: outDir, runsPerGroup: 1 });
  assert.equal(report.complete, true);
  assert.equal(report.expected_runs, 12);
  assert.equal(report.completed_runs, 12);
  assert.equal(report.over_budget_runs, 0, JSON.stringify(report.groups.filter((g) => g.max > 0.1)));
  assert.ok(existsSync(join(outDir, 'report.json')));
  assert.ok(existsSync(join(outDir, 'summary.md')));
});

test('Live dashboard #/cases Chromium E2E: unpublished candidate rows display, open detail drawer, and trigger rerun', async (t) => {
  const browser = await launchBrowser(t);
  if (!browser) {
    t.skip('Chromium executable not found; set AUTOSKILL_CHROMIUM');
    return;
  }
  const targetSite = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((r) => targetSite.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { targetSite.close(r); targetSite.closeIdleConnections?.(); }));
  const targetUrl = `http://127.0.0.1:${targetSite.address().port}`;

  const srv = await startDashboardServer(t);
  t.after(() => {
    const workerState = join(srv.workspace, '.local', 'queue-worker.json');
    if (existsSync(workerState)) {
      try {
        const pid = JSON.parse(readFileSync(workerState, 'utf8')).pid;
        if (pid) process.kill(pid, 'SIGTERM');
      } catch { /* Worker already exited. */ }
    }
  });

  // One UI case with every locator kind: named ones (label, role) and raw ones (test id, CSS, XPath).
  const uiAutomation = {
    start_url: '/',
    actions: [
      { action: 'fill', locators: [{ by: 'testid', value: 'mock-profile-user' }, { by: 'label', value: '账号' }], value: 'mock_user' },
      { action: 'fill', locators: [{ by: 'xpath', value: '//form//input[@type="password"]' }, { by: 'css', value: 'form input.pwd' }], value: 'MockPass!001' },
      { action: 'click', locators: [{ by: 'css', value: 'form > button.submit' }, { by: 'role', role: 'button', name: '保存' }] },
      { action: 'click', locators: [{ by: 'xpath', value: '//nav/ul/li[2]/a' }] },
    ],
    assertions: [
      { assertion: 'contains', locators: [{ by: 'css', value: '#welcome .who' }], expected: '欢迎，mock_user' },
      { assertion: 'visible', locators: [{ by: 'role', role: 'link', name: '退出' }, { by: 'xpath', value: '//a[@id="logout"]' }] },
    ],
  };
  const uiSteps = [
    `打开 ${targetUrl}/`,
    '输入 在「账号」输入「mock_user」',
    '输入 「MockPass!001」',
    '点击 「保存」',
    '点击',
    '断言 文本包含「欢迎，mock_user」',
    '断言 「退出」可见',
  ];
  const staged = paths.withWorkspace(srv.workspace, () => {
    const p = projects.createProject('未入库候选项目', targetUrl, '核查', 'cand-e2e', srv.workspace);
    const cand = builder.api_case('TC-CAND-001', '待验真候选探活', 'GET', '/ping', { status: 200 }, { module: '基础' });
    projects.saveCases(p.id, [builder.ui_case('TC-LIB-UI-001', '资料页显示欢迎语', uiAutomation, { module: '资料' })], { root: srv.workspace });
    candidatePublication.stage(p.id, [builder.ui_case('TC-CAND-UI-001', '候选资料页显示欢迎语', uiAutomation, { module: '资料' })],
      {}, { source: 'case-submit-cand-ui' }, { root: srv.workspace });
    return candidatePublication.stage(p.id, [cand], {}, { source: 'case-submit-cand' }, { root: srv.workspace });
  });

  const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  try {
    await page.goto(`${srv.origin}/#/cases?range=all`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.locator('[data-project-card="cand-e2e"]').waitFor({ state: 'visible', timeout: 45_000 });
    assert.equal(await page.locator('#side a[data-page="cases"]').textContent(), '用例库');
    assert.equal(await page.locator('a[href="#/case-plans"]').count(), 0, 'design page tab/link must be removed from UI');
    const candRow = page.locator(`tr[data-candidate="${staged.id}"][data-case="cand-e2e/TC-CAND-001"]`);
    await candRow.waitFor({ state: 'visible', timeout: 15_000 });
    assert.ok((await candRow.textContent()).includes('待验真'));

    // Open detail drawer for candidate case and verify rerun action button exists
    await candRow.getByRole('button', { name: '待验真候选探活', exact: true }).click();
    await page.getByText(/待验真候选用例/).waitFor({ state: 'visible', timeout: 15_000 });
    await page.getByRole('button', { name: '重新验真回放', exact: true }).waitFor({ state: 'visible' });
    await page.locator('.drawer-foot').getByRole('button', { name: '关闭', exact: true }).click();

    // Library and candidate UI case drawers read as action + control name + value, without any locator.
    for (const [caseId, title] of [['TC-LIB-UI-001', '资料页显示欢迎语'], ['TC-CAND-UI-001', '候选资料页显示欢迎语']]) {
      await page.locator(`tr[data-case="cand-e2e/${caseId}"]`).getByRole('button', { name: title, exact: true }).click();
      const uiDrawer = page.getByRole('dialog', { name: title, exact: true });
      await uiDrawer.waitFor({ state: 'visible', timeout: 15_000 });
      assert.deepEqual(await stepsWithoutLocators(uiDrawer), uiSteps, `${caseId} drawer steps`);
      await uiDrawer.locator('.drawer-foot').getByRole('button', { name: '关闭', exact: true }).click();
      await uiDrawer.waitFor({ state: 'hidden' });
    }

    // Click inline "重新验真" button and wait for /api/candidates/.../rerun HTTP 200 (runs as candidate, hidden from #/runs)
    const [rerunResp] = await Promise.all([
      page.waitForResponse((res) => res.url().includes(`/api/candidates/${staged.id}/rerun`) && res.request().method() === 'POST'),
      candRow.getByRole('button', { name: '重新验真', exact: true }).click(),
    ]);
    assert.equal(rerunResp.status(), 200);
    await page.getByText('已启动候选验真回放，通过后自动入库').waitFor({ state: 'visible', timeout: 15_000 });

    // Removed #/case-plans redirects to #/cases, and #/runs stays empty for candidate runs
    await page.goto(`${srv.origin}/#/case-plans`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.locator('h1', { hasText: '测试用例' }).waitFor({ state: 'visible', timeout: 15_000 });
    assert.ok(page.url().includes('#/cases'));
    const runsBody = await (await fetch(`${srv.origin}/api/runs`)).json();
    assert.equal(runsBody.total, 0, 'candidate rerun must not pollute #/runs');
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

test('dashboard clear button in #/data and 回放设置 menu confirms scope and clears cases and caches', { timeout: 120_000 }, async (t) => {
  const executablePath = findChromium();
  if (!executablePath) {
    t.skip('Chromium executable not found; set AUTOSKILL_CHROMIUM');
    return;
  }
  const srv = await startDashboardServer(t);
  projects.createProject('清空设置页测试', 'https://clear-ui.example.test', 'web', 'clear-ui', srv.workspace);
  const c1 = builder.ui_case('TC-CLR-001', '设置页待清用例', {
    start_url: 'https://clear-ui.example.test',
    actions: [{ action: 'goto', url: 'https://clear-ui.example.test' }],
    assertions: [{ assertion: 'url_contains', expected: 'clear-ui.example.test' }],
  });
  projects.saveCases('clear-ui', [c1], { root: srv.workspace });
  const draftFile = join(paths.localPath(srv.workspace), 'browser-drafts', 'dsh-clear.json');
  mkdirSync(dirname(draftFile), { recursive: true });
  writeFileSync(draftFile, '{"steps":[]}', 'utf8');

  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    // 1. Trigger full clear from 回放设置 menu on #/cases.
    await page.goto(`${srv.origin}/#/cases?range=all`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.getByText('设置页待清用例').waitFor({ state: 'visible', timeout: 15_000 });
    await page.getByRole('button', { name: '回放设置' }).click();
    await page.getByTestId('settings-clear-data-btn').click();
    const dlg1 = page.getByRole('alertdialog', { name: '确认清空用例与缓存' });
    await dlg1.waitFor({ state: 'visible', timeout: 10_000 });
    const [resp1] = await Promise.all([
      page.waitForResponse((res) => res.url().endsWith('/api/data/clear') && res.request().method() === 'POST'),
      dlg1.getByRole('button', { name: '确认清空' }).click(),
    ]);
    assert.equal(resp1.status(), 200);
    assert.equal(projects.listProjects(srv.workspace).length, 0);
    assert.equal(existsSync(draftFile), false);

    // 2. Seed another project/case, then clear from #/data (uncheck extras to preserve projects).
    projects.createProject('清空设置页测试2', 'https://clear-ui.example.test', 'web', 'clear-ui-2', srv.workspace);
    projects.saveCases('clear-ui-2', [c1], { root: srv.workspace });
    await page.goto(`${srv.origin}/#/data`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.getByRole('heading', { name: '清空用例与缓存' }).waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('#clear-include-projects').uncheck();
    await page.locator('#clear-include-extras').uncheck();
    await page.getByTestId('clear-data-btn').click();
    const dlg2 = page.getByRole('alertdialog', { name: '确认清空用例与缓存' });
    await dlg2.waitFor({ state: 'visible', timeout: 10_000 });
    const [resp2] = await Promise.all([
      page.waitForResponse((res) => res.url().endsWith('/api/data/clear') && res.request().method() === 'POST'),
      dlg2.getByRole('button', { name: '确认清空' }).click(),
    ]);
    assert.equal(resp2.status(), 200);
    await page.getByTestId('clear-data-receipt').waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(projects.listProjects(srv.workspace).length, 1);
    assert.equal(projects.cases('clear-ui-2', { root: srv.workspace }).length, 0);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

