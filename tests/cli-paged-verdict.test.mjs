import assert from 'node:assert/strict';
import test from 'node:test';
import { uiProject } from './fixtures/cli-ui-regression.mjs';

test('CLI-025: an uncollected paged sum cannot yield a verified green run or exported replay', async (t) => {
  let mode = 'full';
  const ctx = await uiProject(t, (url) => {
    const rows = mode === 'paged' ? (url.search ? [8] : [7]) : [7, 8];
    const next = mode === 'paged' && !url.search ? '<a id="next" href="?page=2">下一页</a>' : '';
    return '<button id="go" onclick="this.textContent=\'done\'">核对</button>'
      + rows.map((n) => '<span class="row">' + n + '</span>').join('') + '<span id="count">2</span>' + next
      + '<span id="total">' + (mode === 'full' ? 15 : 1000) + '</span>';
  });
  if (!ctx) return;
  const checks = [{ assertion: 'table_sum_equals', target: 'css=.row', summary_target: 'css=#total', value_kind: 'integer', timeout_seconds: 1,
    pagination: { next_page_target: 'css=#next', total_count_target: 'css=#count', mode: 'auto_detect' } }];
  const id = await ctx.pass('/table', checks);
  assert.match((await ctx.runExport(id)).stdout, /PASS/);
  mode = 'wrong';
  const mismatch = await ctx.run('/table', checks);
  assert.equal(mismatch.body.runs[0].status, 'Fail');
  mode = 'paged';
  const page2 = await fetch(ctx.url + '/table?page=2');
  assert.match(await page2.text(), /class="row">8/);
  const partial = await ctx.run('/table', checks);
  assert.equal(partial.body.runs[0].status, 'Blocked', JSON.stringify(partial.body));
  assert.deepEqual(partial.body.published_ids, []);
  const status = (await ctx.cli(['run-status', partial.body.run_id])).body;
  assert.notEqual(status.state.checks.business, 'pass');
  await assert.rejects(ctx.runExport(id), /未验证|跳过|未加载/);
});
