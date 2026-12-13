// Deterministic state-transition test generator.
// Covers valid transitions (with BFS precondition paths), forbidden/invalid transitions (e.g. shipped->cancel or terminal state reversal),
// and duplicate/repeat operation scenarios (idempotent or duplicate-submission rejection).

import { cleanText, isRecord, normalizeFeatureId } from './boundary.mjs';

const DEFAULT_MAX_INVALID = 32;

function upperSlug(value) {
  return cleanText(value).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'UNKNOWN';
}

function resolveTransitionEvent(item) {
  const direct = cleanText(item.event ?? item.trigger);
  if (direct) return direct;
  const action = cleanText(item.action);
  const label = cleanText(item.label);
  if (action && label) {
    if (action === 'click') return label;
    return action === label ? action : `${action}:${label}`;
  }
  return action || label;
}

function normalizeTransitions(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const list = [];
  for (const item of rawList) {
    if (!isRecord(item)) continue;
    const from = cleanText(item.from ?? item.from_state ?? item.from_page_id);
    const to = cleanText(item.to ?? item.to_state ?? item.to_page_id);
    const event = resolveTransitionEvent(item);
    if (!from || !to || !event) continue;
    const key = `${from}::${event}::${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({
      from,
      event,
      to,
      idempotent: Boolean(item.idempotent),
      label: cleanText(item.label) || `${from} --(${event})--> ${to}`,
    });
  }
  return list.sort((a, b) => (
    a.from.localeCompare(b.from)
    || a.event.localeCompare(b.event)
    || a.to.localeCompare(b.to)
  ));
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
      if (tr.from !== current || paths.has(tr.to)) continue;
      paths.set(tr.to, [...currentPath, { event: tr.event, from: tr.from, to: tr.to }]);
      queue.push(tr.to);
    }
  }
  return paths;
}

function collectExplicitInvalid(explicitInvalid, validSet, seenInvalid) {
  const out = [];
  const sortedExplicit = [...explicitInvalid]
    .filter((inv) => isRecord(inv) && cleanText(inv.from ?? inv.from_state) && cleanText(inv.event ?? inv.action))
    .map((inv) => ({
      event: cleanText(inv.event ?? inv.action),
      from: cleanText(inv.from ?? inv.from_state),
      reason: cleanText(inv.reason),
    }))
    .sort((a, b) => a.from.localeCompare(b.from) || a.event.localeCompare(b.event));

  for (const inv of sortedExplicit) {
    const key = `${inv.from}::${inv.event}`;
    if (validSet.has(key) || seenInvalid.has(key)) continue;
    seenInvalid.add(key);
    out.push({
      from: inv.from,
      event: inv.event,
      reason: inv.reason || `Transition "${inv.event}" is forbidden from state "${inv.from}"`,
    });
  }
  return out;
}

function collectInvalidTransitions(states, validTransitions, explicitInvalid, deriveInvalid, maxInvalid) {
  const validSet = new Set(validTransitions.map((t) => `${t.from}::${t.event}`));
  const seenInvalid = new Set();
  const out = collectExplicitInvalid(explicitInvalid, validSet, seenInvalid);
  if (!deriveInvalid) return out.slice(0, maxInvalid);

  const events = [...new Set(validTransitions.map((t) => t.event))].sort((a, b) => a.localeCompare(b));
  for (const state of states) {
    for (const event of events) {
      if (out.length >= maxInvalid) return out;
      const key = `${state}::${event}`;
      if (validSet.has(key) || seenInvalid.has(key)) continue;
      seenInvalid.add(key);
      out.push({
        from: state,
        event,
        reason: `Transition "${event}" is not allowed from state "${state}"`,
      });
    }
  }
  return out;
}

function buildRepeatScenario(featureId, tr, preconditionPath, source) {
  const outcome = tr.idempotent ? 'accept' : 'reject';
  const expected = tr.idempotent
    ? `Repeated "${tr.event}" operation is idempotent and preserves state "${tr.to}" without duplicate side effects`
    : `Reject duplicate "${tr.event}" operation after transitioning from "${tr.from}" to "${tr.to}"`;
  return {
    scenario_id: `${featureId}.STATE_TRANSITION.REPEAT_${upperSlug(tr.from)}_ON_${upperSlug(tr.event)}`,
    feature_id: featureId,
    method: 'state_transition',
    partition_key: `repeat:${tr.from}:${tr.event}:${tr.to}`,
    title: `Repeat operation: ${tr.from} --(${tr.event} x2)--> ${tr.idempotent ? 'idempotent' : 'reject duplicate'}`,
    input: {
      event: tr.event,
      from_state: tr.from,
      precondition_path: preconditionPath,
      repeat_count: 2,
      target_state: tr.to,
    },
    expected,
    expect_outcome: outcome,
    priority: 'P1',
    deterministic: true,
    constraint_source: source,
    meta: { idempotent: tr.idempotent, repeat_operation: true },
  };
}

function assembleTransitionScenarios({ featureId, validTransitions, invalidList, shortestPaths, includeRepeat, source }) {
  const scenarios = [];
  let repeatCount = 0;
  const seenRepeatKeys = new Set();

  for (const tr of validTransitions) {
    const preconditionPath = shortestPaths.get(tr.from) || [];
    scenarios.push({
      scenario_id: `${featureId}.STATE_TRANSITION.VALID_${upperSlug(tr.from)}_ON_${upperSlug(tr.event)}_TO_${upperSlug(tr.to)}`,
      feature_id: featureId,
      method: 'state_transition',
      partition_key: `valid:${tr.from}:${tr.event}:${tr.to}`,
      title: `Valid transition: ${tr.label}`,
      input: { event: tr.event, from_state: tr.from, precondition_path: preconditionPath },
      expected: `State transitions from "${tr.from}" to "${tr.to}" on "${tr.event}"`,
      expect_outcome: 'accept',
      priority: 'P1',
      deterministic: true,
      constraint_source: source,
    });

    const repeatKey = `${tr.from}::${tr.event}`;
    if (includeRepeat && !seenRepeatKeys.has(repeatKey)) {
      seenRepeatKeys.add(repeatKey);
      scenarios.push(buildRepeatScenario(featureId, tr, preconditionPath, source));
      repeatCount += 1;
    }
  }

  for (const inv of invalidList) {
    const preconditionPath = shortestPaths.get(inv.from) || [];
    scenarios.push({
      scenario_id: `${featureId}.STATE_TRANSITION.INVALID_${upperSlug(inv.from)}_ON_${upperSlug(inv.event)}`,
      feature_id: featureId,
      method: 'state_transition',
      partition_key: `invalid:${inv.from}:${inv.event}`,
      title: `Forbidden transition: ${inv.from} --(${inv.event})--> reject`,
      input: { event: inv.event, from_state: inv.from, precondition_path: preconditionPath },
      expected: inv.reason,
      expect_outcome: 'reject',
      priority: 'P1',
      deterministic: true,
      constraint_source: source,
    });
  }

  return { scenarios, repeatCount };
}

export function generateStateTransitionScenarios(graphSpec = {}, options = {}) {
  const spec = Array.isArray(graphSpec) ? { transitions: graphSpec } : graphSpec;
  if (!isRecord(spec)) {
    return {
      scenarios: [],
      coverage: { total_states: 0, reachable_states: 0, valid_transitions: 0, invalid_transitions: 0, repeat_transitions: 0 },
    };
  }

  const nodeStates = Array.isArray(spec.nodes)
    ? spec.nodes.map((n) => (isRecord(n) ? cleanText(n.page_id ?? n.id ?? n.state) : cleanText(n)))
    : [];
  const rawStates = [...(Array.isArray(spec.states) ? spec.states.map(cleanText) : []), ...nodeStates].filter(Boolean);
  const validTransitions = normalizeTransitions(spec.transitions ?? spec.edges);
  const stateSet = new Set(rawStates);
  for (const tr of validTransitions) {
    stateSet.add(tr.from);
    stateSet.add(tr.to);
  }
  const states = [...stateSet].sort((a, b) => a.localeCompare(b));
  if (states.length === 0) {
    return {
      scenarios: [],
      coverage: { total_states: 0, reachable_states: 0, valid_transitions: 0, invalid_transitions: 0, repeat_transitions: 0 },
    };
  }

  const featureId = normalizeFeatureId(spec);
  const source = cleanText(spec.constraint_source) || 'state_graph';
  const initialState = cleanText(spec.initial_state ?? spec.initialState) || rawStates[0] || states[0];
  const shortestPaths = computeShortestPaths(initialState, validTransitions);
  const deriveInvalid = options.deriveInvalid !== false;
  const includeRepeat = options.includeRepeat !== false;
  const maxInvalid = Number(options.maxInvalid ?? DEFAULT_MAX_INVALID);
  const explicitInvalid = Array.isArray(spec.invalid_transitions) ? spec.invalid_transitions : [];
  const invalidList = collectInvalidTransitions(states, validTransitions, explicitInvalid, deriveInvalid, maxInvalid);

  const { scenarios, repeatCount } = assembleTransitionScenarios({
    featureId,
    includeRepeat,
    invalidList,
    shortestPaths,
    source,
    validTransitions,
  });

  return {
    scenarios,
    coverage: {
      total_states: states.length,
      reachable_states: shortestPaths.size,
      valid_transitions: validTransitions.length,
      invalid_transitions: invalidList.length,
      repeat_transitions: repeatCount,
    },
  };
}
