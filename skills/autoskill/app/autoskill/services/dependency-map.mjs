import { isRecord } from '../files.mjs';

function extractServices(input) {
  if (Array.isArray(input)) return input;
  if (isRecord(input) && Array.isArray(input.services)) return input.services;
  return [];
}

function isDependencyMap(value) {
  return isRecord(value) && Array.isArray(value.nodes) && Array.isArray(value.edges) && isRecord(value.adjacency);
}

function addAdjacency(map, key, value) {
  if (!map[key]) map[key] = [];
  if (!map[key].includes(value)) map[key].push(value);
}

function indexEventTopics(services) {
  const topics = {};
  for (const service of services) {
    const id = service.service_id;
    for (const eventName of service.events_published ?? []) {
      if (!topics[eventName]) topics[eventName] = { publishers: [], subscribers: [] };
      if (!topics[eventName].publishers.includes(id)) topics[eventName].publishers.push(id);
    }
    for (const eventName of service.events_consumed ?? []) {
      if (!topics[eventName]) topics[eventName] = { publishers: [], subscribers: [] };
      if (!topics[eventName].subscribers.includes(id)) topics[eventName].subscribers.push(id);
    }
  }
  return topics;
}

function collectEdges(services, eventTopics) {
  const edges = [];
  const edgeKeys = new Set();

  const pushEdge = (edge) => {
    const key = `${edge.from}|${edge.to}|${edge.kind}|${edge.via}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push(edge);
  };

  for (const service of services) {
    const from = service.service_id;
    for (const dep of service.dependencies ?? []) {
      const to = typeof dep === 'string' ? dep : dep.service_id;
      if (!to || to === from) continue;
      const kind = isRecord(dep) && dep.type === 'async' ? 'async' : 'sync';
      const via = isRecord(dep)
        ? (dep.events?.[0] ?? dep.endpoints?.[0] ?? dep.protocol ?? kind)
        : 'http';
      pushEdge({ from, to, kind, via, required: isRecord(dep) ? dep.required !== false : true });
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

function canonicalizeCycle(cycleNodes) {
  if (cycleNodes.length === 0) return [];
  let minIndex = 0;
  for (let i = 1; i < cycleNodes.length; i += 1) {
    if (cycleNodes[i].localeCompare(cycleNodes[minIndex]) < 0) {
      minIndex = i;
    }
  }
  const rotated = [...cycleNodes.slice(minIndex), ...cycleNodes.slice(0, minIndex)];
  rotated.push(rotated[0]);
  return rotated;
}

export function detectCycles(input) {
  const graph = isDependencyMap(input) ? input : buildDependencyMap(input);
  const adjacency = graph.adjacency;
  const nodeIds = Object.keys(adjacency).sort((left, right) => left.localeCompare(right));
  const state = new Map();
  const stack = [];
  const seenCycles = new Set();
  const cycles = [];

  const visit = (nodeId) => {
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

export function buildDependencyMap(input) {
  const services = extractServices(input);
  const eventTopics = indexEventTopics(services);
  const edges = collectEdges(services, eventTopics);

  const nodeMap = new Map();
  const adjacency = {};
  const reverseAdjacency = {};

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
    if (!adjacency[edge.from]) adjacency[edge.from] = [];
    if (!adjacency[edge.to]) adjacency[edge.to] = [];
    if (!reverseAdjacency[edge.from]) reverseAdjacency[edge.from] = [];
    if (!reverseAdjacency[edge.to]) reverseAdjacency[edge.to] = [];
    addAdjacency(adjacency, edge.from, edge.to);
    addAdjacency(reverseAdjacency, edge.to, edge.from);
  }

  const graph = {
    nodes: [...nodeMap.values()].sort((left, right) => left.service_id.localeCompare(right.service_id)),
    edges,
    adjacency,
    reverse_adjacency: reverseAdjacency,
    event_topics: eventTopics,
  };
  const cycleInfo = detectCycles(graph);
  return { ...graph, has_cycles: cycleInfo.has_cycles, cycles: cycleInfo.cycles };
}

function traverseGraph(graph, startId, direction, options = {}) {
  const maxDepth = Number.isFinite(options.maxDepth) ? options.maxDepth : Number.POSITIVE_INFINITY;
  const kindFilter = options.kind === 'sync' || options.kind === 'async' ? options.kind : null;
  const depths = {};
  const matchedEdges = [];
  const queue = [{ id: startId, depth: 0 }];
  const visited = new Set([startId]);

  while (queue.length > 0) {
    const current = queue.shift();
    if (current.depth >= maxDepth) continue;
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

  const all = Object.keys(depths).sort((left, right) => depths[left] - depths[right] || left.localeCompare(right));
  const direct = all.filter((id) => depths[id] === 1);
  const transitive = all.filter((id) => depths[id] > 1);
  return { service_id: startId, direct, transitive, all, depths, edges: matchedEdges };
}

export function findUpstream(input, serviceId, options = {}) {
  const graph = isDependencyMap(input) ? input : buildDependencyMap(input);
  return traverseGraph(graph, serviceId, 'upstream', options);
}

export function findDownstream(input, serviceId, options = {}) {
  const graph = isDependencyMap(input) ? input : buildDependencyMap(input);
  return traverseGraph(graph, serviceId, 'downstream', options);
}
