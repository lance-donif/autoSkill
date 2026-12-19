// Barrel exports for the P1 Incremental Regression & Failed-First Model-Free Replay subsystem.
export { IMPACT_LEVELS, isEligibleForModelFreeReplay, matchImpactedCases, REPLAY_MODES } from './case-matcher.mts';
export { analyzeImpact } from './impact-analysis.mts';
export { detectInvalidatedCases, INVALIDATION_STATUS } from './invalidation.mts';
export {
  buildRegressionExecutionOrder,
  EXECUTION_STRATEGIES,
  scheduleRegression,
} from './scheduler.mts';
