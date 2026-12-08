import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixtures/cli-regression-project.mjs';

test('CLI-046: structured JSON assertion failures show both differing values in the CLI receipt', async (t) => {
  const { submit } = await fixture(t, (_req, res) => res.end('{"order":{"status":"closed","units":1}}'));
  for (const [pointer, wanted] of [['/order/status', 'pending'], ['/order', { status: 'pending', units: 2 }]]) {
    const r = await submit({ assertions: { status: 200, json_equals: { [pointer]: wanted } } });
    assert.equal(r.body.runs[0].status, 'Fail');
    const reason = Object.values(r.body.unpublished)[0];
    assert.match(reason, /pending/);
    assert.match(reason, /closed/);
    assert.doesNotMatch(reason, /\[object Object\]/);
    assert.deepEqual(r.body.published_ids, []);
  }
});
