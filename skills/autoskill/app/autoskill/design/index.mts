// Barrel re-export for the deterministic test design engine.

export {
  buildDateOrderScenarios,
  detectControlDesignKind,
  generateBoundaryScenarios,
  generateDateBoundaries,
  generateFileSizeBoundaries,
  generateNumericBoundaries,
  generatePaginationBoundaries,
  generateStringLengthBoundaries,
  hasKnownPermissionRules,
  isUnknownBound,
  normalizeDesignControl,
  normalizeFeatureId,
  normalizeOptionsList,
  parseByteSize,
  shiftIsoDateOrDateTime,
  unwrapConstraint,
  unwrapConstraintValue,
} from './boundary.mts';
export {
  classifyPageProfile,
  classifyScenarioBranches,
  detectSpecialControls,
  evaluateBranchQuota,
} from './branch-quota.mts';
export { generateDecisionTableScenarios } from './decision-table.mts';
export { buildScenarioSignature, canonicalizeInput, deduplicateScenarios } from './deduplicate.mts';
export {
  computeNumericMidpoint,
  generateEquivalenceScenarios,
  generatePermissionScenarios,
} from './equivalence.mts';
export { computeDesignSummaryHash, generateDeterministicScenarios } from './generator.mts';
export {
  generatePairwiseCombinations,
  generatePairwiseScenarios,
  normalizePairwiseParameters,
  verifyAllPairsCovered,
} from './pairwise.mts';
export { assignPriorities, scoreScenarioPriority } from './priority.mts';
export {
  compileXStateMachine,
  generateStateTransitionScenarios,
  simulateXStatePath,
} from './state-transition.mts';
export { validateDesign } from './validator.mts';
