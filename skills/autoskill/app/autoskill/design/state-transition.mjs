// Deterministic state-transition test generator.
// Generates 0-switch valid transition paths (with BFS precondition paths) and invalid/forbidden transition rejection scenarios.

import { normalizeFeatureId } from './boundary.mjs';

const DEFAULT_MAX_INVALID = 20;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function upperSlug(value) {
  return cleanText(value).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'UNKNOWN';
}

function computeShortestPaths(initialState, transitions) {
  const paths = new Map();
  if (!initialState) return paths;
  paths.set(initialState, []);
  const queue = [initialState];

  while (queue.length > 0) {
    const current = queue.shift();
    const currentPath = paths.get(current);
    for (const tr of transitions) {
      if (tr.from !== current) continue;
      if (!paths.has(tr.to)) {
        paths.set(tr.to, [...currentPath, { from: tr.from, event: tr.event, to: tr.to }]);
        queue.push(tr.to);
      }
    }
  }
  return paths;
}

function collectInvalidTransitions(states, validTransitions, explicitInvalid, deriveInvalid, maxInvalid) {
  const validSet = new Set(validTransitions.map((t) => `${t.from}::${t.event}`));
  const seenInvalid = new Set();
  const out = [];

  for (const inv of explicitInvalid) {
    if (!isRecord(inv)) continue;
    const from = cleanText(inv.from);
    const event = cleanText(inv.event);
    if (!from || !event) continue;
    const key = `${from}::${event}`;
    if (validSet.has(key) || seenInvalid.has(key)) continue;
    seenInvalid.add(key);
    out.push({ from, event, reason: cleanText(inv.reason) || `Transition "${event}" is forbidden from state "${from}"` });
  }

  if (!deriveInvalid) return out.slice(0, maxInvalid);

  const events = [...new Set(validTransitions.map((t) => t.event))];
  for (const state of states) {
    for (const event of events) {
      if (out.length >= maxInvalid) return out;
      const key = `${state}::${event}`;
      if (validSet.has(key) || seenInvalid.has(key)) continue;
      seenInvalid.add(key);
      out.push({ from: state, event, reason: `Transition "${event}" is not allowed from state "${state}"` });
    }
  }
  return out;
}

export function generateStateTransitionScenarios(graphSpec = {}, options = {}) {
  if (!isRecord(graphSpec)) {
    return {
      scenarios: [],
      coverage: { total_states: 0, reachable_states: 0, valid_transitions: 0, invalid_transitions: 0 },
    };
  }

  const validTransitions = (Array.isArray(graphSpec.transitions) ? graphSpec.transitions : [])
    .filter((t) => isRecord(t) && cleanText(t.from) && cleanText(t.to) && cleanText(t.event))
    .map((t) => ({
      from: cleanText(t.from),
      event: cleanText(t.event),
      to: cleanText(t.to),
      label: cleanText(t.label) || `${cleanText(t.from)} --(${cleanText(t.event)})--> ${cleanText(t.to)}`,
    }));

  const stateSet = new Set((Array.isArray(graphSpec.states) ? graphSpec.states : []).map(cleanText).filter(Boolean));
  for (const tr of validTransitions) {
    stateSet.add(tr.from);
    stateSet.add(tr.to);
  }
  const states = [...stateSet];
  if (states.length === 0) {
    return {
      scenarios: [],
      coverage: { total_states: 0, reachable_states: 0, valid_transitions: 0, invalid_transitions: 0 },
    };
  }

  const featureId = normalizeFeatureId(graphSpec);
  const source = cleanText(graphSpec.constraint_source) || 'state_graph';
  const initialState = cleanText(graphSpec.initial_state) || states[0];
  const shortestPaths = computeShortestPaths(initialState, validTransitions);
  const deriveInvalid = options.deriveInvalid !== false;
  const maxInvalid = Number(options.maxInvalid ?? DEFAULT_MAX_INVALID);
  const explicitInvalid = Array.isArray(graphSpec.invalid_transitions) ? graphSpec.invalid_transitions : [];
  const invalidList = collectInvalidTransitions(states, validTransitions, explicitInvalid, deriveInvalid, maxInvalid);

  const scenarios = [];

  for (const tr of validTransitions) {
    const preconditionPath = shortestPaths.get(tr.from) || [];
    const partitionKey = `valid:${tr.from}:${tr.event}:${tr.to}`;
    scenarios.push({
      scenario_id: `${featureId}.STATE_TRANSITION.VALID_${upperSlug(tr.from)}_ON_${upperSlug(tr.event)}_TO_${upperSlug(tr.to)}`,
      feature_id: featureId,
      method: 'state_transition',
      partition_key: partitionKey,
      title: `Valid transition: ${tr.label}`,
      input: {
        from_state: tr.from,
        event: tr.event,
        precondition_path: preconditionPath,
      },
      expected: `State transitions from "${tr.from}" to "${tr.to}" on "${tr.event}"`,
      expect_outcome: 'accept',
      priority: 'P1',
      deterministic: true,
      constraint_source: source,
    });
  }

  for (const inv of invalidList) {
    const preconditionPath = shortestPaths.get(inv.from) || [];
    const partitionKey = `invalid:${inv.from}:${inv.event}`;
    scenarios.push({
      scenario_id: `${featureId}.STATE_TRANSITION.INVALID_${upperSlug(inv.from)}_ON_${upperSlug(inv.event)}`,
      feature_id: featureId,
      method: 'state_transition',
      partition_key: partitionKey,
      title: `Forbidden transition: ${inv.from} --(${inv.event})--> reject`,
      input: {
        from_state: inv.from,
        event: inv.event,
        precondition_path: preconditionPath,
      },
      expected: inv.reason,
      expect_outcome: 'reject',
      priority: 'P1',
      deterministic: true,
      constraint_source: source,
    });
  }

  return {
    scenarios,
    coverage: {
      total_states: states.length,
      reachable_states: shortestPaths.size,
      valid_transitions: validTransitions.length,
      invalid_transitions: invalidList.length,
    },
  };
}
