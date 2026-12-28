import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { actions, trace } from './live.mjs';

const out = process.argv[2];
if (!out) throw Error('usage: node scripts/task-check/bfs.mjs OUT_DIR');
mkdirSync(out, { recursive: true });
const paths = new Map([['empty', []]]);
const edges = [];
const grouped = new Map();
// Each edge gets its own process/database. Map iteration visits discoveries in FIFO order.
for (const [from, prefix] of paths) {
  for (const action of actions) {
    const replay = [...prefix, action];
    let result;
    try { result = await trace(replay); }
    catch (error) { console.error('BFS shortest failing prefix', replay); throw error; }
    const { state: to, ...details } = result;
    if (!paths.has(to)) paths.set(to, replay);
    edges.push({ from, action, to, ...details, replay });
    const key = from + ' -> ' + to;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(action + ' ' + result.status);
  }
}
assert.deepEqual([...paths.keys()].sort(), ['active', 'empty', 'manual', 'paused']);
const graph = [
  'digraph Tasks {', 'rankdir=LR; node [shape=box];',
  'serve -> empty [label="POST /api/projects"];',
  ...Array.from(grouped, ([edge, labels]) => edge + ' [label="' + labels.join('\\n') + '"];'),
  '}',
];
writeFileSync(join(out, 'tasks.dot'), graph.join('\n') + '\n');
writeFileSync(join(out, 'tasks.json'), JSON.stringify({ paths: Object.fromEntries(paths), edges }, null, 2));
console.log('BFS', paths.size, 'states', edges.length, 'edges');
