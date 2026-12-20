// Coverage readiness gates: design coverage gate and completion coverage gate.
// Strictly blocks "full coverage / complete" claims when known features or mandatory boundaries
// remain untested/unverified unless explicitly marked out_of_scope with a valid reason.

import { isValidOutOfScopeReason } from './obligations.mts';
import type { CollectEvidenceResult, PassRateSummary } from './evidence.mts';
import type { ClassifyGapsResult } from './gaps.mts';
import type { BuildCoverageMatrixResult, MatrixMetrics, MetricEntry } from './matrix.mts';
import type { DeriveObligationsResult, FeatureKindConflict, OutOfScopeEntry } from './obligations.mts';

export {
  evaluateCompletionGate,
  type CaseLineageEntry,
  type CompletionGateBlocker,
  type CompletionGateInput,
  type CompletionGateResult,
  type CompletionGateSummary,
  type CompletionGateVersionContext,
} from '../testing/completion-gate.mts';

export interface InvalidOutOfScopeItem {
  kind: string;
  target: string;
  reason: string;
}

export interface DesignGateThresholds {
  feature_design_coverage?: number;
  scenario_design_coverage?: number;
  navigation_coverage?: number;
}

export interface CompletionGateThresholds {
  boundary_coverage?: number;
  equivalence_coverage?: number;
  require_equivalence?: boolean;
  execution_coverage?: number;
  assertion_coverage?: number;
  requirement_coverage?: number;
  navigation_coverage?: number;
  require_automation?: boolean;
  require_replay?: boolean;
  strict_unknown_scope?: boolean;
}

export interface FrontierInput {
  pending_count?: number;
  truncated_count?: number;
  unscanned_entries?: number;
}

export interface EvaluateDesignCoverageGateInput {
  obligations: DeriveObligationsResult;
  matrixResult: BuildCoverageMatrixResult;
  gaps?: ClassifyGapsResult;
  thresholds?: DesignGateThresholds;
}

export interface DesignCoverageGateResult {
  gate: 'design_coverage';
  passed: boolean;
  verdict: 'ready' | 'incomplete';
  blockers: string[];
  warnings: string[];
  invalid_out_of_scope: InvalidOutOfScopeItem[];
  kind_conflicts?: FeatureKindConflict[];
  metrics_checked: {
    feature_design_coverage: number | null;
    scenario_design_coverage: number | null;
    navigation_coverage?: number | null;
  };
}

export interface ControlAttributionInput {
  observed_count: number;
  attributed_count: number;
  unattributed_count?: number;
  unattributed?: Array<{ route: string; role: string; name: string }>;
  verified_non_interactive?: boolean;
}

export interface EvaluateCompletionCoverageGateInput {
  obligations: DeriveObligationsResult;
  evidence?: CollectEvidenceResult;
  matrixResult: BuildCoverageMatrixResult;
  gaps?: ClassifyGapsResult;
  designGate?: DesignCoverageGateResult;
  controlAttribution?: ControlAttributionInput | null;
  frontier?: FrontierInput | null;
  thresholds?: CompletionGateThresholds;
}

export interface CompletionCoverageGateResult {
  gate: 'completion_coverage';
  passed: boolean;
  can_claim_full_coverage: boolean;
  can_claim_all_passed: boolean;
  verdict: 'complete_pass' | 'complete_with_failures' | 'blocked' | 'incomplete';
  blockers: string[];
  warnings: string[];
  invalid_out_of_scope: InvalidOutOfScopeItem[];
  out_of_scope_justified: OutOfScopeEntry[];
  metrics_snapshot: MatrixMetrics;
  pass_rate: PassRateSummary;
}

function collectOutOfScopeCandidates(
  obligations: DeriveObligationsResult,
  evidence?: CollectEvidenceResult,
): Array<[string, string, string, unknown]> {
  const oosEvidenceByTarget = new Map<string, unknown>();
  const entries: Array<[string, string, string, unknown]> = (obligations.out_of_scope || []).map((item) => {
    if (item.target && item.evidence) {
      oosEvidenceByTarget.set(item.target.trim().toLowerCase(), item.evidence);
    }
    return [item.target, item.reason, 'out_of_scope', item.evidence];
  });
  const featureReasonById = new Map<string, string>();
  const featureEvidenceById = new Map<string, unknown>();
  for (const item of obligations.features || []) {
    if (item.out_of_scope) {
      const ev = item.out_of_scope_evidence ?? oosEvidenceByTarget.get(item.feature_id.trim().toLowerCase());
      entries.push([item.feature_id, item.out_of_scope_reason, 'feature', ev]);
      featureReasonById.set(item.feature_id, item.out_of_scope_reason);
      if (ev) featureEvidenceById.set(item.feature_id, ev);
    }
  }
  for (const item of obligations.scenarios || []) {
    if (item.out_of_scope) {
      const ev = item.out_of_scope_evidence
        ?? oosEvidenceByTarget.get(item.scenario_id.trim().toLowerCase())
        ?? featureEvidenceById.get(item.feature_id);
      entries.push([item.scenario_id, item.out_of_scope_reason, 'scenario', ev]);
    }
  }
  for (const item of obligations.boundaries || []) {
    if (item.out_of_scope) {
      const ev = item.out_of_scope_evidence
        ?? oosEvidenceByTarget.get(item.id.trim().toLowerCase())
        ?? featureEvidenceById.get(item.feature_id);
      entries.push([item.id, item.out_of_scope_reason, 'boundary', ev]);
    }
  }
  for (const item of obligations.requirements || []) {
    if (item.out_of_scope) {
      const ev = item.out_of_scope_evidence ?? oosEvidenceByTarget.get(item.id.trim().toLowerCase());
      entries.push([item.id, item.out_of_scope_reason, 'requirement', ev]);
    }
  }
  for (const item of evidence?.cases || []) {
    if (item.out_of_scope) {
      const caseReason = item.out_of_scope_reason || item.reason || featureReasonById.get(item.feature_id) || '';
      const ev = item.out_of_scope_evidence
        ?? oosEvidenceByTarget.get(item.case_id.trim().toLowerCase())
        ?? featureEvidenceById.get(item.feature_id);
      entries.push([item.case_id, caseReason, 'case', ev]);
    }
  }
  return entries;
}

function collectInvalidOutOfScope(
  obligations: DeriveObligationsResult,
  evidence?: CollectEvidenceResult,
): InvalidOutOfScopeItem[] {
  const invalid: InvalidOutOfScopeItem[] = [];
  const seen = new Set<string>();
  for (const [target, reason, kind, oosEvidence] of collectOutOfScopeCandidates(obligations, evidence)) {
    if (isValidOutOfScopeReason(reason, oosEvidence)) continue;
    const key = `${kind}:${target}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    invalid.push({ kind, target, reason: reason || '未说明原因' });
  }
  return invalid;
}

function collectKindConflicts(obligations: DeriveObligationsResult): FeatureKindConflict[] {
  const conflicts: FeatureKindConflict[] = [];
  for (const feat of obligations.features || []) {
    if (Array.isArray(feat.kind_conflicts) && feat.kind_conflicts.length > 0) {
      conflicts.push(...feat.kind_conflicts);
    }
  }
  return conflicts;
}

export function evaluateDesignCoverageGate({
  obligations,
  matrixResult,
  gaps,
  thresholds = {},
}: EvaluateDesignCoverageGateInput): DesignCoverageGateResult {
  const minFeatureDesign = thresholds.feature_design_coverage ?? 1;
  const minScenarioDesign = thresholds.scenario_design_coverage ?? 1;
  const blockers: string[] = [];
  const warnings: string[] = [];
  const invalidOutOfScope = collectInvalidOutOfScope(obligations);
  const kindConflicts = collectKindConflicts(obligations);

  const fMetric = matrixResult.metric_details.feature_design_coverage;
  const sMetric = matrixResult.metric_details.scenario_design_coverage;

  if (fMetric.denominator === 0 || fMetric.rate === null) {
    blockers.push('未发现任何有效范围内的功能点，无法判定设计覆盖就绪');
  } else if (fMetric.rate < minFeatureDesign) {
    blockers.push(`功能点设计覆盖率 ${Math.round(fMetric.rate * 100)}% 低于要求 ${Math.round(minFeatureDesign * 100)}%（${fMetric.numerator}/${fMetric.denominator}）`);
  }

  if (sMetric.denominator > 0 && sMetric.rate !== null && sMetric.rate < minScenarioDesign) {
    blockers.push(`必测场景设计覆盖率 ${Math.round(sMetric.rate * 100)}% 低于要求 ${Math.round(minScenarioDesign * 100)}%（${sMetric.numerator}/${sMetric.denominator}）`);
  }

  const hasActiveInputFeature = (obligations.features || []).some((f) => !f.out_of_scope && f.kind === 'input');
  const boundaryMetric = matrixResult.metric_details.boundary_coverage;
  if (hasActiveInputFeature && boundaryMetric.denominator === 0) {
    blockers.push('ZERO_BOUNDARY_DENOMINATOR: 存在活跃 input 功能点但边界覆盖率分母为 0，禁止免检放行设计评审');
  }

  const navMetric = matrixResult.metric_details.navigation_coverage;
  const minNavCoverage = thresholds.navigation_coverage ?? 1;
  if (navMetric && navMetric.denominator > 0 && navMetric.rate !== null && navMetric.rate < minNavCoverage) {
    blockers.push(`导航链接设计覆盖率 ${Math.round(navMetric.rate * 100)}% 低于要求 ${Math.round(minNavCoverage * 100)}%（${navMetric.numerator}/${navMetric.denominator}）`);
  }

  const missingScenarioGaps = gaps?.by_category?.missing_scenarios || [];
  if (missingScenarioGaps.length > 0) {
    blockers.push(`仍有 ${missingScenarioGaps.length} 个场景缺少设计或用例关联`);
  }

  if (invalidOutOfScope.length > 0) {
    blockers.push(`有 ${invalidOutOfScope.length} 项 out_of_scope 缺少有效排除原因`);
  }

  for (const conflict of kindConflicts) {
    const missing = conflict.missing_scenarios.join(', ') || '无';
    blockers.push(`${conflict.code}: ${conflict.feature_id} inventory_kind=${conflict.inventory_kind} declared_kind=${conflict.declared_kind} missing_scenarios=[${missing}]`);
    warnings.push(conflict.message);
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
    ...(kindConflicts.length > 0 ? { kind_conflicts: kindConflicts } : {}),
    metrics_checked: {
      feature_design_coverage: fMetric.rate,
      scenario_design_coverage: sMetric.rate,
      ...(navMetric && navMetric.denominator > 0 ? { navigation_coverage: navMetric.rate } : {}),
    },
  };
}

function checkMetricBelowThreshold(
  detail: MetricEntry,
  threshold: number,
  messagePrefix: string,
  blockers: string[],
): void {
  if (detail.denominator > 0 && detail.rate !== null && detail.rate < threshold) {
    blockers.push(`${messagePrefix}（${detail.numerator}/${detail.denominator}）`);
  }
}

function checkCompletionMetricBlockers(
  obligations: DeriveObligationsResult,
  matrixResult: BuildCoverageMatrixResult,
  thresholds: CompletionGateThresholds,
  blockers: string[],
): void {
  const details = matrixResult.metric_details;
  if (details.feature_design_coverage.denominator === 0 && details.execution_coverage.denominator === 0) {
    blockers.push('没有可度量的功能点或用例，禁止宣称完整覆盖');
    return;
  }
  const hasActiveInputFeature = (obligations.features || []).some((f) => !f.out_of_scope && f.kind === 'input');
  if (hasActiveInputFeature && details.boundary_coverage.denominator === 0) {
    blockers.push('ZERO_BOUNDARY_DENOMINATOR: 存在活跃 input 功能点但边界覆盖率分母为 0，禁止免检宣称完整覆盖');
  }
  checkMetricBelowThreshold(details.feature_design_coverage, 1, '存在未设计功能点', blockers);
  checkMetricBelowThreshold(details.scenario_design_coverage, 1, '存在未设计必测场景', blockers);
  checkMetricBelowThreshold(details.boundary_coverage, thresholds.boundary_coverage ?? 1, '必测边界验证覆盖不足', blockers);
  if (thresholds.require_equivalence !== false) {
    checkMetricBelowThreshold(details.equivalence_coverage, thresholds.equivalence_coverage ?? 1, '等价类验证覆盖不足', blockers);
  }
  const navDetails = details.navigation_coverage;
  const minNavThreshold = thresholds.navigation_coverage ?? 1;
  if (navDetails && navDetails.denominator > 0) {
    checkMetricBelowThreshold(navDetails, minNavThreshold, '导航链接设计覆盖不足', blockers);
    const verifiedRatio = navDetails.verified / navDetails.denominator;
    if (verifiedRatio < minNavThreshold) {
      blockers.push(`导航链接验证覆盖不足（${navDetails.verified}/${navDetails.denominator}）`);
    }
  }
  if (details.execution_coverage.denominator === 0 || details.execution_coverage.rate === null) {
    blockers.push('没有已计划的用例，无法证明完整覆盖');
  } else if (details.execution_coverage.rate < (thresholds.execution_coverage ?? 1)) {
    blockers.push(`存在未执行用例（已执行 ${details.execution_coverage.numerator}/${details.execution_coverage.denominator}）`);
  }
  checkMetricBelowThreshold(details.assertion_coverage, thresholds.assertion_coverage ?? 1, '存在缺少独立断言验证的用例', blockers);
  checkMetricBelowThreshold(details.requirement_coverage, thresholds.requirement_coverage ?? 1, '已登记需求缺少完整验证证据', blockers);
}

function checkCompletionContextBlockers(
  matrixResult: BuildCoverageMatrixResult,
  gaps: ClassifyGapsResult | undefined,
  invalidOutOfScope: InvalidOutOfScopeItem[],
  thresholds: CompletionGateThresholds,
  blockers: string[],
  warnings: string[],
): void {
  const uncoveredFeatures = gaps?.by_category?.uncovered_features || [];
  if (uncoveredFeatures.length > 0) {
    blockers.push(`有 ${uncoveredFeatures.length} 个已知功能点未覆盖用例`);
  }
  if (matrixResult.blocked.count > 0) {
    blockers.push(`存在 ${matrixResult.blocked.count} 条阻塞用例，未完成完整验证`);
  }
  if (matrixResult.unverified.count > 0) {
    blockers.push(`存在 ${matrixResult.unverified.count} 条未验证用例（缺少独立断言或有效执行证据）`);
  }
  if (invalidOutOfScope.length > 0) {
    blockers.push(`有 ${invalidOutOfScope.length} 项 out_of_scope 缺少有效理由，不能免检`);
  }
  if (matrixResult.unknown_scope.count > 0) {
    if (thresholds.strict_unknown_scope === true) {
      blockers.push(`UNKNOWN_SCOPE_PRESENT: 存在 ${matrixResult.unknown_scope.count} 项未知约束或未归属范围，严格模式下禁止宣称完整覆盖`);
    } else {
      warnings.push(`存在 ${matrixResult.unknown_scope.count} 项未知约束或范围外未归属项，报告需如实披露`);
    }
  }
  const replayDetails = matrixResult.metric_details.automated_replay_coverage;
  const requireReplay = thresholds.require_automation === true || thresholds.require_replay === true;
  const totalCases = matrixResult.metric_details.execution_coverage.denominator;
  if (requireReplay && replayDetails.denominator === 0 && totalCases > 0) {
    blockers.push(`UNKNOWN_DENOMINATOR_REPLAY: 要求冷回放验证但可回放分母为 0（totalCases=${totalCases}）`);
  } else if (requireReplay && replayDetails.denominator > 0 && (replayDetails.rate ?? 0) < 1) {
    blockers.push(`冷回放自动化验证未全部通过（${replayDetails.numerator}/${replayDetails.denominator}）`);
  } else if (!requireReplay && replayDetails.denominator > 0 && (replayDetails.rate ?? 0) < 1) {
    warnings.push(`冷回放自动化验证尚未全部通过（${replayDetails.numerator}/${replayDetails.denominator}），如需阻断请启用 require_replay`);
  }
}

function collectControlAttributionBlockers(
  controlAttribution: ControlAttributionInput | null | undefined,
): string[] {
  if (!controlAttribution) return [];
  const blockers: string[] = [];
  if (controlAttribution.observed_count === 0 && !controlAttribution.verified_non_interactive) {
    blockers.push(
      'ZERO_CONTROLS_OBSERVED: 未采集到任何页面控件且缺少已验证的非交互盘点证据（controls_observed=0），禁止宣称完整覆盖',
    );
  }
  const unattributedCount = typeof controlAttribution.unattributed_count === 'number'
    ? controlAttribution.unattributed_count
    : (controlAttribution.unattributed?.length ?? 0);
  const missing = Math.max(unattributedCount, controlAttribution.observed_count - controlAttribution.attributed_count);
  if (controlAttribution.observed_count > 0 && missing > 0) {
    const sample = (controlAttribution.unattributed || []).slice(0, 6).map((c) => c.name).filter(Boolean).join('、');
    const detail = sample ? `：${sample}` : '';
    blockers.push(
      `UNATTRIBUTED_CONTROLS: 仍有 ${missing} 个已采集页面控件未归属（${controlAttribution.attributed_count}/${controlAttribution.observed_count}${detail}），禁止宣称完整覆盖`,
    );
  }
  return blockers;
}

export function applyControlAttributionToCompletionGate(
  gate: CompletionCoverageGateResult,
  controlAttribution: ControlAttributionInput | null | undefined,
): CompletionCoverageGateResult {
  const extra = collectControlAttributionBlockers(controlAttribution);
  if (extra.length === 0) return gate;
  const blockers = [...gate.blockers, ...extra];
  const canClaimFullCoverage = false;
  const canClaimAllPassed = false;
  const verdict: CompletionCoverageGateResult['verdict'] = gate.verdict === 'blocked' ? 'blocked' : 'incomplete';
  return {
    ...gate,
    passed: canClaimFullCoverage,
    can_claim_full_coverage: canClaimFullCoverage,
    can_claim_all_passed: canClaimAllPassed,
    verdict,
    blockers,
  };
}

function collectFrontierBlockers(frontier: FrontierInput | null | undefined): string[] {
  if (!frontier) return [];
  const pending = typeof frontier.pending_count === 'number' && frontier.pending_count > 0 ? frontier.pending_count : 0;
  const truncated = typeof frontier.truncated_count === 'number' && frontier.truncated_count > 0 ? frontier.truncated_count : 0;
  const unscanned = typeof frontier.unscanned_entries === 'number' && frontier.unscanned_entries > 0 ? frontier.unscanned_entries : 0;
  if (pending === 0 && truncated === 0 && unscanned === 0) return [];
  return [
    `EXPLORATION_FRONTIER_INCOMPLETE: 探索前沿未清零（pending=${pending}, truncated=${truncated}, unscanned=${unscanned}），禁止宣称完整覆盖`,
  ];
}

export function evaluateCompletionCoverageGate({
  obligations,
  evidence,
  matrixResult,
  gaps,
  designGate,
  controlAttribution,
  frontier,
  thresholds = {},
}: EvaluateCompletionCoverageGateInput): CompletionCoverageGateResult {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const invalidOutOfScope = collectInvalidOutOfScope(obligations, evidence);

  if (designGate?.passed === false) {
    const sample = designGate.blockers.slice(0, 3).join('；');
    blockers.push(`DESIGN_GATE_FAILED: 设计覆盖门禁未通过${sample ? `（${sample}）` : ''}`);
  }
  blockers.push(...collectControlAttributionBlockers(controlAttribution));
  blockers.push(...collectFrontierBlockers(frontier));
  checkCompletionMetricBlockers(obligations, matrixResult, thresholds, blockers);
  checkCompletionContextBlockers(matrixResult, gaps, invalidOutOfScope, thresholds, blockers, warnings);

  const canClaimFullCoverage = blockers.length === 0;
  const failedCount = evidence?.buckets?.failed?.length ?? matrixResult.pass_rate?.failed ?? 0;
  const canClaimAllPassed = canClaimFullCoverage && failedCount === 0 && (matrixResult.pass_rate?.judged ?? 0) > 0;

  let verdict: CompletionCoverageGateResult['verdict'] = 'incomplete';
  if (canClaimAllPassed) verdict = 'complete_pass';
  else if (canClaimFullCoverage) verdict = 'complete_with_failures';
  else if (matrixResult.blocked.count > 0) verdict = 'blocked';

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
