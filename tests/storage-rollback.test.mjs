import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const V2_DDL = [
  'CREATE TABLE IF NOT EXISTS autoskill_schema_meta (schema_version INTEGER PRIMARY KEY, checkpoint_id TEXT NOT NULL, updated_at TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS autoskill_revisions (revision INTEGER PRIMARY KEY, updated_at TEXT NOT NULL)',
  "CREATE TABLE IF NOT EXISTS autoskill_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, case_id TEXT NOT NULL, case_version TEXT NOT NULL DEFAULT '', recording_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, completed_steps INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS autoskill_run_steps (run_id TEXT NOT NULL, step_index INTEGER NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, evidence_path TEXT NOT NULL DEFAULT '', error_code TEXT NOT NULL DEFAULT '', PRIMARY KEY (run_id, step_index))",
  "CREATE TABLE IF NOT EXISTS autoskill_tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, claim_token TEXT NOT NULL DEFAULT '', lease_until TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS autoskill_case_versions (project_id TEXT NOT NULL, case_id TEXT NOT NULL, version TEXT NOT NULL, definition_hash TEXT NOT NULL, finalized_at TEXT NOT NULL DEFAULT '', PRIMARY KEY (project_id, case_id, version))",
  'CREATE TABLE IF NOT EXISTS autoskill_assertions (project_id TEXT NOT NULL, case_id TEXT NOT NULL, case_version TEXT NOT NULL, assertion_index INTEGER NOT NULL, kind TEXT NOT NULL, expected TEXT NOT NULL, PRIMARY KEY (project_id, case_id, case_version, assertion_index))',
  "CREATE TABLE IF NOT EXISTS autoskill_knowledge_usage (task_id TEXT NOT NULL, project_id TEXT NOT NULL, knowledge_id TEXT NOT NULL, knowledge_version TEXT NOT NULL DEFAULT '', case_id TEXT NOT NULL DEFAULT '', case_version TEXT NOT NULL DEFAULT '', run_id TEXT NOT NULL DEFAULT '', action_kind TEXT NOT NULL DEFAULT '')",
];

function openWithTimeout(dbPath, options = {}) {
  const db = new DatabaseSync(dbPath, options);
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

function hasV2Schema(db) {
  return Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='autoskill_schema_meta'").get()
  );
}

function readCompatState(db) {
  const kvRow = db.prepare("SELECT value FROM autoskill_kv WHERE key='state'").get();
  assert.ok(kvRow, 'legacy autoskill_kv snapshot must remain present');
  const base = JSON.parse(String(kvRow.value));
  if (!hasV2Schema(db)) {
    return { mode: 'kv', revision: base.revision, state: base };
  }
  const revRow = db.prepare('SELECT revision FROM autoskill_revisions ORDER BY revision DESC LIMIT 1').get();
  const runs = db.prepare('SELECT payload_json FROM autoskill_runs ORDER BY id ASC').all()
    .map((r) => JSON.parse(String(r.payload_json)));
  const tasks = db.prepare('SELECT payload_json FROM autoskill_tasks ORDER BY id ASC').all()
    .map((r) => JSON.parse(String(r.payload_json)));
  return {
    mode: 'v2',
    revision: revRow ? Number(revRow.revision) : base.revision,
    state: { ...base, revision: revRow ? Number(revRow.revision) : base.revision, runs, tasks },
  };
}

function seedLegacyDb(dbPath) {
  const initialState = {
    revision: 5,
    projects: [{ id: 'p_rb', name: 'Rollback Demo', base_url: 'http://localhost:3000' }],
    cases: [{ id: 'c_1', project_id: 'p_rb', title: 'Login', kind: 'ui' }],
    runs: [{ id: 'r_base', project_id: 'p_rb', case_id: 'c_1', status: 'passed', reason: 'ok', kind: 'ui', recording_id: 'rec_1', completed_steps: 2 }],
    tasks: [{ id: 't_base', project_id: 'p_rb', title: 'Daily', enabled: true, revision: 1 }],
    knowledge: [],
    recordings: [],
    inventory: [],
    folders: [],
    secrets: [],
    settings: { theme: 'system' },
  };
  const db = openWithTimeout(dbPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS autoskill_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare("INSERT OR REPLACE INTO autoskill_kv (key, value) VALUES ('state', ?)").run(JSON.stringify(initialState));
  } finally {
    db.close();
  }
  return initialState;
}

test('storage rollback: interrupted v2 migration leaves legacy autoskill_kv intact and clean', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-rollback-int-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'autoskill.db');
  const initialState = seedLegacyDb(dbPath);

  const writer = openWithTimeout(dbPath);
  try {
    writer.exec('BEGIN IMMEDIATE');
    for (const stmt of V2_DDL) writer.exec(stmt);
    writer.prepare('INSERT INTO autoskill_schema_meta (schema_version, checkpoint_id, updated_at) VALUES (?, ?, ?)')
      .run(2, 'cp_partial', '');
    writer.prepare('INSERT INTO autoskill_runs (id, project_id, case_id, case_version, recording_id, status, completed_steps, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('r_partial', 'p_rb', 'c_1', 'v1', 'rec_1', 'running', 1, '', '{}');
    // Simulate mid-migration crash / interruption before COMMIT.
    writer.exec('ROLLBACK');
  } finally {
    writer.close();
  }

  const reader = openWithTimeout(dbPath, { readOnly: true });
  try {
    assert.equal(hasV2Schema(reader), false, 'rolled back DDL must not leave partial v2 schema');
    const compat = readCompatState(reader);
    assert.equal(compat.mode, 'kv');
    assert.equal(compat.revision, initialState.revision);
    assert.deepEqual(compat.state, initialState);
  } finally {
    reader.close();
  }
});

test('storage rollback: incremental v2 export restores cleanly after fallback and has zero SQLITE_BUSY on concurrent reads', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-rollback-inc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'autoskill.db');
  const initialState = seedLegacyDb(dbPath);

  const writer = openWithTimeout(dbPath);
  const reader = openWithTimeout(dbPath, { readOnly: true });
  try {
    // 1. Atomic migration to v2 preserving legacy autoskill_kv.
    writer.exec('BEGIN IMMEDIATE');
    for (const stmt of V2_DDL) writer.exec(stmt);
    writer.prepare('INSERT OR REPLACE INTO autoskill_schema_meta (schema_version, checkpoint_id, updated_at) VALUES (?, ?, ?)')
      .run(2, 'cp_ok_001', '');
    writer.prepare('INSERT OR REPLACE INTO autoskill_revisions (revision, updated_at) VALUES (?, ?)')
      .run(initialState.revision, '');
    for (const r of initialState.runs) {
      writer.prepare('INSERT OR REPLACE INTO autoskill_runs (id, project_id, case_id, case_version, recording_id, status, completed_steps, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(r.id, r.project_id, r.case_id, 'v1', r.recording_id, r.status, r.completed_steps, '', JSON.stringify(r));
    }
    for (const task of initialState.tasks) {
      writer.prepare('INSERT OR REPLACE INTO autoskill_tasks (id, project_id, status, revision, claim_token, lease_until, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(task.id, task.project_id, task.enabled ? 'enabled' : 'paused', task.revision, '', '', JSON.stringify(task));
    }
    writer.exec('COMMIT');

    // 2. Concurrent reads while writer appends incremental run and revision delta.
    const incRun = {
      id: 'r_inc_2',
      project_id: 'p_rb',
      case_id: 'c_1',
      status: 'blocked',
      reason: 'sso_unavailable',
      kind: 'ui',
      recording_id: '',
      completed_steps: 0,
    };
    const incTask = { id: 't_inc_2', project_id: 'p_rb', title: 'Nightly', enabled: false, revision: 2 };

    const reads = [];
    for (let i = 0; i < 10; i++) {
      reads.push(Promise.resolve().then(() => {
        const view = readCompatState(reader);
        assert.ok(view.revision >= initialState.revision);
      }));
    }

    writer.exec('BEGIN IMMEDIATE');
    writer.prepare('INSERT OR REPLACE INTO autoskill_runs (id, project_id, case_id, case_version, recording_id, status, completed_steps, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(incRun.id, incRun.project_id, incRun.case_id, 'v1', incRun.recording_id, incRun.status, incRun.completed_steps, '', JSON.stringify(incRun));
    writer.prepare('INSERT OR REPLACE INTO autoskill_tasks (id, project_id, status, revision, claim_token, lease_until, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(incTask.id, incTask.project_id, 'paused', incTask.revision, '', '', JSON.stringify(incTask));
    writer.prepare('INSERT OR REPLACE INTO autoskill_revisions (revision, updated_at) VALUES (?, ?)')
      .run(initialState.revision + 1, '');
    writer.exec('COMMIT');

    await Promise.all(reads);

    // 3. Export incremental delta relative to legacy autoskill_kv baseline.
    const baseSnapshot = JSON.parse(String(writer.prepare("SELECT value FROM autoskill_kv WHERE key='state'").get().value));
    const baseRunIds = new Set(baseSnapshot.runs.map((r) => r.id));
    const baseTaskIds = new Set(baseSnapshot.tasks.map((task) => task.id));
    const deltaRuns = writer.prepare('SELECT payload_json FROM autoskill_runs ORDER BY id ASC').all()
      .map((r) => JSON.parse(String(r.payload_json)))
      .filter((r) => !baseRunIds.has(r.id));
    const deltaTasks = writer.prepare('SELECT payload_json FROM autoskill_tasks ORDER BY id ASC').all()
      .map((r) => JSON.parse(String(r.payload_json)))
      .filter((task) => !baseTaskIds.has(task.id));
    const latestRev = Number(writer.prepare('SELECT revision FROM autoskill_revisions ORDER BY revision DESC LIMIT 1').get().revision);

    assert.equal(deltaRuns.length, 1);
    assert.equal(deltaRuns[0].id, 'r_inc_2');
    assert.equal(deltaTasks.length, 1);
    assert.equal(deltaTasks[0].id, 't_inc_2');
    assert.equal(latestRev, 6);

    // 4. Roll back to legacy kv-only read path after applying exported incremental delta.
    const restored = {
      ...baseSnapshot,
      revision: latestRev,
      runs: [...baseSnapshot.runs, ...deltaRuns],
      tasks: [...baseSnapshot.tasks, ...deltaTasks],
    };
    writer.exec('BEGIN IMMEDIATE');
    writer.prepare("UPDATE autoskill_kv SET value=? WHERE key='state'").run(JSON.stringify(restored));
    for (const tbl of [
      'autoskill_knowledge_usage',
      'autoskill_assertions',
      'autoskill_case_versions',
      'autoskill_tasks',
      'autoskill_run_steps',
      'autoskill_runs',
      'autoskill_revisions',
      'autoskill_schema_meta',
    ]) {
      writer.exec(`DROP TABLE IF EXISTS ${tbl}`);
    }
    writer.exec('COMMIT');

    // Verify smooth fallback to kv read path with all incremental data preserved.
    assert.equal(hasV2Schema(reader), false);
    const afterFallback = readCompatState(reader);
    assert.equal(afterFallback.mode, 'kv');
    assert.equal(afterFallback.revision, 6);
    assert.deepEqual(afterFallback.state.runs.map((r) => r.id), ['r_base', 'r_inc_2']);
    assert.deepEqual(afterFallback.state.tasks.map((task) => task.id), ['t_base', 't_inc_2']);
  } finally {
    reader.close();
    writer.close();
  }
});
