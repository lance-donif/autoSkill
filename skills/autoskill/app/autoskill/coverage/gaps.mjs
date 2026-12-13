// Classify and prioritize coverage gaps across features, boundaries, equivalence, executions, assertions, cold replay, blocked/permission, and unknown constraints.

export const GAP_PRIORITIES = Object.freeze({
  P0: 'P0',
  P1: 'P1',
  P2: 'P2',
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
const PRIORITY_ORDER = Object.freeze({ P0: 0, P1: 1, P2: 2 });

function isPermissionBlocked(reason) {
  return PERMISSION_PATTERN.test(String(reason || ''));
}

function isFeatureLinkedToCase(feat, obligations, evidence) {
  if ((evidence.byFeatureId.get(feat.feature_id) || []).length > 0) return true;
  const featScenarios = obligations.scenarios.filter((s) => s.feature_id === feat.feature_id && !s.out_of_scope);
  return featScenarios.some((s) => (evidence.byScenarioId.get(s.scenario_id) || []).length > 0);
}

function collectUncoveredFeatureGaps(obligations, evidence) {
  const uncovered = [];
  for (const feat of obligations.features) {
    if (feat.out_of_scope) continue;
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

function collectMissingScenarioGaps(obligations, evidence) {
  const missing = [];
  for (const sc of obligations.scenarios) {
    if (sc.out_of_scope) continue;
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

function collectFeatureAndScenarioGaps(obligations, evidence) {
  return {
    uncoveredFeatures: collectUncoveredFeatureGaps(obligations, evidence),
    missingScenarios: collectMissingScenarioGaps(obligations, evidence),
  };
}

function collectDesignMethodGaps(matrixResult) {
  const missingBoundaries = (matrixResult.unverified_boundaries || []).map((b) => ({
    category: GAP_CATEGORIES.MISSING_BOUNDARY,
    priority: GAP_PRIORITIES.P0,
    id: b.id,
    feature_id: b.feature_id,
    scenario_id: b.scenario_id,
    label: b.label,
    reason: '必测边界点缺少带独立断言的执行验证',
    source: b.source,
  }));

  const missingEquivalence = (matrixResult.unverified_equivalence || []).map((eq) => ({
    category: GAP_CATEGORIES.MISSING_EQUIVALENCE,
    priority: GAP_PRIORITIES.P1,
    id: eq.id,
    feature_id: eq.feature_id,
    scenario_id: eq.scenario_id,
    label: eq.label,
    reason: `等价类（${eq.partition_type}）缺少带独立断言的执行验证`,
    source: eq.source,
  }));

  const uncoveredRequirements = (matrixResult.unverified_requirements || []).map((req) => ({
    category: GAP_CATEGORIES.UNCOVERED_REQUIREMENT,
    priority: GAP_PRIORITIES.P0,
    id: req.id,
    label: `${req.id}(${req.title})`,
    reason: '已登记需求缺少独立验证证据',
    source: req.source,
  }));

  return { missingBoundaries, missingEquivalence, uncoveredRequirements };
}

function recordBlockedCaseGap(c, buckets) {
  const perm = isPermissionBlocked(c.reason);
  const entry = {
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

function makeCaseGapEntry(c, category, priority, reason) {
  return { category, priority, id: c.case_id, case_id: c.case_id, feature_id: c.feature_id, label: `${c.case_id}(${c.title})`, reason };
}

function classifySingleCaseGap(c, buckets) {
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

function collectExecutionGaps(evidence) {
  const buckets = {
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

export function classifyGaps({ obligations, evidence, matrixResult }) {
  const { uncoveredFeatures, missingScenarios } = collectFeatureAndScenarioGaps(obligations, evidence);
  const { missingBoundaries, missingEquivalence, uncoveredRequirements } = collectDesignMethodGaps(matrixResult);
  const execGaps = collectExecutionGaps(evidence);

  const unknownConstraints = (matrixResult.unknown_scope?.items || []).map((item, idx) => ({
    category: GAP_CATEGORIES.UNKNOWN_CONSTRAINT,
    priority: GAP_PRIORITIES.P2,
    id: item.case_id || item.feature_id || `UNKNOWN-${idx + 1}`,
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
  ].sort((a, b) => (PRIORITY_ORDER[a.priority] ?? 9) - (PRIORITY_ORDER[b.priority] ?? 9));

  const by_priority = { P0: [], P1: [], P2: [] };
  for (const item of allItems) {
    if (by_priority[item.priority]) by_priority[item.priority].push(item);
  }

  return {
    total: allItems.length,
    by_priority,
    by_category: {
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
    },
    items: allItems,
  };
}
