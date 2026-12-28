// Negate the postconditions over unbounded integers; SAT and unknown both fail.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const { init } = createRequire(resolve(process.env.TASK_TOOLS, 'package.json'))('z3-solver');
const z3 = await init();
const { Bool, Int, And, Or, Not, If, Solver } = new z3.Context('task');
const revision = Int.const('revision'), expected = Int.const('expected');
const minutes = Int.const('minutes'), old = Int.const('old');
const enabled = Bool.const('enabled');
const valid = m => And(m.ge(1), m.le(525600));
const accepted = And(expected.eq(revision), valid(minutes));
const next = If(accepted, revision.add(1), revision);
const stored = If(accepted, minutes, old);
const due = If(accepted, enabled, Bool.const('oldDue'));
const checks = {
  valid_preserved: And(valid(old), Not(valid(stored))),
  stale_mutation: And(expected.neq(revision), Or(stored.neq(old), next.neq(revision))),
  disabled_invalid_write: And(Not(enabled), Not(valid(minutes)), next.neq(revision)),
  disabled_armed: And(accepted, Not(enabled), due),
  same_revision_accepted_twice: And(accepted, expected.eq(next)),
};
for (const [name, violation] of Object.entries(checks)) {
  const solver = new Solver();
  solver.add(violation);
  const verdict = await solver.check();
  if (verdict === 'sat') console.error(solver.model().toString());
  assert.equal(verdict, 'unsat', name);
  console.log('Z3', name, verdict);
}
