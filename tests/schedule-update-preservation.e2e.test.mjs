import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixtures/cli-regression-project.mjs';

test('CLI-060: an equivalent interval in reordered JSON must not move the next due time', async (t) => {
  const { cli, requests } = await fixture(t);
  const args = ['schedule', 'create', '--file', '-'];
  const first = await cli(args, { project_id: 'qa', title: '首次定时任务', rule: { kind: 'interval', minutes: 120 } });
  assert.equal(first.code, 0, JSON.stringify(first.body));
  const update = ['schedule', 'update', first.body.id, '--file', '-'];
  const normal = await cli(update, { title: '仅改标题' });
  assert.equal(normal.code, 0);
  assert.equal(normal.body.next_due, first.body.next_due);
  const equivalent = await cli(update, { title: '重排字段但规则不变', rule: { minutes: 120, kind: 'interval' } });
  assert.equal(equivalent.code, 0);
  assert.equal(equivalent.body.title, '重排字段但规则不变');
  const changed = await cli(update, { rule: { minutes: 180, kind: 'interval' } });
  assert.equal(changed.code, 0);
  assert.ok(Date.parse(changed.body.next_due) > Date.parse(first.body.next_due));
  assert.deepEqual(requests, []);
  assert.equal(equivalent.body.next_due, first.body.next_due);
});

test('CLI-061: paused tasks reject the same impossible clock as enabled tasks and remain resumable', async (t) => {
  const { cli, requests } = await fixture(t);
  const rule = { kind: 'daily', time: '09:00', timezone: 'UTC' };
  const made = await cli(['schedule', 'create', '--file', '-'], { project_id: 'qa', title: '模拟每天巡检', rule });
  assert.equal(made.code, 0);
  const id = made.body.id;
  const change = ['schedule', 'update', id, '--file', '-'];
  const invalid = { ...rule, time: '25:77' };
  assert.equal((await cli(change, { rule: invalid })).code, 2, 'enabled task rejects the impossible time');
  assert.equal((await cli(['schedule', 'pause', id])).body.enabled, false);
  const rejected = await cli(change, { rule: invalid });
  const stored = await cli(['schedule', 'show', id]);
  assert.equal(rejected.code, 2, JSON.stringify(rejected.body));
  assert.deepEqual(stored.body.rule, rule);
  assert.equal(stored.body.next_due, null);
  const edit = await cli(change, { rule: { ...rule, time: '10:00' } });
  assert.equal(edit.code, 0);
  assert.equal(edit.body.next_due, null);
  const resumed = await cli(['schedule', 'resume', id]);
  assert.equal(resumed.code, 0);
  assert.equal(resumed.body.rule.time, '10:00');
  assert.ok(resumed.body.next_due);
  assert.deepEqual(requests, []);
});
