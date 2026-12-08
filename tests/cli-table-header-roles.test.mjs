import assert from 'node:assert/strict';
import test from 'node:test';
import { uiProject } from './fixtures/cli-ui-regression.mjs';

test('CLI-045: row and column header roles honor scope and an explicit role', async (t) => {
  const ctx = await uiProject(t, () => `<!doctype html><button id="go">Read</button>
    <table><thead><tr><th scope="col">Item</th><th scope="colgroup">Measures</th><th>Notes</th></tr></thead>
    <tbody><tr><th scope="row">Order A</th><td>1</td><td>Open</td></tr>
    <tr><th scope="rowgroup">Returns</th><td>2</td></tr><tr><th role="columnheader" scope="row">Explicit</th></tr></tbody></table>`);
  if (!ctx) return;
  const text = (role, name) => ({ assertion: 'text', target: { by: 'role', role, name }, expected: name, timeout_seconds: 1 });
  await ctx.pass('/', ['Item', 'Measures', 'Notes', 'Explicit'].map((s) => text('columnheader', s)));
  const id = await ctx.pass('/', ['Order A', 'Returns'].map((s) => text('rowheader', s)));
  assert.match((await ctx.runExport(id)).stdout, /PASS/);
  const mismatch = await ctx.run('/', [text('columnheader', 'Order A')]);
  assert.notEqual(mismatch.code, 0);
  assert.deepEqual(mismatch.body.published_ids, []);
});
