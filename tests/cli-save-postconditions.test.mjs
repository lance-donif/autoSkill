import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixtures/cli-regression-project.mjs';

test('CLI-051: a documented asynchronous postcondition is stored, survives metadata edits, and actually runs', async (t) => {
  let settled = true;
  const { cli, pass, requests } = await fixture(t, (req, res) => {
    if (req.url === '/action') { res.statusCode = 202; res.end('{"accepted":true}'); }
    else res.end(JSON.stringify({ settled }));
  });
  const [action] = (await pass({ path: '/action', assertions: { status: 202, json_equals: { '/accepted': true } } })).published_ids;
  const [verify] = (await pass({ path: '/settled', depends_on: [action], assertions: { status: 200, json_equals: { '/settled': true } } })).published_ids;
  const args = ['case', 'submit', 'qa', '--file', '-', '--update', action, '--wait', '30'];
  const bound = await cli([...args, '--update-expected'], { kind: 'api', title: '请求必须完成', extensions: { postconditions: [verify] } });
  assert.equal(bound.code, 0, JSON.stringify(bound.body));
  assert.deepEqual((await cli(['cases', 'qa', '--case', action])).body.case.extensions.postconditions, [verify]);
  const renamed = await cli(args, { kind: 'api', title: '更新显示名称' });
  assert.equal(renamed.code, 0, JSON.stringify(renamed.body));
  assert.deepEqual((await cli(['cases', 'qa', '--case', action])).body.case.extensions.postconditions, [verify]);
  const run = () => cli(['run', 'qa', '--case', action]);
  assert.equal((await run()).body.status, 'Pass');
  settled = false;
  const start = requests.length;
  const failed = await run();
  assert.equal(failed.body.status, 'Fail', JSON.stringify(failed.body));
  assert.ok(failed.body.results.some((row) => row.case_id === verify && row.status === 'Fail'));
  assert.deepEqual(requests.slice(start), ['/action', '/settled']);
});
