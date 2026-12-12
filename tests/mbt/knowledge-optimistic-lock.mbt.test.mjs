import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runTearHost } from '../support/tear-runner.mjs';

const HOST_FILE = 'tests/mbt/knowledge-optimistic-lock.host.mjs';

describe('Layer 3 Tear MBT — Knowledge {file_id} HTTP optimistic concurrency & planted-bug verification', () => {
  it('passes 35 concurrent HTTP trials on ID-addressed knowledge endpoints', () => {
    const res = runTearHost(HOST_FILE, { runs: 35 });
    assert.equal(res.status, 0, `Tear HTTP MBT failed:\n${res.stdout}\n${res.stderr}`);
    assert.equal(res.report?.status, 'pass');
  });

  it('catches and shrinks planted stale-overwrite lost-update race, replays --twice, and passes --fixed', () => {
    const buggy = runTearHost(HOST_FILE, { runs: 40, plantBug: true });
    assert.equal(buggy.status, 1, 'Expected planted stale-overwrite HTTP race to be caught by Tear');
    assert.equal(buggy.report?.failure?.kind?.kind, 'assert');
    assert.equal(buggy.report?.failure?.kind?.name, 'no-lost-concurrent-update');

    const replayToken = buggy.report?.failure?.replayToken;
    assert.match(String(replayToken), /^tpbt1_/);

    const twice = runTearHost(HOST_FILE, { plantBug: true, replay: replayToken, twice: true });
    assert.equal(twice.status, 1, `Expected deterministic replay --twice failure:\n${twice.stdout}\n${twice.stderr}`);
    assert.equal(twice.report?.reproducedFailure, true);

    const fixed = runTearHost(HOST_FILE, { replay: replayToken, fixed: true });
    assert.equal(fixed.status, 0, `Expected fixed {file_id} optimistic lock to pass shrunk counterexample:\n${fixed.stdout}\n${fixed.stderr}`);
    assert.equal(fixed.report?.status, 'pass');
  });
});
