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
} from './boundary.mjs';
export {
  classifyPageProfile,
  classifyScenarioBranches,
  detectSpecialControls,
  evaluateBranchQuota,
} from './branch-quota.mjs';
export { generateDecisionTableScenarios } from './decision-table.mjs';
export { buildScenarioSignature, canonicalizeInput, deduplicateScenarios } from './deduplicate.mjs';
export {
  computeNumericMidpoint,
  generateEquivalenceScenarios,
  generatePermissionScenarios,
} from './equivalence.mjs';
export { computeDesignSummaryHash, generateDeterministicScenarios } from './generator.mjs';
export {
  generatePairwiseCombinations,
  generatePairwiseScenarios,
  normalizePairwiseParameters,
  verifyAllPairsCovered,
} from './pairwise.mjs';
export { assignPriorities, scoreScenarioPriority } from './priority.mjs';
export {
  compileXStateMachine,
  generateStateTransitionScenarios,
  simulateXStatePath,
} from './state-transition.mjs';
export { validateDesign } from './validator.mjs';
