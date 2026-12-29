import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const exporter = fileURLToPath(new URL('../skills/autoskill/scripts/export-report.mjs', import.meta.url));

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
      'CREATE TABLE IF NOT EXISTS autoskill_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS autoskill_revisions (revision INTEGER PRIMARY KEY, updated_at TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS autoskill_projects (id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS autoskill_cases (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, payload_json TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS autoskill_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, case_id TEXT NOT NULL, case_version TEXT NOT NULL DEFAULT \'\', recording_id TEXT NOT NULL DEFAULT \'\', status TEXT NOT NULL, completed_steps INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT \'\', payload_json TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS autoskill_knowledge (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, payload_json TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS autoskill_recordings (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, payload_json TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS autoskill_inventory (project_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS autoskill_folders (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, payload_json TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS autoskill_tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, claim_token TEXT NOT NULL DEFAULT \'\', lease_until TEXT NOT NULL DEFAULT \'\', payload_json TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS autoskill_secrets (name TEXT PRIMARY KEY, project_id TEXT NOT NULL, payload_json TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS autoskill_loads (seq INTEGER PRIMARY KEY, project_id TEXT NOT NULL, payload_json TEXT NOT NULL)',
    ]) db.exec(ddl);
    db.prepare("INSERT OR REPLACE INTO autoskill_meta (key, value) VALUES ('settings', '{}')").run();
    db.prepare("INSERT OR REPLACE INTO autoskill_revisions (revision, updated_at) VALUES (1, '')").run();
    for (const p of state.projects || []) db.prepare('INSERT OR REPLACE INTO autoskill_projects (id, payload_json) VALUES (?, ?)').run(p.id, JSON.stringify(p));
    for (const c of state.cases || []) db.prepare('INSERT OR REPLACE INTO autoskill_cases (id, project_id, payload_json) VALUES (?, ?, ?)').run(c.id, c.project_id || '', JSON.stringify(c));
    for (const r of state.runs || []) db.prepare('INSERT OR REPLACE INTO autoskill_runs (id, project_id, case_id, status, completed_steps, payload_json) VALUES (?, ?, ?, ?, ?, ?)').run(r.id, r.project_id || '', r.case_id || '', r.status || '', Number(r.completed_steps || 0), JSON.stringify(r));
    for (const rc of state.recordings || []) db.prepare('INSERT OR REPLACE INTO autoskill_recordings (id, project_id, payload_json) VALUES (?, ?, ?)').run(rc.id, rc.project_id || '', JSON.stringify(rc));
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
