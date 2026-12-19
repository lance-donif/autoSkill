// The case sheet: facade re-exporting cohesive plan-* submodules.
//
// Acyclic dependency DAG:
//   plan-schema.mts   (constants, strict types, pure normalizers & merge helpers)
//     -> plan-sheet.mts     (workbook I/O, folder scope, locking, source metadata, folder resolution)
//       -> plan-coverage.mts  (DAG/report tracks, coverage eval, execution gates, routes, progress)
//         -> plan-writer.mts    (show, readSheet, readSourceDesign, write, append)
//           -> plan-sync.mts      (mark, link, bindExecution, captureLinkedExecution, sync)

export {
  ALIASES,
  COLUMNS,
  FILL,
  FUNCTIONAL_FIELDS,
  PRIORITY_ALIASES,
  STATUS,
  _source_hash,
  computeDesignHash,
  normalizePriority,
  normalizeRoutePath,
  splitReplayRef,
  validateCaseCount,
} from './plan-schema.mts';

export type {
  BindExecutionBatchEntry,
  BindExecutionBatchOptions,
  BindExecutionOptions,
  CoverageReportLike,
  DesignChangesSummary,
  DesignFreezeRecord,
  ExecutionGateResult,
  JsonRecord,
  ObservedControlsLike,
  OutOfScopeItem,
  PlanColumnDef,
  PlanColumnKey,
  PlanColumns,
  PlanFolderResolveOptions,
  PlanLinkOptions,
  PlanMarkOptions,
  PlanProgressOptions,
  PlanRouteOptions,
  PlanRow,
  PlanShowOptions,
  PlanStatus,
  PlanSyncOptions,
  PlanTrackBundle,
  PlanWriteInternalOptions,
  PlanWriteOptions,
  PreparedExecutionRef,
  RememberedPlanEntry,
  SheetCellLike,
  TaskDesignSnapshotOptions,
  WorkbookLike,
  WorksheetLike,
} from './plan-schema.mts';

export {
  _current_cases,
  _file,
  _find,
  _folder,
  _managed_project,
  _open,
  _rows,
  _save,
  _set_status,
  _set_text_cell,
  _sheet_lock,
  persistTaskDesignSnapshot,
  resolveProjectPlanFolder,
  sourceMetadata,
  useFolder,
} from './plan-sheet.mts';

export {
  checkCoverage,
  evaluateSavedCoverage,
  executionGate,
  plannedRoutes,
  projectProgress,
  recordPlannedRoute,
} from './plan-coverage.mts';

export {
  append,
  readSourceDesign,
  show,
  write,
} from './plan-writer.mts';

export {
  bindExecution,
  bindExecutionBatch,
  bind_execution,
  captureLinkedExecution,
  capture_linked_execution,
  link,
  mark,
  sync,
} from './plan-sync.mts';
