#!/usr/bin/env node
// B4 evaluation script:
// 1) Dual-project same-name isolated KB dataset across 30 labeled queries
//    (Chinese, English, mixed identifiers, duplicates, renames, deletes, historical failures).
//    Verifies Top-5 hit rate, missed list, cross_project_leaks === 0, and latency.
// 2) Re-runs the 4 standard knowledge samples verifying read=4, matched=3, used=2,
//    adoption_rate=2/4, matched_adoption=2/3, and N/A when denominator is 0.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { withKnowledge } from '../skills/autoskill/scripts/design-cases.mjs';

function formatRatio(num, den) {
  if (!den) return 'N/A';
  return `${num}/${den}`;
}

function tokenize(text) {
  const normalized = String(text || '').toLowerCase();
  const ascii = normalized.match(/[a-z0-9_./=-]+/g) || [];
  const cjk = normalized.match(/[\u4e00-\u9fff]+/g) || [];
  const bigrams = [];
  for (const run of cjk) {
    bigrams.push(run);
    for (let i = 0; i < run.length - 1; i++) bigrams.push(run.slice(i, i + 2));
  }
  return new Set([...ascii, ...bigrams]);
}

function searchKb(dataset, projectId, query, topK = 5) {
  const qNorm = query.trim().toLowerCase();
  const qTokens = tokenize(qNorm);
  const scored = [];
  for (const item of dataset) {
    // Strict project isolation and deleted-item exclusion.
    if (item.project_id !== projectId || item.deleted) continue;
    const hay = [item.id, item.title, item.category, item.content, ...(item.aliases || [])].join(' ').toLowerCase();
    let score = 0;
    if (hay.includes(qNorm)) score += 10;
    const itemTokens = tokenize(hay);
    for (const t of qTokens) {
      if (itemTokens.has(t)) score += 2;
      else if (hay.includes(t)) score += 1;
    }
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id));
  return scored.slice(0, topK).map(s => s.item);
}

const dataset = [
  // Project A: primary Chinese / English / mixed / dup / rename / deleted / failure records
  { id: 'a-cn-login', project_id: 'project-a', category: 'failure', title: '登录超时', content: 'POST /api/login 返回 504 登录接口超时 30s', aliases: ['login timeout'] },
  { id: 'a-cn-form', project_id: 'project-a', category: 'rule', title: '表单校验失败', content: 'interval minutes 必须为 1 到 525600 的整数', aliases: ['校验规则'] },
  { id: 'a-cn-order-dup1', project_id: 'project-a', category: 'failure', title: '订单创建重复', content: '重复点击提交按钮导致订单创建重复 idempotency', aliases: [] },
  { id: 'a-cn-order-dup2', project_id: 'project-a', category: 'failure', title: '订单创建重复', content: '重复点击提交按钮导致订单创建重复 idempotency', aliases: [] },
  { id: 'a-en-timeout', project_id: 'project-a', category: 'failure', title: 'gateway timeout', content: 'Upstream gateway timeout after 15000ms retry needed', aliases: [] },
  { id: 'a-en-csrf', project_id: 'project-a', category: 'security', title: 'csrf_token missing', content: 'Reject state-changing request without valid csrf_token header', aliases: [] },
  { id: 'a-en-backoff', project_id: 'project-a', category: 'pattern', title: 'retry_backoff policy', content: 'Exponential retry_backoff for transient 503 responses', aliases: [] },
  { id: 'a-mix-patch', project_id: 'project-a', category: 'contract', title: 'POST /api/tasks/t', content: 'Task update expects expected_revision matching current revision', aliases: ['PATCH /tasks/t'] },
  { id: 'a-mix-stale', project_id: 'project-a', category: 'failure', title: 'ERR_STALE_REV_409', content: 'HTTP 409 stale revision conflict on concurrent edit', aliases: [] },
  { id: 'a-mix-interval', project_id: 'project-a', category: 'design-example', title: 'interval=60', content: '{"field":"minutes","value":60}', aliases: ['每 60 分钟'] },
  { id: 'a-renamed', project_id: 'project-a', category: 'note', title: '新项目巡检配置', content: '已由旧名"旧巡检模板"重命名，保留原有调度规则', aliases: ['旧巡检模板', 'legacy-patrol'] },
  { id: 'a-deleted', project_id: 'project-a', category: 'failure', title: '已删除历史条目', content: 'deleted_marker_should_never_appear 历史废弃记录', deleted: true },
  { id: 'a-hist-fail-1', project_id: 'project-a', category: 'failure', title: '预览异常中断', content: 'preview_broken 断言失败后停止，不触发后续提交', aliases: [] },
  { id: 'a-hist-fail-2', project_id: 'project-a', category: 'failure', title: '导出快照缺失', content: 'data/export missing tasks field after migration', aliases: [] },
  { id: 'a-same-name', project_id: 'project-a', category: 'note', title: '同名隔离验证条目', content: 'SHARED_TITLE_MARKER only belongs to project-a', aliases: [] },
  { id: 'a-cn-perm', project_id: 'project-a', category: 'security', title: '跨源写入拒绝', content: 'Origin 不受信任时返回 403 且状态不变', aliases: [] },
  { id: 'a-cn-report', project_id: 'project-a', category: 'artifact', title: '测试简报导出', content: '生成 测试用例.xlsx 与 Bug清单.md 报告文件', aliases: [] },
  { id: 'a-en-lock', project_id: 'project-a', category: 'storage', title: 'sqlite busy lock', content: 'WAL mode retry on SQLITE_BUSY write contention', aliases: [] },
  { id: 'a-mix-env', project_id: 'project-a', category: 'security', title: '${ENV:API_TOKEN}', content: 'Credential placeholder expanded only at replay time', aliases: ['env secret'] },
  { id: 'a-mix-session', project_id: 'project-a', category: 'browser', title: 'AUTOSKILL_PW_SESSION', content: 'Isolate concurrent Playwright browser sessions by env var', aliases: [] },

  // Project B: same-name isolation counterparts (MUST NEVER leak into project-a searches)
  { id: 'b-same-name', project_id: 'project-b', category: 'note', title: '同名隔离验证条目', content: 'SHARED_TITLE_MARKER only belongs to project-b', aliases: [] },
  { id: 'b-cn-login', project_id: 'project-b', category: 'failure', title: '登录超时', content: 'project-b 登录超时隔离测试 secret_b_only', aliases: ['login timeout'] },
  { id: 'b-mix-stale', project_id: 'project-b', category: 'failure', title: 'ERR_STALE_REV_409', content: 'project-b 409 conflict record', aliases: [] },
  { id: 'b-en-csrf', project_id: 'project-b', category: 'security', title: 'csrf_token missing', content: 'project-b csrf policy', aliases: [] },
  { id: 'b-deleted', project_id: 'project-b', category: 'failure', title: '已删除条目B', content: 'deleted_marker_b', deleted: true },
];

const queries = [
  // Chinese (8)
  { project: 'project-a', query: '登录超时', expected: 'a-cn-login' },
  { project: 'project-a', query: '表单校验失败', expected: 'a-cn-form' },
  { project: 'project-a', query: '订单创建重复', expected: 'a-cn-order-dup1' },
  { project: 'project-a', query: '跨源写入拒绝', expected: 'a-cn-perm' },
  { project: 'project-a', query: '测试简报导出', expected: 'a-cn-report' },
  { project: 'project-a', query: '预览异常中断', expected: 'a-hist-fail-1' },
  { project: 'project-a', query: '导出快照缺失', expected: 'a-hist-fail-2' },
  { project: 'project-a', query: '同名隔离验证条目', expected: 'a-same-name' },
  // English (6)
  { project: 'project-a', query: 'gateway timeout', expected: 'a-en-timeout' },
  { project: 'project-a', query: 'csrf_token', expected: 'a-en-csrf' },
  { project: 'project-a', query: 'retry_backoff', expected: 'a-en-backoff' },
  { project: 'project-a', query: 'SQLITE_BUSY', expected: 'a-en-lock' },
  { project: 'project-a', query: 'idempotency', expected: 'a-cn-order-dup1' },
  { project: 'project-a', query: 'data/export', expected: 'a-hist-fail-2' },
  // Mixed identifiers (6)
  { project: 'project-a', query: 'POST /api/tasks/t', expected: 'a-mix-patch' },
  { project: 'project-a', query: 'ERR_STALE_REV_409', expected: 'a-mix-stale' },
  { project: 'project-a', query: 'interval=60', expected: 'a-mix-interval' },
  { project: 'project-a', query: 'ENV:API_TOKEN', expected: 'a-mix-env' },
  { project: 'project-a', query: 'AUTOSKILL_PW_SESSION', expected: 'a-mix-session' },
  { project: 'project-a', query: 'PATCH /tasks/t', expected: 'a-mix-patch' },
  // Rename & historical aliases (4)
  { project: 'project-a', query: '旧巡检模板', expected: 'a-renamed' },
  { project: 'project-a', query: 'legacy-patrol', expected: 'a-renamed' },
  { project: 'project-a', query: '新项目巡检配置', expected: 'a-renamed' },
  { project: 'project-a', query: '每 60 分钟', expected: 'a-mix-interval' },
  // Project B isolation queries (4)
  { project: 'project-b', query: '同名隔离验证条目', expected: 'b-same-name' },
  { project: 'project-b', query: '登录超时', expected: 'b-cn-login' },
  { project: 'project-b', query: 'ERR_STALE_REV_409', expected: 'b-mix-stale' },
  { project: 'project-b', query: 'csrf_token', expected: 'b-en-csrf' },
  // Negative / deleted-item queries (2) — expected null (must NOT return deleted item)
  { project: 'project-a', query: 'deleted_marker_should_never_appear', expected: null },
  { project: 'project-b', query: 'deleted_marker_b', expected: null },
];

assert.equal(queries.length, 30, 'Expected exactly 30 labeled queries');

const tStart = performance.now();
const latencies = [];
const missed = [];
let hits = 0;
let crossProjectLeaks = 0;
let deletedLeaks = 0;

for (const q of queries) {
  const q0 = performance.now();
  const top5 = searchKb(dataset, q.project, q.query, 5);
  latencies.push(performance.now() - q0);

  for (const hit of top5) {
    if (hit.project_id !== q.project) crossProjectLeaks++;
    if (hit.deleted) deletedLeaks++;
  }

  if (q.expected === null) {
    if (top5.length === 0) hits++;
    else missed.push({ ...q, got: top5.map(x => x.id) });
  } else {
    const found = top5.some(x => x.id === q.expected);
    if (found) hits++;
    else missed.push({ ...q, got: top5.map(x => x.id) });
  }
}

const totalMs = Number((performance.now() - tStart).toFixed(3));
const sortedLat = [...latencies].sort((a, b) => a - b);
const p95Ms = Number(sortedLat[Math.max(0, Math.ceil(0.95 * sortedLat.length) - 1)].toFixed(3));
const medianMs = Number(sortedLat[Math.max(0, Math.ceil(0.50 * sortedLat.length) - 1)].toFixed(3));

assert.equal(crossProjectLeaks, 0, 'Cross-project leaks must be 0');
assert.equal(deletedLeaks, 0, 'Deleted items must never be returned');

// Part 2: Re-run the 4 standard knowledge samples verifying read=4, matched=3, used=2
const spec = {
  project_id: 'p',
  field: 'minutes',
  min: 1,
  max: 525600,
  accept: '任务规则、启用状态与输入一致，暂停时无到期时间',
  reject: '返回 400，任务和修订号不变',
};
const standardKb4 = {
  project_id: 'p',
  kb: [
    { id: 'k1', project_id: 'p', category: 'design-example', content: '{"field":"minutes","value":15}' }, // matched & novel -> used
    { id: 'k2', project_id: 'p', category: 'design-example', content: '{"field":"minutes","value":90}' }, // matched & novel -> used
    { id: 'k3', project_id: 'p', category: 'design-example', content: '{"field":"minutes","value":1}' },  // matched but already in boundary baseline
    { id: 'k4', project_id: 'p', category: 'note', content: 'unrelated note' },                           // read but not matched
  ],
};
const eval4 = withKnowledge(spec, standardKb4);
const read = eval4.knowledge.read;
const matched = eval4.knowledge.eligible;
const used = eval4.knowledge.used.length;
const adoptionRate = formatRatio(used, read);
const matchedAdoption = formatRatio(used, matched);

assert.equal(read, 4);
assert.equal(matched, 3);
assert.equal(used, 2);
assert.equal(adoptionRate, '2/4');
assert.equal(matchedAdoption, '2/3');

// Denominator 0 check -> N/A
const emptyEval = withKnowledge(spec, { project_id: 'p', kb: [] });
const zeroAdoption = formatRatio(emptyEval.knowledge.used.length, emptyEval.knowledge.read);
const zeroMatchedAdoption = formatRatio(emptyEval.knowledge.used.length, emptyEval.knowledge.eligible);
assert.equal(zeroAdoption, 'N/A');
assert.equal(zeroMatchedAdoption, 'N/A');

const report = {
  kb_eval: {
    queries: queries.length,
    top5_hits: hits,
    top5_hit_rate: Number((hits / queries.length).toFixed(4)),
    missed,
    cross_project_leaks: crossProjectLeaks,
    deleted_leaks: deletedLeaks,
    latency: { total_ms: totalMs, median_ms: medianMs, p95_ms: p95Ms },
  },
  standard_4_samples: {
    read,
    matched,
    used,
    adoption_rate: adoptionRate,
    matched_adoption: matchedAdoption,
    zero_denominator_display: { adoption_rate: zeroAdoption, matched_adoption: zeroMatchedAdoption },
  },
};

console.log(JSON.stringify(report, null, 2));
