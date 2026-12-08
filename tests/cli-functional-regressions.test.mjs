import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { loadWorkbook } from '../skills/autoskill/app/autoskill/xlsx.mjs';
import { fixture } from './fixtures/cli-regression-project.mjs';

test('CLI-022: a kind filter cannot turn a missing explicit case into a partial passing replay', async (t) => {
  const { cli, pass, requests } = await fixture(t);
  const [id] = (await pass()).published_ids;
  const missing = 'TC-API-999';
  const control = await cli(['run', 'qa', '--case', id, '--kind', 'api']);
  assert.equal(control.body.status, 'Pass');
  const before = requests.length;
  for (const filter of [[], ['--kind', 'api']]) {
    const selected = await cli(['run', 'qa', '--case', id, '--case', missing, ...filter]);
    assert.equal(selected.code, 2);
    assert.ok(selected.body.error?.includes(missing));
    assert.equal(selected.body.run_id, undefined);
  }
  assert.equal(requests.length, before);
});

test('CLI-007: extracting a JSON root distinguishes valid null from non-JSON text', async (t) => {
  const { pass, submit } = await fixture(t, (req, res) => {
    res.setHeader('X-Sample', 'green');
    if (req.url === '/text') res.setHeader('Content-Type', 'text/plain');
    res.end(req.url === '/text' ? 'this is text' : 'null');
  });
  const extract = { extract: { payload: '' }, assertions: { status: 200, header_contains: { 'X-Sample': 'green' } } };
  await pass({ ...extract, path: '/null' });
  const actual = await submit({ ...extract, path: '/text' });
  assert.equal(actual.code, 1, JSON.stringify(actual.body));
  assert.equal(actual.body.runs[0].status, 'Fail');
  assert.deepEqual(actual.body.published_ids, []);
});

test('CLI-009: an explicitly absent task cannot return the active design workbook', async (t) => {
  const { cli } = await fixture(t);
  const written = await cli(['plan', 'write', 'qa', '--file', '-', '--expected-cases', '1'], {
    features: [{ id: 'F01', module: '查询', name: '查询条目', kind: 'input', controls: ['名称'], scenarios: [
      { id: 'F01-S1', type: '正常', name: '查询存在条目' }, { id: 'F01-S2', type: '无效', name: '查询不存在条目' },
    ] }],
    cases: [{ id: 'TC-001', scenario: 'F01-S1', covers: ['F01-S1', 'F01-S2'], module: '查询',
      title: '查询条目', priority: 'P1', preconditions: '已进入查询页', steps: ['1. 输入条目名称', '2. 点击查询'], expected: ['1. 返回匹配结果或无结果提示'] }],
    out_of_scope: [],
  });
  assert.equal(written.code, 0, JSON.stringify(written.body));
  const known = written.body.task_id;
  assert.ok(known);
  for (const opts of [[], ['--task-id', known]]) {
    const good = await cli(['plan', 'show', 'qa', ...opts]);
    assert.equal(good.body.task_id, known);
  }
  const missing = 'plan-' + '0'.repeat(32);
  const bad = await cli(['plan', 'show', 'qa', '--task-id', missing]);
  assert.equal(bad.code, 2);
  assert.ok(bad.body.error?.includes(missing));
  assert.equal(bad.body.task_id, undefined);
});

test('CLI-015: run-status and --brief do not count an unsent request as executed', async (t) => {
  const { cli, pass, submit, requests } = await fixture(t);
  const good = await pass();
  const before = requests.length;
  const blocked = await submit({ params: { color: '{{MISSING_COLOR}}' } });
  assert.equal(blocked.body.runs[0].status, 'Blocked');
  assert.equal(requests.length, before);
  for (const opts of [[], ['--brief']]) {
    const control = (await cli(['run-status', good.run_id, ...opts])).body;
    assert.equal(control.executed, 1);
    assert.equal(control.not_run, 0);
    const actual = (await cli(['run-status', blocked.body.run_id, ...opts])).body;
    assert.equal(actual.total, 1);
    assert.equal(actual.state.outcome, 'not_run');
    assert.equal(actual.blocked, 1);
    assert.equal(actual.executed, 0);
    assert.equal(actual.not_run, 1);
  }
});

test('CLI-023: a project report writes readable Excel and Markdown on either volume', async (t) => {
  const other = process.env.AUTOSKILL_QA_SECOND_VOLUME || '/dev/shm';
  if (!existsSync(other) || statSync(other).dev === statSync(tmpdir()).dev) {
    t.skip('Set AUTOSKILL_QA_SECOND_VOLUME to a separately mounted, writable temp folder.');
    return;
  }
  const alt = mkdtempSync(join(other, 'autoskill-report-'));
  t.after(() => rmSync(alt, { recursive: true, force: true }));
  const { cli, pass, root } = await fixture(t);
  await pass({ title: '跨卷回放报告' });
  for (const target of [join(root, 'summary'), alt]) {
    const r = await cli(['report', 'qa', '--out', target]);
    assert.equal(r.code, 0, JSON.stringify(r.body));
    assert.equal(r.body.passed, 1);
    assert.ok(r.body.validation?.workbook_readable);
    for (const path of [r.body.excel, r.body.markdown]) assert.equal(dirname(resolve(path)), resolve(target));
    assert.match(readFileSync(r.body.markdown, 'utf8'), /跨卷回放报告/);
    const book = loadWorkbook(r.body.excel);
    try { assert.equal(book.getSheet('用例与结果').getCell('D2').value, '跨卷回放报告'); } finally { book.close(); }
  }
});
