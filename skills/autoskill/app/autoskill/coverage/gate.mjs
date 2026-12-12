// Coverage readiness gates: design coverage gate and completion coverage gate.
// Strictly blocks "full coverage / complete" claims when known features or mandatory boundaries
// remain untested/unverified unless explicitly marked out_of_scope with a valid reason.

import { isValidOutOfScopeReason } from './obligations.mjs';

function collectInvalidOutOfScope(obligations) {
  const invalid = [];
  const seen = new Set();
  const check = (target, reason, kind) => {
    if (isValidOutOfScopeReason(reason)) return;
    const key = `${kind}:${target}`.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    invalid.push({ kind, target, reason: reason || '未说明原因' });
  };

  for (const item of obligations.out_of_scope || []) {
    check(item.target, item.reason, 'out_of_scope');
  }
  for (const feat of obligations.features || []) {
    if (feat.out_of_scope) check(feat.feature_id, feat.out_of_scope_reason, 'feature');
  }
  for (const sc of obligations.scenarios || []) {
    if (sc.out_of_scope) check(sc.scenario_id, sc.out_of_scope_reason, 'scenario');
  }
  for (const b of obligations.boundaries || []) {
    if (b.out_of_scope) check(b.id, b.out_of_scope_reason, 'boundary');
  }
  for (const r of obligations.requirements || []) {
    if (r.out_of_scope) check(r.id, r.out_of_scope_reason, 'requirement');
  }
  return invalid;
}

export function evaluateDesignCoverageGate({
  obligations,
  matrixResult,
  gaps,
  thresholds = {},
} = {}) {
  const minFeatureDesign = thresholds.feature_design_coverage ?? 1;
  const minScenarioDesign = thresholds.scenario_design_coverage ?? 1;
  const blockers = [];
  const warnings = [];
  const invalidOutOfScope = collectInvalidOutOfScope(obligations);

  const fMetric = matrixResult.metric_details.feature_design_coverage;
  const sMetric = matrixResult.metric_details.scenario_design_coverage;

  if (fMetric.denominator === 0) {
    blockers.push('未发现任何有效范围内的功能点，无法判定设计覆盖就绪');
  } else if (fMetric.rate < minFeatureDesign) {
    blockers.push(`功能点设计覆盖率 ${Math.round(fMetric.rate * 100)}% 低于要求 ${Math.round(minFeatureDesign * 100)}%（${fMetric.numerator}/${fMetric.denominator}）`);
  }

  if (sMetric.denominator > 0 && sMetric.rate < minScenarioDesign) {
    blockers.push(`必测场景设计覆盖率 ${Math.round(sMetric.rate * 100)}% 低于要求 ${Math.round(minScenarioDesign * 100)}%（${sMetric.numerator}/${sMetric.denominator}）`);
  }

  const missingScenarioGaps = gaps?.by_category?.missing_scenarios || [];
  if (missingScenarioGaps.length > 0) {
    blockers.push(`仍有 ${missingScenarioGaps.length} 个场景缺少设计或用例关联`);
  }

  if (invalidOutOfScope.length > 0) {
    blockers.push(`有 ${invalidOutOfScope.length} 项 out_of_scope 缺少有效排除原因`);
  }

  const unknownConstraints = gaps?.by_category?.unknown_constraints || [];
  if (unknownConstraints.length > 0) {
    warnings.push(`存在 ${unknownConstraints.length} 项未知约束或未归属范围，需确认是否纳入测试或补充边界`);
  }

  const passed = blockers.length === 0;
  return {
    gate: 'design_coverage',
    passed,
    verdict: passed ? 'ready' : 'incomplete',
    blockers,
    warnings,
    invalid_out_of_scope: invalidOutOfScope,
    metrics_checked: {
      feature_design_coverage: fMetric.rate,
      scenario_design_coverage: sMetric.rate,
    },
  };
}

function checkCompletionMetricBlockers(matrixResult, thresholds, blockers) {
  const details = matrixResult.metric_details;
  const minExecution = thresholds.execution_coverage ?? 1;
  const minAssertion = thresholds.assertion_coverage ?? 1;
  const minBoundary = thresholds.boundary_coverage ?? 1;
  const minEquivalence = thresholds.equivalence_coverage ?? 1;
  const minRequirement = thresholds.requirement_coverage ?? 1;

  if (details.feature_design_coverage.denominator === 0 && details.execution_coverage.denominator === 0) {
    blockers.push('没有可度量的功能点或用例，禁止宣称完整覆盖');
    return;
  }
  if (details.feature_design_coverage.denominator > 0 && details.feature_design_coverage.rate < 1) {
    blockers.push(`存在未设计功能点（${details.feature_design_coverage.numerator}/${details.feature_design_coverage.denominator}）`);
  }
  if (details.scenario_design_coverage.denominator > 0 && details.scenario_design_coverage.rate < 1) {
    blockers.push(`存在未设计必测场景（${details.scenario_design_coverage.numerator}/${details.scenario_design_coverage.denominator}）`);
  }
  if (details.boundary_coverage.denominator > 0 && details.boundary_coverage.rate < minBoundary) {
    blockers.push(`必测边界验证覆盖不足（${details.boundary_coverage.numerator}/${details.boundary_coverage.denominator}）`);
  }
  if (thresholds.require_equivalence !== false
    && details.equivalence_coverage.denominator > 0
    && details.equivalence_coverage.rate < minEquivalence) {
    blockers.push(`等价类验证覆盖不足（${details.equivalence_coverage.numerator}/${details.equivalence_coverage.denominator}）`);
  }
  if (details.execution_coverage.denominator === 0) {
    blockers.push('没有已计划的用例，无法证明完整覆盖');
  } else if (details.execution_coverage.rate < minExecution) {
    blockers.push(`存在未执行用例（已执行 ${details.execution_coverage.numerator}/${details.execution_coverage.denominator}）`);
  }
  if (details.assertion_coverage.denominator > 0 && details.assertion_coverage.rate < minAssertion) {
    blockers.push(`存在缺少有效断言验证的已执行用例（${details.assertion_coverage.numerator}/${details.assertion_coverage.denominator}）`);
  }
  if (details.requirement_coverage.denominator > 0 && details.requirement_coverage.rate < minRequirement) {
    blockers.push(`已登记需求缺少完整验证证据（${details.requirement_coverage.numerator}/${details.requirement_coverage.denominator}）`);
  }
}

export function evaluateCompletionCoverageGate({
  obligations,
  evidence,
  matrixResult,
  gaps,
  thresholds = {},
} = {}) {
  const blockers = [];
  const warnings = [];
  const invalidOutOfScope = collectInvalidOutOfScope(obligations);

  checkCompletionMetricBlockers(matrixResult, thresholds, blockers);

  const uncoveredFeatures = gaps?.by_category?.uncovered_features || [];
  if (uncoveredFeatures.length > 0) {
    blockers.push(`有 ${uncoveredFeatures.length} 个已知功能点未覆盖用例`);
  }

  if (matrixResult.blocked.count > 0) {
    blockers.push(`存在 ${matrixResult.blocked.count} 条阻塞用例，未完成完整验证`);
  }
  if (matrixResult.unverified.count > 0) {
    blockers.push(`存在 ${matrixResult.unverified.count} 条未验证用例（缺少有效执行证据）`);
  }
  if (invalidOutOfScope.length > 0) {
    blockers.push(`有 ${invalidOutOfScope.length} 项 out_of_scope 缺少有效理由，不能免检`);
  }
  if (matrixResult.unknown_scope.count > 0) {
    warnings.push(`存在 ${matrixResult.unknown_scope.count} 项未知约束或范围外未归属项，报告需如实披露`);
  }

  const autoDetails = matrixResult.metric_details.automation_coverage;
  if (thresholds.require_automation === true && autoDetails.denominator > 0 && autoDetails.rate < 1) {
    blockers.push(`冷回放自动化验证未全部通过（${autoDetails.numerator}/${autoDetails.denominator}）`);
  }

  const canClaimFullCoverage = blockers.length === 0;
  const failedCount = evidence?.buckets?.failed?.length ?? matrixResult.pass_rate?.failed ?? 0;
  const canClaimAllPassed = canClaimFullCoverage && failedCount === 0 && (matrixResult.pass_rate?.judged ?? 0) > 0;

  let verdict = 'incomplete';
  if (canClaimAllPassed) {
    verdict = 'complete_pass';
  } else if (canClaimFullCoverage) {
    verdict = 'complete_with_failures';
  } else if (matrixResult.blocked.count > 0) {
    verdict = 'blocked';
  }

  return {
    gate: 'completion_coverage',
    passed: canClaimFullCoverage,
    can_claim_full_coverage: canClaimFullCoverage,
    can_claim_all_passed: canClaimAllPassed,
    verdict,
    blockers,
    warnings,
    invalid_out_of_scope: invalidOutOfScope,
    out_of_scope_justified: (obligations.out_of_scope || []).filter((o) => o.has_valid_reason),
    metrics_snapshot: matrixResult.metrics,
    pass_rate: matrixResult.pass_rate,
  };
}
