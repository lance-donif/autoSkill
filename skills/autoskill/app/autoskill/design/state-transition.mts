// Deterministic state-transition & side-effect conservation test generator powered by OSS xstate v5.
// Covers valid transitions (with BFS & XState actor snapshot verification), forbidden/guard-rejected transitions
// (e.g. shipped->cancel or terminal state reversal), duplicate/repeat operations, and comparative side-effect
// conservation invariants (e.g. pending->cancel restock vs pending->paid->refund restock).

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';
import { cleanText, isRecord, normalizeFeatureId } from './boundary.mts';
import type { DesignScenario } from './boundary.mts';

const DEFAULT_MAX_INVALID = 32;

type SideEffectMap = Record<string, number | boolean | string>;

interface NormalizedTransition {
  from: string;
  event: string;
  to: string;
  guard: string;
  side_effects: SideEffectMap | null;
  idempotent: boolean;
  label: string;
}

interface InvalidTransitionSpec {
  from: string;
  event: string;
  reason: string;
}

interface PathStep {
  event: string;
  from: string;
  to: string;
}

interface XStateSnapshotLike {
  value: unknown;
  context: Record<string, unknown>;
}

interface XStateActorLike {
  start(): void;
  send(event: { type: string }): void;
  getSnapshot(): XStateSnapshotLike;
  stop(): void;
}

interface XStateModuleLike {
  createMachine(config: XStateMachineConfig): unknown;
  createActor?(machine: unknown): XStateActorLike;
  assign?(updater: (args: { context: Record<string, unknown> }) => Record<string, unknown>): unknown;
}

interface XStateTransitionTarget {
  target: string;
  actions?: unknown;
}

interface XStateStateConfig {
  on: Record<string, XStateTransitionTarget>;
}

interface XStateMachineConfig {
  id: string;
  initial: string;
  context: Record<string, unknown>;
  states: Record<string, XStateStateConfig>;
}

export interface CompiledXStateMachine {
  engine: 'xstate' | 'fallback';
  feature_id: string;
  initial_state: string;
  states: string[];
  transitions: NormalizedTransition[];
  config: XStateMachineConfig;
  stateToKey: Map<string, string>;
  keyToState: Map<string, string>;
  machine: unknown;
}

export interface SimulationHistoryStep {
  from: string;
  event: string;
  to: string;
  accepted: boolean;
  context: Record<string, unknown>;
}

export interface SimulationResult {
  engine: 'xstate' | 'fallback' | 'none';
  final_state: string;
  context: Record<string, unknown>;
  history: SimulationHistoryStep[];
  accepted_all: boolean;
}

export interface StateTransitionResult {
  scenarios: DesignScenario[];
  fsm_engine?: 'xstate' | 'fallback';
  coverage: {
    total_states: number;
    reachable_states: number;
    valid_transitions: number;
    invalid_transitions: number;
    repeat_transitions: number;
    comparative_invariants?: number;
  };
}

function isXStateModule(mod: unknown): mod is XStateModuleLike {
  return isRecord(mod) && typeof mod.createMachine === 'function';
}

function loadXStateRuntime(): XStateModuleLike | null {
  const req = createRequire(import.meta.url);
  const candidates = ['xstate'];
  const ws = process.env.AUTOSKILL_WORKSPACE;
  if (ws) candidates.push(join(ws, 'oss/node_modules/xstate'));
  const nodePath = process.env.NODE_PATH;
  if (nodePath) {
    for (const dir of nodePath.split(delimiter).filter(Boolean)) {
      candidates.push(join(dir, 'xstate'));
    }
  }
  for (const target of candidates) {
    try {
      if (target !== 'xstate' && !existsSync(target)) continue;
      const mod: unknown = req(target);
      if (isXStateModule(mod)) return mod;
    } catch {
      // Fall through to next candidate or deterministic pure-JS fallback.
    }
  }
  return null;
}

const xstateMod = loadXStateRuntime();

function upperSlug(value: unknown): string {
  return cleanText(value).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'UNKNOWN';
}

function resolveTransitionEvent(item: Record<string, unknown>): string {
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

function normalizeSideEffects(raw: unknown): SideEffectMap | null {
  if (!isRecord(raw)) return null;
  const out: SideEffectMap = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = cleanText(k);
    if (!key) continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
    else if (typeof v === 'boolean' || typeof v === 'string') out[key] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeTransitions(rawList: unknown): NormalizedTransition[] {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set<string>();
  const list: NormalizedTransition[] = [];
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
      guard: cleanText(item.guard),
      side_effects: normalizeSideEffects(item.side_effects ?? item.effects),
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

function applyDeltaContext(ctx: Record<string, unknown>, effects: SideEffectMap | null): Record<string, unknown> {
  if (!effects) return ctx;
  const next: Record<string, unknown> = { ...ctx };
  for (const [k, v] of Object.entries(effects)) {
    const prev = next[k];
    if (typeof v === 'number' && typeof prev === 'number') {
      next[k] = prev + v;
    } else if (typeof v === 'number' && prev === undefined) {
      next[k] = v;
    } else {
      next[k] = v;
    }
  }
  return next;
}

function toXStateNodeKey(rawState: string): string {
  return String(rawState).replaceAll('.', '__DOT__').replaceAll('#', '__HASH__');
}

function buildXStateConfig(
  featureId: string,
  initialState: string,
  states: string[],
  validTransitions: NormalizedTransition[],
  initialContext: Record<string, unknown> = {},
): { stateToKey: Map<string, string>; keyToState: Map<string, string>; config: XStateMachineConfig } {
  const stateToKey = new Map<string, string>();
  const keyToState = new Map<string, string>();
  const register = (st: string): string => {
    let existing = stateToKey.get(st);
    if (existing === undefined) {
      existing = toXStateNodeKey(st);
      stateToKey.set(st, existing);
      keyToState.set(existing, st);
    }
    return existing;
  };
  const statesConfig: Record<string, XStateStateConfig> = {};
  for (const st of states) {
    statesConfig[register(st)] = { on: {} };
  }
  for (const tr of validTransitions) {
    const fromKey = register(tr.from);
    const toKey = register(tr.to);
    const stateCfg = statesConfig[fromKey] ?? (statesConfig[fromKey] = { on: {} });
    const effects = tr.side_effects;
    if (xstateMod?.assign && effects) {
      stateCfg.on[tr.event] = {
        target: toKey,
        actions: xstateMod.assign(({ context }) => applyDeltaContext(context, effects)),
      };
    } else {
      stateCfg.on[tr.event] = { target: toKey };
    }
  }
  const safeId = String(featureId || 'fsm').replace(/[.#:]/g, '_');
  return {
    stateToKey,
    keyToState,
    config: {
      id: safeId,
      initial: register(initialState),
      context: { ...initialContext },
      states: statesConfig,
    },
  };
}

export function compileXStateMachine(graphSpec: unknown = {}): CompiledXStateMachine | null {
  const spec = Array.isArray(graphSpec) ? { transitions: graphSpec } : graphSpec;
  if (!isRecord(spec)) return null;
  const validTransitions = normalizeTransitions(spec.transitions ?? spec.edges);
  const rawStates = Array.isArray(spec.states) ? spec.states.map(cleanText).filter(Boolean) : [];
  const stateSet = new Set<string>(rawStates);
  for (const tr of validTransitions) {
    stateSet.add(tr.from);
    stateSet.add(tr.to);
  }
  const states = [...stateSet];
  if (!states.length) return null;
  const featureId = normalizeFeatureId(spec);
  const initialState = cleanText(spec.initial_state ?? spec.initialState) || rawStates[0] || states[0] || '';
  const initialContext = isRecord(spec.initial_context) ? spec.initial_context : {};
  const { config, stateToKey, keyToState } = buildXStateConfig(
    featureId,
    initialState,
    states,
    validTransitions,
    initialContext,
  );
  const machine = xstateMod ? xstateMod.createMachine(config) : null;
  return {
    engine: machine ? 'xstate' : 'fallback',
    feature_id: featureId,
    initial_state: initialState,
    states,
    transitions: validTransitions,
    config,
    stateToKey,
    keyToState,
    machine,
  };
}

export function simulateXStatePath(compiled: CompiledXStateMachine | null, events: unknown = []): SimulationResult {
  if (!compiled) return { engine: 'none', final_state: '', context: {}, history: [], accepted_all: false };
  const eventList = Array.isArray(events)
    ? events
      .map((e) => (typeof e === 'string' ? e : isRecord(e) ? cleanText(e.type ?? e.event) : ''))
      .filter(Boolean)
    : [];
  const decodeState = (key: unknown): string => compiled.keyToState?.get(String(key)) ?? String(key);
  if (compiled.machine && xstateMod?.createActor) {
    const actor = xstateMod.createActor(compiled.machine);
    actor.start();
    const history: SimulationHistoryStep[] = [];
    let acceptedAll = true;
    for (const ev of eventList) {
      const prevKey = String(actor.getSnapshot().value);
      const stateOn = compiled.config.states?.[prevKey]?.on;
  const canAccept = Boolean(stateOn && Object.hasOwn(stateOn, ev) && stateOn[ev]);
      actor.send({ type: ev });
      const snap = actor.getSnapshot();
      const nextKey = String(snap.value);
      if (!canAccept) acceptedAll = false;
      history.push({
        from: decodeState(prevKey),
        event: ev,
        to: decodeState(nextKey),
        accepted: canAccept,
        context: { ...snap.context },
      });
    }
    const finalSnap = actor.getSnapshot();
    actor.stop();
    return {
      engine: 'xstate',
      final_state: decodeState(finalSnap.value),
      context: { ...finalSnap.context },
      history,
      accepted_all: acceptedAll,
    };
  }
  let current = compiled.initial_state;
  let ctx: Record<string, unknown> = { ...compiled.config.context };
  const history: SimulationHistoryStep[] = [];
  let acceptedAll = true;
  for (const ev of eventList) {
    const match = compiled.transitions.find((t) => t.from === current && t.event === ev);
    if (!match) {
      acceptedAll = false;
      history.push({ from: current, event: ev, to: current, accepted: false, context: { ...ctx } });
      continue;
    }
    ctx = applyDeltaContext(ctx, match.side_effects);
    history.push({ from: current, event: ev, to: match.to, accepted: true, context: { ...ctx } });
    current = match.to;
  }
  return {
    engine: 'fallback',
    final_state: current,
    context: ctx,
    history,
    accepted_all: acceptedAll,
  };
}

function computeShortestPaths(initialState: string, transitions: NormalizedTransition[]): Map<string, PathStep[]> {
  const paths = new Map<string, PathStep[]>();
  if (!initialState) return paths;
  paths.set(initialState, []);
  const queue: string[] = [initialState];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    const currentPath = paths.get(current) ?? [];
    for (const tr of transitions) {
      if (tr.from !== current || paths.has(tr.to)) continue;
      paths.set(tr.to, [...currentPath, { event: tr.event, from: tr.from, to: tr.to }]);
      queue.push(tr.to);
    }
  }
  return paths;
}

function collectExplicitInvalid(
  explicitInvalid: unknown[],
  validSet: Set<string>,
  seenInvalid: Set<string>,
): InvalidTransitionSpec[] {
  const out: InvalidTransitionSpec[] = [];
  const sortedExplicit: InvalidTransitionSpec[] = [];
  for (const inv of explicitInvalid) {
    if (!isRecord(inv)) continue;
    const from = cleanText(inv.from ?? inv.from_state);
    const event = cleanText(inv.event ?? inv.action);
    if (!from || !event) continue;
    sortedExplicit.push({ event, from, reason: cleanText(inv.reason) });
  }
  sortedExplicit.sort((a, b) => a.from.localeCompare(b.from) || a.event.localeCompare(b.event));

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

function collectInvalidTransitions(
  states: string[],
  validTransitions: NormalizedTransition[],
  explicitInvalid: unknown[],
  deriveInvalid: boolean,
  maxInvalid: number,
): InvalidTransitionSpec[] {
  const validSet = new Set(validTransitions.map((t) => `${t.from}::${t.event}`));
  const seenInvalid = new Set<string>();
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

function buildRepeatScenario(
  featureId: string,
  tr: NormalizedTransition,
  preconditionPath: PathStep[],
  source: string,
  engineName: string,
): DesignScenario {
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
    meta: { idempotent: tr.idempotent, repeat_operation: true, fsm_engine: engineName },
  };
}

function buildComparativeConservationScenarios(
  featureId: string,
  spec: Record<string, unknown>,
  compiled: CompiledXStateMachine | null,
  source: string,
): DesignScenario[] {
  const rawComparisons = Array.isArray(spec.comparative_paths) ? spec.comparative_paths : [];
  if (!rawComparisons.length) return [];
  const out: DesignScenario[] = [];
  for (const cmp of rawComparisons) {
    if (!isRecord(cmp)) continue;
    const name = cleanText(cmp.id ?? cmp.name) || 'CONSERVATION';
    const pathA = Array.isArray(cmp.path_a) ? cmp.path_a.map(cleanText).filter(Boolean) : [];
    const pathB = Array.isArray(cmp.path_b) ? cmp.path_b.map(cleanText).filter(Boolean) : [];
    const invariantKey = cleanText(cmp.invariant_key) || 'stock';
    if (!pathA.length || !pathB.length) continue;
    const simA = simulateXStatePath(compiled, pathA);
    const simB = simulateXStatePath(compiled, pathB);
    out.push({
      scenario_id: `${featureId}.STATE_TRANSITION.CONSERVE_${upperSlug(name)}`,
      feature_id: featureId,
      method: 'state_transition',
      partition_key: `conservation:${name.toLowerCase()}:${invariantKey}`,
      title: cleanText(cmp.title) || `Comparative side-effect conservation (${invariantKey}): [${pathA.join('->')}] vs [${pathB.join('->')}]`,
      input: {
        invariant_key: invariantKey,
        path_a: pathA,
        path_b: pathB,
        expected_state_a: simA.final_state,
        expected_state_b: simB.final_state,
        expected_context_a: simA.context,
        expected_context_b: simB.context,
      },
      expected: cleanText(cmp.expected)
        || `Both paths conserve "${invariantKey}" identically (${JSON.stringify(simA.context[invariantKey] ?? null)} === ${JSON.stringify(simB.context[invariantKey] ?? null)})`,
      expect_outcome: 'accept',
      priority: 'P0',
      deterministic: true,
      constraint_source: source,
      meta: {
        comparative_conservation: true,
        fsm_engine: compiled?.engine || 'fallback',
        conserved_equal:
          simA.accepted_all
          && simB.accepted_all
          && Object.hasOwn(simA.context, invariantKey)
          && Object.hasOwn(simB.context, invariantKey)
          && simA.context[invariantKey] !== undefined
          && simB.context[invariantKey] !== undefined
          && simA.context[invariantKey] === simB.context[invariantKey],
      },
    });
  }
  return out;
}

interface AssembleTransitionArgs {
  compiled: CompiledXStateMachine | null;
  featureId: string;
  includeRepeat: boolean;
  invalidList: InvalidTransitionSpec[];
  shortestPaths: Map<string, PathStep[]>;
  source: string;
  spec: Record<string, unknown>;
  validTransitions: NormalizedTransition[];
}

function assembleTransitionScenarios({
  compiled,
  featureId,
  includeRepeat,
  invalidList,
  shortestPaths,
  source,
  spec,
  validTransitions,
}: AssembleTransitionArgs): { scenarios: DesignScenario[]; repeatCount: number; comparativeCount: number } {
  const scenarios: DesignScenario[] = [];
  let repeatCount = 0;
  const seenRepeatKeys = new Set<string>();
  const engineName = compiled?.engine || 'fallback';

  for (const tr of validTransitions) {
    const preconditionPath = shortestPaths.get(tr.from) || [];
    const sim = compiled
      ? simulateXStatePath(compiled, [...preconditionPath.map((p) => p.event), tr.event])
      : null;
    scenarios.push({
      scenario_id: `${featureId}.STATE_TRANSITION.VALID_${upperSlug(tr.from)}_ON_${upperSlug(tr.event)}_TO_${upperSlug(tr.to)}`,
      feature_id: featureId,
      method: 'state_transition',
      partition_key: `valid:${tr.from}:${tr.event}:${tr.to}`,
      title: `Valid transition: ${tr.label}`,
      input: {
        event: tr.event,
        from_state: tr.from,
        precondition_path: preconditionPath,
        ...(tr.side_effects ? { expected_side_effects: tr.side_effects } : {}),
      },
      expected: `State transitions from "${tr.from}" to "${tr.to}" on "${tr.event}"`,
      expect_outcome: 'accept',
      priority: tr.side_effects ? 'P0' : 'P1',
      deterministic: true,
      constraint_source: source,
      meta: {
        fsm_engine: engineName,
        xstate_verified: sim ? sim.final_state === tr.to && sim.accepted_all : false,
        ...(tr.side_effects ? { side_effects: tr.side_effects } : {}),
      },
    });

    const repeatKey = `${tr.from}::${tr.event}`;
    if (includeRepeat && !seenRepeatKeys.has(repeatKey)) {
      seenRepeatKeys.add(repeatKey);
      scenarios.push(buildRepeatScenario(featureId, tr, preconditionPath, source, engineName));
      repeatCount += 1;
    }
  }

  for (const inv of invalidList) {
    const preconditionPath = shortestPaths.get(inv.from) || [];
    const sim = compiled
      ? simulateXStatePath(compiled, [...preconditionPath.map((p) => p.event), inv.event])
      : null;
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
      meta: {
        fsm_engine: engineName,
        xstate_rejected: sim ? !sim.accepted_all && sim.final_state === inv.from : true,
      },
    });
  }

  const comparative = buildComparativeConservationScenarios(featureId, spec, compiled, source);
  scenarios.push(...comparative);

  return { scenarios, repeatCount, comparativeCount: comparative.length };
}

export function generateStateTransitionScenarios(
  graphSpec: unknown = {},
  options: Record<string, unknown> = {},
): StateTransitionResult {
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
  const stateSet = new Set<string>(rawStates);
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
  const initialState = cleanText(spec.initial_state ?? spec.initialState) || rawStates[0] || states[0] || '';
  const compiled = compileXStateMachine({ ...spec, initial_state: initialState, states });
  const shortestPaths = computeShortestPaths(initialState, validTransitions);
  const deriveInvalid = options.deriveInvalid !== false;
  const includeRepeat = options.includeRepeat !== false;
  const rawMaxInvalid = Number(options.maxInvalid ?? DEFAULT_MAX_INVALID);
  const maxInvalid = Number.isFinite(rawMaxInvalid)
    ? Math.max(0, Math.trunc(rawMaxInvalid))
    : DEFAULT_MAX_INVALID;
  const explicitInvalid = Array.isArray(spec.invalid_transitions) ? spec.invalid_transitions : [];
  const invalidList = collectInvalidTransitions(states, validTransitions, explicitInvalid, deriveInvalid, maxInvalid);

  const { scenarios, repeatCount, comparativeCount } = assembleTransitionScenarios({
    compiled,
    featureId,
    includeRepeat,
    invalidList,
    shortestPaths,
    source,
    spec,
    validTransitions,
  });

  return {
    scenarios,
    fsm_engine: compiled?.engine || 'fallback',
    coverage: {
      total_states: states.length,
      reachable_states: shortestPaths.size,
      valid_transitions: validTransitions.length,
      invalid_transitions: invalidList.length,
      repeat_transitions: repeatCount,
      comparative_invariants: comparativeCount,
    },
  };
}
