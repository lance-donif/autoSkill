// Runner evidence computation and SQLite result recording.

import * as candidatePublication from './candidate-publication-core.mts';
import * as database from './database.mts';
import * as executionInputs from './execution-inputs.mts';
import { emptyAccountSummary, nextWorkerStartedAt } from './runner-lifecycle.mts';
import { countUiInlineExpects, DETAIL_KEYS, expectedAssertionCount, verification } from './runner-planning.mts';
import {
  asRecord,
  type JsonRecord,
  type RunnerCase,
  type RunnerEnvMeta,
  type RunnerManifest,
  type RunnerOutcome,
  type RunnerRecord,
  type RunnerVerificationResult,
} from './runner-types.mts';

function computeUiFallbackActionCounts(caseObj: RunnerCase, outcome: RunnerOutcome): { actionsTotal: number; actionsVerified: number } {
  const rawActions = caseObj.extensions?.automation?.actions ?? [];
  const idxSet = new Set<number>();
  for (let i = 0; i < rawActions.length; i += 1) {
    if (!Object.hasOwn(rawActions[i] ?? {}, 'assertion')) idxSet.add(i);
  }
  const steps = Array.isArray(outcome.steps) ? outcome.steps : [];
  if (idxSet.size > 0) {
    const doneCount = steps.filter((r) => typeof r?.action_index === 'number' && idxSet.has(r.action_index) && r.status === 'done').length;
    return { actionsTotal: idxSet.size, actionsVerified: doneCount };
  }
  const navDone = steps.some((r) => !r?.entry && !r?.healing && r?.status === 'done') ? 1 : 0;
  return { actionsTotal: 1, actionsVerified: navDone };
}

function computeActionCounts(caseObj: RunnerCase, outcome: RunnerOutcome): { actionsTotal: number; actionsVerified: number } {
  if (caseObj.kind === 'api') {
    const verified = outcome.request && typeof outcome.response?.status === 'number' ? 1 : 0;
    return { actionsTotal: 1, actionsVerified: verified };
  }
  if (typeof outcome.actions_total === 'number' && Number.isInteger(outcome.actions_total) && outcome.actions_total > 0) {
    const rawVerified = typeof outcome.actions_verified === 'number' && Number.isInteger(outcome.actions_verified)
      ? outcome.actions_verified
      : 0;
    return {
      actionsTotal: outcome.actions_total,
      actionsVerified: Math.min(outcome.actions_total, Math.max(0, rawVerified)),
    };
  }
  return computeUiFallbackActionCounts(caseObj, outcome);
}

function computeAssertionCounts(caseObj: RunnerCase, outcome: RunnerOutcome): { assertionsTotal: number; assertionsPassed: number } {
  const inlineDeclared = countUiInlineExpects(caseObj);
  const expectedTotal = expectedAssertionCount(caseObj) + inlineDeclared;
  const assertionRows = Array.isArray(outcome.assertions) ? outcome.assertions : [];
  const explicitRows = assertionRows.filter((r) => !r?._from_action_expect);
  const explicitPassed = explicitRows.filter((r) => r?.passed === true).length;
  const inlinePassed = Array.isArray(outcome.action_evidence)
    ? outcome.action_evidence.filter((e) => e?.expect_kind && e?.verified === true).length
    : 0;
  const reportedTotal = typeof outcome.assertions_total === 'number' && Number.isInteger(outcome.assertions_total)
    ? outcome.assertions_total
    : 0;
  const assertionsTotal = Math.max(expectedTotal, explicitRows.length + inlineDeclared, reportedTotal);
  const assertionsPassed = Math.min(assertionsTotal, explicitPassed + inlinePassed);
  return { assertionsTotal, assertionsPassed };
}

function resolveColdReplayStatus(outcome: RunnerOutcome): string {
  if (outcome.reused || outcome.cold_replay === false) return 'reused';
  if (outcome.status === 'Pass' && outcome.target_started) return 'passed';
  if (outcome.status === 'Fail') return 'failed';
  if (outcome.status === 'Cancelled') return 'cancelled';
  return 'blocked';
}

function resolveCanonicalExecution(
  outcome: RunnerOutcome,
  ver: RunnerVerificationResult,
  assertionsTotal: number,
  assertionsPassed: number,
): string {
  if (outcome.status === 'Blocked' || outcome.status === 'Cancelled' || ver.execution_status !== 'completed') {
    return 'blocked';
  }
  if (outcome.status === 'Fail' || ver.business_status === 'Fail') return 'failed';
  const assertionsComplete = assertionsTotal > 0 && assertionsPassed === assertionsTotal;
  if (outcome.status === 'Pass' && ver.business_status === 'Pass' && assertionsComplete) return 'passed';
  return 'unverified';
}

function resolveDetailStabilityGrade(
  projectId: string,
  caseObj: RunnerCase,
  outcome: RunnerOutcome,
  ver: RunnerVerificationResult,
  run: RunnerRecord | null = null,
): string {
  const stored = candidatePublication.getCaseStability(projectId, caseObj.id) as { grade?: string } | null;
  if (outcome.status === 'Blocked' || outcome.status === 'Cancelled') return 'Blocked';
  if (run?.batch_id) {
    const rowsFn = database.rows as (sql: string, args?: unknown[]) => unknown[];
    const batchRows = rowsFn(
      `SELECT r.status FROM results r JOIN runs u ON u.id = r.run_id
       WHERE r.project_id = ? AND r.case_id = ? AND r.prerequisite = 0 AND u.batch_id = ?
       ORDER BY r.id DESC LIMIT 19`,
      [projectId, caseObj.id, run.batch_id],
    ) as Array<{ status?: string }>;
    const batchStatuses = [...batchRows.map((r) => r.status), outcome.status];
    if (batchStatuses.includes('Pass') && batchStatuses.includes('Fail')) return 'Flaky';
  }
  if (outcome.status === 'Fail') return 'Broken';
  if (stored?.grade === 'Flaky') return 'Flaky';
  if (stored?.grade === 'Stable') return 'Stable';
  return ver.business_verified ? 'Verified' : 'Recorded';
}

function resolveDesignVersion(caseObj: RunnerCase, manifest: RunnerManifest): unknown {
  return caseObj.design_version
    ?? caseObj.extensions?.design_version
    ?? caseObj.extensions?.design_binding?.design_version
    ?? caseObj.extensions?.test_case_document?.source?.design_version
    ?? manifest.design_version
    ?? caseObj.revision
    ?? 1;
}

function isCompleteColdReplayEvidence({
  outcome, ver, coldReplay, attemptsPresent, actionsTotal, actionsVerified, assertionsTotal, assertionsPassed,
}: {
  outcome: RunnerOutcome;
  ver: RunnerVerificationResult;
  coldReplay: boolean;
  attemptsPresent: boolean;
  actionsTotal: number;
  actionsVerified: number;
  assertionsTotal: number;
  assertionsPassed: number;
}): boolean {
  const actionsOk = actionsTotal > 0 && actionsVerified === actionsTotal;
  const assertionsOk = assertionsTotal > 0 && assertionsPassed === assertionsTotal;
  return Boolean(
    outcome.status === 'Pass'
    && ver.verification === 'verified'
    && coldReplay
    && attemptsPresent
    && actionsOk
    && assertionsOk,
  );
}

function attachStructuredEvidence(
  detail: JsonRecord,
  { run, manifest, caseObj, outcome, ver, workerStartedAt }: {
    run: RunnerRecord;
    manifest: RunnerManifest;
    caseObj: RunnerCase;
    outcome: RunnerOutcome;
    ver: RunnerVerificationResult;
    workerStartedAt: number | null;
  },
): void {
  const { actionsTotal, actionsVerified } = computeActionCounts(caseObj, outcome);
  const { assertionsTotal, assertionsPassed } = computeAssertionCounts(caseObj, outcome);
  const coldReplayStatus = resolveColdReplayStatus(outcome);
  const coldReplay = Boolean(
    outcome.target_started && !outcome.reused && outcome.cold_replay !== false && outcome.status === 'Pass',
  );
  const attemptsPresent = Array.isArray(detail.attempts) && detail.attempts.length > 0;

  detail.case_id = caseObj.id;
  detail.design_version = resolveDesignVersion(caseObj, manifest);
  detail.execution = resolveCanonicalExecution(outcome, ver, assertionsTotal, assertionsPassed);
  detail.actions_total = actionsTotal;
  detail.actions_verified = actionsVerified;
  detail.assertions_total = assertionsTotal;
  detail.assertions_passed = assertionsPassed;
  detail.cold_replay = coldReplay;
  detail.cold_replay_status = coldReplayStatus;
  detail.evidence_complete = isCompleteColdReplayEvidence({
    outcome, ver, coldReplay, attemptsPresent, actionsTotal, actionsVerified, assertionsTotal, assertionsPassed,
  });
  detail.stability_grade = resolveDetailStabilityGrade(run.project_id, caseObj, outcome, ver, run);
  detail.repetition_index = typeof manifest.repetition_index === 'number' && Number.isInteger(manifest.repetition_index)
    ? manifest.repetition_index
    : 1;
  detail.worker_started_at = typeof workerStartedAt === 'number' ? workerStartedAt : nextWorkerStartedAt();

  const regItem = manifest.regression_schedule?.by_case_id?.[caseObj.id];
  if (regItem) {
    detail.regression_layer = regItem.layer;
    detail.execution_strategy = regItem.execution_strategy;
  }
}

function attachEnvironmentAndAccount(
  detail: JsonRecord,
  manifest: RunnerManifest,
  caseContext: [RunnerEnvMeta, JsonRecord] | null,
): void {
  if (caseContext !== null) {
    detail.environment = caseContext[0];
    const ctxAcc = caseContext[1] ?? emptyAccountSummary('inherit');
    detail.account = Object.fromEntries(Object.entries(ctxAcc).filter(([k]) => k !== 'password'));
  }
  const env = manifest.environment ?? {};
  if (!Object.hasOwn(detail, 'environment')) {
    detail.environment = {
      id: String(env.id || ''),
      name: String(env.name || ''),
      base_url: String(manifest.config?.base_url || ''),
    };
  }
  if (!Object.hasOwn(detail, 'account')) {
    const acc = manifest.account;
    detail.account = acc && typeof acc === 'object'
      ? Object.fromEntries(Object.entries(acc).filter(([k]) => k !== 'password'))
      : emptyAccountSummary('inherit');
  } else if (detail.account && typeof detail.account === 'object') {
    detail.account = Object.fromEntries(Object.entries(asRecord(detail.account)).filter(([k]) => k !== 'password'));
  }
}

export function record(
  run: RunnerRecord,
  caseObj: RunnerCase,
  outcome: RunnerOutcome,
  prerequisite: boolean | number,
  startedAt: string,
  { caseContext = null, workerStartedAt = null, manifest: cachedManifest = null }: {
    caseContext?: [RunnerEnvMeta, JsonRecord] | null;
    workerStartedAt?: number | null;
    manifest?: RunnerManifest | null;
  } = {},
): void {
  const manifest = cachedManifest ?? (executionInputs.load(run) as RunnerManifest);
  if (executionInputs.contentHash(caseObj) !== manifest.case_hashes[caseObj.id]) {
    throw new Error('结果用例内容与实际冻结输入不一致');
  }
  const detail: JsonRecord = {};
  for (const k of DETAIL_KEYS) {
    const val = outcome[k];
    if (val !== undefined && val !== null && val !== '' && !(Array.isArray(val) && !val.length)) {
      detail[k] = val;
    }
  }
  attachEnvironmentAndAccount(detail, manifest, caseContext);
  const ver = verification(caseObj, outcome);
  if (!Object.hasOwn(detail, 'verification')) detail.verification = ver.verification;
  for (const [key, value] of Object.entries(ver)) {
    if (!Object.hasOwn(detail, key)) detail[key] = value;
  }
  detail.case_scope_hash = manifest.scope_hashes[caseObj.id];
  attachStructuredEvidence(detail, { run, manifest, caseObj, outcome, ver, workerStartedAt });

  database.insert('results', {
    run_id: run.id,
    project_id: run.project_id,
    case_id: caseObj.id,
    case_title: caseObj.title,
    kind: caseObj.kind,
    engine: caseObj.kind === 'api' ? 'http' : run.engine,
    status: outcome.status,
    category: outcome.category ?? '',
    reason: outcome.reason ?? '',
    actual: outcome.actual ?? '',
    duration_ms: Math.round(outcome.duration_ms ?? 0),
    started_at: startedAt,
    prerequisite: Number(Boolean(prerequisite)),
    case_revision: caseObj.revision,
    case_content_hash: manifest.case_hashes[caseObj.id],
    input_hash: run.input_hash,
    detail,
  });
}
