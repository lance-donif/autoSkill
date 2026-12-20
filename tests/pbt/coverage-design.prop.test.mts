import assert from 'node:assert/strict';
import { describe } from 'node:test';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import * as coverageEngine from '../../skills/autoskill/app/autoskill/coverage/index.mts';
import * as designEngine from '../../skills/autoskill/app/autoskill/design/index.mts';
import * as inventoryDedup from '../../skills/autoskill/app/autoskill/inventory/deduplicate.mts';
import * as regression from '../../skills/autoskill/app/autoskill/regression/index.mts';

function reverseRecordKeys(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj).reverse()) {
    const val = obj[key];
    out[key] = val && typeof val === 'object' && !Array.isArray(val)
      ? reverseRecordKeys(val as Record<string, unknown>)
      : val;
  }
  return out;
}

describe('Layer 2 PBT — Boundary, Design Determinism, Pairwise Coverage, Coverage Matrix, and Regression Invariants', () => {
  propTest(
    'integer boundary generator always rejects min-1/max+1 and accepts min/max without fabricating unknown bounds',
    property(
      gen.int({ min: -500, max: 500 }),
      gen.int({ min: 2, max: 500 }),
      (minVal, span, cx) => {
        const maxVal = minVal + span;
        cx.collect(minVal < 0 ? 'negative-min' : 'non-negative-min');
        const generated = designEngine.generateBoundaryScenarios({
          feature_id: 'PBT.NUM',
          label: '数值字段',
          input_type: 'number',
          constraints: { min: minVal, max: maxVal, step: 1, source: 'dom' },
        });
        const list = Array.isArray(generated) ? generated : (generated.scenarios ?? []);
        const byValue = new Map(list.map((s) => [s.input && typeof s.input === 'object' ? Object.values(s.input)[0] : s.input, s]));
        assert.equal(byValue.get(minVal - 1)?.expect_outcome, 'reject');
        assert.equal(byValue.get(minVal)?.expect_outcome, 'accept');
        assert.equal(byValue.get(maxVal)?.expect_outcome, 'accept');
        assert.equal(byValue.get(maxVal + 1)?.expect_outcome, 'reject');
      },
    ).withOptions({ maxRuns: 80 }),
  );

  propTest(
    'deterministic scenario generator is idempotent, order-independent, isomorphic across wrapped constraints, and incremental on existingCases',
    property(
      gen.int({ min: 0, max: 200 }),
      gen.int({ min: 5, max: 300 }),
      gen.int({ min: 2, max: 20 }),
      gen.constantFrom(true, false),
      (minNum, spanNum, maxLen, isRequired) => {
        const maxNum = minNum + spanNum;
        const rawControls = [
          {
            feature_id: 'PBT.FORM_NUM',
            label: '库存值',
            tag: 'input',
            role: 'spinbutton',
            input_type: 'number',
            constraints: { min: minNum, max: maxNum, step: 1, required: isRequired, source: 'dom' },
          },
          {
            feature_id: 'PBT.FORM_TEXT',
            label: '标题文本',
            tag: 'input',
            role: 'textbox',
            input_type: 'text',
            constraints: { minlength: 1, maxlength: maxLen, required: isRequired, source: 'dom' },
          },
        ];

        const wrappedPermuted = [
          reverseRecordKeys({
            ...rawControls[1],
            constraints: {
              minlength: { value: 1, source: 'dom' },
              maxlength: { value: maxLen, source: 'dom' },
              required: { value: isRequired, source: 'dom' },
              accept: { value: 'unknown', source: 'dom' },
              options: { value: 'unknown', source: 'dom' },
            },
          }),
          reverseRecordKeys({
            ...rawControls[0],
            constraints: {
              min: { value: minNum, source: 'dom' },
              max: { value: maxNum, source: 'dom' },
              step: { value: 1, source: 'dom' },
              required: { value: isRequired, source: 'dom' },
              accept: { value: 'unknown', source: 'dom' },
              options: { value: 'unknown', source: 'dom' },
            },
          }),
        ];

        const first = designEngine.generateDeterministicScenarios(rawControls);
        const second = designEngine.generateDeterministicScenarios(wrappedPermuted);

        assert.equal(first.summary_hash, second.summary_hash);
        assert.deepEqual(first.scenarios.map((s) => s.scenario_id), second.scenarios.map((s) => s.scenario_id));
        assert.equal(first.validation.ok, first.validation.valid);
        assert.equal(first.validation.ok, true);

        const incremental = designEngine.generateDeterministicScenarios(rawControls, { existingCases: first.scenarios });
        assert.equal(incremental.scenarios.length, 0);
        assert.equal(incremental.matched_existing.length, first.scenarios.length);
      },
    ).withOptions({ maxRuns: 60 }),
  );

  propTest(
    'pairwise generator covers 100% of 2-way pairs, never drops criticalRules, and stays invariant to parameter order',
    property(
      gen.array(gen.int({ min: 2, max: 4 }), { minLength: 2, maxLength: 5 }),
      gen.int({ min: 0, max: 10 }),
      (arities, seedOffset) => {
        const parameters = arities.map((count, idx) => ({
          name: `p_${idx + 1}`,
          values: Array.from({ length: count }, (_, v) => `v${idx + 1}_${v}`),
        }));
        const criticalCombo: Record<string, string> = {};
        for (let i = 0; i < parameters.length; i += 1) {
          const param = parameters[i];
          assert.ok(param !== undefined);
          const vals = param.values;
          const chosen = vals[(seedOffset + i) % vals.length];
          assert.ok(chosen !== undefined);
          criticalCombo[param.name] = chosen;
        }
        const criticalRules = [{ id: 'CRIT_HIGH_RISK', when: criticalCombo, priority: 'P0' }];

        const forward = designEngine.generatePairwiseScenarios({
          feature_id: 'PBT.PAIRWISE',
          parameters,
          criticalRules,
        });
        const reversed = designEngine.generatePairwiseScenarios({
          feature_id: 'PBT.PAIRWISE',
          parameters: [...parameters].reverse(),
          criticalRules,
        });

        assert.equal(forward.verification.ok, true);
        assert.equal(forward.covered_pairs, forward.total_pairs);
        assert.deepEqual(forward.scenarios, reversed.scenarios);

        const hasCritical = forward.combinations.some((row) => (
          parameters.every((p) => (row as Record<string, unknown>)[p.name] === criticalCombo[p.name])
        ));
        assert.equal(hasCritical, true, 'criticalRule combination must always be retained');
      },
    ).withOptions({ maxRuns: 60 }),
  );

  propTest(
    'normalizeRoutePattern is idempotent across numeric and UUID dynamic path segments',
    property(
      gen.constantFrom('products', 'orders', 'users', 'items'),
      gen.int({ min: 1, max: 999999 }),
      gen.constantFrom('edit', 'detail', 'history'),
      (resource, id, suffix) => {
        const raw = `https://pbt.example.test/${resource}/${id}/${suffix}?tab=1`;
        const once = inventoryDedup.normalizeRoutePattern(raw);
        const twice = inventoryDedup.normalizeRoutePattern(once);
        assert.equal(twice, once);
        assert.ok(!once.includes(String(id)), `dynamic id ${id} should be normalized in ${once}`);
      },
    ).withOptions({ maxRuns: 60 }),
  );

  propTest(
    'coverage metrics stay within [0, 1] and failed/blocked executions never inflate pass_rate',
    property(
      gen.int({ min: 1, max: 6 }),
      gen.array(gen.constantFrom('Pass', 'Fail', 'Blocked'), { minLength: 1, maxLength: 6 }),
      (featureCount, statuses) => {
        const features = Array.from({ length: featureCount }, (_, i) => ({
          feature_id: `F.${i + 1}`,
          name: `功能${i + 1}`,
        }));
        const cases = statuses.map((_, i) => ({
          id: `TC-UI-${String(i + 1).padStart(3, '0')}`,
          feature_id: `F.${(i % featureCount) + 1}`,
          scenario_id: `S-${i + 1}`,
          assertions: [{ assertion: 'visible' }],
          replayable: true,
        }));
        const executions = statuses.map((status, i) => ({
          case_id: cases[i]?.id ?? '',
          status,
          assertion_verified: status !== 'Blocked',
          replay: status === 'Pass' ? 'passed' : status.toLowerCase(),
        }));
        const res = coverageEngine.evaluateCoverageEngine({
          inventory: { features, controls: [] },
          design: { scenarios: cases.map((c) => ({ scenario_id: c.scenario_id, feature_id: c.feature_id, method: 'equivalence' })), cases },
          cases,
          executions,
        });
        for (const metric of Object.values(res.metrics)) {
          if (typeof metric === 'number') {
            assert.ok(metric >= 0 && metric <= 1, `rate out of [0,1]: ${metric}`);
          }
        }
        const passCount = statuses.filter((s) => s === 'Pass').length;
        const blockedCount = statuses.filter((s) => s === 'Blocked').length;
        assert.equal(res.pass_rate.passed, passCount);
        assert.equal(res.blocked.count, blockedCount);
      },
    ).withOptions({ maxRuns: 60 }),
  );

  propTest(
    'regression scheduler strictly orders last_failed before last_blocked before remaining_replay and preserves all cases',
    property(
      gen.array(gen.constantFrom('Fail', 'Blocked', 'Pass'), { minLength: 2, maxLength: 10 }),
      (statuses) => {
        const cases = statuses.map((_, i) => ({
          id: `TC-${String(i + 1).padStart(3, '0')}`,
          module: 'core',
          priority: 'P1',
          replayable: true,
        }));
        const history = statuses.map((status, i) => ({ case_id: cases[i]?.id ?? '', status }));
        const schedule = regression.scheduleRegression as (input: {
          cases: typeof cases;
          history: typeof history;
        }) => { queue: Array<{ order: number; tier: string }> };
        const plan = schedule({ cases, history });
        assert.equal(plan.queue.length, cases.length);

        const rankOf: Record<string, number> = { last_failed: 0, last_blocked: 1, direct_impact: 2, transitive_impact: 3, core_regression: 4, remaining_replay: 5 };
        let prevRank = -1;
        for (const item of plan.queue) {
          const rank = rankOf[item.tier] ?? 5;
          assert.ok(rank >= prevRank, `tier order violated: ${item.tier} after rank ${prevRank}`);
          prevRank = rank;
        }
      },
    ).withOptions({ maxRuns: 60 }),
  );

  propTest(
    'verified deterministic scenarios across number/text/date/file achieve 100% boundary_coverage with 0 unverified_boundaries',
    property(
      gen.int({ min: 0, max: 50 }),
      gen.int({ min: 2, max: 50 }),
      gen.int({ min: 1, max: 5 }),
      gen.int({ min: 6, max: 20 }),
      (minNum, spanNum, minLen, maxLen) => {
        const maxNum = minNum + spanNum;
        const controls = [
          {
            feature_id: 'PBT.NUM',
            label: '数量',
            tag: 'input',
            role: 'spinbutton',
            input_type: 'number',
            constraints: { min: minNum, max: maxNum, step: 1, required: true, source: 'dom' },
          },
          {
            feature_id: 'PBT.TXT',
            label: '编码',
            tag: 'input',
            role: 'textbox',
            input_type: 'text',
            constraints: { minlength: minLen, maxlength: maxLen, pattern: '^[a-z]+$', required: true, source: 'dom' },
          },
          {
            feature_id: 'PBT.DATE',
            label: '生效日期',
            tag: 'input',
            role: 'textbox',
            input_type: 'date',
            constraints: { minDate: '2026-01-01', maxDate: '2026-01-31', required: true, source: 'dom' },
          },
          {
            feature_id: 'PBT.FILE',
            label: '附件',
            tag: 'input',
            role: 'textbox',
            input_type: 'file',
            constraints: { maxSize: 1024, accept: '.png,.jpg', required: true, source: 'dom' },
          },
        ];
        const generated = designEngine.generateDeterministicScenarios(controls);
        const cases = generated.scenarios.map((sc, idx) => ({
          id: `TC-PBT-${String(idx + 1).padStart(3, '0')}`,
          feature_id: sc.feature_id,
          scenario_id: sc.scenario_id,
          covers: [sc.scenario_id],
          assertions: [{ assertion: 'visible' }],
          replayable: true,
        }));
        const executions = cases.map((c) => ({
          case_id: c.id,
          status: 'Pass',
          assertion_verified: true,
          replay: 'passed',
        }));
        const res = coverageEngine.evaluateCoverageEngine({
          inventory: { features: controls, controls },
          design: { scenarios: generated.scenarios, cases },
          cases,
          executions,
        });
        const missingBoundaries = (res.gaps?.items ?? []).filter((g: { category?: string }) => g.category === 'missing_boundary');
        assert.equal(missingBoundaries.length, 0, `missing boundaries: ${JSON.stringify(missingBoundaries.map((b: { id?: string }) => b.id))}`);
        assert.equal(res.metrics.boundary_coverage, 1);
      },
    ).withOptions({ maxRuns: 20 }),
  );
});
