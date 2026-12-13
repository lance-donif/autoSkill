import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { runTearHost } from '../support/tear-runner.mjs';
const ALL_MODELED_EDGES = Object.freeze([
  'lifecycle:INITIALIZED->DISCOVERING',
  'lifecycle:DISCOVERING->DESIGNING',
  'lifecycle:DESIGNING->REVIEWING',
  'lifecycle:REVIEWING->READY',
  'lifecycle:READY->EXECUTING',
  'lifecycle:EXECUTING->VERIFYING',
  'lifecycle:VERIFYING->AUDITING',
  'lifecycle:AUDITING->COMPLETED',
  'rollback:to_DESIGNING',
  'lease:acquired',
  'lease:contention_rejected',
  'lease:released',
  'submit:gate_blocked',
  'submit:created',
  'submit:idempotent_replay',
  'submit:conflict_rejected',
  'compaction:recovered',
  'bug:toggled_on',
  'bug:toggled_off',
]);

const HOST_FILE = 'tests/mbt/mock-platform-concurrency.host.mjs';

describe('Layer 3 Tear MBT — Multi-Agent Account Lease Concurrency, 9-State Gate, Idempotent Submit & Compaction Recovery', () => {
  it('passes 45 randomized traces, achieves 100% modeled transition edge coverage, and passes --twice deterministic check', () => {
    const covDir = mkdtempSync(join(tmpdir(), 'autoskill-mbt-cov-'));
    const covFile = join(covDir, 'edges.log');
    try {
      const res = runTearHost(HOST_FILE, {
        runs: 45,
        extraEnv: { MBT_COVERAGE_OUT: covFile },
      });
      assert.equal(res.status, 0, `Tear Concurrency MBT failed:\n${res.stdout}\n${res.stderr}`);
      assert.equal(res.report?.status, 'pass');
      assert.match(String(res.report?.lastReplayToken), /^tpbt1_/);
      const cleanTwice = runTearHost(HOST_FILE, { replay: res.report.lastReplayToken, twice: true });
      assert.equal(cleanTwice.status, 0, `Expected clean --twice replay to pass:\n${cleanTwice.stdout}\n${cleanTwice.stderr}`);

      assert.equal(existsSync(covFile), true, 'Expected MBT edge coverage log to be emitted');
      const covered = new Set(
        readFileSync(covFile, 'utf8')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
      );
      const missingEdges = ALL_MODELED_EDGES.filter((edge) => !covered.has(edge));
      assert.deepEqual(
        missingEdges,
        [],
        `Expected 100% modeled transition edges covered, missing: ${missingEdges.join(', ')}`,
      );
    } finally {
      rmSync(covDir, { recursive: true, force: true });
    }
  });

  it('catches default --plant-bug (double-account-lease), replays --twice deterministically, and passes --fixed', () => {
    const buggy = runTearHost(HOST_FILE, { runs: 40, plantBug: true });
    assert.equal(buggy.status, 1, 'Expected planted double-account-lease bug to be caught by Tear');
    assert.equal(buggy.report?.failure?.kind?.kind, 'assert');
    assert.equal(buggy.report?.failure?.kind?.name, 'exclusive-account-lease-invariant');

    const replayToken = buggy.report?.failure?.replayToken;
    assert.match(String(replayToken), /^tpbt1_/);

    const twice = runTearHost(HOST_FILE, { plantBug: true, replay: replayToken, twice: true });
    assert.equal(
      twice.status,
      1,
      `Expected deterministic --twice failure on double-account-lease:\n${twice.stdout}\n${twice.stderr}`,
    );
    assert.equal(twice.report?.reproducedFailure, true);

    const fixed = runTearHost(HOST_FILE, { replay: replayToken, fixed: true });
    assert.equal(
      fixed.status,
      0,
      `Expected fixed lease gate to pass shrunk counterexample:\n${fixed.stdout}\n${fixed.stderr}`,
    );
    assert.equal(fixed.report?.status, 'pass');
  });

  it('catches named --bug-name duplicate-submit-on-retry, replays --twice deterministically, and passes --fixed', () => {
    const buggy = runTearHost(HOST_FILE, { runs: 40, plantBug: 'duplicate-submit-on-retry' });
    assert.equal(buggy.status, 1, 'Expected planted duplicate-submit-on-retry bug to be caught by Tear');
    assert.equal(buggy.report?.failure?.kind?.name, 'idempotent-case-submit-invariant');

    const replayToken = buggy.report?.failure?.replayToken;
    assert.match(String(replayToken), /^tpbt1_/);

    const twice = runTearHost(HOST_FILE, {
      plantBug: 'duplicate-submit-on-retry',
      replay: replayToken,
      twice: true,
    });
    assert.equal(
      twice.status,
      1,
      `Expected deterministic --twice failure on duplicate-submit-on-retry:\n${twice.stdout}\n${twice.stderr}`,
    );
    assert.equal(twice.report?.reproducedFailure, true);

    const fixed = runTearHost(HOST_FILE, { replay: replayToken, fixed: true });
    assert.equal(
      fixed.status,
      0,
      `Expected fixed idempotency gate to pass shrunk counterexample:\n${fixed.stdout}\n${fixed.stderr}`,
    );
    assert.equal(fixed.report?.status, 'pass');
  });
});
