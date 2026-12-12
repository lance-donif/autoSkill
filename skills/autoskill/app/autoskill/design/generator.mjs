// Unified deterministic test design orchestrator.
// Coordinates boundary, equivalence, decision-table, state-transition, pairwise,
// structural deduplication, risk priority scoring, and quality validation.

import { generateBoundaryScenarios } from './boundary.mjs';
import { generateDecisionTableScenarios } from './decision-table.mjs';
import { deduplicateScenarios } from './deduplicate.mjs';
import { generateEquivalenceScenarios } from './equivalence.mjs';
import { generatePairwiseScenarios } from './pairwise.mjs';
import { assignPriorities } from './priority.mjs';
import { generateStateTransitionScenarios } from './state-transition.mjs';
import { validateDesign } from './validator.mjs';

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isBusinessControl(ctrl) {
  return isRecord(ctrl) && ctrl.in_global_nav !== true;
}

function extractControlsFromInventory(inventoryOrControls) {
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
  const out = [];
  for (const list of buckets) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (isBusinessControl(item)) out.push(item);
    }
  }
  return out;
}

function buildAutoPairwiseGroup(controls) {
  const parameters = [];
  for (const ctrl of controls) {
    if (!Array.isArray(ctrl.options) || ctrl.options.length < 2) continue;
    const name = String(ctrl.field || ctrl.name || ctrl.label || '').trim();
    if (!name) continue;
    const values = ctrl.options.map((opt) => (isRecord(opt) ? (opt.value ?? opt.label) : opt)).filter((v) => v !== undefined && v !== null);
    if (values.length >= 2) parameters.push({ name, values });
  }
  if (parameters.length < 2) return null;
  return {
    feature_id: 'FILTER_MATRIX',
    name: 'Multi-parameter filter matrix',
    parameters,
    constraint_source: 'inventory',
  };
}

function summarizeScenarios(scenarios, notes) {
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
    by_method: byMethod,
    by_priority: byPriority,
    by_outcome: byOutcome,
    unknown_bounds: notes.filter((n) => n?.code === 'unknown_bound').length,
  };
}

export function generateDeterministicScenarios(inventoryOrControls = [], options = {}) {
  const safeOptions = isRecord(options) ? options : {};
  const inventory = isRecord(inventoryOrControls) ? inventoryOrControls : {};
  const controls = extractControlsFromInventory(inventoryOrControls);

  const rawScenarios = [];
  const notes = [];

  for (const ctrl of controls) {
    const boundaryRes = generateBoundaryScenarios(ctrl);
    for (const sc of boundaryRes.scenarios) rawScenarios.push(sc);
    for (const note of boundaryRes.notes) notes.push(note);

    const eqRes = generateEquivalenceScenarios(ctrl);
    for (const sc of eqRes.scenarios) rawScenarios.push(sc);
    for (const note of eqRes.notes) notes.push(note);
  }

  const decisionTables = [
    ...(Array.isArray(inventory.decision_tables) ? inventory.decision_tables : []),
    ...(Array.isArray(safeOptions.decisionTables) ? safeOptions.decisionTables : []),
  ];
  for (const spec of decisionTables) {
    const dtRes = generateDecisionTableScenarios(spec, safeOptions);
    for (const sc of dtRes.scenarios) rawScenarios.push(sc);
  }

  const stateGraphs = [
    ...(Array.isArray(inventory.state_graphs) ? inventory.state_graphs : []),
    ...(Array.isArray(safeOptions.stateGraphs) ? safeOptions.stateGraphs : []),
  ];
  for (const graph of stateGraphs) {
    const stRes = generateStateTransitionScenarios(graph, safeOptions);
    for (const sc of stRes.scenarios) rawScenarios.push(sc);
  }

  const pairwiseGroups = [
    ...(Array.isArray(inventory.pairwise_groups) ? inventory.pairwise_groups : []),
    ...(Array.isArray(safeOptions.pairwiseGroups) ? safeOptions.pairwiseGroups : []),
  ];
  if (safeOptions.autoPairwise && pairwiseGroups.length === 0) {
    const autoGroup = buildAutoPairwiseGroup(controls);
    if (autoGroup) pairwiseGroups.push(autoGroup);
  }
  for (const group of pairwiseGroups) {
    const pwRes = generatePairwiseScenarios(group, safeOptions);
    for (const sc of pwRes.scenarios) rawScenarios.push(sc);
  }

  const existingCases = [
    ...(Array.isArray(inventory.existing_cases) ? inventory.existing_cases : []),
    ...(Array.isArray(safeOptions.existingCases) ? safeOptions.existingCases : []),
  ];
  const deduped = deduplicateScenarios(rawScenarios, existingCases);
  const prioritized = assignPriorities(deduped.scenarios, safeOptions.priorityContext || {});
  const validation = validateDesign(prioritized, { controls, notes });

  return {
    scenarios: prioritized,
    notes,
    duplicates: deduped.duplicates,
    validation,
    summary: summarizeScenarios(prioritized, notes),
  };
}
