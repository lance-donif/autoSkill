// Negate the postconditions over unbounded integers; SAT and unknown both fail.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

function loadTool(pkgName) {
  const candidates = [
    process.env.TASK_TOOLS,
    join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'autoskill-task-tools'),
    '/tmp/tools/npm',
    process.cwd(),
  ].filter(Boolean);
  for (const dir of candidates) {
    const pkgPath = resolve(dir, 'package.json');
    if (!existsSync(pkgPath)) continue;
    try {
      return createRequire(pkgPath)(pkgName);
    } catch {
      // Try next local candidate.
    }
  }
  console.error(
    `ERROR: Unable to load '${pkgName}'. TASK_TOOLS is ${process.env.TASK_TOOLS ? `'${process.env.TASK_TOOLS}'` : 'unset'}.`,
  );
  console.error(`Checked: ${candidates.join(', ')}`);
  console.error('Set TASK_TOOLS to a directory containing node_modules/' + pkgName + ' or run: bash scripts/check-tasks.sh tools --online');
  process.exit(1);
}

const { init } = loadTool('z3-solver');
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
