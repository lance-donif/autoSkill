// Chromium E2E checks for UI feedback fixes: XPath click target names, clean #/runs rows/banners,
// uniform pill widths in dashboard recent runs, and narrow-desktop top navbar vs mobile dropdown.
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import { findChromium, startDashboardServer } from './dashboard-helpers.mjs';

test('UI feedback fixes: XPath step names, #/runs cleanup, pill widths, and narrow-desktop top navbar', async (t) => {
  const executablePath = findChromium();
  if (!executablePath) {
    t.skip('Chromium executable not found; set AUTOSKILL_CHROMIUM');
    return;
  }
  const srv = await startDashboardServer(t);
  const now = new Date().toISOString();

  paths.withWorkspace(srv.workspace, () => {
    const project = projects.createProject('测试教程', 'https://mock-site.example.test', 'web', 'mock-site', srv.workspace);
    const uiCase = builder.ui_case('TC-UI-001', '打开RAG与知识检索并截图', {
      start_url: '/',
      actions: [
        {
          action: 'click',
          locators: [
            { by: 'xpath', value: "//a[normalize-space(.)='【AI Agent（智能体）】']" },
          ],
        },
        {
          action: 'click',
          locators: [
            { by: 'xpath', value: "//*[@id='leftcolumn']//a[@title='RAG 与知识检索']" },
          ],
        },
      ],
      assertions: [
        {
          assertion: 'contains',
          expected: 'RAG 的完整请求流程',
          locators: [{ by: 'xpath', value: "//div[@id='content']" }],
        },
      ],
    }, { module: 'AI Agent' });
    projects.saveCases(project.id, [uiCase], { root: srv.workspace });

    database.storage(0, (conn) => database.transaction(conn, () => {
      conn.prepare(
        'INSERT INTO runs(id, project_id, engine, trigger, status, case_ids, total, done, passed, failed, blocked, reason, created_at, started_at, finished_at) '
        + 'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      ).run('run-pass-1', project.id, 'playwright', 'manual', 'Pass', '["TC-UI-001"]', 1, 1, 1, 0, 0, '', now, now, now);
      conn.prepare(
        'INSERT INTO results(run_id, project_id, case_id, case_title, kind, engine, status, reason, duration_ms, started_at, detail) '
        + 'VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      ).run('run-pass-1', project.id, 'TC-UI-001', '打开RAG与知识检索并截图', 'ui', 'playwright', 'Pass', '', 1200, now, JSON.stringify({ steps: [], assertions: [] }));

      conn.prepare(
        'INSERT INTO runs(id, project_id, engine, trigger, status, case_ids, total, done, passed, failed, blocked, reason, created_at, started_at, finished_at) '
        + 'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      ).run(
        'run-blocked-1', project.id, 'playwright', 'manual', 'Blocked', '["TC-UI-001"]',
        1, 0, 0, 0, 0, '执行输入或来源证据缺失，不能将旧历史作为当前验证', now, now, now,
      );

      conn.prepare(
        'INSERT INTO runs(id, project_id, engine, trigger, status, case_ids, total, done, passed, failed, blocked, reason, created_at, started_at, finished_at) '
        + 'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      ).run('run-fail-1', project.id, 'playwright', 'manual', 'Fail', '["TC-UI-001"]', 1, 1, 0, 1, 0, '', now, now, now);
      conn.prepare(
        'INSERT INTO results(run_id, project_id, case_id, case_title, kind, engine, status, reason, duration_ms, started_at, detail) '
        + 'VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      ).run('run-fail-1', project.id, 'TC-UI-001', '打开RAG与知识检索并截图', 'ui', 'playwright', 'Fail', '断言失败', 900, now, JSON.stringify({ steps: [], assertions: [] }));
    }));
  });

  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    // 1. #/cases drawer displays human names extracted from XPath locators.
    await page.goto(`${srv.origin}/#/cases?range=all`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.getByRole('button', { name: '打开RAG与知识检索并截图', exact: true }).click();
    const drawer = page.getByRole('dialog', { name: '打开RAG与知识检索并截图', exact: true });
    await drawer.waitFor({ state: 'visible', timeout: 15_000 });
    const stepTexts = (await drawer.locator('ol.steps li').allTextContents()).map((s) => s.trim());
    assert.deepEqual(stepTexts.slice(1), [
      '点击 「【AI Agent（智能体）】」',
      '点击 「RAG 与知识检索」',
      '断言 文本包含「RAG 的完整请求流程」',
    ]);
    await drawer.locator('.drawer-foot').getByRole('button', { name: '关闭' }).click();

    // 2. #/runs table hides run.reason from the project subtitle cell.
    await page.goto(`${srv.origin}/#/runs?range=all`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.locator('table tbody tr').first().waitFor({ state: 'visible', timeout: 15_000 });
    const blockedCellText = await page.locator('tr', { hasText: '未执行' }).first().locator('td:nth-of-type(3)').textContent();
    assert.ok(!blockedCellText.includes('执行输入或来源证据缺失'), `Unexpected run.reason in #/runs cell: ${blockedCellText}`);
    assert.ok(blockedCellText.includes('1 条用例'), `Expected case count note in #/runs cell: ${blockedCellText}`);

    // 3. #/runs/:id hides redundant bare "未执行" banner in .result-body and hides rerun created notice banner.
    await page.goto(`${srv.origin}/#/runs/run-blocked-1?range=all`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const resultRow = page.locator('.result[data-case="TC-UI-001"]');
    await resultRow.waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(await resultRow.locator('.result-body > .banner').count(), 0);
    await resultRow.getByRole('button', { name: '只重跑这一条', exact: true }).click();
    await page.waitForURL(/#\/runs\/run-/, { timeout: 15_000 });
    await page.locator('.run-summary').waitFor({ state: 'visible', timeout: 15_000 });
    const banners = await page.locator('#view .banner').allTextContents();
    assert.ok(
      !banners.some((b) => b.includes('已使用当前用例定义提交重新运行')),
      `Unexpected rerun notice banner: ${banners.join(' | ')}`,
    );

    // 4. Dashboard "最近执行" pills share uniform widths across 通过 / 未执行 / 失败.
    await page.goto(`${srv.origin}/#/?range=all`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.locator('.list-row .status').first().waitFor({ state: 'visible', timeout: 15_000 });
    const widths = await page.locator('.list-row .status').evaluateAll(
      (els) => els.map((el) => Math.round(el.getBoundingClientRect().width)),
    );
    assert.ok(widths.length >= 3);
    assert.equal(new Set(widths).size, 1, `Expected uniform pill widths in .list-row, got: ${widths.join(', ')}`);

    // 5. Narrow desktop (900px) uses horizontal top navbar; mobile (390px) uses compact toggle.
    await page.setViewportSize({ width: 900, height: 800 });
    const narrowState = await page.evaluate(() => {
      const toggle = document.querySelector('#side .nav-toggle');
      const links = Array.from(document.querySelectorAll('#side .side-panel > .nav a'));
      const rects = links.map((a) => a.getBoundingClientRect());
      return {
        toggleDisplay: getComputedStyle(toggle).display,
        visibleLinks: rects.filter((r) => r.width > 0 && r.height > 0).length,
        sameRow: rects.every((r) => Math.abs(r.top - rects[0].top) < 8),
        sideOverflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    assert.equal(narrowState.toggleDisplay, 'none');
    assert.ok(narrowState.visibleLinks >= 4);
    assert.equal(narrowState.sameRow, true);
    assert.equal(narrowState.sideOverflow, false);

    await page.setViewportSize({ width: 390, height: 844 });
    const mobileState = await page.evaluate(() => {
      const toggle = document.querySelector('#side .nav-toggle');
      const panel = document.querySelector('#side .side-panel');
      return {
        toggleDisplay: getComputedStyle(toggle).display,
        panelDisplay: getComputedStyle(panel).display,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    assert.notEqual(mobileState.toggleDisplay, 'none');
    assert.equal(mobileState.panelDisplay, 'none');
    assert.equal(mobileState.overflow, false);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});
