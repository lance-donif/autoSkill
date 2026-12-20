// Classify and prioritize coverage gaps across features, boundaries, equivalence, executions, assertions, cold replay, blocked/permission, and unknown constraints.

import type { CollectedCaseRecord, CollectEvidenceResult } from './evidence.mts';
import type { BuildCoverageMatrixResult } from './matrix.mts';
import type { DeriveObligationsResult, FeatureObligation } from './obligations.mts';

export type GapPriority = 'P0' | 'P1' | 'P2';

export interface GapItem {
  category: string;
  priority: GapPriority;
  id: string;
  feature_id?: string;
  scenario_id?: string;
  case_id?: string;
  label: string;
  reason: string;
  source?: string;
  permission_insufficient?: boolean;
}

export interface GapBuckets {
  unexecutedCases: GapItem[];
  assertionlessCases: GapItem[];
  unreplayedCases: GapItem[];
  blockedItems: GapItem[];
  permissionInsufficientItems: GapItem[];
  unverifiedItems: GapItem[];
}

export interface ClassifyGapsInput {
  obligations: DeriveObligationsResult;
  evidence: CollectEvidenceResult;
  matrixResult: BuildCoverageMatrixResult;
}

export interface ClassifyGapsResult {
  total: number;
  by_priority: Record<GapPriority, GapItem[]>;
  by_priority_counts: Record<GapPriority, number>;
  by_category: {
    uncovered_features: GapItem[];
    missing_scenarios: GapItem[];
    missing_boundaries: GapItem[];
    missing_equivalence: GapItem[];
    unexecuted_cases: GapItem[];
    assertionless_cases: GapItem[];
    unreplayed_cases: GapItem[];
    blocked_items: GapItem[];
    permission_insufficient_items: GapItem[];
    unverified_items: GapItem[];
    uncovered_requirements: GapItem[];
    unknown_constraints: GapItem[];
  };
  by_category_counts: {
    uncovered_features: number;
    missing_scenarios: number;
    missing_boundaries: number;
    missing_equivalence: number;
    unexecuted_cases: number;
    assertionless_cases: number;
    unreplayed_cases: number;
    blocked_items: number;
    permission_insufficient_items: number;
    unverified_items: number;
    uncovered_requirements: number;
    unknown_constraints: number;
  };
  items: GapItem[];
}

export const GAP_PRIORITIES = Object.freeze({
  P0: 'P0' as const,
  P1: 'P1' as const,
  P2: 'P2' as const,
});

export const GAP_CATEGORIES = Object.freeze({
  UNCOVERED_FEATURE: 'uncovered_feature',
  MISSING_SCENARIO: 'missing_scenario',
  MISSING_BOUNDARY: 'missing_boundary',
  MISSING_EQUIVALENCE: 'missing_equivalence',
  UNEXECUTED_CASE: 'unexecuted_case',
  ASSERTIONLESS_CASE: 'assertionless_case',
  UNREPLAYED_CASE: 'unreplayed_case',
  BLOCKED_ITEM: 'blocked_item',
  UNVERIFIED_ITEM: 'unverified_item',
  UNCOVERED_REQUIREMENT: 'uncovered_requirement',
  UNKNOWN_CONSTRAINT: 'unknown_constraint',
});

const PERMISSION_PATTERN = /(无权限|权限不足|越权|未授权|未登录|401|403|forbidden|unauthorized|permission[_\s-]*denied|access[_\s-]*denied)/i;
const PRIORITY_ORDER: Readonly<Record<GapPriority, number>> = Object.freeze({ P0: 0, P1: 1, P2: 2 });
const CATEGORY_ORDER: Readonly<Record<string, number>> = Object.freeze({
  [GAP_CATEGORIES.UNCOVERED_FEATURE]: 0,
  [GAP_CATEGORIES.MISSING_SCENARIO]: 1,
  [GAP_CATEGORIES.MISSING_BOUNDARY]: 2,
  [GAP_CATEGORIES.UNEXECUTED_CASE]: 3,
  [GAP_CATEGORIES.ASSERTIONLESS_CASE]: 4,
  [GAP_CATEGORIES.UNVERIFIED_ITEM]: 5,
  [GAP_CATEGORIES.UNREPLAYED_CASE]: 6,
});

function isPermissionBlocked(reason: unknown): boolean {
  return PERMISSION_PATTERN.test(String(reason || ''));
}

export function compareGapItems(a: GapItem, b: GapItem): number {
  const priorityDiff = (PRIORITY_ORDER[a.priority] ?? 9) - (PRIORITY_ORDER[b.priority] ?? 9);
  if (priorityDiff !== 0) return priorityDiff;
  const catRankA = CATEGORY_ORDER[String(a.category || '')] ?? 99;
  const catRankB = CATEGORY_ORDER[String(b.category || '')] ?? 99;
  if (catRankA !== catRankB) return catRankA - catRankB;
  const categoryDiff = String(a.category || '').localeCompare(String(b.category || ''));
  if (categoryDiff !== 0) return categoryDiff;
  const featureDiff = String(a.feature_id || '').localeCompare(String(b.feature_id || ''));
  if (featureDiff !== 0) return featureDiff;
  const scenarioDiff = String(a.scenario_id || a.case_id || '').localeCompare(
    String(b.scenario_id || b.case_id || ''),
  );
  if (scenarioDiff !== 0) return scenarioDiff;
  const idDiff = String(a.id || '').localeCompare(String(b.id || ''));
  if (idDiff !== 0) return idDiff;
  return String(a.reason || '').localeCompare(String(b.reason || ''));
}

function isFeatureLinkedToCase(
  feat: FeatureObligation,
  obligations: DeriveObligationsResult,
  evidence: CollectEvidenceResult,
): boolean {
  if ((evidence.byFeatureId.get(feat.feature_id) || []).length > 0) return true;
  const featScenarios = obligations.scenarios.filter((s) => s.feature_id === feat.feature_id && !s.out_of_scope);
  return featScenarios.some((s) => (evidence.byScenarioId.get(s.scenario_id) || []).length > 0);
}

function collectUncoveredFeatureGaps(
  obligations: DeriveObligationsResult,
  evidence: CollectEvidenceResult,
): GapItem[] {
  const hasFunctional = obligations.features.some((f) => !f.out_of_scope && f.kind !== 'link');
  const uncovered: GapItem[] = [];
  for (const feat of obligations.features) {
    if (feat.out_of_scope) continue;
    if (hasFunctional && feat.kind === 'link') continue;
    if (feat.designed && isFeatureLinkedToCase(feat, obligations, evidence)) continue;
    uncovered.push({
      category: GAP_CATEGORIES.UNCOVERED_FEATURE,
      priority: GAP_PRIORITIES.P0,
      id: feat.feature_id,
      feature_id: feat.feature_id,
      label: `${feat.feature_id}(${feat.name})`,
      reason: feat.designed ? '功能点已设计但尚无关联用例' : '已发现功能点尚未进行场景设计',
      source: feat.source,
    });
  }
  return uncovered;
}

function collectMissingScenarioGaps(
  obligations: DeriveObligationsResult,
  evidence: CollectEvidenceResult,
): GapItem[] {
  const hasFunctional = obligations.features.some((f) => !f.out_of_scope && f.kind !== 'link');
  const navIds = hasFunctional
    ? new Set(obligations.features.filter((f) => f.kind === 'link').map((f) => f.feature_id))
    : null;
  const missing: GapItem[] = [];
  for (const sc of obligations.scenarios) {
    if (sc.out_of_scope) continue;
    if (navIds?.has(sc.feature_id)) continue;
    const linked = evidence.byScenarioId.get(sc.scenario_id) || [];
    if (sc.designed && linked.length > 0) continue;
    missing.push({
      category: GAP_CATEGORIES.MISSING_SCENARIO,
      priority: sc.mandatory ? GAP_PRIORITIES.P0 : GAP_PRIORITIES.P1,
      id: sc.scenario_id,
      feature_id: sc.feature_id,
      scenario_id: sc.scenario_id,
      label: `${sc.scenario_id}(${sc.name})`,
      reason: sc.designed ? '场景已声明但缺少对应用例' : `缺少必测场景（${sc.scenario_type}）`,
      source: sc.source,
    });
  }
  return missing;
}

function collectFeatureAndScenarioGaps(
  obligations: DeriveObligationsResult,
  evidence: CollectEvidenceResult,
) {
  return {
    uncoveredFeatures: collectUncoveredFeatureGaps(obligations, evidence),
    missingScenarios: collectMissingScenarioGaps(obligations, evidence),
  };
}

function collectDesignMethodGaps(matrixResult: BuildCoverageMatrixResult) {
  const missingBoundaries: GapItem[] = (matrixResult.unverified_boundaries || []).map((b) => ({
    category: GAP_CATEGORIES.MISSING_BOUNDARY,
    priority: GAP_PRIORITIES.P0,
    id: b.id,
    feature_id: b.feature_id,
    ...(b.scenario_id ? { scenario_id: b.scenario_id } : {}),
    label: b.label,
    reason: '必测边界点缺少带独立断言的执行验证',
    source: b.source,
  }));

  const missingEquivalence: GapItem[] = (matrixResult.unverified_equivalence || []).map((eq) => ({
    category: GAP_CATEGORIES.MISSING_EQUIVALENCE,
    priority: GAP_PRIORITIES.P1,
    id: eq.id,
    feature_id: eq.feature_id,
    ...(eq.scenario_id ? { scenario_id: eq.scenario_id } : {}),
    label: eq.label,
    reason: `等价类（${eq.partition_type}）缺少带独立断言的执行验证`,
    source: eq.source,
  }));

  const uncoveredRequirements: GapItem[] = (matrixResult.unverified_requirements || []).map((req) => ({
    category: GAP_CATEGORIES.UNCOVERED_REQUIREMENT,
    priority: GAP_PRIORITIES.P0,
    id: req.id,
    label: `${req.id}(${req.title})`,
    reason: '已登记需求缺少独立验证证据',
    source: req.source,
  }));

  return { missingBoundaries, missingEquivalence, uncoveredRequirements };
}

function recordBlockedCaseGap(c: CollectedCaseRecord, buckets: GapBuckets): void {
  const perm = isPermissionBlocked(c.reason);
  const entry: GapItem = {
    category: GAP_CATEGORIES.BLOCKED_ITEM,
    priority: GAP_PRIORITIES.P1,
    id: c.case_id,
    case_id: c.case_id,
    feature_id: c.feature_id,
    label: `${c.case_id}(${c.title})`,
    permission_insufficient: perm,
    reason: c.reason || (perm ? '账号权限不足导致阻塞' : '执行受阻'),
  };
  buckets.blockedItems.push(entry);
  if (perm) buckets.permissionInsufficientItems.push(entry);
}

function makeCaseGapEntry(
  c: CollectedCaseRecord,
  category: string,
  priority: GapPriority,
  reason: string,
): GapItem {
  return { category, priority, id: c.case_id, case_id: c.case_id, feature_id: c.feature_id, label: `${c.case_id}(${c.title})`, reason };
}

function classifySingleCaseGap(c: CollectedCaseRecord, buckets: GapBuckets): void {
  if (c.execution_status === 'not_run') {
    buckets.unexecutedCases.push(makeCaseGapEntry(c, GAP_CATEGORIES.UNEXECUTED_CASE, GAP_PRIORITIES.P1, '计划用例尚未执行'));
    return;
  }
  if (c.blocked) {
    recordBlockedCaseGap(c, buckets);
    return;
  }
  if (c.unverified) {
    buckets.unverifiedItems.push(makeCaseGapEntry(c, GAP_CATEGORIES.UNVERIFIED_ITEM, GAP_PRIORITIES.P0, c.reason || '缺少独立断言或有效执行证据'));
  } else if (c.executed && !c.assertion_verified) {
    const reason = c.has_assertions ? '用例已执行但断言未验证通过独立证据' : '用例缺少断言定义';
    buckets.assertionlessCases.push(makeCaseGapEntry(c, GAP_CATEGORIES.ASSERTIONLESS_CASE, GAP_PRIORITIES.P0, reason));
  }
  if (c.automatable && !c.replay_verified) {
    const reason = c.stale_evidence ? '用例已升版，尚未完成新版冷启动无模型回放' : '尚未完成独立冷启动无模型回放验证';
    buckets.unreplayedCases.push(makeCaseGapEntry(c, GAP_CATEGORIES.UNREPLAYED_CASE, GAP_PRIORITIES.P1, reason));
  }
}

function collectExecutionGaps(evidence: CollectEvidenceResult): GapBuckets {
  const buckets: GapBuckets = {
    unexecutedCases: [],
    assertionlessCases: [],
    unreplayedCases: [],
    blockedItems: [],
    permissionInsufficientItems: [],
    unverifiedItems: [],
  };
  for (const c of evidence.cases) {
    if (c.out_of_scope) continue;
    classifySingleCaseGap(c, buckets);
  }
  return buckets;
}

export function classifyGaps({
  obligations,
  evidence,
  matrixResult,
}: ClassifyGapsInput): ClassifyGapsResult {
  const { uncoveredFeatures, missingScenarios } = collectFeatureAndScenarioGaps(obligations, evidence);
  const { missingBoundaries, missingEquivalence, uncoveredRequirements } = collectDesignMethodGaps(matrixResult);
  const execGaps = collectExecutionGaps(evidence);

  const unknownConstraints: GapItem[] = (matrixResult.unknown_scope?.items || []).map((item, idx) => ({
    category: GAP_CATEGORIES.UNKNOWN_CONSTRAINT,
    priority: GAP_PRIORITIES.P2,
    id: ('case_id' in item ? item.case_id : undefined) || item.feature_id || `UNKNOWN-${idx + 1}`,
    feature_id: item.feature_id || '',
    label: item.label || '未知约束/范围',
    reason: item.reason || '约束或范围尚未确认',
    source: item.source || 'inventory',
  }));

  const allItems = [
    ...uncoveredFeatures,
    ...missingBoundaries,
    ...uncoveredRequirements,
    ...execGaps.assertionlessCases,
    ...execGaps.unverifiedItems,
    ...missingScenarios,
    ...missingEquivalence,
    ...execGaps.unexecutedCases,
    ...execGaps.unreplayedCases,
    ...execGaps.blockedItems,
    ...unknownConstraints,
  ].sort(compareGapItems);

  const by_priority: Record<GapPriority, GapItem[]> = { P0: [], P1: [], P2: [] };
  for (const item of allItems) {
    by_priority[item.priority]?.push(item);
  }

  const by_category = {
    uncovered_features: uncoveredFeatures,
    missing_scenarios: missingScenarios,
    missing_boundaries: missingBoundaries,
    missing_equivalence: missingEquivalence,
    unexecuted_cases: execGaps.unexecutedCases,
    assertionless_cases: execGaps.assertionlessCases,
    unreplayed_cases: execGaps.unreplayedCases,
    blocked_items: execGaps.blockedItems,
    permission_insufficient_items: execGaps.permissionInsufficientItems,
    unverified_items: execGaps.unverifiedItems,
    uncovered_requirements: uncoveredRequirements,
    unknown_constraints: unknownConstraints,
  };

  const by_priority_counts: Record<GapPriority, number> = {
    P0: by_priority.P0.length,
    P1: by_priority.P1.length,
    P2: by_priority.P2.length,
  };

  const by_category_counts = {
    uncovered_features: uncoveredFeatures.length,
    missing_scenarios: missingScenarios.length,
    missing_boundaries: missingBoundaries.length,
    missing_equivalence: missingEquivalence.length,
    unexecuted_cases: execGaps.unexecutedCases.length,
    assertionless_cases: execGaps.assertionlessCases.length,
    unreplayed_cases: execGaps.unreplayedCases.length,
    blocked_items: execGaps.blockedItems.length,
    permission_insufficient_items: execGaps.permissionInsufficientItems.length,
    unverified_items: execGaps.unverifiedItems.length,
    uncovered_requirements: uncoveredRequirements.length,
    unknown_constraints: unknownConstraints.length,
  };

  return {
    total: allItems.length,
    by_priority,
    by_priority_counts,
    by_category,
    by_category_counts,
    items: allItems,
  };
}
