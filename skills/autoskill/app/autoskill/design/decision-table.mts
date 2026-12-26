// Deterministic decision table expansion generator.
// Expands multi-condition business rules into canonical order-independent combinations and prunes impossible rules.

import { cleanText, isRecord, normalizeFeatureId } from './boundary.mts';
import type { DesignScenario, ExpectOutcome } from './boundary.mts';

const DEFAULT_MAX_COMBINATIONS = 64;

interface DecisionCondition {
  name: string;
  values: unknown[];
}

type DecisionCombo = Record<string, unknown>;

interface ResolvedRuleAction {
  ruleId: string | null;
  action: string;
  outcome: ExpectOutcome;
}

export interface PrunedDecisionRule {
  conditions: DecisionCombo;
  reason: string;
}

export interface DecisionTableRow {
  index: number;
  rule_id: string;
  conditions: DecisionCombo;
  action: string;
  expect_outcome: ExpectOutcome;
}

export interface DecisionTableResult {
  scenarios: DesignScenario[];
  pruned_rules: PrunedDecisionRule[];
  table: DecisionTableRow[];
}

function matchesPartial(combo: DecisionCombo, matcher: unknown): boolean {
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

function expandCartesian(conditions: DecisionCondition[], maxCombinations: number): DecisionCombo[] {
  if (maxCombinations <= 0) return [];
  if (conditions.length === 0) return [{}];
  if (conditions.some((cond) => cond.values.length === 0)) return [];
  const indices = Array.from({ length: conditions.length }, () => 0);
  const combos: DecisionCombo[] = [];
  while (combos.length < maxCombinations) {
    const combo: DecisionCombo = {};
    for (let i = 0; i < conditions.length; i += 1) {
      const cond = conditions[i];
      const idx = indices[i];
      if (!cond || idx === undefined) continue;
      combo[cond.name] = cond.values[idx];
    }
    combos.push(combo);
    let pos = conditions.length - 1;
    while (pos >= 0) {
      const nextIdx = (indices[pos] ?? 0) + 1;
      const cond = conditions[pos];
      if (cond && nextIdx < cond.values.length) {
        indices[pos] = nextIdx;
        break;
      }
      indices[pos] = 0;
      pos -= 1;
    }
    if (pos < 0) break;
  }
  return combos;
}

function resolveRuleAction(
  combo: DecisionCombo,
  rules: unknown[],
  defaultAction: string,
  defaultOutcome: ExpectOutcome,
): ResolvedRuleAction {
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

function formatComboKey(combo: DecisionCombo): string {
  return Object.keys(combo)
    .sort((a, b) => a.localeCompare(b))
    .map((k) => `${k}=${String(combo[k])}`)
    .join('&');
}

function normalizeConditions(rawConditions: unknown): DecisionCondition[] {
  if (!Array.isArray(rawConditions)) return [];
  const result: DecisionCondition[] = [];
  for (const c of rawConditions) {
    if (isRecord(c) && cleanText(c.name) && Array.isArray(c.values) && c.values.length > 0) {
      result.push({ name: cleanText(c.name), values: c.values });
    }
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

export function generateDecisionTableScenarios(ruleSpec: unknown = {}, options: Record<string, unknown> = {}): DecisionTableResult {
  if (!isRecord(ruleSpec)) {
    return { scenarios: [], pruned_rules: [], table: [] };
  }

  const conditions = normalizeConditions(ruleSpec.conditions);
  if (conditions.length === 0) {
    return { scenarios: [], pruned_rules: [], table: [] };
  }

  const featureId = normalizeFeatureId(ruleSpec);
  const source = cleanText(ruleSpec.constraint_source) || 'rule';
  const rawMax = Number(options.maxCombinations ?? ruleSpec.max_combinations ?? DEFAULT_MAX_COMBINATIONS);
  const maxCombinations = Number.isFinite(rawMax) ? Math.max(0, Math.trunc(rawMax)) : DEFAULT_MAX_COMBINATIONS;
  const impossibleList = Array.isArray(ruleSpec.impossible) ? ruleSpec.impossible : [];
  const rules = Array.isArray(ruleSpec.rules) ? ruleSpec.rules : [];
  const defaultAction = cleanText(ruleSpec.default_action) || 'Apply default business rule';
  const defaultOutcome: ExpectOutcome = ruleSpec.default_outcome === 'reject' ? 'reject' : 'accept';

  const expanded = expandCartesian(conditions, maxCombinations);
  const prunedRules: PrunedDecisionRule[] = [];
  const table: DecisionTableRow[] = [];
  const scenarios: DesignScenario[] = [];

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
