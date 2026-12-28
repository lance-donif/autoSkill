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
  const expected = { passed: 0, failed: 0, unrun: 0, bugs: 0, locator_issues: 0, reported_runs: [] };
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
        expected[terminal ? visible : 'unrun']++;
        if (link === 'current' && terminal) expected.reported_runs.push(run.id);
        const locator = reason !== 'assert_text_failed';
        if (visible === 'failed') expected[locator ? 'locator_issues' : 'bugs']++;
        rows.push([id, labels[visible], visible === 'failed' ? (locator ? 'LOC' : 'BUG') : null]);
      }
    }
  }

  const db = new DatabaseSync(join(dir, 'autoskill.db'));
  try {
    db.exec('CREATE TABLE autoskill_kv (key TEXT PRIMARY KEY, value TEXT)');
    db.prepare("INSERT INTO autoskill_kv VALUES ('state', ?)").run(JSON.stringify(state));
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
