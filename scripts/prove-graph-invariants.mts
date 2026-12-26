#!/usr/bin/env node
/**
 * Dynamic mathematical graph-theory proof script for the live AutoSkill ES module import graph.
 *
 * Scans:
 *   - skills/autoskill/app/autoskill/**\/*.mjs
 *   - plugin/**\/*.mjs
 *
 * Proofs computed dynamically (zero hardcoded file lists, Node stdlib only):
 *   1. Directed graph metrics: |V|, |E|, density, max in/out-degree, avg degree, weak SCCs.
 *   2. Tarjan's SCC partition + Condensation DAG acyclicity (Kahn's algorithm)
 *      + Global DAG / topological-order theorem (with minimal cycle & feedback-arc witnesses).
 *   3. Layering partial order theorem: core (0) < coverage/testing (1) < recorder/replay (2) < server/plugin (3).
 *
 * Usage:
 *   node scripts/prove-graph-invariants.mts
 *   node scripts/prove-graph-invariants.mts --json
 *
 * Exit code: 0 iff all theorems are PROVED, else 1.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const JSON_MODE = process.argv.includes('--json');

const SCAN_ROOTS = [
  'skills/autoskill/app/autoskill',
  'plugin',
  'preview',
];

interface LayerRule {
  prefix: string;
  layer: string;
  rank: number;
}

interface LayerInfo {
  layer: string;
  rank: number;
}

interface GraphMetrics {
  vertices: number;
  edges: number;
  selfLoops: number;
  density: number;
  maxInDegree: number;
  maxInNodes: string[];
  maxOutDegree: number;
  maxOutNodes: string[];
  avgOutDegree: number;
  avgTotalDegree: number;
  weaklyConnectedComponents: number;
  largestComponentSize: number;
  isolatedVertices: number;
}

interface CondensationResult {
  sccCount: number;
  condensationEdges: number;
  topoOrderLength: number;
  isCondensationDAG: boolean;
}

interface FeedbackArc {
  from: string;
  to: string;
}

interface LayerViolation {
  from: string;
  fromLayer: string;
  fromRank: number;
  to: string;
  toLayer: string;
  toRank: number;
}

interface LayeringResult {
  layerCounts: Record<string, number>;
  layeredVertices: number;
  unlayeredVertices: number;
  checkedEdges: number;
  violations: LayerViolation[];
  holds: boolean;
}

interface GraphTheorem {
  id: string;
  name: string;
  formula: string;
  verdict: 'PROVED' | 'DISPROVED';
  witness: string;
}

const LAYER_RULES: LayerRule[] = [
  { prefix: 'skills/autoskill/app/autoskill/core/', layer: 'core', rank: 0 },
  { prefix: 'skills/autoskill/app/autoskill/coverage/', layer: 'coverage', rank: 1 },
  { prefix: 'skills/autoskill/app/autoskill/testing/', layer: 'testing', rank: 1 },
  { prefix: 'skills/autoskill/app/autoskill/recorder/', layer: 'recorder', rank: 2 },
  { prefix: 'skills/autoskill/app/autoskill/replay/', layer: 'replay', rank: 2 },
  { prefix: 'skills/autoskill/app/autoskill/server/', layer: 'server', rank: 3 },
  { prefix: 'plugin/', layer: 'plugin', rank: 3 },
];

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function collectMjsFiles(absDir: string, includeJs = false): string[] {
  if (!fs.existsSync(absDir)) return [];
  const results: string[] = [];
  const stack: string[] = [absDir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (
        entry.isFile()
        && (entry.name.endsWith('.mts') || entry.name.endsWith('.mjs') || (includeJs && entry.name.endsWith('.js')))
      ) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

/**
 * Strip JS single-line and multi-line comments while preserving string literals
 * so commented-out imports do not produce phantom edges.
 */
function stripComments(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i] ?? '';
    const next = source[i + 1] ?? '';
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = source[i] ?? '';
        out += c;
        if (c === '\\' && i + 1 < n) {
          out += source[i + 1] ?? '';
          i += 2;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === '`') {
      out += ch;
      i += 1;
      while (i < n) {
        const c = source[i] ?? '';
        out += c;
        if (c === '\\' && i + 1 < n) {
          out += source[i + 1] ?? '';
          i += 2;
          continue;
        }
        i += 1;
        if (c === '`') break;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractImportSpecifiers(source: string): string[] {
  const cleaned = stripComments(source);
  const specs = new Set<string>();

  // Static import/export ... from 'spec'
  const fromRe = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  // Side-effect import 'spec'
  const sideEffectRe = /^\s*import\s+['"]([^'"]+)['"]/gm;
  // Dynamic import('spec')
  const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

  for (const re of [fromRe, sideEffectRe, dynamicRe]) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) {
      if (m[1]) specs.add(m[1]);
    }
  }
  return [...specs];
}

function resolveInternalModule(fromAbs: string, specifier: string, vertexSet: Set<string>): string | null {
  if (!specifier.startsWith('.')) return null;
  const cleanSpec = specifier.split(/[?#]/, 1)[0] ?? '';
  const baseAbs = path.resolve(path.dirname(fromAbs), cleanSpec);
  const candidates = [
    baseAbs,
    `${baseAbs}.mts`,
    `${baseAbs}.mjs`,
    path.join(baseAbs, 'index.mts'),
    path.join(baseAbs, 'index.mjs'),
  ];
  for (const candidate of candidates) {
    const rel = toPosix(path.relative(REPO_ROOT, candidate));
    if (vertexSet.has(rel)) return rel;
  }
  return null;
}

function classifyLayer(relPath: string): LayerInfo | null {
  for (const rule of LAYER_RULES) {
    if (relPath.startsWith(rule.prefix)) {
      return { layer: rule.layer, rank: rule.rank };
    }
  }
  return null;
}

function computeGraphMetrics(
  vertices: string[],
  adj: Map<string, string[]>,
  revAdj: Map<string, string[]>,
  selfLoops: string[],
): GraphMetrics {
  const V = vertices.length;
  let E = 0;
  let maxInDegree = 0;
  let maxOutDegree = 0;
  let maxInNodes: string[] = [];
  let maxOutNodes: string[] = [];

  for (const u of vertices) {
    const outDeg = (adj.get(u) ?? []).length;
    const inDeg = (revAdj.get(u) ?? []).length;
    E += outDeg;
    if (outDeg > maxOutDegree) {
      maxOutDegree = outDeg;
      maxOutNodes = [u];
    } else if (outDeg === maxOutDegree) {
      maxOutNodes.push(u);
    }
    if (inDeg > maxInDegree) {
      maxInDegree = inDeg;
      maxInNodes = [u];
    } else if (inDeg === maxInDegree) {
      maxInNodes.push(u);
    }
  }

  const density = V > 1 ? E / (V * (V - 1)) : 0;
  const avgOutDegree = V > 0 ? E / V : 0;
  const avgTotalDegree = V > 0 ? (2 * E) / V : 0;

  // Weakly connected components (undirected BFS)
  const undirected = new Map<string, Set<string>>(vertices.map((v) => [v, new Set<string>()]));
  for (const u of vertices) {
    for (const v of adj.get(u) ?? []) {
      undirected.get(u)?.add(v);
      undirected.get(v)?.add(u);
    }
  }
  const visited = new Set<string>();
  const components: string[][] = [];
  for (const start of vertices) {
    if (visited.has(start)) continue;
    const comp: string[] = [];
    const queue: string[] = [start];
    visited.add(start);
    for (let qi = 0; qi < queue.length; qi += 1) {
      const cur = queue[qi];
      if (!cur) continue;
      comp.push(cur);
      for (const nxt of undirected.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    comp.sort();
    components.push(comp);
  }
  components.sort((a, b) => b.length - a.length || (a[0] ?? '').localeCompare(b[0] ?? ''));
  const isolatedCount = components.filter((c) => c.length === 1 && (undirected.get(c[0] ?? '')?.size ?? 0) === 0).length;

  return {
    vertices: V,
    edges: E,
    selfLoops: selfLoops.length,
    density,
    maxInDegree,
    maxInNodes,
    maxOutDegree,
    maxOutNodes,
    avgOutDegree,
    avgTotalDegree,
    weaklyConnectedComponents: components.length,
    largestComponentSize: components[0]?.length ?? 0,
    isolatedVertices: isolatedCount,
  };
}

/**
 * Iterative Tarjan's Strongly Connected Components algorithm.
 */
function tarjanSCC(vertices: string[], adj: Map<string, string[]>): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  for (const root of vertices) {
    if (indices.has(root)) continue;
    const callStack: Array<{ v: string; ni: number }> = [{ v: root, ni: 0 }];
    indices.set(root, index);
    lowlink.set(root, index);
    index += 1;
    stack.push(root);
    onStack.add(root);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      if (!frame) break;
      const neighbors = adj.get(frame.v) ?? [];
      if (frame.ni < neighbors.length) {
        const w = neighbors[frame.ni];
        frame.ni += 1;
        if (!w) continue;
        if (!indices.has(w)) {
          indices.set(w, index);
          lowlink.set(w, index);
          index += 1;
          stack.push(w);
          onStack.add(w);
          callStack.push({ v: w, ni: 0 });
        } else if (onStack.has(w)) {
          lowlink.set(frame.v, Math.min(lowlink.get(frame.v) ?? 0, indices.get(w) ?? 0));
        }
      } else {
        callStack.pop();
        if (callStack.length > 0) {
          const parentFrame = callStack[callStack.length - 1];
          if (parentFrame) {
            const parent = parentFrame.v;
            lowlink.set(parent, Math.min(lowlink.get(parent) ?? 0, lowlink.get(frame.v) ?? 0));
          }
        }
        if (lowlink.get(frame.v) === indices.get(frame.v)) {
          const comp: string[] = [];
          while (true) {
            const w = stack.pop();
            if (!w) break;
            onStack.delete(w);
            comp.push(w);
            if (w === frame.v) break;
          }
          comp.sort();
          sccs.push(comp);
        }
      }
    }
  }

  sccs.sort((a, b) => b.length - a.length || (a[0] ?? '').localeCompare(b[0] ?? ''));
  return sccs;
}

function verifyCondensationDAG(sccs: string[][], adj: Map<string, string[]>): CondensationResult {
  const k = sccs.length;
  const nodeToScc = new Map<string, number>();
  for (let i = 0; i < k; i += 1) {
    for (const v of sccs[i] ?? []) {
      nodeToScc.set(v, i);
    }
  }

  const condAdj: Set<number>[] = Array.from({ length: k }, () => new Set<number>());
  const inDegree: number[] = Array.from({ length: k }, () => 0);

  for (const [u, neighbors] of adj.entries()) {
    const cu = nodeToScc.get(u);
    if (cu === undefined) continue;
    const cuSet = condAdj[cu];
    if (!cuSet) continue;
    for (const v of neighbors) {
      const cv = nodeToScc.get(v);
      if (cv !== undefined && cu !== cv && !cuSet.has(cv)) {
        cuSet.add(cv);
        inDegree[cv] = (inDegree[cv] ?? 0) + 1;
      }
    }
  }

  let condEdges = 0;
  for (let i = 0; i < k; i += 1) {
    condEdges += condAdj[i]?.size ?? 0;
  }

  const queue: number[] = [];
  for (let i = 0; i < k; i += 1) {
    if (inDegree[i] === 0) queue.push(i);
  }
  const order: number[] = [];
  for (let qi = 0; qi < queue.length; qi += 1) {
    const u = queue[qi];
    if (u === undefined) continue;
    order.push(u);
    for (const v of condAdj[u] ?? []) {
      const nextDeg = (inDegree[v] ?? 0) - 1;
      inDegree[v] = nextDeg;
      if (nextDeg === 0) queue.push(v);
    }
  }

  return {
    sccCount: k,
    condensationEdges: condEdges,
    topoOrderLength: order.length,
    isCondensationDAG: order.length === k,
  };
}

/**
 * Find the shortest directed cycle inside an SCC (exact minimal cycle witness).
 */
function findShortestCycleInSCC(comp: string[], adj: Map<string, string[]>): string[] | null {
  const compSet = new Set(comp);
  let best: string[] | null = null;

  for (const start of comp) {
    const parent = new Map<string, string>();
    const dist = new Map<string, number>();
    const queue: string[] = [];

    for (const nxt of adj.get(start) ?? []) {
      if (!compSet.has(nxt)) continue;
      if (nxt === start) return [start, start];
      if (!dist.has(nxt)) {
        dist.set(nxt, 1);
        parent.set(nxt, start);
        queue.push(nxt);
      }
    }

    for (let qi = 0; qi < queue.length; qi += 1) {
      const cur = queue[qi];
      if (!cur) continue;
      const d = dist.get(cur) ?? 0;
      if (best && d + 1 >= best.length - 1) continue;
      for (const nxt of adj.get(cur) ?? []) {
        if (!compSet.has(nxt)) continue;
        if (nxt === start) {
          const cycle: string[] = [start];
          let p: string | undefined = cur;
          while (p && p !== start) {
            cycle.push(p);
            p = parent.get(p);
          }
          cycle.push(start);
          cycle.reverse();
          if (!best || cycle.length < best.length) best = cycle;
        } else if (!dist.has(nxt)) {
          dist.set(nxt, d + 1);
          parent.set(nxt, cur);
          queue.push(nxt);
        }
      }
    }
  }
  return best;
}

/**
 * Find a small witness set of feedback arcs breaking all cycles inside an SCC.
 * Repeatedly removes the last edge of the shortest remaining cycle in the SCC.
 */
function findFeedbackArcsInSCC(comp: string[], adj: Map<string, string[]>): FeedbackArc[] {
  const compSet = new Set(comp);
  const localAdj = new Map<string, string[]>();
  for (const u of comp) {
    localAdj.set(u, (adj.get(u) ?? []).filter((v) => compSet.has(v)));
  }

  const removed: FeedbackArc[] = [];
  while (true) {
    const cycle = findShortestCycleInSCC(comp, localAdj);
    if (!cycle) break;
    const u = cycle[cycle.length - 2];
    const v = cycle[cycle.length - 1];
    if (!u || !v) break;
    removed.push({ from: u, to: v });
    localAdj.set(u, (localAdj.get(u) ?? []).filter((x) => x !== v));
  }
  return removed;
}

function checkLayeringPartialOrder(vertices: string[], adj: Map<string, string[]>): LayeringResult {
  const layerCounts: Record<string, number> = {};
  let layeredVertices = 0;
  let unlayeredVertices = 0;
  for (const v of vertices) {
    const info = classifyLayer(v);
    if (info) {
      layeredVertices += 1;
      layerCounts[info.layer] = (layerCounts[info.layer] ?? 0) + 1;
    } else {
      unlayeredVertices += 1;
    }
  }

  let checkedEdges = 0;
  const violations: LayerViolation[] = [];
  for (const u of vertices) {
    const lu = classifyLayer(u);
    if (!lu) continue;
    for (const v of adj.get(u) ?? []) {
      const lv = classifyLayer(v);
      if (!lv) continue;
      checkedEdges += 1;
      if (lu.rank < lv.rank) {
        violations.push({
          from: u,
          fromLayer: lu.layer,
          fromRank: lu.rank,
          to: v,
          toLayer: lv.layer,
          toRank: lv.rank,
        });
      }
    }
  }

  violations.sort((a, b) =>
    a.fromRank - b.fromRank ||
    b.toRank - a.toRank ||
    a.from.localeCompare(b.from) ||
    a.to.localeCompare(b.to)
  );

  return {
    layerCounts,
    layeredVertices,
    unlayeredVertices,
    checkedEdges,
    violations,
    holds: violations.length === 0,
  };
}

function pad(str: string, width: number): string {
  return str.length >= width ? str : str + ' '.repeat(width - str.length);
}

function printSummaryTable(theorems: GraphTheorem[]): void {
  const headers = ['Theorem', 'Formula', 'Verdict', 'Witness/Counterexample'];
  const rows = theorems.map((t) => [t.name, t.formula, t.verdict, t.witness]);
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length))
  );
  const sep = widths.map((w) => '-'.repeat(w)).join('-+-');
  console.log(headers.map((h, i) => pad(h, widths[i] ?? 0)).join(' | '));
  console.log(sep);
  for (const row of rows) {
    console.log(row.map((cell, i) => pad(cell, widths[i] ?? 0)).join(' | '));
  }
}

function main(): void {
  const absFiles: string[] = [];
  for (const relRoot of SCAN_ROOTS) {
    absFiles.push(...collectMjsFiles(path.join(REPO_ROOT, relRoot), relRoot === 'preview'));
  }
  const vertices = [...new Set(absFiles.map((f) => toPosix(path.relative(REPO_ROOT, f))))].sort();
  const vertexSet = new Set(vertices);

  const adj = new Map<string, string[]>(vertices.map((v) => [v, []]));
  const revAdj = new Map<string, string[]>(vertices.map((v) => [v, []]));
  const selfLoops: string[] = [];

  for (const relFile of vertices) {
    const absFile = path.join(REPO_ROOT, relFile);
    const source = fs.readFileSync(absFile, 'utf8');
    const specs = extractImportSpecifiers(source);
    const seenTargets = new Set<string>();
    const outList = adj.get(relFile) ?? [];
    for (const spec of specs) {
      const target = resolveInternalModule(absFile, spec, vertexSet);
      if (!target || seenTargets.has(target)) continue;
      seenTargets.add(target);
      outList.push(target);
      revAdj.get(target)?.push(relFile);
      if (relFile === target) selfLoops.push(relFile);
    }
    outList.sort();
  }
  for (const v of vertices) {
    revAdj.get(v)?.sort();
  }

  const metrics = computeGraphMetrics(vertices, adj, revAdj, selfLoops);
  const sccs = tarjanSCC(vertices, adj);
  const condensation = verifyCondensationDAG(sccs, adj);

  const nonTrivialSccs = sccs.filter((c) => c.length > 1).map((comp) => ({
    size: comp.length,
    nodes: comp,
    shortestCycle: findShortestCycleInSCC(comp, adj),
    feedbackArcs: findFeedbackArcsInSCC(comp, adj),
  }));

  const isGlobalDAG = nonTrivialSccs.length === 0 && selfLoops.length === 0;
  const layering = checkLayeringPartialOrder(vertices, adj);

  const allFeedbackArcs = nonTrivialSccs.flatMap((s) => s.feedbackArcs);
  const theorems: GraphTheorem[] = [
    {
      id: 'T1_GRAPH_METRICS_WELL_DEFINED',
      name: 'Graph Metrics & Density',
      formula: 'rho = |E|/(|V|(|V|-1))',
      verdict: metrics.vertices > 1 && Number.isFinite(metrics.density) ? 'PROVED' : 'DISPROVED',
      witness: `|V|=${metrics.vertices}, |E|=${metrics.edges}, rho=${metrics.density.toFixed(6)}, maxIn=${metrics.maxInDegree}, maxOut=${metrics.maxOutDegree}, WCC=${metrics.weaklyConnectedComponents}`,
    },
    {
      id: 'T2_CONDENSATION_DAG',
      name: 'Condensation DAG Acyclicity',
      formula: 'Kahn(G^SCC): |L| = k',
      verdict: condensation.isCondensationDAG ? 'PROVED' : 'DISPROVED',
      witness: `|L|=${condensation.topoOrderLength} = k=${condensation.sccCount}, |E^SCC|=${condensation.condensationEdges}`,
    },
    {
      id: 'T3_GLOBAL_DAG_TOPO_ORDER',
      name: 'Global Topological Order',
      formula: 'forall C_i, |C_i| = 1',
      verdict: isGlobalDAG ? 'PROVED' : 'DISPROVED',
      witness: isGlobalDAG
        ? `All ${condensation.sccCount} SCCs are singletons; self-loops=0`
        : `${nonTrivialSccs.length} non-trivial SCC(s), ${selfLoops.length} self-loop(s), feedback arcs=${allFeedbackArcs.length}`,
    },
    {
      id: 'T4_LAYERING_PARTIAL_ORDER',
      name: 'Layering Partial Order',
      formula: '(u,v) in E => rank(u) >= rank(v)',
      verdict: layering.holds ? 'PROVED' : 'DISPROVED',
      witness: layering.holds
        ? `0 violations across ${layering.checkedEdges} layered edge(s) (${layering.layeredVertices}/${metrics.vertices} vertices layered)`
        : `${layering.violations.length} violation(s) across ${layering.checkedEdges} layered edge(s)`,
    },
  ];

  const allProved = theorems.every((t) => t.verdict === 'PROVED');
  const report = {
    scanRoots: SCAN_ROOTS,
    metrics,
    condensation,
    nonTrivialSccs,
    selfLoops,
    layering,
    theorems,
    allProved,
  };

  if (JSON_MODE) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('=== AutoSkill Import Graph — Mathematical Proof Summary ===\n');
    console.log(`Directed Graph Metrics:`);
    console.log(`  |V| (vertices):              ${metrics.vertices}`);
    console.log(`  |E| (directed edges):        ${metrics.edges}`);
    console.log(`  Self-loops:                  ${metrics.selfLoops}`);
    console.log(`  Density |E|/(|V|(|V|-1)):    ${metrics.density.toFixed(6)}`);
    console.log(`  Max in-degree:               ${metrics.maxInDegree} (${metrics.maxInNodes.join(', ')})`);
    console.log(`  Max out-degree:              ${metrics.maxOutDegree} (${metrics.maxOutNodes.join(', ')})`);
    console.log(`  Average out/in-degree |E|/|V|: ${metrics.avgOutDegree.toFixed(4)}`);
    console.log(`  Average total degree 2|E|/|V|: ${metrics.avgTotalDegree.toFixed(4)}`);
    console.log(`  Weakly connected components: ${metrics.weaklyConnectedComponents} (largest=${metrics.largestComponentSize}, isolated=${metrics.isolatedVertices})`);
    console.log();
    printSummaryTable(theorems);
    console.log();

    if (nonTrivialSccs.length > 0) {
      console.log('Non-trivial SCC Witnesses & Feedback Arcs:');
      nonTrivialSccs.forEach((scc, idx) => {
        console.log(`  SCC #${idx + 1} (size=${scc.size}): ${scc.nodes.join(', ')}`);
        if (scc.shortestCycle) {
          console.log(`    Minimal cycle (${scc.shortestCycle.length - 1} edges): ${scc.shortestCycle.join(' -> ')}`);
        }
        if (scc.feedbackArcs.length > 0) {
          console.log(`    Feedback arc(s): ${scc.feedbackArcs.map((e) => `${e.from} -> ${e.to}`).join('; ')}`);
        }
      });
      console.log();
    }

    if (layering.violations.length > 0) {
      console.log('Layering Partial Order Counterexample Edges:');
      for (const v of layering.violations) {
        console.log(`  ${v.from} (${v.fromLayer}:${v.fromRank}) -> ${v.to} (${v.toLayer}:${v.toRank})`);
      }
      console.log();
    }

    console.log(`Overall Proof Result: ${allProved ? 'PROVED' : 'DISPROVED'} (exit ${allProved ? 0 : 1})`);
  }

  process.exit(allProved ? 0 : 1);
}

main();
