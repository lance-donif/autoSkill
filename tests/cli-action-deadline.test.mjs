import assert from 'node:assert/strict';
import test from 'node:test';
import { uiProject } from './fixtures/cli-ui-regression.mjs';

test('CLI-053: the double-click waits for actionability only within its configured deadline', async (t) => {
  let delay = 0;
  const ctx = await uiProject(t, () => `<button id="start" onclick="setTimeout(()=>go.disabled=false,${delay})">Arm</button>
    <button id="go" disabled ondblclick="result.value='opened'">Preview</button><output id="result">ready</output>`);
  if (!ctx) return;
  const run = (budget) => ctx.run('/', [{ assertion: 'text', target: 'css=#result', expected: 'opened', timeout_seconds: 1 }],
    [{ action: 'click', target: 'css=#start', timeout_seconds: 1 },
      { action: 'dblclick', target: 'css=#go', ...(budget === undefined ? {} : { timeout_seconds: budget }) }]);
  assert.equal((await ctx.cli(['project', 'update', 'qa', '--timeout', '1'])).code, 0);
  const ready = await run(1);
  assert.equal(ready.code, 0, JSON.stringify(ready.body));
  delay = 1800;
  const generous = await run(4);
  assert.equal(generous.code, 0, JSON.stringify(generous.body));
  for (const budget of [1, undefined]) {
    const bad = await run(budget);
    assert.notEqual(bad.code, 0, 'double-click must not fire after the step/project deadline');
    assert.deepEqual(bad.body.published_ids, []);
    assert.match(JSON.stringify(bad.body.unpublished), /操作超时|动作未能完成/);
  }
  delay = 30000;
  const bad = await run(1);
  assert.notEqual(bad.code, 0);
  const runId = bad.body.run_id;
  const detail = await ctx.cli(['run-status', runId]);
  assert.equal(detail.code, 0, JSON.stringify(detail.body));
  const maxMs = Math.max(...detail.body.results.map((r) => r.ms));
  assert.ok(maxMs >= 650 && maxMs < 4500, '1s disabled action took ' + maxMs + 'ms');
  delay = 1400;
  await assert.rejects(ctx.runExport(ready.body.published_ids[0]), /Timeout/);
});
