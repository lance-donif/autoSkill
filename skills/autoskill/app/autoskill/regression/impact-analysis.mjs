// Incremental impact analysis across changed files, routes, features, services, FSM transitions, and dependency graphs.
// Integrates OSS @dagrejs/graphlib shortest-path propagation with canonical feature_id (F-XXX / F_XXX) normalization.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { canonFeatureKey } from '../coverage/obligations.mjs';
import { transitiveImpact } from '../dependency-graph.mjs';

function loadGraphlibRuntime() {
  const req = createRequire(import.meta.url);
  const candidates = ['@dagrejs/graphlib'];
  const ws = process.env.AUTOSKILL_WORKSPACE;
  if (ws) candidates.push(join(ws, 'oss/node_modules/@dagrejs/graphlib'));
  const nodePath = process.env.NODE_PATH;
  if (nodePath) {
    for (const dir of nodePath.split(':').filter(Boolean)) {
      candidates.push(join(dir, '@dagrejs/graphlib'));
    }
  }
  for (const target of candidates) {
    try {
      if (target !== '@dagrejs/graphlib' && !existsSync(target)) continue;
      const mod = req(target);
      if (typeof mod?.Graph === 'function' && typeof mod?.alg?.dijkstra === 'function') return mod;
    } catch {
      // Fall through to built-in transitiveImpact closure.
    }
  }
  return null;
}

const graphlibMod = loadGraphlibRuntime();

function cleanToken(value) {
  return String(value ?? '').trim();
}

function normalizePath(value) {
  const raw = cleanToken(value).replaceAll('\\', '/');
  if (!raw) return '';
  const withoutOrigin = raw.replace(/^https?:\/\/[^/]+/i, '');
  const withoutQuery = withoutOrigin.split(/[?#]/, 1)[0];
  return withoutQuery.replace(/\/+$/, '') || '/';
}

function normalizeRelFile(value) {
  return cleanToken(value).replaceAll('\\', '/').replace(/^\.\//, '');
}

function normalizeList(values, transform = cleanToken) {
  const items = Array.isArray(values) || values instanceof Set ? [...values] : (values ? [values] : []);
  const seen = new Set();
  for (const item of items) {
    const token = transform(item);
    if (token) seen.add(token);
  }
  return [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function normalizeChanges(input = {}) {
  const src = input?.changes && typeof input.changes === 'object' ? input.changes : input;
  return {
    files: normalizeList(src?.files ?? input?.changedFiles ?? [], normalizeRelFile),
    routes: normalizeList(src?.routes ?? input?.changedRoutes ?? [], normalizePath),
    features: normalizeList(src?.features ?? input?.changedFeatures ?? []),
    services: normalizeList(src?.services ?? input?.changedServices ?? []),
    modules: normalizeList(src?.modules ?? input?.changedModules ?? []),
    apis: normalizeList(src?.apis ?? input?.changedApis ?? [], normalizePath),
    states: normalizeList(src?.states ?? input?.changedStates ?? []),
  };
}

function extractGraphNodes(graph) {
  if (Array.isArray(graph)) return graph.filter((item) => item && typeof item === 'object');
  if (Array.isArray(graph?.nodes)) return graph.nodes.filter((item) => item && typeof item === 'object');
  return [];
}

function nodeIdOf(node) {
  return cleanToken(node?.id ?? node?.case_id ?? node?.node_id ?? node?.feature_id ?? node?.name);
}

function collectNodeTokens(node, keys, transform = cleanToken) {
  const values = [];
  for (const key of keys) {
    const raw = node?.[key];
    if (Array.isArray(raw)) values.push(...raw);
    else if (raw !== undefined && raw !== null) values.push(raw);
  }
  return normalizeList(values, transform);
}

function fileMatches(changedFile, candidateFile) {
  const a = changedFile.toLowerCase();
  const b = candidateFile.toLowerCase();
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`) || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

function routeMatches(changedRoute, candidateRoute) {
  const a = changedRoute.toLowerCase();
  const b = candidateRoute.toLowerCase();
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function collectTokenMatches(candidates, targetLowerSet, targetCanonSet, prefix) {
  const hits = [];
  for (const token of candidates) {
    const low = token.toLowerCase();
    const cKey = canonFeatureKey(token);
    if (targetLowerSet.has(low) || (cKey && targetCanonSet.has(cKey))) {
      hits.push(`${prefix}:${token}`);
    }
  }
  return hits;
}

function collectPairMatches(changedItems, candidates, matcher, prefix) {
  const hits = [];
  for (const changed of changedItems) {
    if (candidates.some((cand) => matcher(changed, cand))) hits.push(`${prefix}:${changed}`);
  }
  return hits;
}

function extractNodeFeatureTokens(node) {
  const featureTokens = collectNodeTokens(node, [
    'id', 'case_id', 'name', 'feature', 'feature_id', 'features', 'module', 'modules', 'page_role', 'tags',
  ]);
  if (node?.extensions?.feature_id) featureTokens.push(cleanToken(node.extensions.feature_id));
  if (node?.extensions?.design_binding?.feature_id) {
    featureTokens.push(cleanToken(node.extensions.design_binding.feature_id));
  }
  if (node?.planned_links?.feature_id) {
    featureTokens.push(cleanToken(node.planned_links.feature_id));
  }
  if (node?.extensions?.category) featureTokens.push(cleanToken(node.extensions.category));
  return featureTokens;
}

function matchNodeAgainstChanges(node, changes) {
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
  if (node?.extensions?.automation?.start_url) {
    nodeRoutes.push(normalizePath(node.extensions.automation.start_url));
  }
  const nodeApis = collectNodeTokens(node, ['api', 'apis', 'endpoint', 'endpoints', 'path'], normalizePath);
  if (node?.request?.path) nodeApis.push(normalizePath(node.request.path));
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

function matchesFeatureMapPattern(changes, cleanPattern) {
  return changes.files.some((file) => fileMatches(file, cleanPattern))
    || changes.routes.some((route) => routeMatches(route, normalizePath(cleanPattern)))
    || changes.services.some((svc) => svc.toLowerCase() === cleanPattern.toLowerCase());
}

function registerMappedTargets(target, cleanPattern, mappedFeatures, directNodeReasons) {
  const targets = Array.isArray(target) ? target : [target];
  for (const item of targets) {
    const id = cleanToken(item);
    if (!id) continue;
    mappedFeatures.add(id);
    if (!directNodeReasons.has(id)) directNodeReasons.set(id, []);
    directNodeReasons.get(id).push(`feature_map:${cleanPattern}`);
  }
}

function applyFeatureMap(changes, featureMap, directNodeReasons) {
  if (!featureMap || typeof featureMap !== 'object') return [];
  const mappedFeatures = new Set();
  for (const [pattern, target] of Object.entries(featureMap)) {
    const cleanPattern = cleanToken(pattern).replaceAll('\\', '/');
    if (cleanPattern && matchesFeatureMapPattern(changes, cleanPattern)) {
      registerMappedTargets(target, cleanPattern, mappedFeatures, directNodeReasons);
    }
  }
  return [...mappedFeatures];
}

function collectFeatureIdentifiers(nodeIds, nodeById) {
  const features = new Set();
  for (const id of nodeIds) {
    features.add(id);
    const node = nodeById.get(id);
    if (!node) continue;
    for (const token of collectNodeTokens(node, ['feature', 'feature_id', 'module', 'page_role'])) {
      features.add(token);
    }
    if (node?.extensions?.design_binding?.feature_id) {
      features.add(cleanToken(node.extensions.design_binding.feature_id));
    }
  }
  return [...features].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function computeFsmGraphlibPropagation(nodes, stateGraph, seedIds) {
  if (!graphlibMod || !stateGraph || !seedIds.length) return { extraDownstream: [], distances: {} };
  const transitions = Array.isArray(stateGraph?.transitions)
    ? stateGraph.transitions
    : (Array.isArray(stateGraph?.edges) ? stateGraph.edges : []);
  if (!transitions.length) return { extraDownstream: [], distances: {} };

  const g = new graphlibMod.Graph({ directed: true });
  for (const tr of transitions) {
    const from = cleanToken(tr?.from ?? tr?.from_page_id ?? tr?.from_state);
    const to = cleanToken(tr?.to ?? tr?.to_page_id ?? tr?.to_state);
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
  const extra = new Set();
  const distances = {};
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

export function analyzeImpact(input = {}) {
  const changes = normalizeChanges(input);
  const graph = input?.graph ?? input?.cases ?? null;
  const nodes = extractGraphNodes(graph);
  const nodeById = new Map();
  const directReasons = new Map();

  for (const node of nodes) {
    const id = nodeIdOf(node);
    if (!id) continue;
    nodeById.set(id, node);
    const matched = matchNodeAgainstChanges(node, changes);
    if (matched.length > 0) directReasons.set(id, matched);
  }

  const mappedFeatures = applyFeatureMap(changes, input?.featureMap, directReasons);
  const seedIds = [...new Set([
    ...directReasons.keys(),
    ...changes.features.filter((f) => nodeById.has(f)),
    ...changes.modules.filter((m) => nodeById.has(m)),
    ...mappedFeatures,
  ])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const closure = transitiveImpact(graph ?? nodes, seedIds);
  const fsmProp = computeFsmGraphlibPropagation(nodes, input?.stateGraph ?? input?.fsmGraph ?? null, seedIds);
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

  const reasons = {};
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
