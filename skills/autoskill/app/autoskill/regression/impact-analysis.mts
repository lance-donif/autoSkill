// Incremental impact analysis across changed files, routes, features, services, FSM transitions, and dependency graphs.
// Integrates OSS @dagrejs/graphlib shortest-path propagation with canonical feature_id (F-XXX / F_XXX) normalization.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';
import { canonFeatureKey } from '../coverage/obligations.mts';
import { transitiveImpact } from '../dependency-graph.mts';
import { cleanToken, isRecord, normalizePath, type UnknownRecord } from './shared.mts';

interface GraphlibGraph {
  setEdge(v: string, w: string, value?: number): void;
  setNode(v: string): void;
  hasNode(v: string): boolean;
}

interface DijkstraResult {
  distance: number;
  predecessor?: string;
}

interface GraphlibModule {
  Graph: new (opts: { directed: boolean }) => GraphlibGraph;
  alg: {
    dijkstra: (g: GraphlibGraph, source: string) => Record<string, DijkstraResult>;
  };
}

export interface NormalizedChanges {
  files: string[];
  routes: string[];
  features: string[];
  services: string[];
  modules: string[];
  apis: string[];
  states: string[];
}

export interface ImpactAnalysisInput {
  changes?: unknown;
  changedFiles?: unknown;
  changedRoutes?: unknown;
  changedFeatures?: unknown;
  changedServices?: unknown;
  changedModules?: unknown;
  changedApis?: unknown;
  changedStates?: unknown;
  graph?: unknown;
  cases?: unknown;
  featureMap?: unknown;
  stateGraph?: unknown;
  fsmGraph?: unknown;
  [key: string]: unknown;
}

export interface ImpactAnalysisResult {
  graph_engine: '@dagrejs/graphlib' | 'builtin';
  changes: NormalizedChanges;
  direct_nodes: string[];
  upstream_nodes: string[];
  downstream_nodes: string[];
  transitive_nodes: string[];
  all_impacted_nodes: string[];
  direct_features: string[];
  transitive_features: string[];
  distances: Record<string, number>;
  edges: unknown;
  reasons: Record<string, string[]>;
}

function asRecord(value: unknown): UnknownRecord | null {
  return isRecord(value) ? value : null;
}

function isGraphlibModule(mod: unknown): mod is GraphlibModule {
  if (!isRecord(mod)) return false;
  return typeof mod.Graph === 'function' && isRecord(mod.alg) && typeof mod.alg.dijkstra === 'function';
}

function loadGraphlibRuntime(): GraphlibModule | null {
  const req = createRequire(import.meta.url);
  const candidates = ['@dagrejs/graphlib'];
  const ws = process.env.AUTOSKILL_WORKSPACE;
  if (ws) candidates.push(join(ws, 'oss/node_modules/@dagrejs/graphlib'));
  const nodePath = process.env.NODE_PATH;
  if (nodePath) {
    for (const dir of nodePath.split(delimiter).filter(Boolean)) {
      candidates.push(join(dir, '@dagrejs/graphlib'));
    }
  }
  for (const target of candidates) {
    try {
      if (target !== '@dagrejs/graphlib' && !existsSync(target)) continue;
      const mod: unknown = req(target);
      if (isGraphlibModule(mod)) return mod;
    } catch {
      // Fall through to built-in transitiveImpact closure.
    }
  }
  return null;
}

const graphlibMod = loadGraphlibRuntime();

function normalizeRelFile(value: unknown): string {
  return cleanToken(value).replaceAll('\\', '/').replace(/^\.\//, '');
}

function normalizeList(values: unknown, transform: (v: unknown) => string = cleanToken): string[] {
  const items = Array.isArray(values) || values instanceof Set ? [...values] : (values ? [values] : []);
  const seen = new Set<string>();
  for (const item of items) {
    const token = transform(item);
    if (token) seen.add(token);
  }
  return [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function normalizeChanges(input: unknown = {}): NormalizedChanges {
  const inp = asRecord(input) ?? {};
  const src = asRecord(inp.changes) ?? inp;
  return {
    files: normalizeList(src.files ?? inp.changedFiles ?? [], normalizeRelFile),
    routes: normalizeList(src.routes ?? inp.changedRoutes ?? [], normalizePath),
    features: normalizeList(src.features ?? inp.changedFeatures ?? []),
    services: normalizeList(src.services ?? inp.changedServices ?? []),
    modules: normalizeList(src.modules ?? inp.changedModules ?? []),
    apis: normalizeList(src.apis ?? inp.changedApis ?? [], normalizePath),
    states: normalizeList(src.states ?? inp.changedStates ?? []),
  };
}

function extractGraphNodes(graph: unknown): UnknownRecord[] {
  if (Array.isArray(graph)) return graph.filter(isRecord);
  const rec = asRecord(graph);
  if (rec && Array.isArray(rec.nodes)) return rec.nodes.filter(isRecord);
  return [];
}

function nodeIdOf(node: UnknownRecord): string {
  return cleanToken(node.id ?? node.case_id ?? node.node_id ?? node.feature_id ?? node.name);
}

function collectNodeTokens(
  node: UnknownRecord,
  keys: readonly string[],
  transform: (v: unknown) => string = cleanToken,
): string[] {
  const values: unknown[] = [];
  for (const key of keys) {
    const raw = node[key];
    if (Array.isArray(raw)) values.push(...raw);
    else if (raw !== undefined && raw !== null) values.push(raw);
  }
  return normalizeList(values, transform);
}

function fileMatches(changedFile: string, candidateFile: string): boolean {
  const a = changedFile.toLowerCase();
  const b = candidateFile.toLowerCase();
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`) || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

function routeMatches(changedRoute: string, candidateRoute: string): boolean {
  const a = changedRoute.toLowerCase();
  const b = candidateRoute.toLowerCase();
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function collectTokenMatches(
  candidates: string[],
  targetLowerSet: Set<string>,
  targetCanonSet: Set<string>,
  prefix: string,
): string[] {
  const hits: string[] = [];
  for (const token of candidates) {
    const low = token.toLowerCase();
    const cKey = canonFeatureKey(token);
    if (targetLowerSet.has(low) || (cKey && targetCanonSet.has(cKey))) {
      hits.push(`${prefix}:${token}`);
    }
  }
  return hits;
}

function collectPairMatches(
  changedItems: string[],
  candidates: string[],
  matcher: (changed: string, candidate: string) => boolean,
  prefix: string,
): string[] {
  const hits: string[] = [];
  for (const changed of changedItems) {
    if (candidates.some((cand) => matcher(changed, cand))) hits.push(`${prefix}:${changed}`);
  }
  return hits;
}

function extractNodeFeatureTokens(node: UnknownRecord): string[] {
  const featureTokens = collectNodeTokens(node, [
    'id', 'case_id', 'name', 'feature', 'feature_id', 'features', 'module', 'modules', 'page_role', 'tags',
  ]);
  const extensions = asRecord(node.extensions);
  const designBinding = asRecord(extensions?.design_binding);
  const plannedLinks = asRecord(node.planned_links);
  if (extensions?.feature_id) featureTokens.push(cleanToken(extensions.feature_id));
  if (designBinding?.feature_id) {
    featureTokens.push(cleanToken(designBinding.feature_id));
  }
  if (plannedLinks?.feature_id) {
    featureTokens.push(cleanToken(plannedLinks.feature_id));
  }
  if (extensions?.category) featureTokens.push(cleanToken(extensions.category));
  return featureTokens;
}

function matchNodeAgainstChanges(node: UnknownRecord, changes: NormalizedChanges): string[] {
  const id = nodeIdOf(node);
  const featModTokens = [...changes.features, ...changes.modules];
  const lowerFeatures = new Set(featModTokens.map((v) => v.toLowerCase()));
  const canonFeatures = new Set(featModTokens.map((v) => canonFeatureKey(v)).filter(Boolean));
  const lowerServices = new Set(changes.services.map((v) => v.toLowerCase()));
  const canonServices = new Set(changes.services.map((v) => canonFeatureKey(v)).filter(Boolean));
  const lowerStates = new Set(changes.states.map((v) => v.toLowerCase()));
  const canonStates = new Set(changes.states.map((v) => canonFeatureKey(v)).filter(Boolean));

  const featureTokens = extractNodeFeatureTokens(node);
  const stateTokens = collectNodeTokens(node, ['state', 'states', 'from_state', 'to_state', 'business_state']);
  const nodeRoutes = collectNodeTokens(node, ['route', 'routes', 'url', 'start_url'], normalizePath);
  const extensions = asRecord(node.extensions);
  const automation = asRecord(extensions?.automation);
  if (automation?.start_url) {
    nodeRoutes.push(normalizePath(automation.start_url));
  }
  const nodeApis = collectNodeTokens(node, ['api', 'apis', 'endpoint', 'endpoints', 'path'], normalizePath);
  const request = asRecord(node.request);
  if (request?.path) nodeApis.push(normalizePath(request.path));
  const nodeFiles = collectNodeTokens(node, ['file', 'files', 'paths', 'source_files'], normalizeRelFile);
  const nodeServices = collectNodeTokens(node, ['service', 'services']);

  const reasons = [
    ...collectTokenMatches(featureTokens, lowerFeatures, canonFeatures, 'feature'),
    ...collectTokenMatches(stateTokens, lowerStates, canonStates, 'fsm_state'),
    ...collectTokenMatches(nodeServices, lowerServices, canonServices, 'service'),
    ...collectPairMatches(changes.routes, nodeRoutes, routeMatches, 'route'),
    ...collectPairMatches(changes.apis, nodeApis, routeMatches, 'api'),
    ...collectPairMatches(changes.files, nodeFiles, fileMatches, 'file'),
  ];
  if (id && (lowerFeatures.has(id.toLowerCase()) || canonFeatures.has(canonFeatureKey(id))) && reasons.length === 0) {
    reasons.push(`node:${id}`);
  }
  return [...new Set(reasons)];
}

function matchesFeatureMapPattern(changes: NormalizedChanges, cleanPattern: string): boolean {
  return changes.files.some((file) => fileMatches(file, cleanPattern))
    || changes.routes.some((route) => routeMatches(route, normalizePath(cleanPattern)))
    || changes.services.some((svc) => svc.toLowerCase() === cleanPattern.toLowerCase());
}

function registerMappedTargets(
  target: unknown,
  cleanPattern: string,
  mappedFeatures: Set<string>,
  directNodeReasons: Map<string, string[]>,
): void {
  const targets = Array.isArray(target) ? target : [target];
  for (const item of targets) {
    const id = cleanToken(item);
    if (!id) continue;
    mappedFeatures.add(id);
    let bucket = directNodeReasons.get(id);
    if (!bucket) {
      bucket = [];
      directNodeReasons.set(id, bucket);
    }
    bucket.push(`feature_map:${cleanPattern}`);
  }
}

function applyFeatureMap(
  changes: NormalizedChanges,
  featureMap: unknown,
  directNodeReasons: Map<string, string[]>,
): string[] {
  if (!isRecord(featureMap)) return [];
  const mappedFeatures = new Set<string>();
  for (const [pattern, target] of Object.entries(featureMap)) {
    const cleanPattern = cleanToken(pattern).replaceAll('\\', '/');
    if (cleanPattern && matchesFeatureMapPattern(changes, cleanPattern)) {
      registerMappedTargets(target, cleanPattern, mappedFeatures, directNodeReasons);
    }
  }
  return [...mappedFeatures];
}

function collectFeatureIdentifiers(nodeIds: string[], nodeById: Map<string, UnknownRecord>): string[] {
  const features = new Set<string>();
  for (const id of nodeIds) {
    features.add(id);
    const node = nodeById.get(id);
    if (!node) continue;
    for (const token of collectNodeTokens(node, ['feature', 'feature_id', 'module', 'page_role'])) {
      features.add(token);
    }
    const extensions = asRecord(node.extensions);
    const designBinding = asRecord(extensions?.design_binding);
    if (designBinding?.feature_id) {
      features.add(cleanToken(designBinding.feature_id));
    }
  }
  return [...features].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function computeFsmGraphlibPropagation(
  nodes: UnknownRecord[],
  stateGraph: unknown,
  seedIds: string[],
): { extraDownstream: string[]; distances: Record<string, number> } {
  const sg = asRecord(stateGraph);
  if (!graphlibMod || !sg || !seedIds.length) return { extraDownstream: [], distances: {} };
  const transitions = Array.isArray(sg.transitions)
    ? sg.transitions
    : (Array.isArray(sg.edges) ? sg.edges : []);
  if (!transitions.length) return { extraDownstream: [], distances: {} };

  const g = new graphlibMod.Graph({ directed: true });
  for (const tr of transitions) {
    const rec = asRecord(tr);
    if (!rec) continue;
    const from = cleanToken(rec.from ?? rec.from_page_id ?? rec.from_state);
    const to = cleanToken(rec.to ?? rec.to_page_id ?? rec.to_state);
    if (from && to) g.setEdge(`state:${from}`, `state:${to}`, 1);
  }
  for (const node of nodes) {
    const id = nodeIdOf(node);
    if (!id) continue;
    g.setNode(id);
    for (const st of collectNodeTokens(node, ['page_id', 'state', 'from_state', 'to_state', 'business_state'])) {
      g.setEdge(`state:${st}`, id, 1);
      g.setEdge(id, `state:${st}`, 1);
    }
  }
  const extra = new Set<string>();
  const distances: Record<string, number> = {};
  for (const seed of seedIds) {
    if (!g.hasNode(seed)) continue;
    const tree = graphlibMod.alg.dijkstra(g, seed);
    for (const [target, info] of Object.entries(tree)) {
      if (!target.startsWith('state:') && Number.isFinite(info.distance) && info.distance > 0) {
        extra.add(target);
        distances[target] = Math.min(distances[target] ?? Infinity, info.distance);
      }
    }
  }
  return { extraDownstream: [...extra], distances };
}

export function analyzeImpact(input: ImpactAnalysisInput = {}): ImpactAnalysisResult {
  const changes = normalizeChanges(input);
  const graph = input.graph ?? input.cases ?? null;
  const nodes = extractGraphNodes(graph);
  const nodeById = new Map<string, UnknownRecord>();
  const directReasons = new Map<string, string[]>();

  for (const node of nodes) {
    const id = nodeIdOf(node);
    if (!id) continue;
    nodeById.set(id, node);
    const matched = matchNodeAgainstChanges(node, changes);
    if (matched.length > 0) directReasons.set(id, matched);
  }

  const mappedFeatures = applyFeatureMap(changes, input.featureMap, directReasons);
  const seedIds = [...new Set([
    ...directReasons.keys(),
    ...changes.features.filter((f) => nodeById.has(f)),
    ...changes.modules.filter((m) => nodeById.has(m)),
    ...mappedFeatures,
  ])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const closure = transitiveImpact(graph ?? nodes, seedIds);
  const fsmProp = computeFsmGraphlibPropagation(nodes, input.stateGraph ?? input.fsmGraph ?? null, seedIds);
  const mergedDownstream = normalizeList([...closure.downstream, ...fsmProp.extraDownstream]);
  const directSet = new Set(closure.seed);
  const transitiveNodes = [...new Set([...closure.upstream, ...mergedDownstream])]
    .filter((id) => !directSet.has(id))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mergedAll = normalizeList([...closure.all, ...fsmProp.extraDownstream]);

  const directFeatures = normalizeList([
    ...changes.features,
    ...changes.modules,
    ...mappedFeatures,
    ...collectFeatureIdentifiers(closure.seed, nodeById),
  ]);
  const directFeatureSet = new Set(directFeatures);
  const transitiveFeatures = collectFeatureIdentifiers(transitiveNodes, nodeById)
    .filter((token) => !directFeatureSet.has(token));

  const reasons: Record<string, string[]> = {};
  for (const [id, list] of directReasons.entries()) {
    reasons[id] = [...new Set(list)];
  }

  return {
    graph_engine: graphlibMod ? '@dagrejs/graphlib' : 'builtin',
    changes,
    direct_nodes: closure.seed,
    upstream_nodes: closure.upstream,
    downstream_nodes: mergedDownstream,
    transitive_nodes: transitiveNodes,
    all_impacted_nodes: mergedAll,
    direct_features: directFeatures,
    transitive_features: transitiveFeatures,
    distances: { ...fsmProp.distances, ...closure.distances },
    edges: closure.edges,
    reasons,
  };
}
