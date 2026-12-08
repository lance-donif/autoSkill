import assert from 'node:assert/strict';
import test from 'node:test';
import { uiProject } from './fixtures/cli-ui-regression.mjs';

test('CLI-030: a malformed decimal cannot publish a passing business formula', async (t) => {
  const ctx = await uiProject(t, () => '<button id="go" onclick="this.textContent=\'done\'">开始</button><output id="sum">3.2</output>');
  if (!ctx) return;
  const check = (expression) => [{ assertion: 'formula_equals', target: 'css=#sum', expression, value_kind: 'currency', tolerance: 0, timeout_seconds: 1 }];
  const good = await ctx.pass('/formula', check('1.2 + 2'));
  assert.match((await ctx.runExport(good)).stdout, /PASS/);
  for (const expr of ['2.2 + 2', '1.2.9 + 2']) {
    const r = await ctx.run('/formula', check(expr));
    assert.equal(r.code, 1, JSON.stringify(r.body));
    assert.deepEqual(r.body.published_ids, []);
  }
});
