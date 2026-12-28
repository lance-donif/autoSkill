import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { startOperation } from '../../frontend/js/start-operation.js';
import { actions, trace } from './live.mjs';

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

const fc = loadTool('fast-check');
const seed = Number(process.env.SEED ?? 424242);
const numRuns = Number(process.env.RUNS ?? 40);
const path = process.env.REPLAY;
assert.ok(Number.isSafeInteger(seed) && Number.isSafeInteger(numRuns) && numRuns > 0);
const tasks = {
  lifecycle: fc.property(fc.array(fc.constantFrom(...actions), { minLength: 1, maxLength: 10 }),
    async ops => { await trace(ops); }),
  ...Object.fromEntries(['edit', 'invalid'].map(last => [last, fc.property(
    fc.array(fc.constantFrom('restore', 'stale', 'pause', 'enable', 'manual', 'create'))
      .map(middle => ['manual', ...middle, last]),
    async ops => { await trace(ops); },
  )])),
  async: fc.property(fc.scheduler(), fc.array(fc.record({
    key: fc.constantFrom('A', 'B'), fail: fc.boolean(),
  }), { minLength: 2, maxLength: 12 }), async (s, calls) => {
    const pending = new Map();
    const invoked = [];
    const owners = [];
    // Both call arrival and completion are scheduled. No wall-clock timing.
    const jobs = calls.map(({ key, fail }, i) => s.schedule(Promise.resolve(), 'start ' + i).then(async () => {
      const result = startOperation(key, () => {
        invoked.push(i);
        return s.schedule(Promise.resolve(i), 'finish ' + i).then(n => {
          if (fail) throw n;
          return n;
        });
      });
      const owner = pending.get(key);
      if (owner) assert.equal(result, owner);
      else {
        owners.push(i);
        pending.set(key, result);
        const done = () => pending.delete(key);
        result.then(done, done);
      }
      const value = await result.then(n => ({ n, failed: false }), n => ({ n, failed: true }));
      assert.equal(calls[value.n].key, key);
      assert.equal(value.failed, calls[value.n].fail);
      if (!owner) assert.equal(value.n, i);
    }));
    const completed = Promise.allSettled(jobs);
    await s.waitIdle();
    assert.equal(s.count(), 0);
    for (const job of await completed) if (job.status === 'rejected') throw job.reason;
    assert.deepEqual(invoked, owners);
    assert.equal(pending.size, 0);
  }),
};
const selected = process.argv[2] ? [process.argv[2]] : Object.keys(tasks);
if (path && selected.length !== 1) throw Error('REPLAY requires one property name');
for (const name of selected) {
  assert.ok(Object.hasOwn(tasks, name), name);
  console.log('fast-check', fc.__version, name, { seed, numRuns, path });
  try {
    await fc.assert(tasks[name], { seed, numRuns, ...(path ? { path, endOnFailure: true } : {}) });
    console.log('PASS', name);
  } catch (error) {
    console.error(name, error.message, error.cause ?? '');
    process.exitCode = 1;
  }
}
