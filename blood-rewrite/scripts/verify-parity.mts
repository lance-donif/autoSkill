import assert from 'node:assert/strict';
import { isInside } from '../../skills/autoskill/app/autoskill/files.mts';
import { canTransition } from '../../skills/autoskill/app/autoskill/testing/lifecycle.mts';
import {
  canTransitionStability,
  ADMISSION_TYPES,
  STABILITY_GRADES,
  VALID_STABILITY_TRANSITIONS,
} from '../../skills/autoskill/app/autoskill/candidate-publication-core.mts';
import {
  normalizeExecutionStatus,
  toCanonicalExecutionLabel,
  isExecutedStatus,
} from '../../skills/autoskill/app/autoskill/coverage/evidence.mts';
import { LOCATOR_KINDS } from '../../skills/autoskill/app/autoskill/replay/ir.mts';
import { scrubKnowledgeText } from '../../skills/autoskill/app/autoskill/knowledge-sync.mts';

let passed = 0;
function check(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

// 1. files.isInside parity with autoskill_core.is_inside
check('core.is_inside parity', () => {
  assert.equal(isInside('/tmp/app', '/tmp/app'), true);
  assert.equal(isInside('/tmp/app', '/tmp/app/sub/a.txt'), true);
  assert.equal(isInside('/tmp/app', '/tmp/app/..hidden'), true);
  assert.equal(isInside('/tmp/app', '/tmp/app2/x'), false);
  assert.equal(isInside('/tmp/app', '/tmp/app/../other'), false);
  assert.equal(isInside('/tmp/app', '/tmp/app/..'), false);
});

// 2. lifecycle.canTransition parity with autoskill_lifecycle.can_transition
check('lifecycle.can_transition parity', () => {
  assert.equal(canTransition('INITIALIZED', 'DISCOVERING'), true);
  assert.equal(canTransition('INITIALIZED', 'READY'), false);
  assert.equal(canTransition('DESIGNING', 'EXECUTING'), false);
  assert.equal(canTransition('REVIEWING', 'DESIGNING'), true);
  assert.equal(canTransition('EXECUTING', 'DISCOVERING'), true);
  assert.equal(canTransition('COMPLETED', 'DISCOVERING'), false);
});

// 3. stability canonical values and intentional tightening delta
check('stability canonical values and intentional tightening delta', () => {
  assert.deepEqual(Object.values(ADMISSION_TYPES), ['readonly', 'core', 'ci_blocking', 'side_effect']);
  assert.deepEqual(Object.values(STABILITY_GRADES), [
    'Draft',
    'Recorded',
    'Verified',
    'Stable',
    'Flaky',
    'Broken',
    'Blocked',
  ]);
  assert.equal(canTransitionStability('Draft', 'Stable'), false);
  assert.equal(canTransitionStability('Recorded', 'Verified'), true);
  assert.equal(canTransitionStability('Verified', 'Stable'), true);
  assert.equal(canTransitionStability('Stable', 'Draft'), false);
  // Documented intentional tightening in Blood: TS allowed Recorded/Flaky/Blocked -> Stable, Blood requires Verified first.
  assert.equal(VALID_STABILITY_TRANSITIONS.Recorded.includes('Stable'), true);
  assert.equal(VALID_STABILITY_TRANSITIONS.Flaky.includes('Stable'), true);
  assert.equal(VALID_STABILITY_TRANSITIONS.Blocked.includes('Stable'), true);
});

// 4. evidence status normalization parity
check('evidence.normalize_status parity', () => {
  assert.equal(normalizeExecutionStatus('ok'), 'pass');
  assert.equal(normalizeExecutionStatus('通过'), 'pass');
  assert.equal(normalizeExecutionStatus('permission_denied'), 'blocked');
  assert.equal(normalizeExecutionStatus('pass_with_fail'), 'fail');
  assert.equal(normalizeExecutionStatus('weird_status'), 'unverified');
  assert.equal(normalizeExecutionStatus(''), 'not_run');
  assert.equal(toCanonicalExecutionLabel('pass'), 'passed');
  assert.equal(isExecutedStatus('pass'), true);
  assert.equal(isExecutedStatus('fail'), true);
  assert.equal(isExecutedStatus('blocked'), false);
});

// 5. replay IR locator priority parity
check('replay_ir.locator_priority parity', () => {
  assert.deepEqual([...LOCATOR_KINDS], ['testid', 'role', 'label', 'placeholder', 'text', 'css', 'xpath']);
});

// 6. knowledge scrub parity + documented TS regex-order leak bug
check('knowledge.scrub_text parity and documented TS Bearer leak', () => {
  const scrubbedSecret = scrubKnowledgeText('{{SECRET:ERP_PASS}}\nline2', 600);
  assert.ok(!scrubbedSecret.includes('ERP_PASS'));
  assert.ok(!scrubbedSecret.includes('\n'));

  const scrubbedStandaloneBearer = scrubKnowledgeText('Bearer eyJhbGciOiJIUzI1NiJ9.test', 600);
  assert.ok(!scrubbedStandaloneBearer.includes('eyJhbGciOiJIUzI1NiJ9.test'));

  // REAL TS BUG (knowledge-sync.mts:38-39):
  // SECRET_PATTERNS[0] replaces "Authorization: Bearer" with "[REDACTED]", erasing "Bearer"
  // so SECRET_PATTERNS[1] never matches the trailing JWT token!
  const scrubbedHeader = scrubKnowledgeText('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.test', 600);
  assert.equal(scrubbedHeader, '[REDACTED] eyJhbGciOiJIUzI1NiJ9.test');
});

console.log(`\nPARITY OK: ${passed}/${passed} checks passed`);
