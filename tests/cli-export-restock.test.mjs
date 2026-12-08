import assert from 'node:assert/strict';
import test from 'node:test';
import { uiProject } from './fixtures/cli-ui-regression.mjs';

test('CLI-050: exported recovery checks the actual stock after the restock click', async (t) => {
  let broken = false;
  const ctx = await uiProject(t, () => {
    const afterClick = broken ? '' : 'document.querySelector(\'#stock\').textContent=\'2\';';
    return '<button id="go" onclick="document.querySelector(\'#result\').textContent=\'done\'">读取</button><output id="result"></output>'
      + '<span id="stock">0</span><button id="restock" onclick="' + afterClick + 'fetch(\'/clicked\')">补货</button>';
  });
  if (!ctx) return;
  assert.equal((await ctx.cli(['project', 'update', 'qa', '--timeout', '2'])).code, 0);
  const saved = await ctx.cli(['case', 'submit', 'qa', '--file', '-', '--wait', '30', '--headless'], {
    kind: 'ui', no_login: true, title: '库存回读', start_url: '/stock', steps: ['读取及补充商品库存'], expected: '补充后达到最低库存', source: '模拟规范',
    actions: [ctx.click], assertions: [{ assertion: 'text', target: 'css=#result', expected: 'done', timeout_seconds: 1 }],
    ensure_ready: { enabled: true, stock_target: 'css=#stock', min_stock: 1, restock_actions: [{ action: 'click', target: 'css=#restock', timeout_seconds: 2 }] },
  });
  assert.equal(saved.code, 0, JSON.stringify(saved.body));
  const id = saved.body.published_ids[0];
  assert.match((await ctx.runExport(id)).stdout, /PASS/);
  broken = true;
  const bad = await ctx.cli(['run', 'qa', '--case', id, '--headless']);
  assert.notEqual(bad.code, 0);
  assert.match(JSON.stringify(bad.body.results), /库存仍不足/);
  const before = ctx.requests.length;
  await assert.rejects(ctx.runExport(id), /库存仍不足/);
  assert.ok(ctx.requests.slice(before).includes('/clicked'));
});
