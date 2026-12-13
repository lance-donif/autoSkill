// Barrel exports for the P1 Incremental Regression & Failed-First Model-Free Replay subsystem.
export { IMPACT_LEVELS, isEligibleForModelFreeReplay, matchImpactedCases, REPLAY_MODES } from './case-matcher.mjs';
export { analyzeImpact } from './impact-analysis.mjs';
export { detectInvalidatedCases, INVALIDATION_STATUS } from './invalidation.mjs';
export {
  buildRegressionExecutionOrder,
  EXECUTION_STRATEGIES,
  PRIORITY_TIERS,
  REGRESSION_LAYERS,
  scheduleRegression,
} from './scheduler.mjs';
