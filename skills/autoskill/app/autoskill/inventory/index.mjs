// Public API surface for P0 Feature Inventory & SQLite Schema.
export {
  getInventory,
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
  CONSTRAINT_SOURCES,
  extractControlConstraints,
  mergeConstraints,
  normalizeConstraintSource,
  normalizeConstraints,
  summarizeUnknownBounds,
  UNKNOWN_BOUND,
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
