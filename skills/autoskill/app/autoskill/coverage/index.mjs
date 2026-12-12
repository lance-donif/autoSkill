// Barrel export and top-level orchestrator for the P0 Coverage Matrix & 8-Metric Coverage Engine.

import { collectEvidence, evaluateAssertionVerification, evaluateReplayEvidence, isExecutedStatus, normalizeExecutionStatus } from './evidence.mjs';
import { classifyGaps, GAP_CATEGORIES, GAP_PRIORITIES } from './gaps.mjs';
import { evaluateCompletionCoverageGate, evaluateDesignCoverageGate } from './gate.mjs';
import { buildCoverageMatrix } from './matrix.mjs';
import {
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
} from './obligations.mjs';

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
} = {}) {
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
    thresholds: completionThresholds,
  });

  return {
    obligations,
    evidence,
    matrix: matrixResult.matrix,
    metrics: matrixResult.metrics,
    metric_details: matrixResult.metric_details,
    pass_rate: matrixResult.pass_rate,
    blocked: matrixResult.blocked,
    unverified: matrixResult.unverified,
    unknown_scope: matrixResult.unknown_scope,
    gaps,
    gates: {
      design: designGate,
      completion: completionGate,
    },
  };
}

export {
  buildCoverageMatrix,
  classifyGaps,
  collectEvidence,
  deriveBoundaryObligations,
  deriveEquivalenceObligations,
  deriveFeatureObligations,
  deriveObligations,
  deriveRequirementObligations,
  deriveScenarioObligations,
  deriveUnknownConstraints,
  evaluateAssertionVerification,
  evaluateCompletionCoverageGate,
  evaluateDesignCoverageGate,
  evaluateReplayEvidence,
  findOutOfScopeMatch,
  GAP_CATEGORIES,
  GAP_PRIORITIES,
  isExecutedStatus,
  isValidOutOfScopeReason,
  normalizeExecutionStatus,
  normalizeOutOfScopeList,
};
