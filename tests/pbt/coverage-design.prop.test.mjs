import assert from 'node:assert/strict';
import { describe } from 'node:test';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import * as coverageEngine from '../../skills/autoskill/app/autoskill/coverage/index.mjs';
import * as designEngine from '../../skills/autoskill/app/autoskill/design/index.mjs';
import * as inventoryDedup from '../../skills/autoskill/app/autoskill/inventory/deduplicate.mjs';
import * as regression from '../../skills/autoskill/app/autoskill/regression/index.mjs';

describe('Layer 2 PBT — Boundary, Coverage Matrix, Regression Priority, and Route Normalization Invariants', () => {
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
          case_id: cases[i].id,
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
        const history = statuses.map((status, i) => ({ case_id: cases[i].id, status }));
        const plan = regression.scheduleRegression({ cases, history });
        assert.equal(plan.queue.length, cases.length);

        const rankOf = { last_failed: 0, last_blocked: 1, direct_impact: 2, transitive_impact: 3, core_regression: 4, remaining_replay: 5 };
        let prevRank = -1;
        for (const item of plan.queue) {
          const rank = rankOf[item.tier] ?? 5;
          assert.ok(rank >= prevRank, `tier order violated: ${item.tier} after rank ${prevRank}`);
          prevRank = rank;
        }
      },
    ).withOptions({ maxRuns: 60 }),
  );
});
