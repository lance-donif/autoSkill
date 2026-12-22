import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runTearHost } from '../support/tear-runner.mts';

interface TearReport {
  status?: string;
  reproducedFailure?: boolean;
  failure?: {
    kind?: { kind?: string; name?: string };
    replayToken?: string;
  };
}

const HOST_FILE = 'tests/mbt/knowledge-optimistic-lock.host.mts';

void describe('Layer 3 Tear MBT — Knowledge {file_id} HTTP optimistic concurrency & planted-bug verification', () => {
  void it('passes 35 concurrent HTTP trials on ID-addressed knowledge endpoints', () => {
    const res = runTearHost(HOST_FILE, { runs: 35 });
    const report = res.report as TearReport | null;
    assert.equal(res.status, 0, `Tear HTTP MBT failed:\n${res.stdout}\n${res.stderr}`);
    assert.equal(report?.status, 'pass');
  });

  void it('catches and shrinks planted stale-overwrite lost-update race, replays --twice, and passes --fixed', () => {
    const buggy = runTearHost(HOST_FILE, { runs: 40, plantBug: true });
    const buggyReport = buggy.report as TearReport | null;
    assert.equal(buggy.status, 1, 'Expected planted stale-overwrite HTTP race to be caught by Tear');
    assert.equal(buggyReport?.failure?.kind?.kind, 'assert');
    assert.equal(buggyReport?.failure?.kind?.name, 'no-lost-concurrent-update');

    const replayToken = buggyReport?.failure?.replayToken;
    assert.match(String(replayToken), /^tpbt1_/);

    const twice = runTearHost(HOST_FILE, { plantBug: true, replay: replayToken, twice: true });
    const twiceReport = twice.report as TearReport | null;
    assert.equal(twice.status, 1, `Expected deterministic replay --twice failure:\n${twice.stdout}\n${twice.stderr}`);
    assert.equal(twiceReport?.reproducedFailure, true);

    const fixed = runTearHost(HOST_FILE, { replay: replayToken, fixed: true });
    const fixedReport = fixed.report as TearReport | null;
    assert.equal(fixed.status, 0, `Expected fixed {file_id} optimistic lock to pass shrunk counterexample:\n${fixed.stdout}\n${fixed.stderr}`);
    assert.equal(fixedReport?.status, 'pass');
  });
});
