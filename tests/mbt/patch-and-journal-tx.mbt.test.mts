import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runTearHost } from '../support/tear-runner.mts';

interface TearReport {
  status?: string;
  failure?: {
    kind?: { kind?: string; name?: string };
    replayToken?: string;
  };
}

const HOST_FILE = 'tests/mbt/patch-and-journal-tx.host.mts';

void describe('Stage 0 L4 Tear MBT — Incremental patch rollback & HostJournal.saveLifecycle orthogonal writes', () => {
  void it('patch-tx-rollback: failed apply restores exact initial byte snapshot', () => {
    const res = runTearHost(HOST_FILE, { runs: 30, extraEnv: { TEAR_MODEL_SELECT: 'patch-tx' } });
    const report = res.report as TearReport | null;
    assert.equal(res.status, 0, `patch-tx-rollback failed:\n${res.stdout}\n${res.stderr}`);
    assert.equal(report?.status, 'pass');
  });

  void it('host-journal-save-lifecycle: concurrent orthogonal field writes never lose updates', () => {
    const res = runTearHost(HOST_FILE, { runs: 40, extraEnv: { TEAR_MODEL_SELECT: 'journal-lifecycle' } });
    const report = res.report as TearReport | null;
    assert.equal(res.status, 0, `host-journal-save-lifecycle failed:\n${res.stdout}\n${res.stderr}`);
    assert.equal(report?.status, 'pass');
  });
});
