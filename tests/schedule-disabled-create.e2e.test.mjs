import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixtures/cli-regression-project.mjs';

test('CLI-043: create an explicitly disabled schedule without assigning a due time', async (t) => {
  const { cli, requests } = await fixture(t);
  const at = new Date(Date.now() + 3_600_000).toISOString();
  const spec = { project_id: 'qa', title: '模拟定时回归', rule: { kind: 'at', at } };
  for (const options of [{}, { enabled: true }]) {
    const control = await cli(['schedule', 'create', '--file', '-'], { ...spec, ...options });
    assert.equal(control.code, 0, JSON.stringify(control.body));
    assert.equal(control.body.enabled, true);
    assert.equal(Date.parse(control.body.next_due), Date.parse(at));
  }
  const draft = await cli(['schedule', 'create', '--file', '-'], { ...spec, enabled: false });
  assert.equal(draft.code, 0, JSON.stringify(draft.body));
  const saved = await cli(['schedule', 'show', draft.body.id]);
  assert.equal(saved.code, 0, JSON.stringify(saved.body));
  assert.deepEqual({ create: draft.body.enabled, show: saved.body.enabled, next: saved.body.next_due },
    { create: false, show: false, next: null });
  const resumed = await cli(['schedule', 'resume', draft.body.id]);
  assert.equal(resumed.body.enabled, true);
  assert.equal(Date.parse(resumed.body.next_due), Date.parse(at));
  const paused = await cli(['schedule', 'pause', draft.body.id]);
  assert.equal(paused.body.enabled, false);
  assert.equal(paused.body.next_due, null);
  assert.deepEqual(requests, []);
});
