// Declarative case submission and safe self-update engine backed by cold replay.
// Backwards-compatible barrel re-exporting 100% of the public API from cohesive, acyclic submodules:
//   case-submission-types.mts -> case-submission-normalize.mts -> case-submission-design-gate.mts
//     -> case-submission-await.mts -> case-submission-runtime.mts
export { parseTarget } from './case-submission-normalize.mts';
export {
  awaitCandidateRuns,
  type AwaitCandidateRunsOptions,
  type AwaitCandidateRunsResult,
} from './case-submission-await.mts';
export {
  replayRow,
  submit,
  verifyPending,
  type SubmitOptions,
  type VerifyPendingOptions,
} from './case-submission-runtime.mts';
