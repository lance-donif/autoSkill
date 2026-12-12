import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runTearHost } from '../support/tear-runner.mjs';

const HOST_FILE = 'tests/mbt/delivery-outbox.host.mjs';

describe('Layer 3 Tear MBT — Host delivery outbox concurrency & planted-bug verification', () => {
  it('passes 50 concurrent state-machine trials on real SQLite deliveries', () => {
    const res = runTearHost(HOST_FILE, { runs: 50 });
    assert.equal(res.status, 0, `Tear MBT failed:\n${res.stdout}\n${res.stderr}`);
    assert.equal(res.report?.status, 'pass');
  });

  it('catches and shrinks planted double-claim race, replays identically --twice, and passes --fixed', () => {
    const buggy = runTearHost(HOST_FILE, { runs: 50, plantBug: true });
    assert.equal(buggy.status, 1, 'Expected planted double-claim bug to be caught by Tear');
    assert.equal(buggy.report?.failure?.kind?.kind, 'assert');
    assert.equal(buggy.report?.failure?.kind?.name, 'single-lease-holder');

    const replayToken = buggy.report?.failure?.replayToken;
    assert.match(String(replayToken), /^tpbt1_/);

    const twice = runTearHost(HOST_FILE, { plantBug: true, replay: replayToken, twice: true });
    assert.equal(twice.status, 1, `Expected deterministic replay --twice failure:\n${twice.stdout}\n${twice.stderr}`);
    assert.equal(twice.report?.reproducedFailure, true);

    const fixed = runTearHost(HOST_FILE, { replay: replayToken, fixed: true });
    assert.equal(fixed.status, 0, `Expected fixed production code to pass shrunk counterexample:\n${fixed.stdout}\n${fixed.stderr}`);
    assert.equal(fixed.report?.status, 'pass');
  });
});
