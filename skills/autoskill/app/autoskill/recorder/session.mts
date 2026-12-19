// One recording per AI session: public entry point re-exporting all recorder session submodules.
export {
  AS_LOGIN_STEP_BUDGET,
  DOM_JS,
  RecordError,
  buildAsLoginStepWarning,
  checkPageScope,
  createRecordingBuiltins,
  current,
  plainSecretRef,
  recordingDir,
  relative,
  retainScreenshot,
  rollbackVerification,
  sameOriginOrHttpsUpgrade,
  secretValue,
  sessionName,
} from './session-state.mts';
export {
  mergeDeltaRefs,
  parseSnapshotArgs,
  snapshot,
  waitReady,
} from './session-snapshot.mts';
export {
  PageProbe,
  normalizeRefToken,
  resolveTarget,
} from './session-locators.mts';
export {
  assertCheckAllowed,
  assertionLocators,
  browser,
  browserBatch,
  check,
  evaluateAssertion,
} from './session-commands.mts';
export {
  buildPlanCaseDocument,
  cancel,
  compactReplaySteps,
  launchBrowserArgs,
  runManagedLogin,
  shouldReuseLiveBrowser,
  start,
  status,
  stop,
  undo,
} from './session-lifecycle.mts';
