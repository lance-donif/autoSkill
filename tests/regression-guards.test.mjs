import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ALL_TARGET_IDS } from '../benchmarks/research-climb/targets.mjs';
import { computeStabilityWindow, scoreTarget } from '../benchmarks/research-climb/score.mjs';

// Zero-.py check and Guards 1, 2, 3, and 5 have been migrated to Blood:
// see cli/verify_regression_guards_tests.blood.
// Only Guard 4 remains here because it tests the JS scorer benchmarks/research-climb/score.mjs.

test('Guard 4: research-climb score prevents old-recording credit, cross-project collision, and duplicate run_id stability', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoskill-reg-guard4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'autoskill.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE autoskill_cases (project_id TEXT, id TEXT, title TEXT, kind TEXT);
    CREATE TABLE autoskill_recordings (id TEXT, project_id TEXT, case_id TEXT, status TEXT, step_count INTEGER, updated_at_ms INTEGER);
    CREATE TABLE autoskill_recording_steps (recording_id TEXT, step_index INTEGER, label TEXT, action TEXT, by_kind TEXT, target TEXT, value TEXT);
    CREATE TABLE autoskill_runs (id TEXT, project_id TEXT, case_id TEXT, recording_id TEXT, status TEXT, reason TEXT, completed_steps INTEGER, created_at_ms INTEGER);
  `);

  const insertSteps = (recId, n) => {
    const ins = db.prepare('INSERT INTO autoskill_recording_steps VALUES (?, ?, ?, ?, ?, ?, ?)');
    ins.run(recId, 0, '', 'goto', '', '', `http://127.0.0.1/${recId}`);
    for (let i = 1; i < n - 1; i++) ins.run(recId, i, '', 'click', 'css', `#btn-${i}`, '');
    ins.run(recId, n - 1, '', 'assert_visible', 'css', '#done', '');
  };

  // Case A in proj_a: old recording passed, NEW finalized recording never replayed -> MUST NOT score!
  db.prepare('INSERT INTO autoskill_cases VALUES (?, ?, ?, ?)').run('proj_a', 'shared_id', 'Case A', 'ui');
  db.prepare('INSERT INTO autoskill_recordings VALUES (?, ?, ?, ?, ?, ?)').run('rec_old', 'proj_a', 'shared_id', 'finalized', 6, 1000);
  db.prepare('INSERT INTO autoskill_recordings VALUES (?, ?, ?, ?, ?, ?)').run('rec_new', 'proj_a', 'shared_id', 'finalized', 8, 2000);
  insertSteps('rec_old', 6);
  insertSteps('rec_new', 8);
  db.prepare('INSERT INTO autoskill_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('run_old', 'proj_a', 'shared_id', 'rec_old', 'passed', '', 6, 1500);

  // Case B in proj_b: SAME case_id ('shared_id'), finalized and passed -> ONLY proj_b should pass, never cross-credit proj_a!
  db.prepare('INSERT INTO autoskill_cases VALUES (?, ?, ?, ?)').run('proj_b', 'shared_id', 'Case B', 'ui');
  db.prepare('INSERT INTO autoskill_recordings VALUES (?, ?, ?, ?, ?, ?)').run('rec_b', 'proj_b', 'shared_id', 'finalized', 7, 3000);
  insertSteps('rec_b', 7);
  db.prepare('INSERT INTO autoskill_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('run_b', 'proj_b', 'shared_id', 'rec_b', 'passed', '', 7, 3500);
  db.prepare('INSERT INTO autoskill_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('run_b2', 'proj_b', 'shared_id', 'rec_b', 'passed', '', 7, 3600);
  db.close();
  const pair = ['run_b', 'run_b2'].map((run_id) => ({
    run_id, project_id: 'proj_b', case_id: 'shared_id', recording_id: 'rec_b', exit: 0, status: 'passed', completed_steps: 7,
  }));
  const params = { targetId: 'grocy', dataDir: dir, wallSeconds: 60, beforeOracle: {}, afterOracle: {} };
  assert.equal(scoreTarget(params).cases_verified_passing, 0, 'historical passes cannot replace audits');
  for (const invalid of [[pair[0]], [pair[0], pair[0]], [...pair, pair[0]],
    pair.map((a) => ({ ...a, recording_id: '' })), pair.map((a) => ({ ...a, exit: 1 })),
    pair.map((a) => ({ ...a, project_id: 'proj_a' }))]) {
    assert.equal(scoreTarget({ ...params, cleanRoomAudit: invalid }).cases_verified_passing, 0);
  }

  const scoreAll = scoreTarget({
    ...params, cleanRoomAudit: pair,
    beforeOracle: { auth_events: 0, entities: {}, oracle_bugs: [], server_5xx: 0 },
    afterOracle: { auth_events: 0, entities: {}, oracle_bugs: [], server_5xx: 0 },
    dataDir: dir,
    reportsDir: path.join(dir, 'no_reports'),
    projectId: null,
  });
  assert.equal(scoreAll.cases_verified_passing, 1, 'only proj_b::shared_id with matching recording_id should pass (not stale rec_old or cross-project)');

  const scoreA = scoreTarget({
    ...params, cleanRoomAudit: pair,
    beforeOracle: { auth_events: 0, entities: {}, oracle_bugs: [], server_5xx: 0 },
    afterOracle: { auth_events: 0, entities: {}, oracle_bugs: [], server_5xx: 0 },
    dataDir: dir,
    reportsDir: path.join(dir, 'no_reports'),
    projectId: 'proj_a',
  });
  assert.equal(scoreA.cases_verified_passing, 0, 'stale run from rec_old must NOT credit unrun rec_new');

  // Duplicate run_id committed 3 times MUST NOT pass 3-run stability gate
  const dupRun = { run_id: 'same-run', total_asi: 1200, false_bugs: 0, shallow_cases_rejected: 0, avg_verified_steps: 15 };
  const winDup = computeStabilityWindow([dupRun, dupRun, dupRun], 3);
  assert.equal(winDup.stable, false);
  assert.equal(winDup.reason, 'duplicate_run_ids_in_window');

  // Distinct 3 runs with low variance pass stability gate
  const rounds = [
    { run_id: 'r1', total_asi: 1200, false_bugs: 0, shallow_cases_rejected: 0, avg_verified_steps: 15 },
    { run_id: 'r2', total_asi: 1180, false_bugs: 0, shallow_cases_rejected: 0, avg_verified_steps: 16 },
    { run_id: 'r3', total_asi: 1220, false_bugs: 0, shallow_cases_rejected: 0, avg_verified_steps: 17 },
  ].map((r) => ({
    ...r, commit: 'build1', model: 'ds-high', driver: 'cli', build: 'binary1',
    per_target: ALL_TARGET_IDS.map((target_id) => ({ run_id: r.run_id, target_id, build: 'binary1',
      audit_complete: true, deep_with_png: 2, exports_verified: true, triad_complete: true, ast_violations: 0, plaintext_password_leaks: 0 })),
  }));
  assert.equal(computeStabilityWindow(rounds).stable, true);
  assert.equal(computeStabilityWindow(rounds, 1).stable, false);
  for (const change of [{ model: 'different' }, { build: 'binary2' }, { false_bugs: 1 },
    { per_target: rounds[2].per_target.slice(1) }, { avg_verified_steps: 5 }]) {
    assert.equal(computeStabilityWindow([...rounds.slice(0, 2), { ...rounds[2], ...change }]).stable, false);
  }
});
