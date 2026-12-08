import assert from 'node:assert/strict';
import test from 'node:test';
import { uiProject } from './fixtures/cli-ui-regression.mjs';

test('CLI-044: a nested image contributes its alt text to the button accessible name', async (t) => {
  const ctx = await uiProject(t, () => `<!doctype html><body>
    <output id="result">ready</output>
    <button onclick="result.value='plain'">Plain</button>
    <button onclick="result.value='icon'"><span><img alt="Add to cart"></span></button>
    <button onclick="result.value='mix'">Save <img alt="draft"><span aria-hidden="true">wrong</span></button>
    <button aria-label="Archive" onclick="result.value='label'"><img alt="fallback"></button>`);
  if (!ctx) return;
  const run = (name, value) => ctx.pass('/', [{ assertion: 'text', target: 'css=#result', expected: value, timeout_seconds: 1 }],
    [{ action: 'click', target: { by: 'role', role: 'button', name }, timeout_seconds: 1 }]);
  await run('Plain', 'plain');
  await run('Archive', 'label');
  const id = await run('Add to cart', 'icon');
  assert.match((await ctx.runExport(id)).stdout, /PASS/);
  await run('Save draft', 'mix');
});
