import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixtures/cli-regression-project.mjs';

test('CLI-027: an exact empty-array schema accepts [] and rejects a nonempty response', async (t) => {
  const { pass, submit, requests } = await fixture(t, (req, res) => res.end(req.url === '/empty' ? '[]' : '["item"]'));
  for (const schema of [{ type: 'array', maxItems: 0 }, { const: [] }]) {
    const assertions = { status: 200, schema };
    await pass({ path: '/empty', assertions });
    const different = await submit({ path: '/one', assertions });
    assert.equal(different.code, 1, JSON.stringify(different.body));
    assert.equal(different.body.runs[0].status, 'Fail');
    assert.deepEqual(different.body.published_ids, []);
  }
  assert.deepEqual(requests, ['/empty', '/one', '/empty', '/one']);
});
