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
} from './boundary.mjs';
import { generateDecisionTableScenarios } from './decision-table.mjs';
import { canonicalizeInput, deduplicateScenarios } from './deduplicate.mjs';
import { generateEquivalenceScenarios, generatePermissionScenarios } from './equivalence.mjs';
import { generatePairwiseScenarios } from './pairwise.mjs';
import { assignPriorities } from './priority.mjs';
import { generateStateTransitionScenarios } from './state-transition.mjs';
import { validateDesign } from './validator.mjs';

const START_DATE_FIELD_RE = /(?:^|[._-\s])(?:start|begin|from)(?:$|[._-\s]|date|time|at)|\b(?:start|begin|from)[_-]?(?:date|time|at)\b|\b(?:date|time|valid)[_-]?from\b|(?:开始|起始|生效|起止.*起)/i;
const END_DATE_FIELD_RE = /(?:^|[._-\s])(?:end|to|until|expire)(?:$|[._-\s]|date|time|at)|\b(?:end|to|until|expire)[_-]?(?:date|time|at)\b|\b(?:date|time|valid)[_-]?(?:to|end|until)\b|(?:结束|截止|失效|到期)/i;
const METHOD_RANK = Object.freeze({
  boundary: 1,
  equivalence: 2,
  decision_table: 3,
  state_transition: 4,
  pairwise: 5,
});

function isBusinessControl(ctrl) {
  return isRecord(ctrl) && ctrl.in_global_nav !== true;
}

function controlDedupeKey(norm) {
  if (norm.control_id) return `cid:${norm.control_id}`;
  return `sig:${norm.page_id}|${norm.feature_id}|${norm.role}|${norm.tag}|${norm.input_type}|${norm.field}|${norm.selector}`;
}

function collectRawBusinessControls(inventoryOrControls) {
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
  const rawItems = [];
  for (const list of buckets) {
    if (Array.isArray(list)) rawItems.push(...list.filter(isBusinessControl));
  }
  return rawItems;
}

function compareNormalizedControls(a, b) {
  return a.feature_id.localeCompare(b.feature_id)
    || a.field.localeCompare(b.field)
    || a.role.localeCompare(b.role)
    || a.input_type.localeCompare(b.input_type)
    || a.control_id.localeCompare(b.control_id);
}

function disambiguateDialogFeatureCollisions(controls) {
  const nonDialogFeatures = new Set(controls.filter((c) => !c.in_dialog).map((c) => c.feature_id));
  return controls.map((ctrl) => {
    if (ctrl.in_dialog && nonDialogFeatures.has(ctrl.feature_id)) {
      return { ...ctrl, feature_id: `${ctrl.feature_id}.DIALOG` };
    }
    return ctrl;
  });
}

function extractControlsFromInventory(inventoryOrControls) {
  const seen = new Set();
  const normalized = [];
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

function buildFilterControlPairwiseSpec(ctrl) {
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

function buildMultiControlPairwiseGroup(controls, onlyFilterControls) {
  const parameters = [];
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

function generatePairedDateRangeScenarios(controls) {
  const dateControls = controls.filter((c) => detectControlDesignKind(c) === 'date' && !c.isDateRange);
  if (dateControls.length < 2) return [];

  const byScope = new Map();
  for (const ctrl of dateControls) {
    const scopeKey = ctrl.page_id || ctrl.module || 'DEFAULT_SCOPE';
    if (!byScope.has(scopeKey)) byScope.set(scopeKey, []);
    byScope.get(scopeKey).push(ctrl);
  }

  const out = [];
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

function canonicalizeObjectValue(val) {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((item) => canonicalizeObjectValue(item));
  const sorted = {};
  for (const key of Object.keys(val).sort((a, b) => a.localeCompare(b))) {
    sorted[key] = canonicalizeObjectValue(val[key]);
  }
  return sorted;
}

function deduplicateAndSortNotes(rawNotes) {
  const map = new Map();
  for (const note of rawNotes) {
    if (!isRecord(note)) continue;
    const key = `${cleanText(note.code)}|${cleanText(note.feature_id)}|${cleanText(note.field)}|${cleanText(note.bound)}`;
    if (!map.has(key)) map.set(key, note);
  }
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, note]) => note);
}

function sortScenariosCanonically(scenarios) {
  return [...scenarios]
    .map((sc) => ({
      ...sc,
      input: canonicalizeObjectValue(sc.input),
    }))
    .sort((a, b) => (
      cleanText(a.feature_id).localeCompare(cleanText(b.feature_id))
      || ((METHOD_RANK[a.method] || 99) - (METHOD_RANK[b.method] || 99))
      || cleanText(a.scenario_id).localeCompare(cleanText(b.scenario_id))
      || cleanText(a.partition_key).localeCompare(cleanText(b.partition_key))
    ));
}

export function computeDesignSummaryHash(scenarios = [], notes = []) {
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

function summarizeScenarios(scenarios, notes, matchedExisting, summaryHash) {
  const byMethod = {
    boundary: 0,
    equivalence: 0,
    decision_table: 0,
    state_transition: 0,
    pairwise: 0,
  };
  const byPriority = { P0: 0, P1: 0, P2: 0 };
  const byOutcome = { accept: 0, reject: 0 };

  for (const sc of scenarios) {
    if (Object.hasOwn(byMethod, sc.method)) byMethod[sc.method] += 1;
    if (Object.hasOwn(byPriority, sc.priority)) byPriority[sc.priority] += 1;
    if (Object.hasOwn(byOutcome, sc.expect_outcome)) byOutcome[sc.expect_outcome] += 1;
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

function processSingleControlScenarios(ctrl, safeOptions, acc) {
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

function collectControlScenarios(controls, safeOptions) {
  const acc = { scenarios: [], notes: [], filterPairwiseGroups: [] };
  for (const ctrl of controls) {
    processSingleControlScenarios(ctrl, safeOptions, acc);
  }
  acc.scenarios.push(...generatePairedDateRangeScenarios(controls));
  return acc;
}

function toArrayOrEmpty(list) {
  return Array.isArray(list) ? list : [];
}

function resolvePairwiseGroups(inventory, controls, filterPairwiseGroups, safeOptions) {
  const groups = [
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

function collectRuleAndGraphScenarios(inventory, controls, filterPairwiseGroups, safeOptions) {
  const scenarios = [];
  const notes = [];

  const decisionTables = [
    ...toArrayOrEmpty(inventory.decision_tables),
    ...toArrayOrEmpty(safeOptions.decisionTables),
    ...toArrayOrEmpty(safeOptions.rules),
  ];
  for (const spec of decisionTables) {
    scenarios.push(...generateDecisionTableScenarios(spec, safeOptions).scenarios);
  }

  const stateGraphs = [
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

export function generateDeterministicScenarios(inventoryOrControls = [], options = {}) {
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
