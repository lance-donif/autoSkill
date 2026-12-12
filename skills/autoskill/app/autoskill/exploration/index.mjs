// Barrel export for the auto-exploration and page state graph subsystem.
export {
  CHECKPOINT_VERSION,
  clearExplorationCheckpoint,
  explorationCheckpointDir,
  explorationCheckpointPath,
  listExplorationCheckpoints,
  loadExplorationCheckpoint,
  saveExplorationCheckpoint,
} from './checkpoint.mjs';
export {
  createExplorer,
  resumeExploration,
  stepExploration,
} from './explorer.mjs';
export {
  computeControlHash,
  computePageFingerprint,
  computeStateSignature,
  isSamePageState,
  normalizeControlSignature,
} from './fingerprint.mjs';
export { ExplorationFrontier } from './frontier.mjs';
export {
  classifyActionSafety,
  isSafeExplorationAction,
} from './safety.mjs';
export {
  buildStateGraph,
  buildTransitionEdges,
  inferTransitionKind,
  recordExplorationTransition,
  TRANSITION_KINDS,
} from './transition.mjs';
