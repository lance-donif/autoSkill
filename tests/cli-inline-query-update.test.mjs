import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixtures/cli-regression-project.mjs';

test('CLI-035: an explicit updated inline query replaces the inherited query in both replay and stored case', async (t) => {
  const { cli, pass, requests } = await fixture(t);
  const [id] = (await pass({ path: '/list?state=old' })).published_ids;
  assert.equal(requests.at(-1), '/list?state=old');
  async function update(fields, expected) {
    const r = await cli(['case', 'submit', 'qa', '--file', '-', '--wait', '20', '--update', id], { kind: 'api', title: '变更筛选', ...fields });
    assert.equal(r.code, 0, JSON.stringify(r.body));
    const saved = (await cli(['cases', 'qa', '--case', id])).body.case;
    assert.deepEqual(saved.params, expected);
    return new URL(requests.at(-1), 'http://localhost').searchParams.getAll('state');
  }
  assert.deepEqual(await update({ title: '保持旧筛选' }, { state: 'old' }), ['old']);
  assert.deepEqual(await update({ path: '/list?state=new&state=next' }, { state: ['new', 'next'] }), ['new', 'next']);
  assert.deepEqual(await update({ path: '/list?state=ignored', params: { state: 'explicit' } }, { state: 'explicit' }), ['explicit']);
});
