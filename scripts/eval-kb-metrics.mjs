#!/usr/bin/env node
// T06 live evaluation script — ZERO JS mocks.
// Drives the real AUTOSKILL_BLOOD_BIN against an isolated temp directory:
// 1) Dual-project isolated Markdown KB across 30 labeled queries (zh/en/mixed/
//    duplicates/aliases/deletes/failures) against real `/knowledge-search` + `kb search`.
// 2) 4-design-task funnel against real `/design/generate`, `/api/cases`,
//    `/api/projects/:pid/knowledge/metrics`, and `kb metrics` (HTTP/CLI parity).
// 3) Empty project verifying zero-denominator => rate=null, unknown=true.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';

const BIN = resolve(process.env.AUTOSKILL_BLOOD_BIN || 'autoskill-blood');
const PERIOD = '2026-12';

async function startServe(dir) {
  const child = spawn(BIN, ['serve', '0', '0', dir], {
    env: { ...process.env, AUTOSKILL_DATA_DIR: dir, AUTOSKILL_HOST_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(10000) });
  const { port } = JSON.parse(line);
  const base = `http://127.0.0.1:${port}`;
  async function api(method, path, body, expectedStatus = 200) {
    const res = await fetch(`${base}/api/${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    assert.equal(res.status, expectedStatus, `${method} /api/${path} -> ${res.status}: ${text.slice(0, 240)}`);
    return data;
  }
  async function stop() {
    if (child.exitCode === null && child.pid) {
      child.kill();
      await once(child, 'close');
    }
  }
  return { api, stop };
}

function runKbCli(dir, args) {
  const out = execFileSync(BIN, ['kb', ...args], {
    env: { ...process.env, AUTOSKILL_DATA_DIR: dir },
    encoding: 'utf8',
    timeout: 15000,
  });
  return JSON.parse(out.trim());
}

const seedDocs = [
  { id: 'a-cn-login', project_id: 'project-a', category: 'failure', title: '登录超时', content: 'POST /api/login 返回 504 登录接口超时 30s login timeout' },
  { id: 'a-cn-form', project_id: 'project-a', category: 'rule', title: '表单校验失败', content: 'interval minutes 必须为 1 到 525600 的整数 校验规则' },
  { id: 'a-cn-order-dup1', project_id: 'project-a', category: 'failure', title: '订单创建重复', content: '重复点击提交按钮导致订单创建重复 idempotency' },
  { id: 'a-cn-order-dup2', project_id: 'project-a', category: 'failure', title: '订单创建重复', content: '重复点击提交按钮导致订单创建重复 idempotency' },
  { id: 'a-en-timeout', project_id: 'project-a', category: 'failure', title: 'gateway timeout', content: 'Upstream gateway timeout after 15000ms retry needed' },
  { id: 'a-en-csrf', project_id: 'project-a', category: 'security', title: 'csrf_token missing', content: 'Reject state-changing request without valid csrf_token header' },
  { id: 'a-en-backoff', project_id: 'project-a', category: 'pattern', title: 'retry_backoff policy', content: 'Exponential retry_backoff for transient 503 responses' },
  { id: 'a-mix-patch', project_id: 'project-a', category: 'contract', title: 'POST /api/tasks/t', content: 'Task update expects expected_revision matching current revision PATCH /tasks/t' },
  { id: 'a-mix-stale', project_id: 'project-a', category: 'failure', title: 'ERR_STALE_REV_409', content: 'HTTP 409 stale revision conflict on concurrent edit' },
  { id: 'a-mix-interval', project_id: 'project-a', category: 'design-example', title: 'interval=60', content: '{"field":"minutes","value":60} 每 60 分钟' },
  { id: 'a-renamed', project_id: 'project-a', category: 'note', title: '新项目巡检配置', content: '已由旧名"旧巡检模板"重命名，保留原有调度规则 legacy-patrol' },
  { id: 'a-deleted', project_id: 'project-a', category: 'failure', title: '已删除历史条目', content: 'deleted_marker_should_never_appear 历史废弃记录', removeAfterCreate: true },
  { id: 'a-hist-fail-1', project_id: 'project-a', category: 'failure', title: '预览异常中断', content: 'preview_broken 断言失败后停止，不触发后续提交' },
  { id: 'a-hist-fail-2', project_id: 'project-a', category: 'failure', title: '导出快照缺失', content: 'data/export missing tasks field after migration' },
  { id: 'a-same-name', project_id: 'project-a', category: 'note', title: '同名隔离验证条目', content: 'SHARED_TITLE_MARKER only belongs to project-a' },
  { id: 'a-cn-perm', project_id: 'project-a', category: 'security', title: '跨源写入拒绝', content: 'Origin 不受信任时返回 403 且状态不变' },
  { id: 'a-cn-report', project_id: 'project-a', category: 'artifact', title: '测试简报导出', content: '生成 测试用例.xlsx 与 Bug清单.md 报告文件' },
  { id: 'a-en-lock', project_id: 'project-a', category: 'storage', title: 'sqlite busy lock', content: 'WAL mode retry on SQLITE_BUSY write contention' },
  { id: 'a-mix-env', project_id: 'project-a', category: 'security', title: 'ENV_PLACEHOLDER', content: 'Credential placeholder ENV:API_TOKEN expanded only at replay time' },
  { id: 'a-mix-session', project_id: 'project-a', category: 'browser', title: 'AUTOSKILL_BROWSER_SESSION', content: 'Isolate concurrent browser sessions by env var' },

  { id: 'b-same-name', project_id: 'project-b', category: 'note', title: '同名隔离验证条目', content: 'SHARED_TITLE_MARKER only belongs to project-b' },
  { id: 'b-cn-login', project_id: 'project-b', category: 'failure', title: '登录超时', content: 'project-b 登录超时隔离测试 secret_b_only login timeout' },
  { id: 'b-mix-stale', project_id: 'project-b', category: 'failure', title: 'ERR_STALE_REV_409', content: 'project-b 409 conflict record' },
  { id: 'b-en-csrf', project_id: 'project-b', category: 'security', title: 'csrf_token missing', content: 'project-b csrf policy' },
  { id: 'b-deleted', project_id: 'project-b', category: 'failure', title: '已删除条目B', content: 'deleted_marker_b', removeAfterCreate: true },
];

const queries = [
  { project: 'project-a', query: '登录超时', expected: 'a-cn-login' },
  { project: 'project-a', query: '表单校验失败', expected: 'a-cn-form' },
  { project: 'project-a', query: '订单创建重复', expected: 'a-cn-order-dup1' },
  { project: 'project-a', query: '跨源写入拒绝', expected: 'a-cn-perm' },
  { project: 'project-a', query: '测试简报导出', expected: 'a-cn-report' },
  { project: 'project-a', query: '预览异常中断', expected: 'a-hist-fail-1' },
  { project: 'project-a', query: '导出快照缺失', expected: 'a-hist-fail-2' },
  { project: 'project-a', query: '同名隔离验证条目', expected: 'a-same-name' },
  { project: 'project-a', query: 'gateway timeout', expected: 'a-en-timeout' },
  { project: 'project-a', query: 'csrf_token', expected: 'a-en-csrf' },
  { project: 'project-a', query: 'retry_backoff', expected: 'a-en-backoff' },
  { project: 'project-a', query: 'SQLITE_BUSY', expected: 'a-en-lock' },
  { project: 'project-a', query: 'idempotency', expected: 'a-cn-order-dup1' },
  { project: 'project-a', query: 'data/export', expected: 'a-hist-fail-2' },
  { project: 'project-a', query: 'POST /api/tasks/t', expected: 'a-mix-patch' },
  { project: 'project-a', query: 'ERR_STALE_REV_409', expected: 'a-mix-stale' },
  { project: 'project-a', query: 'interval=60', expected: 'a-mix-interval' },
  { project: 'project-a', query: 'ENV:API_TOKEN', expected: 'a-mix-env' },
  { project: 'project-a', query: 'AUTOSKILL_BROWSER_SESSION', expected: 'a-mix-session' },
  { project: 'project-a', query: 'PATCH /tasks/t', expected: 'a-mix-patch' },
  { project: 'project-a', query: '旧巡检模板', expected: 'a-renamed' },
  { project: 'project-a', query: 'legacy-patrol', expected: 'a-renamed' },
  { project: 'project-a', query: '新项目巡检配置', expected: 'a-renamed' },
  { project: 'project-a', query: '每 60 分钟', expected: 'a-mix-interval' },
  { project: 'project-b', query: '同名隔离验证条目', expected: 'b-same-name' },
  { project: 'project-b', query: '登录超时', expected: 'b-cn-login' },
  { project: 'project-b', query: 'ERR_STALE_REV_409', expected: 'b-mix-stale' },
  { project: 'project-b', query: 'csrf_token', expected: 'b-en-csrf' },
  { project: 'project-a', query: 'deleted_marker_should_never_appear', expected: null },
  { project: 'project-b', query: 'deleted_marker_b', expected: null },
];
assert.equal(queries.length, 30);

const dir = mkdtempSync(join(tmpdir(), 'autoskill-eval-kb-'));
const srv = await startServe(dir);
try {
  // Part 1: 30-query live KB search evaluation via real HTTP + real CLI deletion.
  for (const id of ['project-a', 'project-b', 'proj-funnel', 'proj-empty']) {
    await srv.api('POST', 'projects', { id, name: id, base_url: 'http://127.0.0.1:19999' });
  }
  for (const doc of seedDocs) {
    await srv.api('POST', 'knowledge/upsert', {
      id: doc.id,
      project_id: doc.project_id,
      category: doc.category,
      title: doc.title,
      content: doc.content,
    });
    if (doc.removeAfterCreate) {
      await srv.api('DELETE', 'knowledge', { id: doc.id, project_id: doc.project_id });
    }
  }

  const tStart = performance.now();
  const latencies = [];
  const missed = [];
  let hits = 0;
  let crossProjectLeaks = 0;
  let deletedLeaks = 0;

  for (const q of queries) {
    const q0 = performance.now();
    const res = await srv.api('GET', `projects/${q.project}/knowledge-search?q=${encodeURIComponent(q.query)}`);
    latencies.push(performance.now() - q0);
    const items = res.items || [];
    for (const it of items) {
      if (it.project_id !== q.project) crossProjectLeaks++;
      if (it.id === 'a-deleted' || it.id === 'b-deleted') deletedLeaks++;
    }
    if (q.expected === null) {
      if (items.length === 0) hits++;
      else missed.push({ ...q, got: items.map(x => x.id) });
    } else if (items.some(x => x.id === q.expected)) {
      hits++;
    } else {
      missed.push({ ...q, got: items.map(x => x.id) });
    }
  }
  const totalMs = Number((performance.now() - tStart).toFixed(3));
  const sortedLat = [...latencies].sort((a, b) => a - b);
  const p95Ms = Number(sortedLat[Math.max(0, Math.ceil(0.95 * sortedLat.length) - 1)].toFixed(3));
  const medianMs = Number(sortedLat[Math.max(0, Math.ceil(0.50 * sortedLat.length) - 1)].toFixed(3));
  assert.equal(crossProjectLeaks, 0);
  assert.equal(deletedLeaks, 0);

  // Spot-check CLI search parity on one Chinese query.
  const cliHit = runKbCli(dir, ['search', 'project-a', '登录超时']);
  assert.ok((cliHit.items || []).some(it => it.id === 'a-cn-login'));

  // Part 2: Live 4-task funnel (D=4, R=3, H=2, A=1 -> 3/4, 2/3, 1/2) via real HTTP + CLI parity.
  await srv.api('POST', 'knowledge/upsert', {
    id: 'ex-minutes-15',
    project_id: 'proj-funnel',
    category: 'design-example',
    title: 'minutes example 15',
    content: '{"field":"minutes","value":15}',
  });
  await srv.api('POST', 'knowledge/upsert', {
    id: 'note-only',
    project_id: 'proj-funnel',
    category: 'note',
    title: 'unrelated',
    content: 'plain operational note with marker UNRELATED_MARKER',
  });

  const intSpec = (field) => ({
    field,
    min: 1,
    max: 525600,
    rule_source: 'REQ-T06',
    accept: 'accept valid',
    reject: 'reject invalid',
  });

  // t1: design only (0 KB retrieved)
  await srv.api('POST', 'projects/proj-funnel/design/generate', {
    design_task_id: 't1',
    period: PERIOD,
    query: 'NO_SUCH_DOC_TOKEN',
    int_spec: intSpec('minutes'),
  });
  // t2: retrieved only (note-only matched search, not eligible/used)
  await srv.api('POST', 'projects/proj-funnel/design/generate', {
    design_task_id: 't2',
    period: PERIOD,
    query: 'UNRELATED_MARKER',
    int_spec: intSpec('other_field'),
  });
  // t3: retrieved + hit (ex-minutes-15 eligible & used, no case adopted)
  await srv.api('POST', 'projects/proj-funnel/design/generate', {
    design_task_id: 't3',
    period: PERIOD,
    query: 'minutes',
    int_spec: intSpec('minutes'),
  });
  // t4: retrieved + hit + adopted (save case referencing hit snippet)
  const d4 = await srv.api('POST', 'projects/proj-funnel/design/generate', {
    design_task_id: 't4',
    period: PERIOD,
    query: 'minutes',
    int_spec: intSpec('minutes'),
  });
  const hitRef = d4.knowledge_refs.find(r => r.knowledge_id === 'ex-minutes-15');
  assert.ok(hitRef, 'expected ex-minutes-15 in t4 knowledge_refs');
  await srv.api('POST', 'cases', {
    id: 'c-t4-1',
    project_id: 'proj-funnel',
    title: 'Minutes 15 case',
    kind: 'api',
    api: { method: 'GET', url: '/api/ping', expect_status: 200, expect_contains: ['ok'] },
    design_task_id: 't4',
    period: PERIOD,
    knowledge_refs: [{
      knowledge_id: hitRef.knowledge_id,
      knowledge_version: hitRef.knowledge_version,
      snippet_id: hitRef.snippet_id,
    }],
  });

  const httpMetrics = await srv.api('GET', `projects/proj-funnel/knowledge/metrics?period=${PERIOD}`);
  const cliMetrics = runKbCli(dir, ['metrics', 'proj-funnel', '--period', PERIOD]);
  assert.deepEqual(cliMetrics, httpMetrics, 'CLI and HTTP metrics must match exactly');
  assert.equal(httpMetrics.status, 'ok');
  assert.equal(httpMetrics.counts.design_tasks, 4);
  assert.equal(httpMetrics.counts.retrieved_tasks, 3);
  assert.equal(httpMetrics.counts.hit_tasks, 2);
  assert.equal(httpMetrics.counts.adopted_tasks, 1);
  assert.equal(httpMetrics.retrieval_rate.numerator, 3);
  assert.equal(httpMetrics.retrieval_rate.denominator, 4);
  assert.equal(httpMetrics.hit_rate.numerator, 2);
  assert.equal(httpMetrics.hit_rate.denominator, 3);
  assert.equal(httpMetrics.adoption_rate.numerator, 1);
  assert.equal(httpMetrics.adoption_rate.denominator, 2);

  // Part 3: Empty project zero denominator -> rate=null, unknown=true.
  const emptyMetrics = await srv.api('GET', `projects/proj-empty/knowledge/metrics?period=${PERIOD}`);
  assert.equal(emptyMetrics.status, 'unknown');
  assert.equal(emptyMetrics.retrieval_rate.rate, null);
  assert.equal(emptyMetrics.retrieval_rate.unknown, true);
  assert.equal(emptyMetrics.hit_rate.rate, null);
  assert.equal(emptyMetrics.hit_rate.unknown, true);
  assert.equal(emptyMetrics.adoption_rate.rate, null);
  assert.equal(emptyMetrics.adoption_rate.unknown, true);

  console.log(JSON.stringify({
    mode: 'live_blood_bin',
    kb_eval: {
      queries: queries.length,
      top5_hits: hits,
      top5_hit_rate: Number((hits / queries.length).toFixed(4)),
      missed,
      cross_project_leaks: crossProjectLeaks,
      deleted_leaks: deletedLeaks,
      latency: { total_ms: totalMs, median_ms: medianMs, p95_ms: p95Ms },
    },
    funnel_4_tasks: {
      design_tasks: httpMetrics.counts.design_tasks,
      retrieved_tasks: httpMetrics.counts.retrieved_tasks,
      hit_tasks: httpMetrics.counts.hit_tasks,
      adopted_tasks: httpMetrics.counts.adopted_tasks,
      retrieval_rate: `${httpMetrics.retrieval_rate.numerator}/${httpMetrics.retrieval_rate.denominator}`,
      hit_rate: `${httpMetrics.hit_rate.numerator}/${httpMetrics.hit_rate.denominator}`,
      adoption_rate: `${httpMetrics.adoption_rate.numerator}/${httpMetrics.adoption_rate.denominator}`,
      empty_project_unknown: {
        status: emptyMetrics.status,
        retrieval_rate: emptyMetrics.retrieval_rate.rate,
        hit_rate: emptyMetrics.hit_rate.rate,
        adoption_rate: emptyMetrics.adoption_rate.rate,
      },
    },
  }, null, 2));
} finally {
  await srv.stop();
  rmSync(dir, { recursive: true, force: true });
}
