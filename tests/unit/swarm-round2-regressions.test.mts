import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { describe, it } from 'node:test';

import { automationFingerprint } from '../../skills/autoskill/app/autoskill/case-submission-design-gate.mts';
import { generateDecisionTableScenarios } from '../../skills/autoskill/app/autoskill/design/decision-table.mts';
import { outputPath } from '../../skills/autoskill/app/autoskill/recorder/screenshots.mts';
import { buildRegressionExecutionOrder } from '../../skills/autoskill/app/autoskill/regression/scheduler.mts';
import { normalize as normalizeMetricTime } from '../../skills/autoskill/app/autoskill/server/metrics.mts';
import { parseOpenApiSpec } from '../../skills/autoskill/app/autoskill/sources/openapi.mts';
import { parseRequirementsJson } from '../../skills/autoskill/app/autoskill/sources/requirements.mts';

describe('Swarm Round 2 regressions', () => {
  it('automationFingerprint distinguishes API cases with different assertion objects', () => {
    const a = automationFingerprint({
      kind: 'api',
      method: 'POST',
      path: '/api/orders',
      assertions: { status: 200, json: { ok: true } },
    });
    const b = automationFingerprint({
      kind: 'api',
      method: 'POST',
      path: '/api/orders',
      assertions: { status: 500, json: { error: 'boom' } },
    });
    assert.notEqual(a, b);
  });

  it('screenshots.outputPath rejects absolute paths outside root', () => {
    const root = mkdtempSync(join(tmpdir(), 'autoskill-shot-'));
    try {
      assert.throws(
        () => outputPath('/tmp/evil-outside.png', root),
        /输出位置必须在 autoSkill 数据目录内/,
      );
      assert.equal(outputPath('shot.png', root), resolvePath(root, 'shot.png'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('metrics.normalize rejects invalid timezone offset minutes and hours', () => {
    assert.throws(() => normalizeMetricTime('2026-01-01T00:00:00+00:99'), /时间范围格式不正确/);
    assert.throws(() => normalizeMetricTime('2026-01-01T00:00:00-05:75'), /时间范围格式不正确/);
    assert.throws(() => normalizeMetricTime('2026-01-01T00:00:00+25:00'), /时间范围格式不正确/);
    assert.equal(normalizeMetricTime('2026-01-01T00:00:00+08:00'), '2025-12-31T16:00:00.000+00:00');
  });

  it('buildRegressionExecutionOrder preserves scheduled execution_strategy and ai_calls_required', () => {
    const res = buildRegressionExecutionOrder({
      cases: [{ id: 'C1', title: 'needs repair', needs_repair: true, priority: 'P0' }],
      modelFreeOnly: false,
    }) as {
      schedule: { queue: Array<{ execution_strategy: string; ai_calls_required: boolean }> };
      execution_plan: Array<{ execution_strategy: string; ai_calls_required: boolean }>;
    };
    assert.equal(res.execution_plan[0]?.execution_strategy, res.schedule.queue[0]?.execution_strategy);
    assert.equal(res.execution_plan[0]?.ai_calls_required, res.schedule.queue[0]?.ai_calls_required);
  });

  it('generateDecisionTableScenarios clamps NaN and 0 maxCombinations', () => {
    const spec = {
      conditions: [
        { name: 'a', values: [1, 2, 3] },
        { name: 'b', values: [1, 2, 3] },
      ],
    };
    const zero = generateDecisionTableScenarios(spec, { maxCombinations: 0 }) as { scenarios: unknown[] };
    assert.equal(zero.scenarios.length, 0);
    const nanCapped = generateDecisionTableScenarios(spec, { maxCombinations: Number.NaN }) as { scenarios: unknown[] };
    assert.equal(nanCapped.scenarios.length, 9);
  });

  it('parseOpenApiSpec and parseRequirementsJson handle malformed JSON without throwing', () => {
    assert.equal((parseOpenApiSpec('{bad-json') as { count: number }).count, 0);
    assert.deepEqual(parseRequirementsJson('{bad-json'), []);
  });
});
