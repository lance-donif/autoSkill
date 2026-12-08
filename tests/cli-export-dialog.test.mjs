import assert from 'node:assert/strict';
import test from 'node:test';
import { uiProject } from './fixtures/cli-ui-regression.mjs';

test('CLI-024: the exported Playwright script consumes one dialog policy and honors dismissal', async (t) => {
  const ctx = await uiProject(t, (url) => url.pathname === '/plain'
    ? '<button id="go" onclick="document.querySelector(\'#result\').textContent=\'done\'">开始</button><output id="result"></output>'
    : '<button id="go" onclick="document.querySelector(\'#result\').textContent=confirm(\'确认?\')?\'accepted\':\'dismissed\'">开始</button><output id="result"></output>');
  if (!ctx) return;
  const check = (expected) => [{ assertion: 'text', target: 'css=#result', expected, timeout_seconds: 1 }];
  const plain = await ctx.pass('/plain', check('done'));
  assert.match((await ctx.runExport(plain)).stdout, /PASS/);
  const dialog = await ctx.pass('/dialog', check('dismissed'), [{ action: 'dialog', response: 'dismiss' }, ctx.click]);
  assert.match((await ctx.runExport(dialog)).stdout, /PASS/);
});
