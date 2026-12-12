// Deterministic decision table expansion generator.
// Expands multi-condition business rules into deterministic combinations and prunes impossible rules.

import { normalizeFeatureId } from './boundary.mjs';

const DEFAULT_MAX_COMBINATIONS = 64;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function matchesPartial(combo, matcher) {
  if (typeof matcher === 'function') return Boolean(matcher(combo));
  if (!isRecord(matcher)) return false;
  for (const [key, expected] of Object.entries(matcher)) {
    if (Array.isArray(expected)) {
      if (!expected.includes(combo[key])) return false;
    } else if (combo[key] !== expected) {
      return false;
    }
  }
  return true;
}

function expandCartesian(conditions, maxCombinations) {
  let combos = [{}];
  for (const cond of conditions) {
    const next = [];
    for (const base of combos) {
      for (const val of cond.values) {
        next.push({ ...base, [cond.name]: val });
        if (next.length >= maxCombinations) return next;
      }
    }
    combos = next;
  }
  return combos;
}

function resolveRuleAction(combo, rules, defaultAction, defaultOutcome) {
  for (const rule of rules) {
    if (!isRecord(rule)) continue;
    if (!rule.when || matchesPartial(combo, rule.when)) {
      return {
        ruleId: cleanText(rule.id) || null,
        action: cleanText(rule.action || rule.expected || defaultAction),
        outcome: rule.expect_outcome === 'reject' ? 'reject' : 'accept',
      };
    }
  }
  return {
    ruleId: null,
    action: cleanText(defaultAction) || 'Apply default rule behavior',
    outcome: defaultOutcome === 'reject' ? 'reject' : 'accept',
  };
}

function formatComboKey(combo) {
  return Object.entries(combo)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join('&');
}

export function generateDecisionTableScenarios(ruleSpec = {}, options = {}) {
  if (!isRecord(ruleSpec)) {
    return { scenarios: [], pruned_rules: [], table: [] };
  }

  const rawConditions = Array.isArray(ruleSpec.conditions) ? ruleSpec.conditions : [];
  const conditions = rawConditions
    .filter((c) => isRecord(c) && cleanText(c.name) && Array.isArray(c.values) && c.values.length > 0)
    .map((c) => ({ name: cleanText(c.name), values: c.values }));

  if (conditions.length === 0) {
    return { scenarios: [], pruned_rules: [], table: [] };
  }

  const featureId = normalizeFeatureId(ruleSpec);
  const source = cleanText(ruleSpec.constraint_source) || 'rule';
  const maxCombinations = Number(options.maxCombinations ?? ruleSpec.max_combinations ?? DEFAULT_MAX_COMBINATIONS);
  const impossibleList = Array.isArray(ruleSpec.impossible) ? ruleSpec.impossible : [];
  const rules = Array.isArray(ruleSpec.rules) ? ruleSpec.rules : [];
  const defaultAction = cleanText(ruleSpec.default_action) || 'Apply default business rule';
  const defaultOutcome = ruleSpec.default_outcome === 'reject' ? 'reject' : 'accept';

  const expanded = expandCartesian(conditions, maxCombinations);
  const prunedRules = [];
  const table = [];
  const scenarios = [];

  for (const combo of expanded) {
    const isImpossible = impossibleList.some((matcher) => matchesPartial(combo, matcher));
    if (isImpossible) {
      prunedRules.push({ conditions: combo, reason: 'impossible_combination' });
      continue;
    }

    const resolved = resolveRuleAction(combo, rules, defaultAction, defaultOutcome);
    const index = scenarios.length + 1;
    const ruleTag = resolved.ruleId ? resolved.ruleId.toUpperCase().replace(/[^A-Z0-9]+/g, '_') : `RULE_${index}`;
    const partitionKey = formatComboKey(combo);

    table.push({
      index,
      rule_id: ruleTag,
      conditions: combo,
      action: resolved.action,
      expect_outcome: resolved.outcome,
    });

    scenarios.push({
      scenario_id: `${featureId}.DECISION_TABLE.${ruleTag}_${index}`,
      feature_id: featureId,
      method: 'decision_table',
      partition_key: partitionKey,
      title: `${cleanText(ruleSpec.name) || featureId} [${partitionKey}]`,
      input: combo,
      expected: resolved.action,
      expect_outcome: resolved.outcome,
      priority: 'P1',
      deterministic: true,
      constraint_source: source,
    });
  }

  return { scenarios, pruned_rules: prunedRules, table };
}
