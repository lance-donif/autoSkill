import assert from 'node:assert/strict';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import { planFlow } from '../../skills/autoskill/app/autoskill/flow.mts';

propTest('Flow 分组不丢失、不重复、共享上游的用例不跨账号', property(
  gen.int({ min: 1, max: 48 }), gen.int({ min: 1, max: 16 }), gen.int({ min: 1, max: 9 }),
  (n, width, groups) => {
    const api = (id: string, deps: string[] = []) => ({ id, kind: 'api', lifecycle: 'active', extensions: { depends_on: deps } });
    const inputs = Array.from({ length: n }, (_, i) => api('case' + i, ['base' + (i % groups)]));
    const cases = [...inputs, ...Array.from({ length: groups }, (_, i) => api('base' + i))];
    const selected: string[] = inputs.map(c => c.id);
    const lanes = planFlow(cases, [...selected, selected[0] ?? ''], 'api', width);
    assert.equal(lanes.length, Math.min(n, groups, width));
    assert.deepEqual(lanes.flat().sort(), selected.sort());
    for (let i = groups; i < n; i++) {
      const lane = lanes.find(l => l.includes('case' + i));
      assert.ok(lane && lane.includes('case' + (i - groups)));
    }
  }
).withOptions({ maxRuns: 100 }));
