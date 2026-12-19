import { isRecord } from '../files.mts';

export interface DependencyNode {
  service_id: string;
  name: string;
  version: string;
  owner: string;
  endpoints_count: number;
  events_published: string[];
  events_consumed: string[];
  external?: boolean;
}

export interface DependencyEdge {
  from: string;
  to: string;
  kind: 'sync' | 'async';
  via: string;
  required: boolean;
}

export interface EventTopicEntry {
  publishers: string[];
  subscribers: string[];
}

export interface DependencyGraph {
  nodes: DependencyNode[];
  edges: DependencyEdge[];
  adjacency: Record<string, string[]>;
  reverse_adjacency: Record<string, string[]>;
  event_topics: Record<string, EventTopicEntry>;
  has_cycles: boolean;
  cycles: string[][];
}

export interface TraverseOptions {
  maxDepth?: number;
  kind?: 'sync' | 'async' | string;
}

export interface TraversalResult {
  service_id: string;
  direct: string[];
  transitive: string[];
  all: string[];
  depths: Record<string, number>;
  edges: DependencyEdge[];
}

interface RawServiceLike {
  service_id: string;
  name?: string;
  version?: string;
  owner?: string;
  endpoints?: unknown[];
  events_published?: string[];
  events_consumed?: string[];
  dependencies?: unknown[];
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function extractServices(input: unknown): RawServiceLike[] {
  const list = Array.isArray(input)
    ? input
    : (isRecord(input) && Array.isArray(input.services) ? input.services : []);
  const out: RawServiceLike[] = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item.service_id !== 'string') continue;
    out.push({
      service_id: item.service_id,
      name: typeof item.name === 'string' ? item.name : undefined,
      version: typeof item.version === 'string' ? item.version : undefined,
      owner: typeof item.owner === 'string' ? item.owner : undefined,
      endpoints: Array.isArray(item.endpoints) ? item.endpoints : undefined,
      events_published: asStringArray(item.events_published),
      events_consumed: asStringArray(item.events_consumed),
      dependencies: Array.isArray(item.dependencies) ? item.dependencies : undefined,
    });
  }
  return out;
}

export function isDependencyMap(value: unknown): value is DependencyGraph {
  return isRecord(value) && Array.isArray(value.nodes) && Array.isArray(value.edges) && isRecord(value.adjacency);
}

function addAdjacency(map: Record<string, string[]>, key: string, value: string): void {
  const list = (map[key] ??= []);
  if (!list.includes(value)) list.push(value);
}

function indexEventTopics(services: RawServiceLike[]): Record<string, EventTopicEntry> {
  const topics: Record<string, EventTopicEntry> = {};
  for (const service of services) {
    const id = service.service_id;
    for (const eventName of service.events_published ?? []) {
      const topic = (topics[eventName] ??= { publishers: [], subscribers: [] });
      if (!topic.publishers.includes(id)) topic.publishers.push(id);
    }
    for (const eventName of service.events_consumed ?? []) {
      const topic = (topics[eventName] ??= { publishers: [], subscribers: [] });
      if (!topic.subscribers.includes(id)) topic.subscribers.push(id);
    }
  }
  return topics;
}

function collectEdges(services: RawServiceLike[], eventTopics: Record<string, EventTopicEntry>): DependencyEdge[] {
  const edges: DependencyEdge[] = [];
  const edgeKeys = new Set<string>();

  const pushEdge = (edge: DependencyEdge): void => {
    const key = `${edge.from}|${edge.to}|${edge.kind}|${edge.via}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push(edge);
  };

  for (const service of services) {
    const from = service.service_id;
    for (const dep of service.dependencies ?? []) {
      const depRec = isRecord(dep) ? dep : null;
      const to = typeof dep === 'string'
        ? dep
        : (typeof depRec?.service_id === 'string' ? depRec.service_id : '');
      if (!to || to === from) continue;
      const kind: 'sync' | 'async' = depRec && depRec.type === 'async' ? 'async' : 'sync';
      const depEvents = asStringArray(depRec?.events);
      const depEndpoints = asStringArray(depRec?.endpoints);
      const depProtocol = typeof depRec?.protocol === 'string' ? depRec.protocol : undefined;
      const via = depRec
        ? (depEvents[0] ?? depEndpoints[0] ?? depProtocol ?? kind)
        : 'http';
      pushEdge({ from, to, kind, via, required: depRec ? depRec.required !== false : true });
    }
  }

  for (const [eventName, topic] of Object.entries(eventTopics)) {
    for (const consumer of topic.subscribers) {
      for (const publisher of topic.publishers) {
        if (consumer === publisher) continue;
        pushEdge({ from: consumer, to: publisher, kind: 'async', via: eventName, required: true });
      }
    }
  }

  return edges;
}

function canonicalizeCycle(cycleNodes: string[]): string[] {
  if (cycleNodes.length === 0) return [];
  let minIndex = 0;
  for (let i = 1; i < cycleNodes.length; i += 1) {
    const cur = cycleNodes[i] ?? '';
    const minVal = cycleNodes[minIndex] ?? '';
    if (cur.localeCompare(minVal) < 0) {
      minIndex = i;
    }
  }
  const rotated = [...cycleNodes.slice(minIndex), ...cycleNodes.slice(0, minIndex)];
  const first = rotated[0];
  if (first !== undefined) rotated.push(first);
  return rotated;
}

export function detectCycles(input: unknown): { has_cycles: boolean; cycles: string[][] } {
  const graph = isDependencyMap(input) ? input : buildDependencyMap(input);
  const adjacency = graph.adjacency;
  const nodeIds = Object.keys(adjacency).sort((left, right) => left.localeCompare(right));
  const state = new Map<string, number>();
  const stack: string[] = [];
  const seenCycles = new Set<string>();
  const cycles: string[][] = [];

  const visit = (nodeId: string): void => {
    state.set(nodeId, 1);
    stack.push(nodeId);
    for (const neighbor of adjacency[nodeId] ?? []) {
      const neighborState = state.get(neighbor) ?? 0;
      if (neighborState === 1) {
        const startIdx = stack.indexOf(neighbor);
        const canonical = canonicalizeCycle(stack.slice(startIdx));
        const signature = canonical.join('->');
        if (!seenCycles.has(signature)) {
          seenCycles.add(signature);
          cycles.push(canonical);
        }
      } else if (neighborState === 0) {
        visit(neighbor);
      }
    }
    stack.pop();
    state.set(nodeId, 2);
  };

  for (const nodeId of nodeIds) {
    if ((state.get(nodeId) ?? 0) === 0) {
      visit(nodeId);
    }
  }

  return { has_cycles: cycles.length > 0, cycles };
}

export function buildDependencyMap(input: unknown): DependencyGraph {
  const services = extractServices(input);
  const eventTopics = indexEventTopics(services);
  const edges = collectEdges(services, eventTopics);

  const nodeMap = new Map<string, DependencyNode>();
  const adjacency: Record<string, string[]> = {};
  const reverseAdjacency: Record<string, string[]> = {};

  for (const service of services) {
    const id = service.service_id;
    nodeMap.set(id, {
      service_id: id,
      name: service.name ?? id,
      version: service.version ?? '0.0.0',
      owner: service.owner ?? '',
      endpoints_count: Array.isArray(service.endpoints) ? service.endpoints.length : 0,
      events_published: [...(service.events_published ?? [])],
      events_consumed: [...(service.events_consumed ?? [])],
    });
    adjacency[id] = [];
    reverseAdjacency[id] = [];
  }

  for (const edge of edges) {
    if (!nodeMap.has(edge.to)) {
      nodeMap.set(edge.to, {
        service_id: edge.to,
        name: edge.to,
        version: 'unknown',
        owner: '',
        endpoints_count: 0,
        events_published: [],
        events_consumed: [],
        external: true,
      });
    }
    adjacency[edge.from] ??= [];
    adjacency[edge.to] ??= [];
    reverseAdjacency[edge.from] ??= [];
    reverseAdjacency[edge.to] ??= [];
    addAdjacency(adjacency, edge.from, edge.to);
    addAdjacency(reverseAdjacency, edge.to, edge.from);
  }

  const graph: DependencyGraph = {
    nodes: [...nodeMap.values()].sort((left, right) => left.service_id.localeCompare(right.service_id)),
    edges,
    adjacency,
    reverse_adjacency: reverseAdjacency,
    event_topics: eventTopics,
    has_cycles: false,
    cycles: [],
  };
  const cycleInfo = detectCycles(graph);
  return { ...graph, has_cycles: cycleInfo.has_cycles, cycles: cycleInfo.cycles };
}

function traverseGraph(
  graph: DependencyGraph,
  startId: string,
  direction: 'upstream' | 'downstream',
  options: TraverseOptions = {},
): TraversalResult {
  const maxDepth = typeof options.maxDepth === 'number' && Number.isFinite(options.maxDepth)
    ? options.maxDepth
    : Number.POSITIVE_INFINITY;
  const kindFilter = options.kind === 'sync' || options.kind === 'async' ? options.kind : null;
  const depths: Record<string, number> = {};
  const matchedEdges: DependencyEdge[] = [];
  const queue: Array<{ id: string; depth: number }> = [{ id: startId, depth: 0 }];
  const visited = new Set<string>([startId]);

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || current.depth >= maxDepth) continue;
    for (const edge of graph.edges) {
      if (kindFilter && edge.kind !== kindFilter) continue;
      const isMatch = direction === 'upstream' ? edge.from === current.id : edge.to === current.id;
      if (!isMatch) continue;
      const nextId = direction === 'upstream' ? edge.to : edge.from;
      matchedEdges.push(edge);
      if (visited.has(nextId)) continue;
      visited.add(nextId);
      const nextDepth = current.depth + 1;
      depths[nextId] = nextDepth;
      queue.push({ id: nextId, depth: nextDepth });
    }
  }

  const all = Object.keys(depths).sort((left, right) => (depths[left] ?? 0) - (depths[right] ?? 0) || left.localeCompare(right));
  const direct = all.filter((id) => depths[id] === 1);
  const transitive = all.filter((id) => (depths[id] ?? 0) > 1);
  return { service_id: startId, direct, transitive, all, depths, edges: matchedEdges };
}

export function findUpstream(input: unknown, serviceId: string, options: TraverseOptions = {}): TraversalResult {
  const graph = isDependencyMap(input) ? input : buildDependencyMap(input);
  return traverseGraph(graph, serviceId, 'upstream', options);
}

export function findDownstream(input: unknown, serviceId: string, options: TraverseOptions = {}): TraversalResult {
  const graph = isDependencyMap(input) ? input : buildDependencyMap(input);
  return traverseGraph(graph, serviceId, 'downstream', options);
}
