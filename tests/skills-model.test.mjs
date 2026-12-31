import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const exporter = fileURLToPath(new URL('../autoSkill/scripts/export-report.mjs', import.meta.url));

// Exercise every Link × Status × reason class in formal/Skills.lean, including
// stale runs both with and without a finalized recording to compare against.
test('skill report counts only current evidence and partitions failures', t => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = { projects: [{ id: 'p', name: 'P' }], cases: [], recordings: [], runs: [] };
  const expected = { passed: 0, failed: 0, blocked: 0, unrun: 0, bugs: 0, locator_issues: 0, reported_runs: [] };
  const rows = [];
  const labels = { passed: '通过', failed: '失败', blocked: '阻塞', other: '未执行' };
  const reasons = ['assert_text_failed', 'locator_not_found', 'iframe_context_timeout',
    'replay_timeout', 'playwright_cli_timeout'];

  for (const link of ['unlinked', 'current', 'stale', 'missing']) {
    for (const status of Object.keys(labels)) {
      for (const reason of reasons) {
        const id = 'case' + state.cases.length;
        const key = { case_id: id, project_id: 'p' };
        state.cases.push({ project_id: 'p', id, title: id, kind: 'ui' });
        const current = 'final-' + id;
        const old = 'old-' + id;
        const rec = { ...key, steps: [], status: 'finalized' };
        if (link !== 'missing') {
          state.recordings.push({ ...rec, id: old }, { ...rec, id: current });
          // An older passing run must never rescue a stale or blocked latest run.
          state.runs.push({ ...key, id: 'previous-' + id, recording_id: current, status: 'passed' });
        }
        state.recordings.push({ ...rec, id: 'draft-' + id, status: 'draft' },
          { ...rec, id: 'foreign-' + id, project_id: 'q' });
        const recording_id = link === 'unlinked' ? undefined : link === 'current' ? current : old;
        const run = { ...key, id: 'run-' + id, recording_id, status, reason };
        state.runs.push(run, { ...run, id: 'foreign-' + id, project_id: 'q', status: 'failed' });

        const visible = link === 'unlinked' || link === 'current' ? status : 'other';
        const terminal = visible === 'passed' || visible === 'failed';
        if (terminal) expected[visible]++;
        else if (visible === 'blocked') expected.blocked++;
        else expected.unrun++;
        if (link === 'current' && terminal) expected.reported_runs.push(run.id);
        const locator = reason !== 'assert_text_failed';
        if (visible === 'failed') expected[locator ? 'locator_issues' : 'bugs']++;
        rows.push([id, labels[visible], visible === 'failed' ? (locator ? 'LOC' : 'BUG') : null]);
      }
    }
  }

  const db = new DatabaseSync(join(dir, 'autoskill.db'));
  try {
    for (const ddl of [
      "CREATE TABLE IF NOT EXISTS autoskill_schema_meta (schema_version INTEGER PRIMARY KEY CHECK(schema_version = 4), checkpoint_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'ready', updated_at TEXT NOT NULL DEFAULT '')",
      "CREATE TABLE IF NOT EXISTS autoskill_revisions (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT '')",
      "CREATE TABLE IF NOT EXISTS autoskill_settings (id INTEGER PRIMARY KEY CHECK(id = 1), theme TEXT NOT NULL DEFAULT 'system', browser TEXT NOT NULL DEFAULT 'system', loopback_only INTEGER NOT NULL DEFAULT 1, default_timeout_ms INTEGER NOT NULL DEFAULT 30000, runner TEXT NOT NULL DEFAULT 'agent-browser', headed INTEGER NOT NULL DEFAULT 1, sync_dir TEXT NOT NULL DEFAULT '', error_dir TEXT NOT NULL DEFAULT '', dsh_compaction_enabled INTEGER NOT NULL DEFAULT 0, dsh_compaction_tier TEXT NOT NULL DEFAULT '128k', jev_enabled INTEGER NOT NULL DEFAULT 0, jev_url TEXT NOT NULL DEFAULT '', jev_model TEXT NOT NULL DEFAULT '', jev_auto INTEGER NOT NULL DEFAULT 1, jev_configured INTEGER NOT NULL DEFAULT 0)",
      "CREATE TABLE IF NOT EXISTS autoskill_projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT NOT NULL DEFAULT '', active_environment_id TEXT NOT NULL DEFAULT '', active_account_id TEXT NOT NULL DEFAULT '', created_at_ms INTEGER NOT NULL DEFAULT 0)",
      "CREATE TABLE IF NOT EXISTS autoskill_cases (project_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'ui', oracle_status INTEGER NOT NULL DEFAULT 200, json_checks INTEGER NOT NULL DEFAULT 0, side_effects INTEGER NOT NULL DEFAULT 0, folder_id TEXT NOT NULL DEFAULT '', has_api INTEGER NOT NULL DEFAULT 0, api_method TEXT NOT NULL DEFAULT '', api_url TEXT NOT NULL DEFAULT '', api_path TEXT NOT NULL DEFAULT '', case_version TEXT NOT NULL DEFAULT '', updated_at_ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (project_id, id))",
      "CREATE TABLE IF NOT EXISTS autoskill_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, case_id TEXT NOT NULL, case_version TEXT NOT NULL DEFAULT '', recording_id TEXT NOT NULL DEFAULT '', recording_version TEXT NOT NULL DEFAULT '', api_version TEXT NOT NULL DEFAULT '', config_version TEXT NOT NULL DEFAULT '', version_scheme TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'ui', completed_steps INTEGER NOT NULL DEFAULT 0, report_exported INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT '', created_at_ms INTEGER NOT NULL DEFAULT 0)",
      "CREATE TABLE IF NOT EXISTS autoskill_recordings (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, case_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', browser_session TEXT NOT NULL DEFAULT '', activity_revision INTEGER NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER NOT NULL DEFAULT 0)",
    ]) db.exec(ddl);
    db.exec('PRAGMA user_version = 4');
    db.exec('BEGIN');
    db.prepare("INSERT OR REPLACE INTO autoskill_schema_meta (schema_version, checkpoint_id, state, updated_at) VALUES (4, 'init', 'ready', '')").run();
    db.prepare("INSERT OR REPLACE INTO autoskill_revisions (id, revision, updated_at) VALUES (1, 1, '')").run();
    db.prepare("INSERT OR REPLACE INTO autoskill_settings (id) VALUES (1)").run();
    for (const p of state.projects || []) db.prepare('INSERT OR REPLACE INTO autoskill_projects (id, name, base_url) VALUES (?, ?, ?)').run(p.id, p.name || '', p.base_url || '');
    for (const c of state.cases || []) db.prepare('INSERT OR REPLACE INTO autoskill_cases (project_id, id, title, kind) VALUES (?, ?, ?, ?)').run(c.project_id || '', c.id, c.title || '', c.kind || 'ui');
    for (const r of state.runs || []) db.prepare('INSERT OR REPLACE INTO autoskill_runs (id, project_id, case_id, recording_id, status, reason, kind, completed_steps) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(r.id, r.project_id || '', r.case_id || '', r.recording_id || '', r.status || '', r.reason || '', r.kind || 'ui', Number(r.completed_steps || 0));
    for (const rc of state.recordings || []) db.prepare('INSERT OR REPLACE INTO autoskill_recordings (id, project_id, case_id, title, status, step_count) VALUES (?, ?, ?, ?, ?, ?)').run(rc.id, rc.project_id || '', rc.case_id || '', rc.title || '', rc.status || '', (rc.steps || []).length);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  const report = JSON.parse(execFileSync(process.execPath, [exporter, dir, 'p', dir], { encoding: 'utf8' }));
  assert.equal(report.cases, rows.length);
  for (const [field, value] of Object.entries(expected)) assert.deepEqual(report[field], value, field);
  assert.equal(report.bugs + report.locator_issues, report.failed);
  const lines = readFileSync(report.files.summary, 'utf8').split('\n').filter(line => line.startsWith('| TC-'));
  assert.deepEqual(lines.map(line => line.split(' | ').slice(3, 5)), rows.map(([id, status]) => [id, status]));
  const issues = [...readFileSync(report.files.bugs, 'utf8').matchAll(/^## (BUG|LOC)-\d+：(case\d+)$/gm)];
  assert.deepEqual(new Map(issues.map(([, type, id]) => [id, type])),
    new Map(rows.filter(row => row[2]).map(([id, , type]) => [id, type])));
});
