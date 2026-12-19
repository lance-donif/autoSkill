// Thin re-export facade for runner.mts (100% original public API preserved).
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as runtimeLog from './runtime-log.mts';
import { execute } from './runner-execute.mts';
import { reapChildren } from './runner-recovery.mts';

export {
  blocked,
  browserProfileTempDir,
  cancelled,
  create,
  ENGINES,
  enqueue,
  evidenceDir,
  makeDriver,
  MAX_PARALLEL,
  nextWorkerStartedAt,
  notifyCancel,
  planFolder,
  planReference,
  prepare,
  publicRun,
  publicRunSync,
  releaseBrowserProfileTempDir,
  replayEngine,
} from './runner-lifecycle.mts';

export {
  buildPlan,
  DETAIL_KEYS,
  isRedirectedToLoginUrl,
  needs,
  postconditionOutcome,
  postconditionOutcomeSync,
  sameUrl,
  summarizeOutcomes,
  validatePostconditions,
  verification,
} from './runner-planning.mts';

export { Session } from './runner-session.mts';
export { record } from './runner-evidence.mts';

export {
  archiveFailures,
  parallelLimit,
  processAlive,
  reapChildren,
  recoverRuns,
  shouldPromoteHealedLocator,
  syncPlan,
} from './runner-recovery.mts';

export {
  execute,
  extractNavPrefix,
  groupParallelCasesByPrefix,
  isParallelizableUiCase,
  spawn,
} from './runner-execute.mts';

export const reap_children = reapChildren;

import { asErrorLike } from './runner-types.mts';

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const runId = process.argv[2] ?? '';
  const rest = process.argv.slice(3);
  const tokenIdx = rest.indexOf('--claim-token');
  const claimToken = tokenIdx !== -1 ? rest[tokenIdx + 1] ?? null : null;
  const forceLogin = rest.includes('--force-login');
  setImmediate(async () => {
    try {
      await execute(runId, forceLogin, { claimToken });
    } catch (error) {
      runtimeLog.error('runner', 'run.crash', { exc: asErrorLike(error), run_id: runId || null });
      process.exitCode = 1;
    }
  });
}
