import { isRecord } from '../files.mts';
import {
  buildDependencyMap,
  findDownstream,
  isDependencyMap,
  type DependencyEdge,
  type DependencyGraph,
  type TraverseOptions,
} from './dependency-map.mts';

type Priority = 'P0' | 'P1' | 'P2';
type RiskLevel = 'critical' | 'high' | 'medium' | 'low';

interface NormalizedChanges {
  services: string[];
  endpoints: unknown[];
  events: unknown[];
  breaking: boolean;
}

export interface ImpactObligation {
  id: string;
  priority: Priority;
  type: string;
  target_service: string;
  related_services: string[];
  reason: string;
  suggested_checks: string[];
}

export interface CrossServiceImpactReport {
  changed_services: string[];
  blast_radius: {
    direct_consumers: string[];
    transitive_consumers: string[];
    total_affected_services: number;
    affected_edges: DependencyEdge[];
    affected_events: string[];
    in_cycles: boolean;
    cycles: string[][];
    risk_level: RiskLevel;
  };
  test_obligations: ImpactObligation[];
  summary: {
    changed_count: number;
    direct_consumer_count: number;
    transitive_consumer_count: number;
    obligation_count: number;
    p0_count: number;
    risk_level: RiskLevel;
  };
}

function normalizeChangedItems(changes: unknown): NormalizedChanges {
  if (Array.isArray(changes)) {
    return {
      services: changes.filter((id): id is string => typeof id === 'string' && Boolean(id.trim())),
      endpoints: [],
      events: [],
      breaking: false,
    };
  }
  if (!isRecord(changes)) {
    return { services: [], endpoints: [], events: [], breaking: false };
  }
  const services = Array.isArray(changes.services)
    ? changes.services.filter((id): id is string => typeof id === 'string' && Boolean(id.trim())).map((id) => id.trim())
    : [];
  const endpoints = Array.isArray(changes.endpoints) ? changes.endpoints : [];
  const events = Array.isArray(changes.events) ? changes.events : [];
  return { services, endpoints, events, breaking: changes.breaking === true };
}

function resolveSeedServices(
  graph: DependencyGraph,
  normalizedChanges: NormalizedChanges,
): { changedServices: string[]; changedEvents: string[] } {
  const seedSet = new Set<string>(normalizedChanges.services);
  const changedEvents = new Set<string>();

  for (const endpoint of normalizedChanges.endpoints) {
    if (isRecord(endpoint) && typeof endpoint.service_id === 'string' && endpoint.service_id.trim()) {
      seedSet.add(endpoint.service_id.trim());
    }
  }

  for (const eventItem of normalizedChanges.events) {
    const eventName = typeof eventItem === 'string'
      ? eventItem.trim()
      : isRecord(eventItem) && typeof eventItem.name === 'string'
        ? eventItem.name.trim()
        : '';
    if (!eventName) continue;
    changedEvents.add(eventName);
    if (isRecord(eventItem) && typeof eventItem.service_id === 'string' && eventItem.service_id.trim()) {
      seedSet.add(eventItem.service_id.trim());
    }
    const topic = graph.event_topics[eventName];
    for (const publisher of topic?.publishers ?? []) {
      seedSet.add(publisher);
    }
  }

  return {
    changedServices: [...seedSet].sort((left, right) => left.localeCompare(right)),
    changedEvents: [...changedEvents].sort((left, right) => left.localeCompare(right)),
  };
}

function computeRiskLevel(
  totalAffected: number,
  directCount: number,
  inCycles: boolean,
  breaking: boolean,
): RiskLevel {
  if (breaking && (directCount > 0 || inCycles)) return 'critical';
  if (inCycles || totalAffected >= 5 || (breaking && totalAffected >= 1)) return 'high';
  if (directCount >= 2 || totalAffected >= 3) return 'medium';
  return 'low';
}

function buildObligations(
  changedServices: string[],
  directConsumers: string[],
  transitiveConsumers: string[],
  affectedEvents: string[],
  involvedCycles: string[][],
  breaking: boolean,
): ImpactObligation[] {
  const obligations: ImpactObligation[] = [];
  let seq = 1;
  const addObligation = (
    priority: Priority,
    type: string,
    targetService: string,
    relatedServices: string[],
    reason: string,
    suggestedChecks: string[],
  ): void => {
    obligations.push({
      id: `OBL-${String(seq).padStart(3, '0')}`,
      priority,
      type,
      target_service: targetService,
      related_services: relatedServices,
      reason,
      suggested_checks: suggestedChecks,
    });
    seq += 1;
  };

  for (const serviceId of changedServices) {
    addObligation(
      'P0',
      'provider_contract',
      serviceId,
      [],
      `Service "${serviceId}" has direct changes${breaking ? ' including breaking contract modifications' : ''}`,
      ['verify_provider_contract', 'diff_contract_versions'],
    );
  }

  for (const consumerId of directConsumers) {
    addObligation(
      breaking ? 'P0' : 'P1',
      'consumer_contract_integration',
      consumerId,
      changedServices,
      `Direct downstream consumer "${consumerId}" depends on changed provider(s)`,
      ['verify_consumer_contract', 'run_cross_service_integration_flow'],
    );
  }

  for (const eventName of affectedEvents) {
    addObligation(
      'P1',
      'event_consistency',
      eventName,
      directConsumers,
      `Event "${eventName}" schema or publisher changed`,
      ['verify_event_contract', 'verify_eventual_consistency', 'verify_idempotent_consumption'],
    );
  }

  for (const cycle of involvedCycles) {
    addObligation(
      'P0',
      'cycle_regression',
      cycle[0] ?? '',
      cycle.slice(1),
      `Changed service participates in dependency cycle: ${cycle.join(' -> ')}`,
      ['verify_timeout_and_circuit_breaker', 'verify_no_infinite_event_loop'],
    );
  }

  for (const consumerId of transitiveConsumers) {
    addObligation(
      'P2',
      'transitive_smoke',
      consumerId,
      changedServices,
      `Transitive downstream service "${consumerId}" is within cross-service blast radius`,
      ['run_smoke_regression'],
    );
  }

  const priorityOrder: Record<Priority, number> = { P0: 0, P1: 1, P2: 2 };
  return obligations.sort((left, right) => priorityOrder[left.priority] - priorityOrder[right.priority] || left.id.localeCompare(right.id));
}

export function computeCrossServiceImpact(
  catalogOrGraph: unknown,
  changes: unknown,
  options: TraverseOptions = {},
): CrossServiceImpactReport {
  const graph = isDependencyMap(catalogOrGraph)
    ? catalogOrGraph
    : buildDependencyMap(catalogOrGraph);
  const normalizedChanges = normalizeChangedItems(changes);
  const { changedServices, changedEvents } = resolveSeedServices(graph, normalizedChanges);
  const changedSet = new Set(changedServices);

  const directSet = new Set<string>();
  const transitiveSet = new Set<string>();
  const affectedEdgeKeys = new Set<string>();
  const affectedEdges: DependencyEdge[] = [];

  for (const serviceId of changedServices) {
    const downstream = findDownstream(graph, serviceId, options);
    for (const id of downstream.direct) {
      if (!changedSet.has(id)) directSet.add(id);
    }
    for (const id of downstream.transitive) {
      if (!changedSet.has(id) && !directSet.has(id)) transitiveSet.add(id);
    }
    for (const edge of downstream.edges) {
      const key = `${edge.from}|${edge.to}|${edge.kind}|${edge.via}`;
      if (!affectedEdgeKeys.has(key)) {
        affectedEdgeKeys.add(key);
        affectedEdges.push(edge);
      }
    }
  }

  const eventSet = new Set(changedEvents);
  for (const edge of affectedEdges) {
    if (edge.kind === 'async' && edge.via) eventSet.add(edge.via);
  }

  const directConsumers = [...directSet].sort((left, right) => left.localeCompare(right));
  const transitiveConsumers = [...transitiveSet].sort((left, right) => left.localeCompare(right));
  const affectedEvents = [...eventSet].sort((left, right) => left.localeCompare(right));
  const involvedCycles = (graph.cycles ?? []).filter((cycle) => cycle.some((id) => changedSet.has(id)));
  const totalAffected = changedServices.length + directConsumers.length + transitiveConsumers.length;
  const riskLevel = computeRiskLevel(totalAffected, directConsumers.length, involvedCycles.length > 0, normalizedChanges.breaking);
  const obligations = buildObligations(
    changedServices,
    directConsumers,
    transitiveConsumers,
    affectedEvents,
    involvedCycles,
    normalizedChanges.breaking,
  );

  return {
    changed_services: changedServices,
    blast_radius: {
      direct_consumers: directConsumers,
      transitive_consumers: transitiveConsumers,
      total_affected_services: totalAffected,
      affected_edges: affectedEdges,
      affected_events: affectedEvents,
      in_cycles: involvedCycles.length > 0,
      cycles: involvedCycles,
      risk_level: riskLevel,
    },
    test_obligations: obligations,
    summary: {
      changed_count: changedServices.length,
      direct_consumer_count: directConsumers.length,
      transitive_consumer_count: transitiveConsumers.length,
      obligation_count: obligations.length,
      p0_count: obligations.filter((item) => item.priority === 'P0').length,
      risk_level: riskLevel,
    },
  };
}
