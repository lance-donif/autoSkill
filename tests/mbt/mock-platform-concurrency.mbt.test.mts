import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { resolveTearBinaryPath } from '@anomaly/tear';
import { REPO_ROOT, runTearHost } from '../support/tear-runner.mts';

interface TearReportFailure {
  kind?: { kind?: string; name?: string };
  replayToken?: string;
}

interface TearReport {
  status?: string;
  reproducedFailure?: boolean;
  lastReplayToken?: string;
  failure?: TearReportFailure;
}

interface TearRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  report: TearReport | null;
}

function runTearHostWithBugName(
  hostFile: string,
  bugName: string,
  opts: { runs?: number; replay?: string | null; twice?: boolean } = {},
): TearRunResult {
  const tearBin = resolveTearBinaryPath();
  const relHost = relative(REPO_ROOT, resolve(REPO_ROOT, hostFile)).replaceAll('\\', '/');
  const args = ['test', '--host', `node ${relHost}`, '--json'];
  if (opts.replay) {
    args.push('--replay', opts.replay);
  } else {
    args.push('--runs', String(opts.runs ?? 40));
  }
  args.push('--bug-name', bugName);
  if (opts.twice) args.push('--twice');

  const nodeDir = dirname(process.execPath);
  const proc = spawnSync(tearBin, args, {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PATH: `${nodeDir}${delimiter}${process.env.PATH || ''}`,
      AUTOSKILL_BRIDGE: 'off',
      AUTOSKILL_HEADED: '0',
    },
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  });
  const stdout = (proc.stdout || '').trim();
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  let parsed: TearReport | null = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      parsed = JSON.parse(lines[i]!) as TearReport;
      break;
    } catch {
      // Keep scanning backward for the JSON report line.
    }
  }
  return {
    status: proc.status,
    stdout,
    stderr: (proc.stderr || '').trim(),
    report: parsed,
  };
}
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

const HOST_FILE = 'tests/mbt/mock-platform-concurrency.host.mts';

void describe('Layer 3 Tear MBT — Multi-Agent Account Lease Concurrency, 9-State Gate, Idempotent Submit & Compaction Recovery', () => {
  void it('passes 45 randomized traces, achieves 100% modeled transition edge coverage, and passes --twice deterministic check', () => {
    const covDir = mkdtempSync(join(tmpdir(), 'autoskill-mbt-cov-'));
    const covFile = join(covDir, 'edges.log');
    try {
      const res = runTearHost(HOST_FILE, {
        runs: 45,
        extraEnv: { MBT_COVERAGE_OUT: covFile },
      });
      assert.equal(res.status, 0, `Tear Concurrency MBT failed:\n${res.stdout}\n${res.stderr}`);
      const resReport = res.report as TearReport | null;
      assert.equal(resReport?.status, 'pass');
      assert.match(String(resReport?.lastReplayToken), /^tpbt1_/);
      const cleanTwice = runTearHost(HOST_FILE, { replay: resReport?.lastReplayToken ?? null, twice: true });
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

  void it('catches default --plant-bug (double-account-lease), replays --twice deterministically, and passes --fixed', () => {
    const buggy = runTearHost(HOST_FILE, { runs: 40, plantBug: true });
    const buggyReport = buggy.report as TearReport | null;
    assert.equal(buggy.status, 1, 'Expected planted double-account-lease bug to be caught by Tear');
    assert.equal(buggyReport?.failure?.kind?.kind, 'assert');
    assert.equal(buggyReport?.failure?.kind?.name, 'exclusive-account-lease-invariant');

    const replayToken = buggyReport?.failure?.replayToken;
    assert.match(String(replayToken), /^tpbt1_/);

    const twice = runTearHost(HOST_FILE, { plantBug: true, replay: replayToken, twice: true });
    const twiceReport = twice.report as TearReport | null;
    assert.equal(
      twice.status,
      1,
      `Expected deterministic --twice failure on double-account-lease:\n${twice.stdout}\n${twice.stderr}`,
    );
    assert.equal(twiceReport?.reproducedFailure, true);

    const fixed = runTearHost(HOST_FILE, { replay: replayToken, fixed: true });
    const fixedReport = fixed.report as TearReport | null;
    assert.equal(
      fixed.status,
      0,
      `Expected fixed lease gate to pass shrunk counterexample:\n${fixed.stdout}\n${fixed.stderr}`,
    );
    assert.equal(fixedReport?.status, 'pass');
  });

  void it('catches named --bug-name duplicate-submit-on-retry, replays --twice deterministically, and passes --fixed', () => {
    const buggy = runTearHostWithBugName(HOST_FILE, 'duplicate-submit-on-retry', { runs: 40 });
    assert.equal(buggy.status, 1, 'Expected planted duplicate-submit-on-retry bug to be caught by Tear');
    assert.equal(buggy.report?.failure?.kind?.name, 'idempotent-case-submit-invariant');

    const replayToken = buggy.report?.failure?.replayToken;
    assert.match(String(replayToken), /^tpbt1_/);

    const twice = runTearHostWithBugName(HOST_FILE, 'duplicate-submit-on-retry', {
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
    const fixedReport = fixed.report as TearReport | null;
    assert.equal(
      fixed.status,
      0,
      `Expected fixed idempotency gate to pass shrunk counterexample:\n${fixed.stdout}\n${fixed.stderr}`,
    );
    assert.equal(fixedReport?.status, 'pass');
  });
});
