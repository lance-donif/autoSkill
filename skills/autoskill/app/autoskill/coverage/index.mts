// Barrel export and top-level orchestrator for the P0 Coverage Matrix & 8-Metric Coverage Engine.

import {
  buildStructuredEvidence,
  collectEvidence,
  evaluateAssertionVerification,
  evaluateReplayEvidence,
  isExecutedStatus,
  isStaleCaseEvidence,
  normalizeExecutionStatus,
  toCanonicalExecutionLabel,
} from './evidence.mts';
import { classifyGaps, GAP_CATEGORIES, GAP_PRIORITIES } from './gaps.mts';
import { evaluateCompletionCoverageGate, evaluateDesignCoverageGate } from './gate.mts';
import type { CompletionGateThresholds, DesignGateThresholds } from './gate.mts';
import { buildCoverageMatrix, EIGHT_METRIC_DEFS, EIGHT_METRIC_KEYS } from './matrix.mts';
import {
  canonFeatureKey,
  deriveBoundaryObligations,
  deriveEquivalenceObligations,
  deriveFeatureObligations,
  deriveObligations,
  deriveRequirementObligations,
  deriveScenarioObligations,
  deriveUnknownConstraints,
  findOutOfScopeMatch,
  isValidOutOfScopeReason,
  normalizeOutOfScopeList,
} from './obligations.mts';

export interface EvaluateCoverageEngineInput {
  inventory?: Record<string, unknown> | unknown[] | null;
  scope?: Record<string, unknown> | unknown[] | null;
  design?: Record<string, unknown> | null;
  requirements?: unknown[] | null;
  outOfScope?: unknown[] | null;
  cases?: unknown[] | null;
  executions?: unknown;
  replays?: unknown;
  designThresholds?: DesignGateThresholds;
  completionThresholds?: CompletionGateThresholds;
}

export function evaluateCoverageEngine({
  inventory = null,
  scope = null,
  design = null,
  requirements = null,
  outOfScope = null,
  cases = null,
  executions = null,
  replays = null,
  designThresholds = {},
  completionThresholds = {},
}: EvaluateCoverageEngineInput = {}) {
  const obligations = deriveObligations({
    inventory,
    scope,
    design,
    requirements,
    outOfScope,
  });
  const caseList = Array.isArray(cases) ? cases : (Array.isArray(design?.cases) ? design.cases : []);
  const evidence = collectEvidence({
    cases: caseList,
    executions,
    replays,
    obligations,
  });
  const matrixResult = buildCoverageMatrix({ obligations, evidence });
  const gaps = classifyGaps({ obligations, evidence, matrixResult });
  const designGate = evaluateDesignCoverageGate({
    obligations,
    matrixResult,
    gaps,
    thresholds: designThresholds,
  });
  const completionGate = evaluateCompletionCoverageGate({
    obligations,
    evidence,
    matrixResult,
    gaps,
    designGate,
    thresholds: completionThresholds,
  });

  const summary = {
    metrics: matrixResult.metrics,
    metric_details: matrixResult.metric_details,
    pass_rate: matrixResult.pass_rate?.rate ?? null,
    passed_count: evidence.buckets.passed.length,
    failed_count: evidence.buckets.failed.length,
    executed_count: evidence.buckets.executed.length,
    not_run_count: evidence.buckets.not_run.length,
    blocked_count: matrixResult.blocked.count,
    unverified_count: matrixResult.unverified.count,
    unknown_scope_count: matrixResult.unknown_scope.count,
    excluded_count: matrixResult.excluded.count,
    evidence_complete_count: evidence.buckets.evidence_complete.length,
    stale_evidence_count: evidence.buckets.stale_evidence.length,
    cases_total: evidence.cases.filter((c) => !c.out_of_scope).length,
    cases_evidence: evidence.structured,
  };

  return {
    obligations,
    evidence,
    summary,
    matrix: matrixResult.matrix,
    metrics: matrixResult.metrics,
    metric_details: matrixResult.metric_details,
    pass_rate: matrixResult.pass_rate,
    blocked: matrixResult.blocked,
    unverified: matrixResult.unverified,
    unknown_scope: matrixResult.unknown_scope,
    excluded: matrixResult.excluded,
    gaps,
    gates: {
      design: designGate,
      completion: completionGate,
    },
  };
}

export {
  buildCoverageMatrix,
  canonFeatureKey,
  buildStructuredEvidence,
  classifyGaps,
  collectEvidence,
  deriveBoundaryObligations,
  deriveEquivalenceObligations,
  deriveFeatureObligations,
  deriveObligations,
  deriveRequirementObligations,
  deriveScenarioObligations,
  deriveUnknownConstraints,
  EIGHT_METRIC_DEFS,
  EIGHT_METRIC_KEYS,
  evaluateAssertionVerification,
  evaluateCompletionCoverageGate,
  evaluateDesignCoverageGate,
  evaluateReplayEvidence,
  findOutOfScopeMatch,
  GAP_CATEGORIES,
  GAP_PRIORITIES,
  isExecutedStatus,
  isStaleCaseEvidence,
  isValidOutOfScopeReason,
  normalizeExecutionStatus,
  normalizeOutOfScopeList,
  toCanonicalExecutionLabel,
};
