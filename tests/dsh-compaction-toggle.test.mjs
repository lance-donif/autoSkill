// "DSH 压缩优化" switch: tier mapping, the host config-editor call, and the dashboard menu driving it end to end.
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { applyCompactionChoice, attachCompactionTuning, COMPACTION_ROW, COMPACTION_TIERS, nextCompactionConfig } from '../plugin/host-compaction.mjs';
import { DSH_COMPACTION_TIERS } from '../skills/autoskill/app/autoskill/data-preferences.mjs';
import { findChromium, startDashboardServer } from './dashboard-helpers.mjs';

/** Stand-in for the host's configEditor service: one compaction row whose config is replaced by edit(). */
function fakeHost(config = undefined) {
  const entry = { options: { id: COMPACTION_ROW, name: 'mock-compaction', config } };
  const edits = [];
  const editor = { entries: () => [entry, { options: { id: 'mock-other' } }],
    edit: (row, change) => { row.options.config = change(structuredClone(row.options.config ?? {})); edits.push(row.options.config); return Promise.resolve(); } };
  return { entry, edits, ctx: { get: (name) => (name === 'configEditor' ? editor : undefined) } };
}

test('each tier raises the compaction threshold of its window and switching off restores what was there', () => {
  assert.deepEqual(Object.keys(COMPACTION_TIERS), [...DSH_COMPACTION_TIERS], 'dashboard and plugin offer the same tiers');
  // DSH: threshold = min(0.8 * window, window - output reserve - headroom); the default headroom is 65,536.
  const threshold = (window, headroom, output = 32_000) => Math.floor(Math.min(window * 0.8, window - output - headroom));
  assert.equal(threshold(127_000, 65_536), 29_464, 'the default leaves a 128K model under 30K tokens');
  assert.equal(threshold(127_000, COMPACTION_TIERS['128k'].headroomTokens), 78_616);
  assert.equal(threshold(256_000, COMPACTION_TIERS['256k'].headroomTokens), 191_232);
  assert.equal(threshold(1_000_000, COMPACTION_TIERS['1m'].headroomTokens), 800_000);

  const kept = { thresholdRatio: 0.7, modelPolicies: [] };
  const on = nextCompactionConfig(kept, { enabled: true, tier: '128k' });
  assert.deepEqual(on, { ...kept, headroomTokens: 16_384, maxTokens: 8_192 });
  assert.deepEqual(nextCompactionConfig(on, { enabled: true, tier: '1m' }), { ...kept, headroomTokens: 65_536, maxTokens: 32_768 });
  assert.deepEqual(nextCompactionConfig(on, { enabled: false, tier: '128k' }), kept);
  const handSet = { headroomTokens: 4096, maxTokens: 4096 };
  assert.deepEqual(nextCompactionConfig(handSet, { enabled: false, tier: '128k' }), handSet, 'values nobody chose here are left alone');
  assert.deepEqual(nextCompactionConfig(undefined, { enabled: true, tier: 'mock-unknown' }), {});
});

test('the choice reaches the host through its config editor and every failure is reported with its reason', async () => {
  const host = fakeHost();
  assert.deepEqual(await applyCompactionChoice(host.ctx, { enabled: true, tier: '256k' }), { ok: true, enabled: true, tier: '256k', reason: null });
  assert.deepEqual(host.entry.options.config, { headroomTokens: 32_768, maxTokens: 16_384 });
  await applyCompactionChoice(host.ctx, { enabled: true, tier: '256k' });
  assert.equal(host.edits.length, 1, 'an unchanged choice does not restart the compaction plugin');
  await applyCompactionChoice(host.ctx, { enabled: false, tier: '256k' });
  assert.deepEqual(host.entry.options.config, {});

  const noEditor = await applyCompactionChoice({ get: () => undefined }, { enabled: true, tier: '128k' });
  assert.equal(noEditor.ok, false);
  assert.match(noEditor.reason, /配置编辑服务/);
  const noRow = await applyCompactionChoice({ get: () => ({ entries: () => [] }) }, { enabled: true, tier: '128k' });
  assert.match(noRow.reason, /compaction-basic/);
  const off = { options: { id: COMPACTION_ROW, disabled: true, config: {} }, fiber: undefined };
  const preset = await applyCompactionChoice({ get: () => ({ entries: () => [off], edit: () => Promise.reject(new Error('Configuration entry is no longer available')) }) }, { enabled: true, tier: '128k' });
  assert.equal(preset.ok, false);
  assert.equal(preset.final, true, 'a row the host keeps switched off is not retried');
  assert.match(preset.reason, /会话预设/);
  assert.doesNotMatch(preset.reason, /no longer available/);
  const rejected = await applyCompactionChoice({ get: () => ({ entries: () => [{ options: { id: COMPACTION_ROW } }],
    edit: () => Promise.reject(new Error('Configuration for "compaction-basic" is overridden by a home patch')) }) }, { enabled: true, tier: '128k' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /overridden by a home patch/);
});

test('dashboard menu: switch on, pick a tier, the plugin applies it and the menu says so', { timeout: 120_000 }, async (t) => {
  const executablePath = findChromium();
  if (!executablePath) {
    t.skip('Chromium executable not found; set AUTOSKILL_CHROMIUM');
    return;
  }
  // Launched first so it closes first: the dashboard cannot shut down while the page holds its event stream open.
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  t.after(() => browser.close());
  const srv = await startDashboardServer(t);
  const page = await browser.newPage();
  await page.goto(srv.origin + '/#/cases');

  const openMenu = () => page.getByRole('button', { name: '回放设置' }).click();
  await openMenu();
  const toggle = page.getByRole('switch', { name: 'DSH 压缩优化' });
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  assert.equal(await page.getByRole('button', { name: '256K', exact: true }).isDisabled(), true, 'tiers wait for the switch');
  await toggle.click();
  await page.getByRole('button', { name: '256K', exact: true }).click();
  await page.locator('.seg button[aria-pressed="true"]', { hasText: '256K' }).waitFor();
  await page.getByText('等待 DSH 应用').waitFor();

  const saved = await (await fetch(srv.origin + '/api/settings')).json();
  assert.deepEqual(saved.dsh_compaction, { enabled: true, tier: '256k' });
  assert.equal(saved.dsh_compaction_state, null, 'nothing claims to be applied before the host reports it');
  const bad = await fetch(srv.origin + '/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dsh_compaction: { enabled: true, tier: 'mock-512k' } }) });
  assert.equal(bad.ok, false, 'an unknown tier is refused');

  // The plugin side, run against this dashboard with a stand-in for the host's config editor.
  const host = fakeHost();
  const tuning = attachCompactionTuning(host.ctx, { origin: srv.origin }, { intervalMs: 60_000 });
  t.after(() => tuning.stop());
  await tuning.tick();
  assert.deepEqual(host.entry.options.config, { headroomTokens: 32_768, maxTokens: 16_384 });

  await page.keyboard.press('Escape');
  await page.reload();
  await openMenu();
  await page.getByText('已在 DSH 生效').waitFor();
  await page.getByRole('switch', { name: 'DSH 压缩优化' }).click();
  await page.getByText('模型每步都在压缩上下文时打开').waitFor();
  await tuning.tick();
  assert.deepEqual(host.entry.options.config, {}, 'switching off removes the override');
});
