import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const ROOT = process.cwd();
const EXPORT_SCRIPT = join(ROOT, 'skills', 'autoskill', 'scripts', 'export-report.mjs');

function makeDb(state) {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-phase-a-'));
  const dbPath = join(dir, 'autoskill.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE IF NOT EXISTS autoskill_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare("INSERT INTO autoskill_kv (key, value) VALUES ('state', ?)").run(JSON.stringify(state));
  db.close();
  return dir;
}

test('A1 regression: re-recorded UI case marks stale passed run as not_run; legacy unattributed run marks needs_verification', () => {
  const state = {
    revision: 5,
    projects: [{ id: 'p1', name: 'Demo', base_url: 'http://127.0.0.1:8787', environments: [], accounts: [] }],
    cases: [
      { id: 'c_rerec', project_id: 'p1', title: '改断言后重录', kind: 'ui' },
      { id: 'c_legacy', project_id: 'p1', title: '历史无归属运行', kind: 'ui' },
      { id: 'c_api_changed', project_id: 'p1', title: 'API定义变更', kind: 'api', api: { method: 'GET', url: 'http://127.0.0.1:8787/health', expect_status: 200, expect_contains: ['v2'] } },
    ],
    recordings: [
      { id: 'rec1', project_id: 'p1', case_id: 'c_rerec', title: 'v1', status: 'finalized', steps: [{ action: 'goto', by: 'url', target: '', value: 'http://127.0.0.1:8787/' }, { action: 'assert_text', by: 'css', target: 'h1', value: 'old' }], generated_script: '' },
      { id: 'rec2', project_id: 'p1', case_id: 'c_rerec', title: 'v2', status: 'finalized', steps: [{ action: 'goto', by: 'url', target: '', value: 'http://127.0.0.1:8787/' }, { action: 'assert_text', by: 'css', target: 'h1', value: 'new' }], generated_script: '' },
      { id: 'rec_leg', project_id: 'p1', case_id: 'c_legacy', title: 'leg', status: 'finalized', steps: [{ action: 'goto', by: 'url', target: '', value: 'http://127.0.0.1:8787/' }, { action: 'assert_visible', by: 'css', target: 'h1', value: '' }], generated_script: '' },
    ],
    runs: [
      { id: 'run_old', project_id: 'p1', case_id: 'c_rerec', status: 'passed', reason: '', kind: 'ui', recording_id: 'rec1', case_version: 'rec1' },
      { id: 'run_leg', project_id: 'p1', case_id: 'c_legacy', status: 'passed', reason: '', kind: 'ui', recording_id: '', case_version: '' },
      { id: 'run_api_old', project_id: 'p1', case_id: 'c_api_changed', status: 'passed', reason: '', kind: 'api', recording_id: '', case_version: 'api:0000000000000000' },
    ],
    knowledge: [],
    inventory: [],
    tasks: [],
    loads: [],
    folders: [],
    secrets: [],
    settings: {},
  };
  const dir = makeDb(state);
  try {
    const outDir = join(dir, 'out');
    const raw = execFileSync(process.execPath, [EXPORT_SCRIPT, dir, 'p1', outDir], { encoding: 'utf8' });
    const summary = JSON.parse(raw.trim());
    assert.equal(summary.ok, true);
    assert.equal(summary.passed, 0, 'Stale/unattributed runs must NOT count as passed');
    assert.equal(summary.unrun, 2, 'c_rerec (new rec2) and c_api_changed (new api spec) must be unrun');
    assert.equal(summary.needs_verification, 1, 'c_legacy (empty recording_id) must be needs_verification');
    const md = readFileSync(join(outDir, '测试简报.md'), 'utf8');
    assert.match(md, /待核实/);
    assert.match(md, /未执行/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A2 contract: knowledge-panel reads result.items and serve exposes CRUD + 409 conflict', () => {
  const kp = readFileSync(join(ROOT, 'frontend', 'js', 'pages', 'knowledge-panel.js'), 'utf8');
  assert.doesNotMatch(kp, /result\.matches\b/, 'knowledge-panel must not read result.matches');
  assert.match(kp, /result\?\.items/, 'knowledge-panel must read result.items');

  const serve = readFileSync(join(ROOT, 'cli', 'serve.blood'), 'utf8');
  assert.match(serve, /KnowledgeWriteBody/, 'serve.blood must define KnowledgeWriteBody');
  assert.match(serve, /409,\s*"Conflict"/, 'serve.blood must return 409 on expected_hash mismatch');
  assert.match(serve, /\\"content_revision\\":/, 'serve.blood knowledge read/edit must return content_revision');
});

test('A3 contract: OpenAPI 3.1 covers knowledge/tasks/runs and execution-tree does not masquerade as a tree', () => {
  const spec = JSON.parse(readFileSync(join(ROOT, 'contracts', 'openapi.json'), 'utf8'));
  assert.equal(spec.openapi, '3.1.0');
  for (const requiredPath of [
    '/api/projects/{projectId}/knowledge',
    '/api/projects/{projectId}/knowledge/{knowledgeId}',
    '/api/projects/{projectId}/knowledge-search',
    '/api/tasks',
    '/api/tasks/{taskId}',
    '/api/runs',
    '/api/runs/{runId}',
    '/api/projects/{projectId}/coverage/matrix',
    '/api/projects/{projectId}/execution-tree',
  ]) {
    assert.ok(spec.paths[requiredPath], `OpenAPI missing ${requiredPath}`);
  }
  const serve = readFileSync(join(ROOT, 'cli', 'serve.blood'), 'utf8');
  assert.match(serve, /\\"tree_supported\\":false/, 'execution-tree must declare tree_supported:false');
  assert.match(serve, /\\"kind\\":\\"flat_matrix\\"/, 'execution-tree must declare kind:flat_matrix');
});
