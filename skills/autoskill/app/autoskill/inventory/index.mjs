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
  updateFeatureStatus,
  upsertAsset,
} from './catalog.mjs';
export {
  extractFromDiscovery,
  ingestDiscovery,
} from './collector.mjs';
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
} from './constraints.mjs';
export {
  canonicalizeControlId,
  canonicalizeFeatureId,
  canonicalizePageId,
  canonicalizeToken,
  deduplicateControls,
  deduplicatePages,
  mergeControlPair,
  mergeControls,
  mergePages,
  normalizeRoutePattern,
  normalizeSegment,
} from './deduplicate.mjs';
export {
  createRevision,
  diffInventorySnapshots,
  getLatestRevision,
  listRevisions,
} from './diff.mjs';
export {
  getStateGraph,
  recordTransition,
} from './state-graph.mjs';
export {
  derivePageRiskProfile,
  summarizeBatchRiskProfiles,
} from './risk-profile.mjs';
export {
  closeScannerBrowser,
  getPageInventoryProfile,
  getProjectEntryLedger,
  recordDiscoveredEntries,
  scanUrlsInBrowser,
} from './batch-scanner.mjs';
