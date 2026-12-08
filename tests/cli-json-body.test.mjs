import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixtures/cli-regression-project.mjs';

test('CLI-014: case submit distinguishes an explicit JSON null body from no body', async (t) => {
  const { pass } = await fixture(t, async (req, res) => {
    const data = [];
    for await (const part of req) data.push(part);
    res.end(JSON.stringify({ wire: Buffer.concat(data).toString(), type: req.headers['content-type'] || '' }));
  });
  for (const [extra, wire, type] of [
    [{}, '', ''], [{ json: false }, 'false', 'application/json'], [{ json: null }, 'null', 'application/json'],
  ]) {
    await pass({ method: 'POST', ...extra, assertions: { status: 200, json_equals: { '/wire': wire, '/type': type } } });
  }
});
