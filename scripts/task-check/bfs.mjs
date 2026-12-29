#!/usr/bin/env node
// C4 bounded state-graph BFS explorer.
// Nodes are keyed by (role, page, business_state, context).
// Enforces --max-depth, --max-nodes, --max-ms, and --max-side-effects budgets,
// separates explored / blocked / unexplored sets, and writes tasks.dot + tasks.json.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { actions, trace } from './live.mjs';

const SIDE_EFFECT_ACTIONS = new Set(['manual', 'create', 'edit', 'enable', 'pause', 'drop', 'restore']);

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

function escapeDot(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  mkdirSync(opts.out, { recursive: true });

  const resolvedMode = opts.mode === 'auto'
    ? (process.env.AUTOSKILL_BLOOD_BIN ? 'live' : 'dry-run')
    : opts.mode;

  const startMs = performance.now();
  const root = makeNode('operator', '/tasks', 'empty', 'clean');
  const rootKey = nodeKey(root);

  const discovered = new Map([[rootKey, { node: root, depth: 0, prefix: [] }]]);
  const explored = new Map();
  const blocked = [];
  const unexplored = new Map();
  const edges = [];
  const grouped = new Map();

  let sideEffectsUsed = 0;
  const queue = [rootKey];
  let budgetStopReason = null;

  while (queue.length > 0) {
    const elapsedMs = performance.now() - startMs;
    if (elapsedMs >= opts.maxMs) {
      budgetStopReason = `max-ms (${opts.maxMs}ms)`;
      for (const remaining of queue) {
        const item = discovered.get(remaining);
        unexplored.set(remaining, { ...item.node, depth: item.depth, prefix: item.prefix, reason: budgetStopReason });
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
        reason: `max-depth (${opts.maxDepth})`,
      });
      continue;
    }

    explored.set(fromKey, { ...current.node, depth: current.depth, prefix: current.prefix });

    for (const action of actions) {
      if (performance.now() - startMs >= opts.maxMs) {
        budgetStopReason = `max-ms (${opts.maxMs}ms)`;
        break;
      }
      const hasSideEffect = SIDE_EFFECT_ACTIONS.has(action);
      if (hasSideEffect && sideEffectsUsed >= opts.maxSideEffects) {
        budgetStopReason = `max-side-effects (${opts.maxSideEffects})`;
        unexplored.set(`${fromKey}#${action}`, {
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
      if (hasSideEffect) sideEffectsUsed++;

      const toNode = makeNode(current.node.role, expected.page, observed.state, expected.context);
      const toKey = nodeKey(toNode);
      const isBlocked = observed.status >= 400;

      const edge = {
        from: fromKey,
        to: toKey,
        action,
        replay,
        expected: { status: expected.status, business_state: expected.next },
        observed: { status: observed.status, business_state: observed.state, method: observed.method, path: observed.path },
        evidence: {
          mode: resolvedMode,
          blocked: isBlocked,
          side_effect: hasSideEffect,
          duration_ms: durationMs,
        },
      };
      edges.push(edge);

      const gKey = `${fromKey}\u0000${toKey}`;
      if (!grouped.has(gKey)) grouped.set(gKey, { from: fromKey, to: toKey, labels: [], blocked: isBlocked });
      grouped.get(gKey).labels.push(`${action} ${observed.status}`);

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
          unexplored.set(toKey, {
            ...toNode,
            depth: current.depth + 1,
            prefix: replay,
            reason: budgetStopReason,
          });
        } else {
          discovered.set(toKey, { node: toNode, depth: current.depth + 1, prefix: replay });
          queue.push(toKey);
        }
      }
    }
  }

  for (const k of queue) {
    if (!explored.has(k) && !unexplored.has(k)) {
      const item = discovered.get(k);
      unexplored.set(k, {
        ...item.node,
        depth: item.depth,
        prefix: item.prefix,
        reason: budgetStopReason || 'queued-at-stop',
      });
    }
  }

  const totalMs = Number((performance.now() - startMs).toFixed(3));
  const blockedKeys = new Set(blocked.map(b => b.key));

  const dotLines = [
    'digraph AutoSkillBoundedBFS {',
    '  rankdir=LR;',
    '  node [shape=box, fontname="sans-serif"];',
  ];
  for (const key of explored.keys()) {
    dotLines.push(`  "${escapeDot(key)}" [style="filled", fillcolor="#d9f2e6"];`);
  }
  for (const key of blockedKeys) {
    if (!explored.has(key)) {
      dotLines.push(`  "${escapeDot(key)}" [style="filled", fillcolor="#fde2e1"];`);
    }
  }
  for (const key of unexplored.keys()) {
    if (!explored.has(key)) {
      dotLines.push(`  "${escapeDot(key)}" [style="dashed,filled", fillcolor="#f4f4f5"];`);
    }
  }
  for (const { from, to, labels, blocked: edgeBlocked } of grouped.values()) {
    const color = edgeBlocked ? ' color="#c0392b"' : '';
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
      unexplored_nodes: unexplored.size,
      side_effects_used: sideEffectsUsed,
      edges: edges.length,
      stop_reason: budgetStopReason,
    },
    paths,
    explored: Array.from(explored.entries()).map(([key, v]) => ({ key, ...v })),
    blocked,
    unexplored: Array.from(unexplored.entries()).map(([key, v]) => ({ key, ...v })),
    edges,
  };

  writeFileSync(join(opts.out, 'tasks.dot'), `${dotLines.join('\n')}\n`);
  writeFileSync(join(opts.out, 'tasks.json'), JSON.stringify(report, null, 2));
  console.log(
    `BFS(${resolvedMode}): explored=${explored.size}, blocked=${blocked.length}, unexplored=${unexplored.size}, edges=${edges.length}, side_effects=${sideEffectsUsed}, elapsed=${totalMs}ms`,
  );
}

run().catch(error => {
  console.error(`ERROR: ${error.message}`);
  process.exit(1);
});
