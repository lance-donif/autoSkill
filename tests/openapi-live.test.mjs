import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BIN = process.env.AUTOSKILL_BLOOD_BIN || process.env.AUTOSKILL_BIN || '/tmp/autoskill-bin/autoskill-blood';

function startServer(dataDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, ['serve', '0', '0', dataDir], {
      env: { ...process.env, AUTOSKILL_HOST_TOKEN: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buf = '';
    let errBuf = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Server failed to emit listening event in time. stderr=${errBuf}`));
    }, 10000);

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const evt = JSON.parse(trimmed);
          if (evt.event === 'listening' && evt.port) {
            clearTimeout(timer);
            resolve({ child, port: evt.port, baseUrl: `http://127.0.0.1:${evt.port}` });
            return;
          }
        } catch {
          // wait for full JSON line
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      errBuf += chunk.toString('utf8');
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early with code=${code}. stderr=${errBuf}`));
    });
  });
}

async function reqJson(baseUrl, path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  let body = opts.body;
  if (body !== undefined && typeof body !== 'string') {
    body = JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method || 'GET',
    headers,
    body,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

test('docs/openapi.json is valid OpenAPI 3.1.0 and covers core endpoints', () => {
  const spec = JSON.parse(readFileSync('docs/openapi.json', 'utf8'));
  assert.equal(spec.openapi, '3.1.0');
  assert.ok(spec.info?.title && spec.info?.version);
  assert.ok(spec.paths && typeof spec.paths === 'object');

  const requiredPaths = [
    '/api/project-materials/{pid}/knowledge',
    '/api/project-materials/{pid}/knowledge/{kid}',
    '/api/projects/{pid}/knowledge-search',
    '/api/tasks',
    '/api/tasks/{tid}',
    '/api/runs',
    '/api/runs/{id}',
    '/api/projects/{pid}/coverage/matrix',
    '/api/projects/{pid}/coverage/gaps',
    '/api/projects/{pid}/execution-tree',
    '/api/projects/{pid}/report',
    '/api/projects/{pid}/report/view',
    '/api/projects/{pid}/report/xlsx',
  ];
  for (const p of requiredPaths) {
    assert.ok(spec.paths[p], `Missing required OpenAPI path: ${p}`);
  }
  assert.ok(spec.components?.schemas?.CoverageMatrixResponse);
  assert.ok(spec.components?.schemas?.ReportViewResponse);
  assert.ok(spec.components?.schemas?.ExecutionTreeResponse);
  assert.ok(spec.components?.schemas?.NotImplementedResponse);
  assert.ok(spec.components?.schemas?.ConflictResponse);
});

test('live server enforces knowledge CRUD, 409 revision conflicts, Chinese search, honest execution-tree, retired 501 routes returning 404, and task optimistic lock', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'autoskill-openapi-live-'));
  const { child, baseUrl } = await startServer(dataDir);
  try {
    // 0) Create two projects for isolation checks
    const p1 = await reqJson(baseUrl, '/api/projects', {
      method: 'POST',
      body: { id: 'proj_a', name: '项目A', base_url: 'http://127.0.0.1:9001' },
    });
    assert.equal(p1.status, 200);
    const p2 = await reqJson(baseUrl, '/api/projects', {
      method: 'POST',
      body: { id: 'proj_b', name: '项目B', base_url: 'http://127.0.0.1:9002' },
    });
    assert.equal(p2.status, 200);

    // 1) Knowledge CRUD + 409 content_revision + Chinese search + project isolation
    const created = await reqJson(baseUrl, '/api/project-materials/proj_a/knowledge', {
      method: 'POST',
      body: { id: 'refund_rule', name: 'refund_rule.md', title: '退款规则', category: 'business', content: '订单退款规则：7天内支持无理由退款。' },
    });
    assert.equal(created.status, 200, created.text);
    assert.equal(created.json.id, 'refund_rule');
    assert.ok(created.json.sha256 && created.json.sha256.length === 64);
    assert.equal(created.json.content_revision, created.json.sha256);
    assert.ok(created.json.download_url);

    // Cross-project ID collision -> 409
    const isoConflict = await reqJson(baseUrl, '/api/project-materials/proj_b/knowledge', {
      method: 'POST',
      body: { id: 'refund_rule', name: 'refund_rule.md', content: '窃取覆盖' },
    });
    assert.equal(isoConflict.status, 409, isoConflict.text);

    // GET list
    const listA = await reqJson(baseUrl, '/api/project-materials/proj_a/knowledge');
    assert.equal(listA.status, 200);
    assert.equal(listA.json.total, 1);
    assert.equal(listA.json.items.length, 1);
    assert.equal(listA.json.items[0].content_revision, created.json.sha256);

    // GET isolated from proj_b -> 404
    const leak = await reqJson(baseUrl, '/api/project-materials/proj_b/knowledge/refund_rule');
    assert.equal(leak.status, 404);

    // PUT with wrong content_revision -> 409 Conflict
    const badPut = await reqJson(baseUrl, '/api/project-materials/proj_a/knowledge/refund_rule', {
      method: 'PUT',
      body: { content: '过期修改', content_revision: 'deadbeef' },
    });
    assert.equal(badPut.status, 409, badPut.text);
    assert.equal(badPut.json?.error_code, 'revision_conflict');

    // PUT with matching content_revision -> 200
    const goodPut = await reqJson(baseUrl, '/api/project-materials/proj_a/knowledge/refund_rule', {
      method: 'PUT',
      body: { content: '订单退款规则：14天内支持原路退款。', content_revision: created.json.content_revision },
    });
    assert.equal(goodPut.status, 200, goodPut.text);
    assert.notEqual(goodPut.json.content_revision, created.json.content_revision);

    // Chinese substring search -> {items, total}
    const zhHit = await reqJson(baseUrl, `/api/projects/proj_a/knowledge-search?q=${encodeURIComponent('原路退款')}`);
    assert.equal(zhHit.status, 200, zhHit.text);
    assert.equal(zhHit.json.total, 1);
    assert.equal(zhHit.json.items.length, 1);
    assert.equal(zhHit.json.items[0].id, 'refund_rule');

    const zhMiss = await reqJson(baseUrl, `/api/projects/proj_a/knowledge-search?q=${encodeURIComponent('不存在的关键字')}`);
    assert.equal(zhMiss.status, 200);
    assert.equal(zhMiss.json.total, 0);
    assert.deepEqual(zhMiss.json.items, []);

    const zhOther = await reqJson(baseUrl, `/api/projects/proj_b/knowledge-search?q=${encodeURIComponent('原路退款')}`);
    assert.equal(zhOther.status, 200);
    assert.equal(zhOther.json.total, 0);

    // DELETE knowledge
    const delKb = await reqJson(baseUrl, '/api/project-materials/proj_a/knowledge/refund_rule', {
      method: 'DELETE',
      body: { content_revision: goodPut.json.content_revision },
    });
    assert.equal(delKb.status, 200, delKb.text);
    const listAfterDel = await reqJson(baseUrl, '/api/project-materials/proj_a/knowledge');
    assert.equal(listAfterDel.json.total, 0);

    // 2) Add a case so execution-tree, coverage/matrix, and report/view have real data
    const cAdd = await reqJson(baseUrl, '/api/cases', {
      method: 'POST',
      body: { id: 'c1', project_id: 'proj_a', title: '登录验证', kind: 'ui' },
    });
    assert.equal(cAdd.status, 200, cAdd.text);

    // Execution tree must NOT disguise flat matrix as a tree when no step rows exist
    const tree = await reqJson(baseUrl, '/api/projects/proj_a/execution-tree');
    assert.equal(tree.status, 200, tree.text);
    assert.equal(tree.json.has_step_evidence, false);
    assert.deepEqual(tree.json.tree, []);
    assert.equal(tree.json.reason, 'no_parent_child_step_evidence');
    assert.equal(tree.json.summary.total_cases, 1);
    assert.equal(tree.json.summary.tree_nodes, 0);

    // Positive check: once a run has real autoskill_run_steps rows, execution-tree MUST return a real tree
    const { DatabaseSync } = await import('node:sqlite');
    const sStart = await reqJson(baseUrl, '/api/runs/start', {
      method: 'POST',
      body: { id: 'run_tree_1', project_id: 'proj_a', case_id: 'c1', status: 'running', reason: '', kind: 'ui' },
    });
    assert.equal(sStart.status, 200, sStart.text);
    const dbTree = new DatabaseSync(join(dataDir, 'autoskill.db'));
    dbTree.prepare("INSERT INTO autoskill_run_steps (run_id, step_index, parent_step_index, role, action, status, evidence_path, error_code, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run('run_tree_1', 0, -1, 'default', 'goto', 'passed', '', '', '2026-12-29T00:00:00Z');
    dbTree.prepare("INSERT INTO autoskill_run_steps (run_id, step_index, parent_step_index, role, action, status, evidence_path, error_code, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run('run_tree_1', 1, 0, 'admin', 'click', 'passed', '', '', '2026-12-29T00:00:01Z');
    dbTree.close();
    const treePos = await reqJson(baseUrl, '/api/projects/proj_a/execution-tree');
    assert.equal(treePos.status, 200, treePos.text);
    assert.equal(treePos.json.has_step_evidence, true);
    assert.equal(treePos.json.summary.tree_nodes, 2);
    assert.equal(treePos.json.tree.length, 1);
    assert.equal(treePos.json.tree[0].node_id, 'run_tree_1:0');
    assert.equal(treePos.json.tree[0].children.length, 1);
    assert.equal(treePos.json.tree[0].children[0].node_id, 'run_tree_1:1');

    // Coverage matrix unified verdict fields
    const matrix = await reqJson(baseUrl, '/api/projects/proj_a/coverage/matrix');
    assert.equal(matrix.status, 200, matrix.text);
    assert.equal(matrix.json.total, 1);
    assert.ok('verdict' in matrix.json);
    assert.ok('evidence_status' in matrix.json);
    assert.ok('blocked_count' in matrix.json);
    assert.ok('unverified_count' in matrix.json);
    assert.equal(matrix.json.items[0].case_id, 'c1');

    // Unified report/view
    const rptView = await reqJson(baseUrl, '/api/projects/proj_a/report/view');
    assert.equal(rptView.status, 200, rptView.text);
    assert.equal(rptView.json.ok, true);
    assert.equal(rptView.json.project.id, 'proj_a');
    assert.equal(rptView.json.total, 1);
    assert.ok(rptView.json.verdict && rptView.json.evidence_status && rptView.json.blocked);

    // 3) All 9 retired legacy 501 endpoints must now return explicit 404
    const retired404 = [
      ['GET', '/api/projects/proj_a/postman'],
      ['GET', '/api/runs/run_missing/error-pack'],
      ['POST', '/api/project-materials/proj_a/knowledge/raw'],
      ['PUT', '/api/platform-accounts/acc_1'],
      ['POST', '/api/data/export'],
      ['POST', '/api/sync/export'],
      ['POST', '/api/sync/import'],
      ['POST', '/api/sync/scan'],
      ['POST', '/api/system/apply-patch'],
    ];
    for (const [method, path] of retired404) {
      const r = await reqJson(baseUrl, path, { method, body: method === 'POST' || method === 'PUT' ? {} : undefined });
      assert.equal(r.status, 404, `${method} ${path} expected 404, got ${r.status} (${r.text})`);
    }
    const statusInfo = await reqJson(baseUrl, '/api/status');
    assert.equal(statusInfo.status, 200);
    assert.equal(statusInfo.json?.runner, 'agent-browser');
    const diagMiss = await reqJson(baseUrl, '/api/diagnostics/nonexistent-id');
    assert.equal(diagMiss.status, 404);
    const legImp = await reqJson(baseUrl, '/api/data/import', { method: 'POST', body: { source: '/old', target: '/new' } });
    assert.equal(legImp.status, 400);
    assert.equal(legImp.json?.error_code, 'legacy_dir_import_unsupported');
    const candMiss = await reqJson(baseUrl, '/api/candidates/cand_1/cases/c1');
    assert.equal(candMiss.status, 404);

    // 4) Task lifecycle optimistic lock (TaskLifecycle.lean alignment)
    const statusRes = await reqJson(baseUrl, '/api/data/status');
    assert.equal(statusRes.status, 200);
    const dataId = statusRes.json.data_id;

    const taskCreate = await reqJson(baseUrl, '/api/tasks', {
      method: 'POST',
      body: {
        id: 'task_lock_1',
        project_id: 'proj_a',
        title: '定时巡检',
        case_ids: ['c1'],
        enabled: true,
        rule: { kind: 'interval', minutes: 60 },
      },
    });
    assert.equal(taskCreate.status, 200, taskCreate.text);
    const rev0 = taskCreate.json.revision;

    // PATCH with wrong expected_revision -> 409
    const badTaskPatch = await reqJson(baseUrl, '/api/tasks/task_lock_1', {
      method: 'PATCH',
      body: { title: '错误修订', expected_revision: rev0 + 99 },
    });
    assert.equal(badTaskPatch.status, 409, badTaskPatch.text);
    assert.equal(badTaskPatch.json?.error_code, 'revision_conflict');

    // PATCH with wrong revision alias -> 409
    const badTaskRevAlias = await reqJson(baseUrl, '/api/tasks/task_lock_1', {
      method: 'PATCH',
      body: { title: '错误修订别名', revision: rev0 + 50 },
    });
    assert.equal(badTaskRevAlias.status, 409, badTaskRevAlias.text);
    assert.equal(badTaskRevAlias.json?.error_code, 'revision_conflict');

    // PATCH with matching expected_revision -> 200 and revision increments
    const goodTaskPatch = await reqJson(baseUrl, '/api/tasks/task_lock_1', {
      method: 'PATCH',
      body: { title: '已更新巡检', expected_revision: rev0 },
    });
    assert.equal(goodTaskPatch.status, 200, goodTaskPatch.text);
    assert.equal(goodTaskPatch.json.revision, rev0 + 1);

    // DELETE with stale expected_revision -> 409
    const badTaskDel = await reqJson(baseUrl, '/api/tasks/task_lock_1', {
      method: 'DELETE',
      body: { expected_data_id: dataId, expected_revision: rev0 },
    });
    assert.equal(badTaskDel.status, 409, badTaskDel.text);
    assert.equal(badTaskDel.json?.error_code, 'revision_conflict');

    // DELETE with fresh expected_revision -> 200
    const goodTaskDel = await reqJson(baseUrl, '/api/tasks/task_lock_1', {
      method: 'DELETE',
      body: { expected_data_id: dataId, expected_revision: rev0 + 1 },
    });
    assert.equal(goodTaskDel.status, 200, goodTaskDel.text);
  } finally {
    child.kill('SIGKILL');
    rmSync(dataDir, { recursive: true, force: true });
  }
});
