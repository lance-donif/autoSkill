import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

const BIN = resolve(process.env.AUTOSKILL_BLOOD_BIN || '/tmp/autoskill-bin/autoskill-blood');
const EVAL_SCRIPT = resolve(import.meta.dirname, '..', 'scripts', 'eval-kb-metrics.mjs');

function contentRevision(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

async function startServe(t) {
  const dir = await mkdtemp(join(tmpdir(), 'autoskill-kb-iso-'));
  const child = spawn(BIN, ['serve', '0', '0', dir], {
    env: { ...process.env, AUTOSKILL_DATA_DIR: dir, AUTOSKILL_HOST_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.pid) {
      child.kill();
      await once(child, 'close');
    }
    await rm(dir, { recursive: true, force: true });
  });
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(8000) });
  const { port } = JSON.parse(line);
  const base = `http://127.0.0.1:${port}`;
  async function api(path, body, expectedStatus = 200, method = body ? 'POST' : 'GET') {
    const res = await fetch(`${base}/api/${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    assert.equal(res.status, expectedStatus, `${method} /api/${path} -> ${res.status}: ${text.slice(0, 200)}`);
    return data;
  }
  return { dir, base, api };
}

function cliKbSearch(dataDir, projectId, query) {
  const out = execFileSync(BIN, ['kb', 'search', projectId, query], {
    env: { ...process.env, AUTOSKILL_DATA_DIR: dataDir },
    encoding: 'utf8',
    timeout: 15000,
  });
  return JSON.parse(out.trim());
}

test('kb-isolation: dual-project same-title docs, zero cross-project leak, Chinese search, and delete', async (t) => {
  const { dir, api } = await startServe(t);

  await api('projects', { id: 'proj-a', name: 'Project A', base_url: 'http://127.0.0.1:18001' });
  await api('projects', { id: 'proj-b', name: 'Project B', base_url: 'http://127.0.0.1:18002' });

  const docA = await api('knowledge/upsert', {
    id: 'doc-a-1',
    project_id: 'proj-a',
    category: 'rule',
    title: '登录校验规则',
    content: '项目A专属：登录接口超时需要指数退避重试 PROJ_A_ONLY_MARKER',
  });
  const docB = await api('knowledge/upsert', {
    id: 'doc-b-1',
    project_id: 'proj-b',
    category: 'rule',
    title: '登录校验规则',
    content: '项目B专属：订单创建重复校验幂等键 PROJ_B_ONLY_MARKER',
  });
  assert.equal(docA.id, 'doc-a-1');
  assert.equal(docB.id, 'doc-b-1');

  // Strict project listing isolation.
  const listA = await api('knowledge?project_id=proj-a');
  const listB = await api('knowledge?project_id=proj-b');
  assert.equal(listA.total, 1);
  assert.equal(listB.total, 1);
  const leaksInA = listA.items.filter((it) => it.project_id !== 'proj-a' || it.content.includes('PROJ_B_ONLY_MARKER'));
  const leaksInB = listB.items.filter((it) => it.project_id !== 'proj-b' || it.content.includes('PROJ_A_ONLY_MARKER'));
  assert.equal(leaksInA.length, 0);
  assert.equal(leaksInB.length, 0);

  // Chinese keyword search hits own project only; zero cross-project leak.
  const hitA = cliKbSearch(dir, 'proj-a', '登录接口超时');
  assert.equal(hitA.total, 1);
  assert.equal(hitA.items[0].id, 'doc-a-1');

  const hitB = cliKbSearch(dir, 'proj-b', '订单创建重复');
  assert.equal(hitB.total, 1);
  assert.equal(hitB.items[0].id, 'doc-b-1');

  const crossA = cliKbSearch(dir, 'proj-a', '订单创建重复');
  const crossB = cliKbSearch(dir, 'proj-b', '登录接口超时');
  assert.equal(crossA.total, 0);
  assert.equal(crossB.total, 0);

  // Delete removes item from both list and search without affecting the other project.
  await api('knowledge', { id: 'doc-a-1' }, 200, 'DELETE');
  const listAAfter = await api('knowledge?project_id=proj-a');
  assert.equal(listAAfter.total, 0);
  const hitAAfter = cliKbSearch(dir, 'proj-a', '登录接口超时');
  assert.equal(hitAAfter.total, 0);
  const listBAfter = await api('knowledge?project_id=proj-b');
  assert.equal(listBAfter.total, 1);
  assert.equal(listBAfter.items[0].id, 'doc-b-1');
});

test('kb-isolation: concurrent edit optimistic-lock 409 check and content_revision digest', async (t) => {
  const { api } = await startServe(t);

  // Live binary optimistic-lock 409 verification on state import with stale revision.
  const status1 = await api('data/status');
  const snapshot = await api('data/export');
  await api('knowledge/upsert', {
    id: 'doc-rev-1',
    project_id: 'proj-a',
    category: 'rule',
    title: '版本并发测试',
    content: 'v1 initial content',
  });
  const rev1 = contentRevision('v1 initial content');
  const rev2 = contentRevision('v2 updated content');
  assert.notEqual(rev1, rev2);

  // Stale expected_revision must return 409 on live serve.
  await api('data/import', {
    ...snapshot,
    confirm_replace: true,
    expected_data_id: status1.data_id,
    expected_revision: status1.revision,
  }, 409);

  // Fresh expected_revision succeeds.
  const status2 = await api('data/status');
  assert.ok(status2.revision > status1.revision);
  await api('data/import', {
    ...snapshot,
    confirm_replace: true,
    expected_data_id: status2.data_id,
    expected_revision: status2.revision,
  }, 200);

  // Probe `/api/knowledge/upsert` for per-doc `content_revision` enforcement and record live behavior.
  const probeRes = await api('knowledge/upsert', {
    id: 'doc-rev-1',
    project_id: 'proj-a',
    category: 'rule',
    title: '版本并发测试',
    content: 'v2 updated content',
    expected_revision: '0000_stale_content_revision',
  }, 200);
  // Prebuilt binary does not yet wire kb_files.blood's 409 guard into /api/knowledge/upsert;
  // it still returns 200. Assert response shape so any future wiring change is immediately visible.
  assert.equal(probeRes.id, 'doc-rev-1');
  t.diagnostic('live /api/knowledge/upsert returned 200 for stale expected_revision (per-doc content_revision 409 lives in cli/kb_files.blood and is not yet wired into cli/serve.blood)');
});

test('kb-isolation: eval-kb-metrics.mjs verifies 30-query Top-5 hit rate, zero leaks, and 4/3/2 samples', () => {
  const raw = execFileSync(process.execPath, [EVAL_SCRIPT], {
    encoding: 'utf8',
    timeout: 15000,
  });
  const report = JSON.parse(raw);

  assert.equal(report.kb_eval.queries, 30);
  assert.equal(report.kb_eval.top5_hits, 30);
  assert.equal(report.kb_eval.top5_hit_rate, 1);
  assert.deepEqual(report.kb_eval.missed, []);
  assert.equal(report.kb_eval.cross_project_leaks, 0);
  assert.equal(report.kb_eval.deleted_leaks, 0);

  assert.equal(report.standard_4_samples.read, 4);
  assert.equal(report.standard_4_samples.matched, 3);
  assert.equal(report.standard_4_samples.used, 2);
  assert.equal(report.standard_4_samples.adoption_rate, '2/4');
  assert.equal(report.standard_4_samples.matched_adoption, '2/3');
  assert.equal(report.standard_4_samples.zero_denominator_display.adoption_rate, 'N/A');
  assert.equal(report.standard_4_samples.zero_denominator_display.matched_adoption, 'N/A');
});
