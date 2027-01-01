import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';

// Core dual-project isolation, Chinese search, delete, and 409 optimistic-lock tests
// have been migrated to Blood: see cli/verify_kb_isolation_tests.blood.
// This wrapper remains solely to invoke the JS eval harness scripts/eval-kb-metrics.mjs.

const BIN = resolve(process.env.AUTOSKILL_BLOOD_BIN || '/tmp/autoskill-bin/autoskill-blood');
const EVAL_SCRIPT = resolve(import.meta.dirname, '..', 'scripts', 'eval-kb-metrics.mjs');

test('kb-isolation: eval-kb-metrics.mjs verifies live 30-query search, zero leaks, and 4-task funnel', () => {
  const raw = execFileSync(process.execPath, [EVAL_SCRIPT], {
    env: { ...process.env, AUTOSKILL_BLOOD_BIN: BIN },
    encoding: 'utf8',
    timeout: 30000,
  });
  const report = JSON.parse(raw);

  assert.equal(report.mode, 'live_blood_bin');
  assert.equal(report.kb_eval.queries, 30);
  assert.equal(report.kb_eval.top5_hits, 30);
  assert.equal(report.kb_eval.top5_hit_rate, 1);
  assert.deepEqual(report.kb_eval.missed, []);
  assert.equal(report.kb_eval.cross_project_leaks, 0);
  assert.equal(report.kb_eval.deleted_leaks, 0);

  assert.equal(report.funnel_4_tasks.design_tasks, 4);
  assert.equal(report.funnel_4_tasks.retrieved_tasks, 3);
  assert.equal(report.funnel_4_tasks.hit_tasks, 2);
  assert.equal(report.funnel_4_tasks.adopted_tasks, 1);
  assert.equal(report.funnel_4_tasks.retrieval_rate, '3/4');
  assert.equal(report.funnel_4_tasks.hit_rate, '2/3');
  assert.equal(report.funnel_4_tasks.adoption_rate, '1/2');
  assert.equal(report.funnel_4_tasks.empty_project_unknown.status, 'unknown');
  assert.equal(report.funnel_4_tasks.empty_project_unknown.retrieval_rate, null);
  assert.equal(report.funnel_4_tasks.empty_project_unknown.hit_rate, null);
  assert.equal(report.funnel_4_tasks.empty_project_unknown.adoption_rate, null);
});
