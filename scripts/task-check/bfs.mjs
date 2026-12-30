#!/usr/bin/env node
// C4 bounded state-graph BFS explorer.
// Nodes are keyed by (role, page, business_state, context).
// Enforces --max-depth, --max-nodes, --max-ms, and --max-side-effects budgets,
// emits unified 7-bucket metrics summing to total_nodes alongside legacy
// explored / blocked / unexplored / paths fields, adds live bearer 401/403 probes,
// and writes tasks.dot + tasks.json.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { actions, trace } from './live.mjs';

const SIDE_EFFECT_ACTIONS = new Set(['manual', 'create', 'edit', 'enable', 'pause', 'drop', 'restore']);
const BUCKET_NAMES = [
  'passed_2xx',
  'expected_reject',
  'unexpected_error',
  'broken',
  'blocked',
  'skipped',
  'unexplored',
];
const BUCKET_RANK = {
  passed_2xx: 0,
  expected_reject: 1,
  skipped: 2,
  unexplored: 2,
  blocked: 3,
  unexpected_error: 4,
  broken: 5,
};

function parseArgs(argv) {
  const opts = {
    out: '',
    maxDepth: 3,
    maxNodes: 24,
    maxMs: 60000,
    maxSideEffects: 64,
    mode: 'auto', // auto | live | dry-run
  };
  for (const arg of argv) {
    if (arg.startsWith('--out=')) opts.out = arg.slice(6);
    else if (arg.startsWith('--max-depth=')) opts.maxDepth = Number(arg.slice(12));
    else if (arg.startsWith('--max-nodes=')) opts.maxNodes = Number(arg.slice(12));
    else if (arg.startsWith('--max-ms=')) opts.maxMs = Number(arg.slice(9));
    else if (arg.startsWith('--max-side-effects=')) opts.maxSideEffects = Number(arg.slice(19));
    else if (arg.startsWith('--mode=')) opts.mode = arg.slice(7);
    else if (arg === '--dry-run') opts.mode = 'dry-run';
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/task-check/bfs.mjs OUT_DIR [--max-depth=3] [--max-nodes=24] [--max-ms=60000] [--max-side-effects=64] [--mode=auto|live|dry-run]',
      );
      process.exit(0);
    } else if (!arg.startsWith('--') && !opts.out) {
      opts.out = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.out) throw new Error('usage: node scripts/task-check/bfs.mjs OUT_DIR [options]');
  if (!Number.isInteger(opts.maxDepth) || opts.maxDepth < 0) throw new Error('--max-depth must be a non-negative integer');
  if (!Number.isInteger(opts.maxNodes) || opts.maxNodes < 1) throw new Error('--max-nodes must be a positive integer');
  if (!Number.isFinite(opts.maxMs) || opts.maxMs <= 0) throw new Error('--max-ms must be positive');
  if (!Number.isInteger(opts.maxSideEffects) || opts.maxSideEffects < 0) throw new Error('--max-side-effects must be a non-negative integer');
  if (!['auto', 'live', 'dry-run'].includes(opts.mode)) throw new Error('--mode must be auto, live, or dry-run');
  return opts;
}

function makeNode(role, page, business_state, context) {
  return { role, page, business_state, context };
}

function nodeKey(n) {
  return `${n.role}|${n.page}|${n.business_state}|${n.context}`;
}

function predictAction(businessState, action) {
  if (action === 'restore') return { status: 200, next: businessState === 'active' ? 'paused' : businessState, page: '/data/import', context: 'restored', method: 'POST', path: '/data/import' };
  if (action === 'manual') return businessState === 'empty'
    ? { status: 200, next: 'manual', page: '/tasks', context: 'clean', method: 'POST', path: '/tasks' }
    : { status: 400, next: businessState, page: '/tasks', context: 'blocked-dup', method: 'POST', path: '/tasks' };
  if (action === 'create') return businessState === 'empty'
    ? { status: 200, next: 'active', page: '/tasks', context: 'clean', method: 'POST', path: '/tasks' }
    : { status: 400, next: businessState, page: '/tasks', context: 'blocked-dup', method: 'POST', path: '/tasks' };
  if (businessState === 'empty') {
    return { status: 404, next: 'empty', page: '/tasks/t', context: 'missing', method: action === 'drop' ? 'DELETE' : 'PATCH', path: '/tasks/t' };
  }
  if (action === 'stale') return { status: 409, next: businessState, page: '/tasks/t', context: 'conflict', method: 'PATCH', path: '/tasks/t' };
  if (action === 'invalid') return { status: 400, next: businessState, page: '/tasks/t', context: 'invalid', method: 'PATCH', path: '/tasks/t' };
  if (action === 'enable' && businessState === 'manual') {
    return { status: 400, next: businessState, page: '/tasks/t', context: 'invalid', method: 'PATCH', path: '/tasks/t' };
  }
  if (action === 'drop') return { status: 200, next: 'empty', page: '/tasks/t', context: 'clean', method: 'DELETE', path: '/tasks/t' };
  if (action === 'enable') return { status: 200, next: 'active', page: '/tasks/t', context: 'clean', method: 'PATCH', path: '/tasks/t' };
  if ((action === 'edit' && businessState === 'manual') || (action === 'pause' && businessState === 'active')) {
    return { status: 200, next: 'paused', page: '/tasks/t', context: 'clean', method: 'PATCH', path: '/tasks/t' };
  }
  return { status: 200, next: businessState, page: '/tasks/t', context: 'clean', method: 'PATCH', path: '/tasks/t' };
}

function classifyTransition(expectedStatus, observedStatus) {
  if (observedStatus >= 500) return 'broken';
  if (observedStatus !== expectedStatus) return 'unexpected_error';
  if (observedStatus >= 400) return 'expected_reject';
  if (observedStatus >= 200 && observedStatus < 300) return 'passed_2xx';
  return 'unexpected_error';
}

function escapeDot(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function runAuthProbes() {
  const bin = process.env.AUTOSKILL_BLOOD_BIN;
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-task-bfs-auth-'));
  const token = 'task-bfs-tok-0123456789abcdef';
  const child = spawn(bin, ['serve', '0', '0', dir], {
    env: { ...process.env, AUTOSKILL_DATA_DIR: dir, AUTOSKILL_HOST_TOKEN: token, AUTOSKILL_TASK_WORKER_EMBED: '0' },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  try {
    const rl = createInterface({ input: child.stdout });
    const [line] = await once(rl, 'line', { signal: AbortSignal.timeout(8000) });
    rl.close();
    const base = `http://127.0.0.1:${JSON.parse(line).port}`;
    const probes = [
      {
        action: 'unauth_post_task',
        role: 'unauth_client',
        page: '/tasks',
        context: 'unauth-401',
        method: 'POST',
        path: '/api/tasks',
        headers: { 'Content-Type': 'application/json' },
        body: { id: 't_unauth', project_id: 'p', title: 'x' },
        expectedStatus: 401,
      },
      {
        action: 'cross_site_post_task',
        role: 'cross_site',
        page: '/tasks',
        context: 'cross-site-403',
        method: 'POST',
        path: '/api/tasks',
        headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
        body: { id: 't_evil', project_id: 'p', title: 'x' },
        expectedStatus: 403,
      },
    ];
    const results = [];
    for (const p of probes) {
      const r = await fetch(base + p.path, {
        method: p.method,
        headers: p.headers,
        body: JSON.stringify(p.body),
        signal: AbortSignal.timeout(5000),
      });
      await r.text();
      results.push({ ...p, status: r.status });
    }
    return results;
  } finally {
    if (child.exitCode === null && child.pid) {
      child.kill('SIGTERM');
      await once(child, 'close').catch(() => {});
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  mkdirSync(opts.out, { recursive: true });

  const hasBin = Boolean(process.env.AUTOSKILL_BLOOD_BIN && existsSync(process.env.AUTOSKILL_BLOOD_BIN));
  if ((opts.mode === 'auto' || opts.mode === 'live') && !hasBin) {
    console.error(
      `ERROR: AUTOSKILL_BLOOD_BIN is required for --mode=${opts.mode} (got ${process.env.AUTOSKILL_BLOOD_BIN || 'unset'}). Pass --dry-run explicitly to simulate.`,
    );
    process.exit(1);
  }
  const resolvedMode = opts.mode === 'dry-run' ? 'dry-run' : 'live';

  const startMs = performance.now();
  const root = makeNode('operator', '/tasks', 'empty', 'clean');
  const rootKey = nodeKey(root);

  const discovered = new Map([[rootKey, { node: root, depth: 0, prefix: [], status_code: 200, bucket: 'passed_2xx' }]]);
  const explored = new Map();
  const blocked = [];
  const skipped = new Map();
  const unexplored = new Map();
  const edges = [];
  const grouped = new Map();
  const statusCodes = {};
  const rolesSet = new Set(['operator']);

  function bumpStatus(code) {
    if (code === null || code === undefined) return;
    const k = String(code);
    statusCodes[k] = (statusCodes[k] || 0) + 1;
  }
  bumpStatus(200);

  let sideEffectsUsed = 0;
  const queue = [rootKey];
  let budgetStopReason = null;

  while (queue.length > 0) {
    const elapsedMs = performance.now() - startMs;
    if (elapsedMs >= opts.maxMs) {
      budgetStopReason = `max-ms (${opts.maxMs}ms)`;
      for (const remaining of queue) {
        const item = discovered.get(remaining);
        skipped.set(remaining, { ...item.node, depth: item.depth, prefix: item.prefix, reason: budgetStopReason });
      }
      break;
    }

    const fromKey = queue.shift();
    if (explored.has(fromKey)) continue;
    const current = discovered.get(fromKey);

    if (current.depth >= opts.maxDepth) {
      unexplored.set(fromKey, {
        ...current.node,
        depth: current.depth,
        prefix: current.prefix,
        status_code: current.status_code ?? null,
        reason: `max-depth (${opts.maxDepth})`,
      });
      continue;
    }

    explored.set(fromKey, {
      ...current.node,
      depth: current.depth,
      prefix: current.prefix,
      status_code: current.status_code ?? 200,
      bucket: current.bucket ?? 'passed_2xx',
    });

    for (const action of actions) {
      if (performance.now() - startMs >= opts.maxMs) {
        budgetStopReason = `max-ms (${opts.maxMs}ms)`;
        break;
      }
      const hasSideEffect = SIDE_EFFECT_ACTIONS.has(action);
      if (hasSideEffect && sideEffectsUsed >= opts.maxSideEffects) {
        budgetStopReason = `max-side-effects (${opts.maxSideEffects})`;
        skipped.set(`${fromKey}#${action}`, {
          ...current.node,
          pending_action: action,
          depth: current.depth + 1,
          prefix: [...current.prefix, action],
          reason: budgetStopReason,
        });
        continue;
      }

      const replay = [...current.prefix, action];
      const expected = predictAction(current.node.business_state, action);
      const t0 = performance.now();
      let observed;

      if (resolvedMode === 'live') {
        try {
          observed = await trace(replay);
        } catch (error) {
          console.error('BFS shortest failing prefix', replay);
          throw error;
        }
      } else {
        observed = {
          state: expected.next,
          status: expected.status,
          method: expected.method,
          path: expected.path,
        };
      }
      const durationMs = Number((performance.now() - t0).toFixed(3));
      const realWrite = hasSideEffect && observed.status >= 200 && observed.status < 300;
      if (realWrite) sideEffectsUsed++;

      bumpStatus(observed.status);
      const edgeBucket = classifyTransition(expected.status, observed.status);
      const toNode = makeNode(current.node.role, expected.page, observed.state, expected.context);
      const toKey = nodeKey(toNode);
      const isBlocked = observed.status >= 400;

      const edge = {
        from: fromKey,
        to: toKey,
        action,
        label: `${action} ${observed.status}`,
        role: current.node.role,
        status_code: observed.status,
        bucket: edgeBucket,
        replay,
        expected: { status: expected.status, business_state: expected.next },
        observed: { status: observed.status, business_state: observed.state, method: observed.method, path: observed.path },
        evidence: {
          mode: resolvedMode,
          blocked: isBlocked,
          side_effect: realWrite,
          duration_ms: durationMs,
        },
      };
      edges.push(edge);

      const gKey = `${fromKey}\u0000${toKey}`;
      if (!grouped.has(gKey)) {
        grouped.set(gKey, {
          from: fromKey,
          to: toKey,
          labels: [],
          worstBucket: edgeBucket,
          worstStatus: observed.status,
          blocked: isBlocked,
        });
      }
      const g = grouped.get(gKey);
      g.labels.push(`${action} ${observed.status}`);
      if (BUCKET_RANK[edgeBucket] >= BUCKET_RANK[g.worstBucket]) {
        g.worstBucket = edgeBucket;
      }
      if (observed.status > g.worstStatus) g.worstStatus = observed.status;
      if (isBlocked) g.blocked = true;

      if (isBlocked) {
        blocked.push({
          node: toNode,
          key: toKey,
          via: action,
          replay,
          status: observed.status,
          reason: `HTTP ${observed.status} guard`,
        });
      }

      if (!discovered.has(toKey)) {
        if (discovered.size >= opts.maxNodes) {
          budgetStopReason = `max-nodes (${opts.maxNodes})`;
          skipped.set(toKey, {
            ...toNode,
            depth: current.depth + 1,
            prefix: replay,
            status_code: observed.status,
            reason: budgetStopReason,
          });
        } else {
          discovered.set(toKey, {
            node: toNode,
            depth: current.depth + 1,
            prefix: replay,
            status_code: observed.status,
            bucket: edgeBucket,
          });
          queue.push(toKey);
        }
      }
    }
  }

  for (const k of queue) {
    if (!explored.has(k) && !unexplored.has(k) && !skipped.has(k)) {
      const item = discovered.get(k);
      unexplored.set(k, {
        ...item.node,
        depth: item.depth,
        prefix: item.prefix,
        status_code: item.status_code ?? null,
        reason: budgetStopReason || 'queued-at-stop',
      });
    }
  }

  // Bearer 401 & cross-site 403 auth probes in live mode
  if (resolvedMode === 'live') {
    const authResults = await runAuthProbes();
    for (const ar of authResults) {
      rolesSet.add(ar.role);
      bumpStatus(ar.status);
      const aNode = makeNode(ar.role, ar.page, 'empty', ar.context);
      const aKey = nodeKey(aNode);
      const aBucket = classifyTransition(ar.expectedStatus, ar.status);
      explored.set(aKey, {
        ...aNode,
        depth: 1,
        prefix: [ar.action],
        status_code: ar.status,
        bucket: aBucket,
      });
      const edge = {
        from: rootKey,
        to: aKey,
        action: ar.action,
        label: `${ar.action} ${ar.status}`,
        role: ar.role,
        status_code: ar.status,
        bucket: aBucket,
        replay: [ar.action],
        expected: { status: ar.expectedStatus, business_state: 'empty' },
        observed: { status: ar.status, business_state: 'empty', method: ar.method, path: ar.path },
        evidence: { mode: resolvedMode, blocked: ar.status >= 400, side_effect: false, duration_ms: 0 },
      };
      edges.push(edge);
      grouped.set(`${rootKey}\u0000${aKey}`, {
        from: rootKey,
        to: aKey,
        labels: [`${ar.action} ${ar.status}`],
        worstBucket: aBucket,
        worstStatus: ar.status,
        blocked: ar.status >= 400,
      });
      if (ar.status >= 400) {
        blocked.push({
          node: aNode,
          key: aKey,
          via: ar.action,
          replay: [ar.action],
          status: ar.status,
          reason: `HTTP ${ar.status} auth guard`,
        });
      }
    }
  }

  // Build unified mutually-exclusive nodes[] (sum(buckets) === total_nodes)
  const unifiedNodes = new Map();
  for (const [key, v] of explored.entries()) {
    unifiedNodes.set(key, {
      id: key,
      key,
      role: v.role,
      page: v.page,
      business_state: v.business_state,
      context: v.context,
      depth: v.depth,
      bucket: v.bucket || 'passed_2xx',
      status_code: v.status_code ?? null,
      shortest_path: v.prefix || [],
      prefix: v.prefix || [],
    });
  }
  for (const [key, v] of skipped.entries()) {
    if (unifiedNodes.has(key)) continue;
    unifiedNodes.set(key, {
      id: key,
      key,
      role: v.role,
      page: v.page,
      business_state: v.business_state,
      context: v.context,
      depth: v.depth,
      bucket: 'skipped',
      status_code: v.status_code ?? null,
      shortest_path: v.prefix || [],
      prefix: v.prefix || [],
      reason: v.reason,
    });
  }
  for (const [key, v] of unexplored.entries()) {
    if (unifiedNodes.has(key)) continue;
    unifiedNodes.set(key, {
      id: key,
      key,
      role: v.role,
      page: v.page,
      business_state: v.business_state,
      context: v.context,
      depth: v.depth,
      bucket: 'unexplored',
      status_code: v.status_code ?? null,
      shortest_path: v.prefix || [],
      prefix: v.prefix || [],
      reason: v.reason,
    });
  }

  const buckets = Object.fromEntries(BUCKET_NAMES.map((b) => [b, 0]));
  const brokenList = [];
  const unexpectedList = [];
  for (const n of unifiedNodes.values()) {
    buckets[n.bucket] = (buckets[n.bucket] || 0) + 1;
    if (n.bucket === 'broken') brokenList.push(n);
    if (n.bucket === 'unexpected_error') unexpectedList.push(n);
  }

  const totalMs = Number((performance.now() - startMs).toFixed(3));
  const nodeColorMap = {
    passed_2xx: '#d9f2e6',
    expected_reject: '#d1ecf1',
    skipped: '#f4f4f5',
    unexplored: '#e2e3e5',
    blocked: '#fde2e1',
    unexpected_error: '#f5c6cb',
    broken: '#f8d7da',
  };
  const edgeColorMap = {
    broken: ' color="#991b1b"',
    unexpected_error: ' color="#b91c1c"',
    blocked: ' color="#c0392b"',
    expected_reject: ' color="#0c5460"',
  };

  const dotLines = [
    'digraph AutoSkillBoundedBFS {',
    '  rankdir=LR;',
    '  node [shape=box, fontname="sans-serif"];',
  ];
  for (const n of unifiedNodes.values()) {
    const style = n.bucket === 'skipped' || n.bucket === 'unexplored' ? 'dashed,filled' : 'filled';
    dotLines.push(`  "${escapeDot(n.key)}" [style="${style}", fillcolor="${nodeColorMap[n.bucket] || '#ffffff'}"];`);
  }
  for (const { from, to, labels, worstBucket } of grouped.values()) {
    const color = edgeColorMap[worstBucket] || '';
    dotLines.push(`  "${escapeDot(from)}" -> "${escapeDot(to)}" [label="${escapeDot(labels.join('\\n'))}"${color}];`);
  }
  dotLines.push('}');

  const paths = {};
  for (const [k, v] of explored) paths[k] = v.prefix;

  const report = {
    mode: resolvedMode,
    budget: {
      max_depth: opts.maxDepth,
      max_nodes: opts.maxNodes,
      max_ms: opts.maxMs,
      max_side_effects: opts.maxSideEffects,
    },
    usage: {
      elapsed_ms: totalMs,
      discovered_nodes: discovered.size,
      explored_nodes: explored.size,
      blocked_transitions: blocked.length,
      skipped_nodes: skipped.size,
      unexplored_nodes: unexplored.size,
      side_effects_used: sideEffectsUsed,
      edges: edges.length,
      stop_reason: budgetStopReason,
    },
    buckets,
    total_nodes: unifiedNodes.size,
    total_edges: edges.length,
    roles: [...rolesSet].sort(),
    status_codes: statusCodes,
    broken: brokenList,
    unexpected_error: unexpectedList,
    paths,
    nodes: [...unifiedNodes.values()],
    explored: Array.from(explored.entries()).map(([key, v]) => ({ key, ...v })),
    blocked,
    skipped: Array.from(skipped.entries()).map(([key, v]) => ({ key, ...v })),
    unexplored: Array.from(unexplored.entries()).map(([key, v]) => ({ key, ...v })),
    edges,
  };

  writeFileSync(join(opts.out, 'tasks.dot'), `${dotLines.join('\n')}\n`);
  writeFileSync(join(opts.out, 'tasks.json'), JSON.stringify(report, null, 2));
  console.log(
    `BFS(${resolvedMode}): total=${unifiedNodes.size}, passed_2xx=${buckets.passed_2xx}, expected_reject=${buckets.expected_reject}, unexpected_error=${buckets.unexpected_error}, broken=${buckets.broken}, blocked=${buckets.blocked}, skipped=${buckets.skipped}, unexplored=${buckets.unexplored}, edges=${edges.length}, side_effects=${sideEffectsUsed}, elapsed=${totalMs}ms`,
  );
  if (brokenList.length > 0 || unexpectedList.length > 0) {
    process.exitCode = 1;
  }
}

run().catch(error => {
  console.error(`ERROR: ${error.message}`);
  process.exit(1);
});
