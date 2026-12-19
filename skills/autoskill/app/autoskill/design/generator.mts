// Unified deterministic test design orchestrator.
// Coordinates 12-control boundary & equivalence analysis, decision-table, state-transition, pairwise,
// existing-case incremental deduplication, risk priority scoring, stable summary hashing, and validation.

import { createHash } from 'node:crypto';
import {
  buildDateOrderScenarios,
  cleanText,
  detectControlDesignKind,
  generateBoundaryScenarios,
  hasKnownPermissionRules,
  isRecord,
  normalizeDesignControl,
} from './boundary.mts';
import type { DesignScenario, NormalizedDesignControl, UnknownBoundNote } from './boundary.mts';
import { generateDecisionTableScenarios } from './decision-table.mts';
import { canonicalizeInput, deduplicateScenarios } from './deduplicate.mts';
import type { DuplicateRecord } from './deduplicate.mts';
import { generateEquivalenceScenarios, generatePermissionScenarios } from './equivalence.mts';
import { generatePairwiseScenarios } from './pairwise.mts';
import { assignPriorities } from './priority.mts';
import type { PrioritizedScenario } from './priority.mts';
import { generateStateTransitionScenarios } from './state-transition.mts';
import { validateDesign } from './validator.mts';
import type { DesignValidationResult } from './validator.mts';

const START_DATE_FIELD_RE = /(?:^|[._-\s])(?:start|begin|from)(?:$|[._-\s]|date|time|at)|\b(?:start|begin|from)[_-]?(?:date|time|at)\b|\b(?:date|time|valid)[_-]?from\b|(?:开始|起始|生效|起止.*起)/i;
const END_DATE_FIELD_RE = /(?:^|[._-\s])(?:end|to|until|expire)(?:$|[._-\s]|date|time|at)|\b(?:end|to|until|expire)[_-]?(?:date|time|at)\b|\b(?:date|time|valid)[_-]?(?:to|end|until)\b|(?:结束|截止|失效|到期)/i;
const METHOD_RANK: Readonly<Record<string, number>> = Object.freeze({
  boundary: 1,
  equivalence: 2,
  decision_table: 3,
  state_transition: 4,
  pairwise: 5,
});

interface ControlScenarioAccumulator {
  scenarios: DesignScenario[];
  notes: UnknownBoundNote[];
  filterPairwiseGroups: Record<string, unknown>[];
}

export interface DesignSummary {
  total: number;
  matched_existing: number;
  by_method: Record<string, number>;
  by_priority: Record<string, number>;
  by_outcome: Record<string, number>;
  unknown_bounds: number;
  summary_hash: string;
}

export interface GenerateDeterministicResult {
  scenarios: PrioritizedScenario[];
  notes: UnknownBoundNote[];
  duplicates: DuplicateRecord[];
  matched_existing: DuplicateRecord[];
  validation: DesignValidationResult;
  summary_hash: string;
  design_hash: string;
  summary: DesignSummary;
}

function isBusinessControl(ctrl: unknown): ctrl is Record<string, unknown> {
  return isRecord(ctrl) && ctrl.in_global_nav !== true;
}

function controlDedupeKey(norm: NormalizedDesignControl): string {
  if (norm.control_id) return `cid:${norm.control_id}`;
  return `sig:${norm.page_id}|${norm.feature_id}|${norm.role}|${norm.tag}|${norm.input_type}|${norm.field}|${norm.selector}`;
}

function collectRawBusinessControls(inventoryOrControls: unknown): Record<string, unknown>[] {
  if (Array.isArray(inventoryOrControls)) {
    return inventoryOrControls.filter(isBusinessControl);
  }
  if (!isRecord(inventoryOrControls)) return [];
  const buckets = [
    inventoryOrControls.controls,
    inventoryOrControls.file_inputs,
    inventoryOrControls.visible_controls,
    inventoryOrControls.dialogs,
    inventoryOrControls.tabs_and_menus,
    inventoryOrControls.hover_revealed,
    inventoryOrControls.hover_candidates,
  ];
  const rawItems: Record<string, unknown>[] = [];
  for (const list of buckets) {
    if (Array.isArray(list)) rawItems.push(...list.filter(isBusinessControl));
  }
  return rawItems;
}

function compareNormalizedControls(a: NormalizedDesignControl, b: NormalizedDesignControl): number {
  return a.feature_id.localeCompare(b.feature_id)
    || a.field.localeCompare(b.field)
    || a.role.localeCompare(b.role)
    || a.input_type.localeCompare(b.input_type)
    || a.control_id.localeCompare(b.control_id);
}

function disambiguateDialogFeatureCollisions(controls: NormalizedDesignControl[]): NormalizedDesignControl[] {
  const nonDialogFeatures = new Set(controls.filter((c) => !c.in_dialog).map((c) => c.feature_id));
  return controls.map((ctrl) => {
    if (ctrl.in_dialog && nonDialogFeatures.has(ctrl.feature_id)) {
      return { ...ctrl, feature_id: `${ctrl.feature_id}.DIALOG` };
    }
    return ctrl;
  });
}

function extractControlsFromInventory(inventoryOrControls: unknown): NormalizedDesignControl[] {
  const seen = new Set<string>();
  const normalized: NormalizedDesignControl[] = [];
  for (const item of collectRawBusinessControls(inventoryOrControls)) {
    const norm = normalizeDesignControl(item);
    if (!norm || norm.in_global_nav) continue;
    const key = controlDedupeKey(norm);
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(norm);
    }
  }
  return disambiguateDialogFeatureCollisions(normalized).sort(compareNormalizedControls);
}

function buildFilterControlPairwiseSpec(ctrl: NormalizedDesignControl): Record<string, unknown> | null {
  const rawParams = ctrl.filters || ctrl.parameters;
  if (!Array.isArray(rawParams) || rawParams.length < 2) return null;
  return {
    feature_id: ctrl.feature_id,
    name: ctrl.label || ctrl.field || ctrl.feature_id,
    parameters: rawParams,
    criticalRules: ctrl.criticalRules,
    constraint_source: ctrl.constraint_source,
  };
}

function buildMultiControlPairwiseGroup(controls: NormalizedDesignControl[], onlyFilterControls: boolean): Record<string, unknown> | null {
  const parameters: { name: string; values: string[] }[] = [];
  for (const ctrl of controls) {
    const kind = detectControlDesignKind(ctrl);
    if (onlyFilterControls && kind !== 'filter') continue;
    if (!onlyFilterControls && kind !== 'enum' && kind !== 'filter') continue;
    if (!Array.isArray(ctrl.options) || ctrl.options.length < 2) continue;
    const name = cleanText(ctrl.field || ctrl.name || ctrl.label);
    if (!name) continue;
    const values = ctrl.options.map((opt) => opt.value);
    parameters.push({ name, values });
  }
  if (parameters.length < 2) return null;
  return {
    feature_id: 'FILTER_MATRIX',
    name: 'Multi-parameter filter matrix',
    parameters,
    constraint_source: 'inventory',
  };
}

function generatePairedDateRangeScenarios(controls: NormalizedDesignControl[]): DesignScenario[] {
  const dateControls = controls.filter((c) => detectControlDesignKind(c) === 'date' && !c.isDateRange);
  if (dateControls.length < 2) return [];

  const byScope = new Map<string, NormalizedDesignControl[]>();
  for (const ctrl of dateControls) {
    const scopeKey = ctrl.page_id || ctrl.module || 'DEFAULT_SCOPE';
    let list = byScope.get(scopeKey);
    if (!list) {
      list = [];
      byScope.set(scopeKey, list);
    }
    list.push(ctrl);
  }

  const out: DesignScenario[] = [];
  for (const [, group] of byScope.entries()) {
    const startCtrl = group.find((c) => START_DATE_FIELD_RE.test(`${c.field} ${c.name} ${c.label}`));
    const endCtrl = group.find((c) => c !== startCtrl && END_DATE_FIELD_RE.test(`${c.field} ${c.name} ${c.label}`));
    if (!startCtrl || !endCtrl) continue;
    const baseDate = cleanText(startCtrl.minDate ?? startCtrl.min ?? endCtrl.minDate ?? endCtrl.min) || '2026-06-15';
    const featureId = `${startCtrl.feature_id}_RANGE`;
    for (const sc of buildDateOrderScenarios({
      featureId,
      startField: startCtrl.field,
      endField: endCtrl.field,
      baseDate,
      source: startCtrl.constraint_source,
    })) {
      out.push(sc);
    }
  }
  return out;
}

function canonicalizeObjectValue(val: unknown): unknown {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((item) => canonicalizeObjectValue(item));
  const record = val as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort((a, b) => a.localeCompare(b))) {
    sorted[key] = canonicalizeObjectValue(record[key]);
  }
  return sorted;
}

function deduplicateAndSortNotes(rawNotes: UnknownBoundNote[]): UnknownBoundNote[] {
  const map = new Map<string, UnknownBoundNote>();
  for (const note of rawNotes) {
    if (!isRecord(note)) continue;
    const key = `${cleanText(note.code)}|${cleanText(note.feature_id)}|${cleanText(note.field)}|${cleanText(note.bound)}`;
    if (!map.has(key)) map.set(key, note);
  }
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, note]) => note);
}

function sortScenariosCanonically(scenarios: PrioritizedScenario[]): PrioritizedScenario[] {
  return [...scenarios]
    .map((sc) => ({
      ...sc,
      input: canonicalizeObjectValue(sc.input),
    }))
    .sort((a, b) => (
      cleanText(a.feature_id).localeCompare(cleanText(b.feature_id))
      || ((METHOD_RANK[cleanText(a.method)] || 99) - (METHOD_RANK[cleanText(b.method)] || 99))
      || cleanText(a.scenario_id).localeCompare(cleanText(b.scenario_id))
      || cleanText(a.partition_key).localeCompare(cleanText(b.partition_key))
    ));
}

export function computeDesignSummaryHash(scenarios: DesignScenario[] = [], notes: UnknownBoundNote[] = []): string {
  const payload = scenarios.map((sc) => ({
    expect_outcome: sc.expect_outcome,
    expected: sc.expected,
    feature_id: sc.feature_id,
    input: canonicalizeInput(sc.input),
    method: sc.method,
    partition_key: sc.partition_key,
    priority: sc.priority,
    scenario_id: sc.scenario_id,
  }));
  const notePayload = notes.map((n) => `${cleanText(n.code)}:${cleanText(n.feature_id)}:${cleanText(n.field)}:${cleanText(n.bound)}`);
  return createHash('sha256')
    .update(JSON.stringify({ notes: notePayload, scenarios: payload }))
    .digest('hex');
}

function summarizeScenarios(
  scenarios: PrioritizedScenario[],
  notes: UnknownBoundNote[],
  matchedExisting: DuplicateRecord[],
  summaryHash: string,
): DesignSummary {
  const byMethod: Record<string, number> = {
    boundary: 0,
    equivalence: 0,
    decision_table: 0,
    state_transition: 0,
    pairwise: 0,
  };
  const byPriority: Record<string, number> = { P0: 0, P1: 0, P2: 0 };
  const byOutcome: Record<string, number> = { accept: 0, reject: 0 };

  for (const sc of scenarios) {
    if (Object.hasOwn(byMethod, sc.method)) byMethod[sc.method] = (byMethod[sc.method] ?? 0) + 1;
    if (Object.hasOwn(byPriority, sc.priority)) byPriority[sc.priority] = (byPriority[sc.priority] ?? 0) + 1;
    if (Object.hasOwn(byOutcome, sc.expect_outcome)) byOutcome[sc.expect_outcome] = (byOutcome[sc.expect_outcome] ?? 0) + 1;
  }

  return {
    total: scenarios.length,
    matched_existing: matchedExisting.length,
    by_method: byMethod,
    by_priority: byPriority,
    by_outcome: byOutcome,
    unknown_bounds: notes.filter((n) => n?.code === 'unknown_bound').length,
    summary_hash: summaryHash,
  };
}

function processSingleControlScenarios(
  ctrl: NormalizedDesignControl,
  safeOptions: Record<string, unknown>,
  acc: ControlScenarioAccumulator,
): void {
  const kind = detectControlDesignKind(ctrl);
  if (kind === 'state_transition') {
    acc.scenarios.push(...generateStateTransitionScenarios(ctrl, safeOptions).scenarios);
  } else {
    const boundaryRes = generateBoundaryScenarios(ctrl);
    acc.scenarios.push(...boundaryRes.scenarios);
    acc.notes.push(...boundaryRes.notes);

    const eqRes = generateEquivalenceScenarios(ctrl);
    acc.scenarios.push(...eqRes.scenarios);
    acc.notes.push(...eqRes.notes);
  }

  if (kind !== 'permission' && hasKnownPermissionRules(ctrl)) {
    acc.scenarios.push(...generatePermissionScenarios(ctrl).scenarios);
  }
  if (kind === 'filter') {
    const pwSpec = buildFilterControlPairwiseSpec(ctrl);
    if (pwSpec) acc.filterPairwiseGroups.push(pwSpec);
  }
}

function collectControlScenarios(
  controls: NormalizedDesignControl[],
  safeOptions: Record<string, unknown>,
): ControlScenarioAccumulator {
  const acc: ControlScenarioAccumulator = { scenarios: [], notes: [], filterPairwiseGroups: [] };
  for (const ctrl of controls) {
    processSingleControlScenarios(ctrl, safeOptions, acc);
  }
  acc.scenarios.push(...generatePairedDateRangeScenarios(controls));
  return acc;
}

function toArrayOrEmpty(list: unknown): unknown[] {
  return Array.isArray(list) ? list : [];
}

function resolvePairwiseGroups(
  inventory: Record<string, unknown>,
  controls: NormalizedDesignControl[],
  filterPairwiseGroups: Record<string, unknown>[],
  safeOptions: Record<string, unknown>,
): unknown[] {
  const groups: unknown[] = [
    ...filterPairwiseGroups,
    ...toArrayOrEmpty(inventory.pairwise_groups),
    ...toArrayOrEmpty(safeOptions.pairwiseGroups),
  ];
  if (Array.isArray(safeOptions.parameters) && safeOptions.parameters.length >= 2) {
    groups.push({ feature_id: 'PARAMETER_MATRIX', parameters: safeOptions.parameters });
  }
  if (groups.length > 0) return groups;

  const autoGroup = buildMultiControlPairwiseGroup(controls, true)
    || (safeOptions.autoPairwise ? buildMultiControlPairwiseGroup(controls, false) : null);
  return autoGroup ? [autoGroup] : [];
}

function collectRuleAndGraphScenarios(
  inventory: Record<string, unknown>,
  controls: NormalizedDesignControl[],
  filterPairwiseGroups: Record<string, unknown>[],
  safeOptions: Record<string, unknown>,
): { scenarios: DesignScenario[]; notes: UnknownBoundNote[] } {
  const scenarios: DesignScenario[] = [];
  const notes: UnknownBoundNote[] = [];

  const decisionTables = [
    ...toArrayOrEmpty(inventory.decision_tables),
    ...toArrayOrEmpty(safeOptions.decisionTables),
    ...toArrayOrEmpty(safeOptions.rules),
  ];
  for (const spec of decisionTables) {
    scenarios.push(...generateDecisionTableScenarios(spec, safeOptions).scenarios);
  }

  const stateGraphs: unknown[] = [
    ...toArrayOrEmpty(inventory.state_graphs),
    ...toArrayOrEmpty(safeOptions.stateGraphs),
    ...toArrayOrEmpty(safeOptions.states),
  ];
  if (isRecord(inventory.state_graph) && Array.isArray(inventory.state_graph.edges) && inventory.state_graph.edges.length > 0) {
    stateGraphs.push({ feature_id: 'PAGE_FLOW', ...inventory.state_graph });
  } else if (Array.isArray(inventory.transitions) && inventory.transitions.length > 0) {
    stateGraphs.push({ feature_id: 'PAGE_FLOW', transitions: inventory.transitions });
  }
  if (isRecord(safeOptions.stateGraph) && Array.isArray(safeOptions.stateGraph.edges) && safeOptions.stateGraph.edges.length > 0) {
    stateGraphs.push({ feature_id: 'PAGE_FLOW', ...safeOptions.stateGraph });
  }
  for (const graph of stateGraphs) {
    scenarios.push(...generateStateTransitionScenarios(graph, safeOptions).scenarios);
  }

  const permissionRules = [
    ...toArrayOrEmpty(inventory.permission_rules),
    ...toArrayOrEmpty(safeOptions.permissionRules),
  ];
  for (const ruleSpec of permissionRules) {
    const permRes = generatePermissionScenarios(ruleSpec);
    scenarios.push(...permRes.scenarios);
    notes.push(...permRes.notes);
  }

  for (const group of resolvePairwiseGroups(inventory, controls, filterPairwiseGroups, safeOptions)) {
    scenarios.push(...generatePairwiseScenarios(group, safeOptions).scenarios);
  }

  return { scenarios, notes };
}

export function generateDeterministicScenarios(
  inventoryOrControls: unknown = [],
  options: unknown = {},
): GenerateDeterministicResult {
  const safeOptions = isRecord(options) ? options : {};
  const inventory = isRecord(inventoryOrControls) ? inventoryOrControls : {};
  const controls = extractControlsFromInventory(inventoryOrControls);

  const ctrlOut = collectControlScenarios(controls, safeOptions);
  const specOut = collectRuleAndGraphScenarios(inventory, controls, ctrlOut.filterPairwiseGroups, safeOptions);
  const rawScenarios = [...ctrlOut.scenarios, ...specOut.scenarios];
  const notes = deduplicateAndSortNotes([...ctrlOut.notes, ...specOut.notes]);

  const existingCases = [
    ...(Array.isArray(inventory.existing_cases) ? inventory.existing_cases : []),
    ...(Array.isArray(safeOptions.existingCases) ? safeOptions.existingCases : []),
  ];
  const deduped = deduplicateScenarios(rawScenarios, existingCases);
  const prioritized = assignPriorities(deduped.scenarios, safeOptions.priorityContext || {});
  const sortedScenarios = sortScenariosCanonically(prioritized);
  const summaryHash = computeDesignSummaryHash(sortedScenarios, notes);
  const validation = validateDesign(sortedScenarios, { controls, notes, existingCases });

  return {
    scenarios: sortedScenarios,
    notes,
    duplicates: deduped.duplicates,
    matched_existing: deduped.matched_existing,
    validation,
    summary_hash: summaryHash,
    design_hash: summaryHash,
    summary: summarizeScenarios(sortedScenarios, notes, deduped.matched_existing, summaryHash),
  };
}
