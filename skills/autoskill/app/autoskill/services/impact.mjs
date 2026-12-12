import { isRecord } from '../files.mjs';
import { buildDependencyMap, findDownstream } from './dependency-map.mjs';

function normalizeChangedItems(changes) {
  if (Array.isArray(changes)) {
    return { services: changes.filter((id) => typeof id === 'string' && id.trim()), endpoints: [], events: [], breaking: false };
  }
  if (!isRecord(changes)) {
    return { services: [], endpoints: [], events: [], breaking: false };
  }
  const services = Array.isArray(changes.services)
    ? changes.services.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim())
    : [];
  const endpoints = Array.isArray(changes.endpoints) ? changes.endpoints : [];
  const events = Array.isArray(changes.events) ? changes.events : [];
  return { services, endpoints, events, breaking: changes.breaking === true };
}

function resolveSeedServices(graph, normalizedChanges) {
  const seedSet = new Set(normalizedChanges.services);
  const changedEvents = new Set();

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
    const topic = graph.event_topics?.[eventName];
    for (const publisher of topic?.publishers ?? []) {
      seedSet.add(publisher);
    }
  }

  return {
    changedServices: [...seedSet].sort((left, right) => left.localeCompare(right)),
    changedEvents: [...changedEvents].sort((left, right) => left.localeCompare(right)),
  };
}

function computeRiskLevel(totalAffected, directCount, inCycles, breaking) {
  if (breaking && (directCount > 0 || inCycles)) return 'critical';
  if (inCycles || totalAffected >= 5 || (breaking && totalAffected >= 1)) return 'high';
  if (directCount >= 2 || totalAffected >= 3) return 'medium';
  return 'low';
}

function buildObligations(changedServices, directConsumers, transitiveConsumers, affectedEvents, involvedCycles, breaking) {
  const obligations = [];
  let seq = 1;
  const addObligation = (priority, type, targetService, relatedServices, reason, suggestedChecks) => {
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
      cycle[0],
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

  const priorityOrder = { P0: 0, P1: 1, P2: 2 };
  return obligations.sort((left, right) => priorityOrder[left.priority] - priorityOrder[right.priority] || left.id.localeCompare(right.id));
}

export function computeCrossServiceImpact(catalogOrGraph, changes, options = {}) {
  const graph = isRecord(catalogOrGraph) && Array.isArray(catalogOrGraph.nodes) && Array.isArray(catalogOrGraph.edges)
    ? catalogOrGraph
    : buildDependencyMap(catalogOrGraph);
  const normalizedChanges = normalizeChangedItems(changes);
  const { changedServices, changedEvents } = resolveSeedServices(graph, normalizedChanges);
  const changedSet = new Set(changedServices);

  const directSet = new Set();
  const transitiveSet = new Set();
  const affectedEdgeKeys = new Set();
  const affectedEdges = [];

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
