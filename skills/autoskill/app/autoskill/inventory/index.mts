// Public API surface for Feature Inventory & SQLite Schema.
export {
  deleteAsset,
  getInventory,
  hydrateControl,
  hydrateFeature,
  hydratePage,
  listControls,
  listFeatures,
  listPages,
  nextPendingFeature,
  upsertAsset,
} from './catalog.mts';
export {
  extractFromDiscovery,
  ingestDiscovery,
} from './collector.mts';
export {
  ALL_CONSTRAINT_KEYS,
  BOUND_CONSTRAINT_KEYS,
  buildControlLocator,
  CONSTRAINT_SOURCES,
  CONTROL_KINDS,
  constraintSourceRank,
  deriveInputType,
  EXTENDED_CONSTRAINT_KEYS,
  extractConstraintSources,
  extractControlConstraints,
  InventoryError,
  inferControlKind,
  mergeConstraints,
  normalizeConstraintSource,
  normalizeConstraints,
  pickHigherConstraintSource,
  summarizeUnknownBounds,
  UNKNOWN_BOUND,
  unwrapConstraints,
  unwrapConstraintValue,
} from './constraints.mts';
export {
  canonicalizeControlId,
  canonicalizeFeatureId,
  canonicalizePageId,
  canonicalizeToken,
  deduplicateControls,
  mergeControlPair,
  mergeControls,
  mergePages,
  normalizeRoutePattern,
  normalizeSegment,
} from './deduplicate.mts';
export {
  createRevision,
  diffInventorySnapshots,
  getLatestRevision,
} from './diff.mts';
export {
  getStateGraph,
  recordTransition,
} from './state-graph.mts';
export {
  buildExecutionTree,
  type ExecutionTreeCaseLeaf,
  type ExecutionTreeNode,
  type ExecutionTreeResult,
} from './execution-tree.mts';
export {
  MAX_STATE_TREE_DEPTH,
  NODE_KINDS,
  collectAncestorEntryChain,
  countDownstreamAnchoredCases,
  findReusableStateNode,
  isAuthRoutePattern,
  normalizeEntryAction,
  normalizeEntryActions,
  normalizeNodeKind,
  wouldCreateParentCycle,
  type AncestorChainResult,
  type AncestorNode,
  type EntryAction,
  type NodeKind,
} from './state-tree.mts';
export {
  derivePageRiskProfile,
  summarizeBatchRiskProfiles,
} from './risk-profile.mts';
export {
  closeScannerBrowser,
  getPageInventoryProfile,
  getProjectEntryLedger,
  recordDiscoveredEntries,
  scanUrlsInBrowser,
} from './batch-scanner.mts';
