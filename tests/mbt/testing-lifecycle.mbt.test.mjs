import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runTearHost } from '../support/tear-runner.mjs';

const HOST_FILE = 'tests/mbt/testing-lifecycle.host.mjs';

describe('Layer 3 Tear MBT — 9-State Testing Lifecycle, Multi-Task Isolation & Design-Before-Execution Gate', () => {
  it('passes 40 randomized 9-state lifecycle traces covering multi-task isolation, incremental rollback, and stale evidence invalidation', () => {
    const res = runTearHost(HOST_FILE, { runs: 40 });
    assert.equal(res.status, 0, `Tear Lifecycle MBT failed:\n${res.stdout}\n${res.stderr}`);
    assert.equal(res.report?.status, 'pass');
  });

  it('catches planted bypass of design-before-execution gate, replays --twice deterministically, and passes --fixed', () => {
    const buggy = runTearHost(HOST_FILE, { runs: 40, plantBug: true });
    assert.equal(buggy.status, 1, 'Expected planted design-gate bypass to be caught by Tear');
    assert.equal(buggy.report?.failure?.kind?.kind, 'assert');
    assert.equal(buggy.report?.failure?.kind?.name, 'no-execution-before-design-freeze');

    const replayToken = buggy.report?.failure?.replayToken;
    assert.match(String(replayToken), /^tpbt1_/);

    const twice = runTearHost(HOST_FILE, { plantBug: true, replay: replayToken, twice: true });
    assert.equal(twice.status, 1, `Expected deterministic replay --twice failure:\n${twice.stdout}\n${twice.stderr}`);
    assert.equal(twice.report?.reproducedFailure, true);

    const fixed = runTearHost(HOST_FILE, { replay: replayToken, fixed: true });
    assert.equal(fixed.status, 0, `Expected fixed lifecycle gate to pass shrunk counterexample:\n${fixed.stdout}\n${fixed.stderr}`);
    assert.equal(fixed.report?.status, 'pass');
  });
});
