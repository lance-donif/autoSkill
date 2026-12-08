import assert from 'node:assert/strict';
import test from 'node:test';
import { uiProject } from './fixtures/cli-ui-regression.mjs';

test('CLI-052: an ordinary action cannot alter a disabled checkbox to publish a pass', async (t) => {
  const ctx = await uiProject(t, (url) => {
    const box = '<input type="checkbox" id="theme" ' + (url.pathname === '/off' ? 'disabled' : '') + (url.pathname === '/off-checked' ? ' disabled checked' : '') + '>';
    if (url.pathname === '/fieldset') return '<fieldset disabled><legend>Theme</legend>' + box + '</fieldset>';
    if (url.pathname === '/legend') return '<fieldset disabled><legend>Theme ' + box + '</legend></fieldset>';
    return box;
  });
  if (!ctx) return;
  const testBox = (path, action, expected) => ctx.run(path,
    [{ assertion: 'checked', target: 'css=#theme', expected, timeout_seconds: 1 }],
    [{ action, target: 'css=#theme', timeout_seconds: 1 }]);
  for (const p of ['/on', '/legend']) {
    const ok = await testBox(p, 'check', true);
    assert.equal(ok.code, 0, JSON.stringify(ok.body));
    assert.equal(ok.body.published_ids.length, 1);
  }
  for (const [p, op, expected] of [['/off', 'check', true], ['/off-checked', 'uncheck', false], ['/fieldset', 'check', true]]) {
    const bad = await testBox(p, op, expected);
    assert.notEqual(bad.code, 0, 'ordinary control was incorrectly operable: ' + p);
    assert.deepEqual(bad.body.published_ids, []);
    assert.match(JSON.stringify(bad.body.unpublished), /操作超时|动作未能完成/);
  }
});
