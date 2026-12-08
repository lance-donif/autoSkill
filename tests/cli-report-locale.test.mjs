import assert from 'node:assert/strict';
import test from 'node:test';
import { uiProject } from './fixtures/cli-ui-regression.mjs';

test('CLI-031: localized currency totals are checked in browser locale without making invalid totals pass', async (t) => {
  let total = '4 €';
  const ctx = await uiProject(t, (url) => {
    const german = url.pathname === '/de';
    return '<!doctype html><html lang="' + (german ? 'de' : 'en-US') + '"><body><button id="go" onclick="this.textContent=\'done\'">核对</button>'
      + (german ? '<span class="row">1,50 €</span><span class="row">2,50 €</span>' : '<span class="row">$1.50</span><span class="row">$2.50</span>')
      + '<span id="total">' + (german ? total : '$4') + '</span></body></html>';
  });
  if (!ctx) return;
  const checks = [{ assertion: 'table_sum_equals', target: 'css=.row', summary_target: 'css=#total', value_kind: 'currency', tolerance: 0, timeout_seconds: 1 }];
  await ctx.pass('/en', checks);
  const id = await ctx.pass('/de', checks);
  assert.match((await ctx.runExport(id)).stdout, /PASS/);
  total = '400 €';
  const bad = await ctx.run('/de', checks);
  assert.equal(bad.body.runs[0].status, 'Fail');
  assert.deepEqual(bad.body.published_ids, []);
  await assert.rejects(ctx.runExport(id));
});
