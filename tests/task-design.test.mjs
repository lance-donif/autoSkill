import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { design, withKnowledge } from '../skills/autoskill/scripts/design-cases.mjs';
import { start } from './support/server.mjs';

const spec = JSON.parse(readFileSync(new URL('../scripts/task-check/interval.json', import.meta.url)));
test('L4 and L9 contain every pair of levels exactly once', () => {
  for (const factors of [spec.factors, { a:[1,2,3], b:[1,2,3], c:[1,2,3], d:[1,2,3] }]) {
    const rows = design({ ...spec, factors }).filter(r => r.method.startsWith('正交'));
    const names = Object.keys(factors);
    for (const [i, a] of names.entries()) for (const b of names.slice(i + 1)) {
      for (const x of factors[a]) for (const y of factors[b]) {
        assert.equal(rows.filter(r => r.data[a] === x && r.data[b] === y).length, 1);
      }
    }
  }
  assert.throws(() => design({ ...spec, factors: { a:[1,2], b:[1,2,3] } }));
  assert.equal(design({ ...spec, min: 1, max: 1, factors: undefined }).length, 3);
});

test('generated partitions, boundary points and orthogonal rows exercise real task writes', async t => {
  const { api } = await start(t);
  await api('projects', { id: 'p', name: '演示', base_url: '' });
  const rows = design(spec);
  assert.deepEqual(rows.slice(0,7).map(r => r.data.minutes), [0,1,2,525599,525600,525601,262800]);
  assert.equal(rows.length, 11);
  for (const { id, data, expected } of rows) {
    const { minutes, enabled = false, headed = false, edit } = data;
    for (const update of edit === undefined ? [false, true] : [edit]) {
      const task = { id: id + Number(update), project_id: 'p', title: '巡检' };
      if (update) await api('tasks', task);
      const before = await api('data/export');
      const valid = minutes >= 1 && minutes <= 525600;
      assert.equal(expected, valid ? spec.accept : spec.reject);
      const body = { enabled, headed, rule: { kind: 'interval', minutes } };
      const code = valid ? 200 : 400;
      const result = update ? await api('tasks/' + task.id, { ...body, expected_revision: 1 }, code, 'PATCH')
        : await api('tasks', { ...task, ...body }, code);
      const after = await api('data/export');
      if (!valid) {
        assert.equal(result.error, 'invalid_task_rule');
        assert.deepEqual(after, before);
        continue;
      }
      assert.equal(after.revision, before.revision + 1);
      assert.deepEqual(after.tasks.find(r => r.id === task.id), result);
      assert.equal(result.rule.minutes, minutes);
      assert.equal(result.rule_text, '每 ' + minutes + ' 分钟');
      assert.equal(result.enabled, enabled);
      assert.equal(result.headed, headed);
      assert.equal(Boolean(result.next_due), enabled);
    }
  }
});

test('project context adds distinct KB regression inputs, with auditable sources', async t => {
  const { api, dir } = await start(t);
  await api('projects', { id: 'p', name: '演示', base_url: '' });
  const binary = resolve(process.env.AUTOSKILL_BLOOD_BIN || 'autoskill-blood');
  const context = () => JSON.parse(execFileSync(binary, ['context', 'p', dir], { encoding: 'utf8' }));
  assert.equal(withKnowledge(spec, context()).knowledge.adoption, null);
  assert.throws(() => withKnowledge(spec, { project_id: 'q', kb: [] }));
  const baseline = await api('projects/p/design/generate', {});
  for (const [id, field, value] of [['a','minutes',15], ['b','minutes',525602],
    ['duplicate','minutes',1], ['other','days',4]]) {
    await api('knowledge/upsert', { id, project_id: 'p', category: 'design-example',
      title: id, content: JSON.stringify({ field, value }) });
  }
  assert.deepEqual(await api('projects/p/design/generate', {}), baseline);
  const ctx = context();
  const result = JSON.parse(execFileSync(process.execPath,
    ['skills/autoskill/scripts/design-cases.mjs', 'scripts/task-check/interval.json', '--context'],
    { input: JSON.stringify(ctx), encoding: 'utf8' }));
  assert.deepEqual(result.knowledge, { read: 4, eligible: 3, used: ['a','b'], adoption: 0.5 });
  const derived = result.rows.filter(r => r.knowledge_id);
  assert.deepEqual(derived.map(r => r.data.minutes), [15, 525602]);
  for (const row of derived) {
    const code = row.knowledge_id === 'a' ? 200 : 400;
    const saved = await api('tasks', { id: row.id, title: row.method, project_id: 'p',
      enabled: false, rule: { kind: 'interval', minutes: row.data.minutes } }, code);
    if (code === 200) assert.equal(saved.rule.minutes, 15);
    else assert.equal(saved.error, 'invalid_task_rule');
  }
  t.diagnostic(JSON.stringify(result.knowledge));
});
