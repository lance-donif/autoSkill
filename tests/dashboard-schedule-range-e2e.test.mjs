// Public dashboard flows, real HTTP responses, persisted records and a real browser.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { api_case } from '../skills/autoskill/app/autoskill/builder.mjs';
import { withWorkspace } from '../skills/autoskill/app/autoskill/paths.mjs';
import { createProject, saveCases } from '../skills/autoskill/app/autoskill/projects.mjs';
import { findChromium, startDashboardServer } from './dashboard-helpers.mjs';

const alpha = 'mock-alpha', beta = 'mock-beta';
const exact = { exact: true };
const executablePath = findChromium();

test('Live dashboard: schedule edits and calendar range regressions', {
  skip: !executablePath && 'Chromium not found; set AUTOSKILL_CHROMIUM',
}, async (t) => {
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  t.after(() => browser.close());
  const { workspace, origin } = await startDashboardServer(t, { role: 'center' });

  withWorkspace(workspace, () => {
    for (const [id, name, caseId] of [[alpha, 'Alpha', 'TC-MOCK-A'], [beta, 'Beta', 'TC-MOCK-B']]) {
      createProject('Mock ' + name, 'http://127.0.0.1:9', 'Mock', id, workspace);
      saveCases(id, [api_case(caseId, name + ' 原始用例', 'GET', '/ping', { status: 200 })], { root: workspace });
    }
  });

  async function api(path, body, method = 'POST') {
    const res = await fetch(origin + '/api' + path, body === undefined ? undefined : {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, method + ' ' + path);
    return res.json();
  }
  const makeTask = (title, minutes, more = {}) => api('/tasks', {
    project_id: alpha, title, rule: { kind: 'interval', minutes }, case_ids: [], ...more,
  });
  async function visit(options, fn) {
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 }, ...options });
    try {
      const page = await ctx.newPage();
      const errors = [];
      page.setDefaultTimeout(6500);
      page.on('pageerror', (err) => errors.push(String(err)));
      await fn(page);
      assert.deepEqual(errors, [], 'uncaught browser errors');
    } finally {
      await ctx.close();
    }
  }
  const goSchedules = (page) => page.goto(origin + '/#/schedules');
  const titleButton = (page, name) => page.getByRole('button', { name, ...exact });
  const saveTask = async (page, id) => {
    const path = '/api/tasks' + (id ? '/' + id : '');
    const [response] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === path && r.request().method() === (id ? 'PATCH' : 'POST')),
      titleButton(page, id ? '保存' : '创建任务').click(),
    ]);
    assert.equal(response.status(), 200, path);
    const saved = await response.json();
    await titleButton(page, saved.title).waitFor();
    return api('/tasks/' + saved.id);
  };
  const dashboardResponse = (page) => page.waitForResponse((r) => new URL(r.url()).pathname === '/api/dashboard' && r.ok());
  const fixed = (page, instant) => page.clock.setFixedTime(new Date(instant));
  const [standard, custom] = await Promise.all([
    makeTask('Mock 标准计划', 60, { headed: false }), makeTask('Mock 自定义计划', 7),
  ]);
  // A paused fixture keeps the optional comparison screenshots independent of the host clock.
  for (const task of [standard, custom]) {
    await api('/tasks/' + task.id, { enabled: false, expected_revision: task.revision }, 'PATCH');
  }

  await t.test('Controls (not a new defect): keyboard edit and unchanged layout at 1360px and 390px', async () => {
    for (const width of [1360, 390]) {
      await visit({ viewport: { width, height: 860 }, timezoneId: 'UTC' }, async (p) => {
        await goSchedules(p);
        const row = p.getByRole('row').filter({ has: titleButton(p, standard.title) });
        await row.getByRole('switch').focus();
        await p.keyboard.press('Tab');
        assert.equal(await p.evaluate(() => document.activeElement.textContent.trim()), standard.title);
        await p.keyboard.press('Enter');
        await p.getByRole('heading', { name: '编辑定时任务', ...exact }).waitFor();
        const interval = p.getByLabel('间隔', exact);
        assert.equal(await interval.inputValue(), '60');
        assert.equal(await interval.locator('option[value="60"]').count(), 1);
        assert.equal(await p.getByLabel('显示浏览器窗口', exact).isChecked(), false);
        assert.equal(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
        if (process.env.AUTOSKILL_DASHBOARD_SHOTS) {
          mkdirSync(process.env.AUTOSKILL_DASHBOARD_SHOTS, { recursive: true });
          await p.evaluate(() => document.fonts.ready);
          await p.screenshot({ path: join(process.env.AUTOSKILL_DASHBOARD_SHOTS, 'normal-' + width + '.png'), animations: 'disabled' });
        }
        await interval.selectOption('30');
        await titleButton(p, '取消').click();
        assert.equal((await api('/tasks/' + standard.id)).rule.minutes, 60, 'cancel does not change storage');
      });
    }
  });

  await t.test('DASH-001: a stored non-preset interval is shown, and a deliberate change round-trips', async () => {
    await visit({}, async (p) => {
      await goSchedules(p);
      const row = p.getByRole('row').filter({ has: titleButton(p, custom.title) });
      assert.match(await row.innerText(), /每 7 分钟/);
      await titleButton(p, custom.title).click();
      const interval = p.getByLabel('间隔', exact);
      assert.equal(await interval.inputValue(), '7');
      assert.equal(await interval.locator('option:checked').innerText(), '7 分钟');
      await interval.selectOption('30');
      assert.equal((await saveTask(p, custom.id)).rule.minutes, 30);
      await titleButton(p, custom.title).click();
      assert.equal(await interval.inputValue(), '30');
    });
  });

  await t.test('DASH-003: a late Alpha reply cannot replace Beta cases or the case saved in a new task', async () => {
    await visit({}, async (p) => {
      await goSchedules(p);
      await titleButton(p, '新建定时任务').click();
      const project = p.getByLabel('项目', exact);
      await project.selectOption(alpha);
      await p.getByLabel('全部用例', exact).uncheck();
      const a = p.getByRole('checkbox', { name: /Alpha 原始用例/ });
      const b = p.getByRole('checkbox', { name: /Beta 原始用例/ });
      await a.waitFor();
      await project.selectOption(beta);
      await b.waitFor();

      const held = Promise.withResolvers();
      const arrived = Promise.withResolvers();
      const isCases = (url, id) => {
        const u = new URL(url);
        return u.pathname === '/api/cases' && u.searchParams.get('projects') === id;
      };
      // Hold the real server's ordinary response; neither payload nor application state is replaced.
      await p.route((url) => isCases(url, alpha), async (r) => {
        const res = await r.fetch();
        if (!res.ok()) { arrived.reject(new Error('Alpha fixture HTTP ' + res.status())); }
        else { arrived.resolve(); }
        await held.promise;
        await r.fulfill({ response: res });
      });
      try {
        await project.selectOption(alpha);
        let timer;
        try {
          await Promise.race([arrived.promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('no real Alpha response observed')), 6500);
          })]);
        } finally { clearTimeout(timer); }
        const latest = p.waitForResponse((r) => isCases(r.url(), beta) && r.ok());
        await project.selectOption(beta);
        await latest;
        await b.waitFor();
        const old = p.waitForResponse((r) => isCases(r.url(), alpha) && r.ok());
        held.resolve();
        assert.equal(await (await old).finished(), null);
        await p.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        assert.equal(await project.inputValue(), beta);
        assert.equal(await a.count(), 0, 'old Alpha list overwrote Beta');
        assert.equal(await b.isVisible(), true);
        await b.check();
        await p.getByLabel('任务名称', exact).fill('Mock Beta 定时回放');
        const task = await saveTask(p);
        assert.equal(task.project_id, beta);
        assert.deepEqual(task.case_ids, ['TC-MOCK-B']);
      } finally { held.resolve(); }
    });
  });

  await t.test('DASH-004: real 7-day and 30-day filter queries start at local midnight across both DST transitions', async () => {
    const rows = [
      ['UTC', '2026-11-03T16:00:00Z', '7d', '2026-10-28T00:00:00.000Z'],
      ['America/New_York', '2026-11-03T16:00:00Z', '7d', '2026-10-28T04:00:00.000Z'],
      ['America/New_York', '2026-11-03T16:00:00Z', '30d', '2026-10-05T04:00:00.000Z'],
      ['America/New_York', '2026-03-10T16:00:00Z', '7d', '2026-03-04T05:00:00.000Z'],
      ['America/New_York', '2026-03-10T16:00:00Z', '30d', '2026-02-09T05:00:00.000Z'],
    ];
    for (const [timezoneId, instant, range, start] of rows) {
      await visit({ timezoneId }, async (p) => {
        await fixed(p, instant);
        const [res] = await Promise.all([dashboardResponse(p), p.goto(origin + '/#/dashboard?range=' + range)]);
        const query = new URL(res.url()).searchParams;
        assert.ok((await res.json()).summary, 'live dashboard response');
        assert.equal(query.get('start'), start, timezoneId + ' ' + instant + ' ' + range);
        assert.equal(query.get('end'), null);
      });
    }
  });

  await t.test('DASH-005: the date picker defaults and limits to local today on either side of UTC midnight', async () => {
    const rows = [
      ['UTC', '2026-01-01T16:30:00Z', '2026-01-01', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'],
      ['Asia/Singapore', '2026-01-01T16:30:00Z', '2026-01-02', '2026-01-01T16:00:00.000Z', '2026-01-02T16:00:00.000Z'],
      ['America/New_York', '2026-01-02T02:30:00Z', '2026-01-01', '2026-01-01T05:00:00.000Z', '2026-01-02T05:00:00.000Z'],
    ];
    for (const [timezoneId, instant, day, start, end] of rows) {
      await visit({ timezoneId }, async (p) => {
        await fixed(p, instant);
        await Promise.all([dashboardResponse(p), p.goto(origin + '/#/dashboard')]);
        await titleButton(p, '筛选时间范围').click();
        for (const name of ['开始日期', '结束日期']) {
          const input = p.getByLabel(name, exact);
          assert.equal(await input.inputValue(), day, timezoneId + ' ' + name);
          assert.equal(await input.getAttribute('max'), day);
        }
        const [applied] = await Promise.all([
          p.waitForResponse((r) => new URL(r.url()).pathname === '/api/dashboard' && new URL(r.url()).searchParams.has('end') && r.ok()),
          titleButton(p, '应用').click(),
        ]);
        const q = new URL(applied.url()).searchParams;
        assert.equal(q.get('start'), start);
        assert.equal(q.get('end'), end, 'next local midnight is exclusive');
      });
    }
  });

  await t.test('DASH-006: rename keeps browser preference inheritance; an explicit override still persists', async () => {
    const inherited = await makeTask('Mock 继承浏览器设置', 60, { case_ids: ['TC-MOCK-A'] });
    assert.equal(inherited.headed, null);
    const settings = await api('/settings');
    const preference = (headed) => api('/settings', { dashboard: { headed }, expected_data_id: settings.data_id }, 'PUT');
    await preference(false);
    await visit({}, async (p) => {
      await goSchedules(p);
      await titleButton(p, inherited.title).click();
      assert.equal(await p.getByRole('checkbox', { name: /Alpha 原始用例/ }).isChecked(), true, 'existing case remains selected');
      assert.equal(await p.getByLabel('显示浏览器窗口', exact).isChecked(), false);
      await p.getByLabel('任务名称', exact).fill('Mock 仅改名');
      const renamed = await saveTask(p, inherited.id);
      assert.equal(renamed.title, 'Mock 仅改名');
      assert.equal(renamed.headed, null, 'editing title froze the preference into a boolean');
      assert.deepEqual(renamed.case_ids, ['TC-MOCK-A']);
      await preference(true);
      assert.equal((await api('/tasks/' + inherited.id)).effective_headed, true, 'renamed task follows new workspace setting');
      await p.reload();
      await titleButton(p, renamed.title).click();
      const headed = p.getByLabel('显示浏览器窗口', exact);
      assert.equal(await headed.isChecked(), true);
      await headed.uncheck();
      const explicit = await saveTask(p, inherited.id);
      assert.equal(explicit.headed, false);
      assert.equal(explicit.effective_headed, false);
    });
  });
});
