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

const HOST_FILE = 'tests/mbt/testing-lifecycle.host.mts';

void describe('Layer 3 Tear MBT — 9-State Testing Lifecycle, Multi-Task Isolation & Design-Before-Execution Gate', () => {
  void it('passes 40 randomized 9-state lifecycle traces covering multi-task isolation, incremental rollback, and stale evidence invalidation', () => {
    const res = runTearHost(HOST_FILE, { runs: 40 });
    const report = res.report as TearReport | null;
    assert.equal(res.status, 0, `Tear Lifecycle MBT failed:\n${res.stdout}\n${res.stderr}`);
    assert.equal(report?.status, 'pass');
  });

  void it('catches planted bypass of design-before-execution gate, replays --twice deterministically, and passes --fixed', () => {
    const buggy = runTearHost(HOST_FILE, { runs: 40, plantBug: true });
    const buggyReport = buggy.report as TearReport | null;
    assert.equal(buggy.status, 1, 'Expected planted design-gate bypass to be caught by Tear');
    assert.equal(buggyReport?.failure?.kind?.kind, 'assert');
    assert.equal(buggyReport?.failure?.kind?.name, 'no-execution-before-design-freeze');

    const replayToken = buggyReport?.failure?.replayToken;
    assert.match(String(replayToken), /^tpbt1_/);

    const twice = runTearHost(HOST_FILE, { plantBug: true, replay: replayToken, twice: true });
    const twiceReport = twice.report as TearReport | null;
    assert.equal(twice.status, 1, `Expected deterministic replay --twice failure:\n${twice.stdout}\n${twice.stderr}`);
    assert.equal(twiceReport?.reproducedFailure, true);

    const fixed = runTearHost(HOST_FILE, { replay: replayToken, fixed: true });
    const fixedReport = fixed.report as TearReport | null;
    assert.equal(fixed.status, 0, `Expected fixed lifecycle gate to pass shrunk counterexample:\n${fixed.stdout}\n${fixed.stderr}`);
    assert.equal(fixedReport?.status, 'pass');
  });
});
