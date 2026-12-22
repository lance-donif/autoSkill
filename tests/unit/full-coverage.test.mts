import assert from 'node:assert/strict';
import test from 'node:test';
import { assessScope } from '../../skills/autoskill/app/autoskill/reporting.mts';

const recorded = { kind: 'ui', id: 'TC-UI-001', module: '搜索', preconditions: '用户已登录', steps: ['搜索有效商品'], expected: '仅显示匹配商品',
  extensions: { automation: { assertions: [{ assertion: 'visible' }] } } };
const plan = { project: 'store', can_claim_done: true, cases: [{ id: 'TC-001', status: '通过' }],
  coverage: { passed: true, measured: true, counts: { features_in_scope: 1, features_covered: 1, scenarios_in_scope: 3, scenarios_covered: 3,
    scenarios_missing_required: 0, controls_observed: 1, controls_attributed: 1, out_of_scope: 0 } } };

void test('full testing requires a matching measured scope and no missing or excluded scenarios', () => {
  const assess = (sheet: Parameters<typeof assessScope>[2]) => assessScope('store', [recorded], sheet).complete;
  assert.equal(assess(plan), true);
  for (const sheet of [null, {}, { ...plan, project: 'other' }, { ...plan, can_claim_done: false }, { ...plan, cases: [] }]) {
    assert.equal(assess(sheet), false);
  }
  for (const change of [{ scenarios_missing_required: 1 }, { scenarios_covered: 2 }, { controls_attributed: 0 }, { out_of_scope: 1 }]) {
    assert.equal(assess({ ...plan, coverage: { ...plan.coverage, counts: { ...plan.coverage.counts, ...change } } }), false);
  }
});

void test('green replay cannot hide missing business design or missing assertions', () => {
  for (const change of [{ module: '未分组' }, { preconditions: '待确认' }, { steps: ['待确认'] }, { expected: '' }, { extensions: {} }]) {
    const result = assessScope('store', [{ ...recorded, ...change }], plan);
    assert.equal(result.complete, false);
    assert.deepEqual(result.incomplete_ids, [recorded.id]);
  }
});
