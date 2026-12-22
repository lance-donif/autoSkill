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

const HOST_FILE = 'tests/mbt/coverage-gaps-bfs.host.mts';

void describe('Layer 3 Tear MBT — BFS Reachability (@dagrejs/graphlib Oracle) & coverage.gaps Closure FSM', () => {
  void it('passes 40 randomized BFS + gap-closure traces and deterministic --twice check', () => {
    const res = runTearHost(HOST_FILE, { runs: 40 });
    const report = res.report as TearReport | null;
    assert.equal(res.status, 0, `BFS coverage.gaps MBT failed:\n${res.stdout}\n${res.stderr}`);
    assert.equal(report?.status, 'pass');
  });

  void it('catches default --plant-bug (skip-exclusion-reason-check), replays --twice deterministically, and passes --fixed', () => {
    const buggy = runTearHost(HOST_FILE, { runs: 40, plantBug: true });
    const buggyReport = buggy.report as TearReport | null;
    assert.equal(buggy.status, 1, 'Expected planted skip-exclusion-reason-check bug to be caught');
    assert.equal(buggyReport?.failure?.kind?.kind, 'assert');
    assert.equal(buggyReport?.failure?.kind?.name, 'no-phantom-exclusion');

    const replayToken = buggyReport?.failure?.replayToken;
    assert.match(String(replayToken), /^tpbt1_/);

    const twice = runTearHost(HOST_FILE, { plantBug: true, replay: replayToken, twice: true });
    assert.equal(twice.status, 1, `Expected deterministic replay --twice failure:\n${twice.stdout}\n${twice.stderr}`);
    assert.equal((twice.report as TearReport | null)?.reproducedFailure, true);

    const fixed = runTearHost(HOST_FILE, { replay: replayToken, fixed: true });
    assert.equal(fixed.status, 0, `Expected fixed exclusion gate to pass counterexample:\n${fixed.stdout}\n${fixed.stderr}`);
    assert.equal((fixed.report as TearReport | null)?.status, 'pass');
  });

  void it('catches --bug-name drop-shadow-dom-control-from-frontier, replays --twice, and passes --fixed', () => {
    const buggy = runTearHost(HOST_FILE, { runs: 40, plantBug: 'drop-shadow-dom-control-from-frontier' });
    const buggyReport = buggy.report as TearReport | null;
    assert.equal(buggy.status, 1, 'Expected planted drop-shadow-dom-control-from-frontier bug to be caught');
    assert.equal(buggyReport?.failure?.kind?.name, 'bfs-oracle-agreement');

    const replayToken = buggyReport?.failure?.replayToken;
    assert.match(String(replayToken), /^tpbt1_/);

    const twice = runTearHost(HOST_FILE, {
      plantBug: 'drop-shadow-dom-control-from-frontier',
      replay: replayToken,
      twice: true,
    });
    assert.equal(twice.status, 1, `Expected deterministic replay --twice failure:\n${twice.stdout}\n${twice.stderr}`);
    assert.equal((twice.report as TearReport | null)?.reproducedFailure, true);

    const fixed = runTearHost(HOST_FILE, { replay: replayToken, fixed: true });
    assert.equal(fixed.status, 0, `Expected fixed shadow-DOM frontier to pass counterexample:\n${fixed.stdout}\n${fixed.stderr}`);
    assert.equal((fixed.report as TearReport | null)?.status, 'pass');
  });

  void it('catches --bug-name keep-stale-evidence-after-dom-mutation, replays --twice, and passes --fixed', () => {
    const buggy = runTearHost(HOST_FILE, { runs: 40, plantBug: 'keep-stale-evidence-after-dom-mutation' });
    const buggyReport = buggy.report as TearReport | null;
    assert.equal(buggy.status, 1, 'Expected planted keep-stale-evidence-after-dom-mutation bug to be caught');
    assert.equal(buggyReport?.failure?.kind?.name, 'stale-evidence-invalidation');

    const replayToken = buggyReport?.failure?.replayToken;
    assert.match(String(replayToken), /^tpbt1_/);

    const twice = runTearHost(HOST_FILE, {
      plantBug: 'keep-stale-evidence-after-dom-mutation',
      replay: replayToken,
      twice: true,
    });
    assert.equal(twice.status, 1, `Expected deterministic replay --twice failure:\n${twice.stdout}\n${twice.stderr}`);
    assert.equal((twice.report as TearReport | null)?.reproducedFailure, true);

    const fixed = runTearHost(HOST_FILE, { replay: replayToken, fixed: true });
    assert.equal(fixed.status, 0, `Expected fixed stale invalidation to pass counterexample:\n${fixed.stdout}\n${fixed.stderr}`);
    assert.equal((fixed.report as TearReport | null)?.status, 'pass');
  });
});
