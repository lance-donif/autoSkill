// Task completion gate blocking COMPLETED when coverage, verification, version lineage, defect, or permission rules are unmet.
import { textOrEmpty } from '../core/text.mts';
import { isRecord } from '../files.mts';
import { hasValidAssertions } from './design-gate.mts';

export interface CaseLineageEntry {
  design_version?: number | string | null;
  case_hash?: string | null;
}

export interface CompletionGateVersionContext {
  currentDesignVersion?: number | string | null;
  currentDesignHash?: string | null;
  caseLineage?: Record<string, CaseLineageEntry> | null;
}

export interface CompletionGateInput {
  discoveredFeatures?: unknown[];
  mandatoryBoundaries?: unknown[];
  coverage?: Record<string, unknown> | null;
  cases?: unknown[];
  executions?: unknown[];
  publishedCaseIds?: unknown[];
  permissionItems?: unknown[];
  currentDesignVersion?: number | string | null;
  currentDesignHash?: string | null;
  caseLineage?: Record<string, CaseLineageEntry> | null;
}

export interface CompletionGateBlocker {
  code: string;
  message: string;
  items: string[];
}

export interface CompletionGateSummary {
  untested_features: string[];
  assertionless_cases: string[];
  unverified_cases: string[];
  stale_version_cases: string[];
  published_failed_cases: string[];
  unmarked_failed_cases: string[];
  unmarked_permission_items: string[];
}

export interface CompletionGateResult {
  can_complete: boolean;
  allowed: boolean;
  blockers: CompletionGateBlocker[];
  blocker_codes: string[];
  summary: CompletionGateSummary;
}

interface CaseAuditResult {
  assertionless: string[];
  unverified: string[];
  staleVersion: string[];
  publishedFailed: string[];
  unmarkedFailed: string[];
  unmarkedPermission: string[];
}

const PASS_STATUSES = new Set(['pass', 'passed', '通过']);
const FAIL_STATUSES = new Set(['fail', 'failed', '失败', 'unresolved']);
const BLOCKED_STATUSES = new Set(['blocked', '阻塞']);
const PERMISSION_RE = /\b403\b|forbidden|insufficient.?permission|permission.?denied|无权限|权限不足/i;

function normStatus(value: unknown): string {
  return textOrEmpty(value).trim().toLowerCase();
}

function itemId(item: unknown, fallbackPrefix: string, index: number): string {
  if (typeof item === 'string') return item.trim();
  if (isRecord(item)) {
    const rec = item as Record<string, unknown>;
    return String(
      rec.id ?? rec.case_id ?? rec.feature_id ?? rec.name ?? `${fallbackPrefix}-${index + 1}`,
    ).trim();
  }
  return `${fallbackPrefix}-${index + 1}`;
}

function isFeatureCovered(feat: Record<string, unknown>): boolean {
  const status = normStatus(feat.status);
  if (feat.evidence_valid === false || feat.replay_verified === false || feat.cold_replay === false) {
    return false;
  }
  if (PASS_STATUSES.has(status) && feat.self_reported === true && !feat.evidence_id && !feat.run_id) {
    return false;
  }
  return (
    feat.verified === true
    || feat.tested === true
    || PASS_STATUSES.has(status)
    || feat.out_of_scope === true
  );
}

function collectUntestedFeatures(
  discoveredFeatures: unknown[],
  mandatoryBoundaries: unknown[],
  coverage: Record<string, unknown> | null,
): string[] {
  const untested: string[] = [];
  for (let i = 0; i < discoveredFeatures.length; i += 1) {
    const feat = discoveredFeatures[i];
    if (isRecord(feat) && !isFeatureCovered(feat as Record<string, unknown>)) {
      untested.push(itemId(feat, 'feature', i));
    }
  }
  for (let i = 0; i < mandatoryBoundaries.length; i += 1) {
    const boundary = mandatoryBoundaries[i];
    if (isRecord(boundary) && !isFeatureCovered(boundary as Record<string, unknown>)) {
      untested.push(itemId(boundary, 'boundary', i));
    }
  }
  if (isRecord(coverage)) {
    const cov = coverage as Record<string, unknown>;
    for (const sc of Array.isArray(cov.uncovered_scenarios) ? cov.uncovered_scenarios : []) {
      const id = String(sc ?? '').trim();
      if (id && !untested.includes(id)) untested.push(id);
    }
    if (cov.passed === false && untested.length === 0) {
      untested.push('coverage_gap');
    }
  }
  return untested;
}

function isExecutedCase(c: Record<string, unknown>): boolean {
  const status = normStatus(c.status);
  return c.executed === true || PASS_STATUSES.has(status) || FAIL_STATUSES.has(status);
}

function isFailingCase(c: Record<string, unknown>): boolean {
  const status = normStatus(c.status);
  const outcome = normStatus(c.outcome);
  const recordingResult = isRecord(c.recording_result) ? (c.recording_result as Record<string, unknown>) : null;
  const extensions = isRecord(c.extensions) ? (c.extensions as Record<string, unknown>) : null;
  const extRecordingResult =
    extensions && isRecord(extensions.recording_result)
      ? (extensions.recording_result as Record<string, unknown>)
      : null;
  const recStatus = normStatus(recordingResult?.status ?? extRecordingResult?.status);
  return FAIL_STATUSES.has(status) || FAIL_STATUSES.has(outcome) || FAIL_STATUSES.has(recStatus);
}

function isPermissionDeniedItem(item: unknown): boolean {
  if (!isRecord(item)) return false;
  const rec = item as Record<string, unknown>;
  if (rec.insufficient_permission === true || rec.permission_denied === true) return true;
  const category = normStatus(rec.category);
  if (category === 'insufficient_permission' || category === 'permission_denied') return true;
  return PERMISSION_RE.test(textOrEmpty(rec.reason ?? rec.error));
}

function isExplicitlyFailedOrUnresolved(c: Record<string, unknown>): boolean {
  const status = normStatus(c.status);
  return FAIL_STATUSES.has(status) || c.unresolved === true || c.marked_failed === true;
}

function hasReplayVerification(c: Record<string, unknown>): boolean {
  if (c.assertion_verified === false || c.evidence_valid === false) return false;
  return (
    c.replay_verified === true
    || c.cold_replay === true
    || c.evidence_valid === true
    || (c.verified === true && Boolean(c.evidence_id || c.run_id || c.design_hash || c.evidence_design_hash))
  );
}

function isStaleDesignEvidence(
  c: Record<string, unknown>,
  cid: string,
  { currentDesignVersion, currentDesignHash, caseLineage }: CompletionGateVersionContext,
): boolean {
  const evVersion =
    c.evidence_design_version
    ?? c.verified_design_version
    ?? c.result_design_version
    ?? c.design_version
    ?? null;
  const evHash = textOrEmpty(c.evidence_design_hash
      ?? c.verified_design_hash
      ?? c.result_design_hash
      ?? c.design_hash).trim();
  const evCaseHash = textOrEmpty(c.evidence_case_hash ?? c.verified_case_hash).trim();
  const lineage = isRecord(caseLineage) ? (caseLineage as Record<string, CaseLineageEntry | undefined>)[cid] : null;

  const evVersionNum =
    typeof evVersion === 'number' || (typeof evVersion === 'string' && evVersion.trim() !== '')
      ? Number(evVersion)
      : Number.NaN;
  const hasValidEvVersion = Number.isFinite(evVersionNum);
  const hasLineageVersion =
    lineage?.design_version !== null
    && lineage?.design_version !== undefined
    && String(lineage.design_version).trim() !== '';
  const hasCurrentVersion =
    currentDesignVersion !== null
    && currentDesignVersion !== undefined
    && String(currentDesignVersion).trim() !== '';

  if (lineage) {
    if (hasLineageVersion) {
      const reqVer = Number(lineage.design_version);
      if (!hasValidEvVersion || (Number.isFinite(reqVer) && evVersionNum < reqVer)) return true;
    }
    if (evCaseHash && lineage.case_hash && evCaseHash !== lineage.case_hash) return true;
    return false;
  }
  if (hasCurrentVersion && c.design_unchanged !== true) {
    const curVer = Number(currentDesignVersion);
    if (!hasValidEvVersion || (Number.isFinite(curVer) && evVersionNum < curVer)) return true;
  }
  if (evHash && currentDesignHash && evHash !== String(currentDesignHash).trim() && c.design_unchanged !== true) {
    return true;
  }
  return false;
}

function inspectCases(
  cases: unknown[],
  publishedSet: Set<string>,
  versionContext: CompletionGateVersionContext,
): CaseAuditResult {
  const assertionless: string[] = [];
  const unverified: string[] = [];
  const staleVersion: string[] = [];
  const publishedFailed: string[] = [];
  const unmarkedFailed: string[] = [];
  const unmarkedPermission: string[] = [];

  for (let i = 0; i < cases.length; i += 1) {
    const raw = cases[i];
    if (!isRecord(raw)) continue;
    const c = raw as Record<string, unknown>;
    const cid = itemId(c, 'case', i);
    const status = normStatus(c.status);

    if (isPermissionDeniedItem(c) && !BLOCKED_STATUSES.has(status)) {
      unmarkedPermission.push(cid);
    }

    if (isFailingCase(c)) {
      if (publishedSet.has(cid)) publishedFailed.push(cid);
      if (!isExplicitlyFailedOrUnresolved(c)) unmarkedFailed.push(cid);
      continue;
    }

    if (isExecutedCase(c)) {
      if (!hasValidAssertions(c)) assertionless.push(cid);
      if (!hasReplayVerification(c)) unverified.push(cid);
      if (isStaleDesignEvidence(c, cid, versionContext)) staleVersion.push(cid);
    }
  }

  return { assertionless, unverified, staleVersion, publishedFailed, unmarkedFailed, unmarkedPermission };
}

function buildBlockers(
  untestedFeatures: string[],
  caseAudit: CaseAuditResult,
  unmarkedPermission: string[],
): CompletionGateBlocker[] {
  const specs: ReadonlyArray<readonly [string[], string, string]> = [
    [
      untestedFeatures,
      'UNTESTED_FEATURES_OR_BOUNDARIES',
      'Known discovered features or mandatory boundaries remain untested/unverified',
    ],
    [caseAudit.assertionless, 'EXECUTED_CASES_MISSING_ASSERTIONS', 'Executed cases lack valid assertions'],
    [
      caseAudit.unverified,
      'EXECUTED_CASES_MISSING_REPLAY_VERIFICATION',
      'Executed cases lack replay verification',
    ],
    [
      caseAudit.staleVersion,
      'STALE_DESIGN_VERSION_EVIDENCE',
      'Cases verified on an older design_version cannot satisfy upgraded design without re-verification',
    ],
    [
      caseAudit.publishedFailed,
      'FAILED_CASES_IN_PUBLISHED_LIBRARY',
      'Failing cases must never be published to the case library',
    ],
    [
      caseAudit.unmarkedFailed,
      'UNMARKED_FAILED_CASES',
      'Failing cases must be explicitly marked failed or unresolved',
    ],
    [
      unmarkedPermission,
      'UNMARKED_PERMISSION_BLOCKERS',
      'Insufficient-permission items must be explicitly marked blocked',
    ],
  ];
  return specs
    .filter(([items]) => items.length > 0)
    .map(([items, code, prefix]) => ({
      code,
      message: `${prefix}: ${items.join(', ')}`,
      items,
    }));
}

export function evaluateCompletionGate({
  discoveredFeatures = [],
  mandatoryBoundaries = [],
  coverage = null,
  cases = [],
  executions = [],
  publishedCaseIds = [],
  permissionItems = [],
  currentDesignVersion = null,
  currentDesignHash = null,
  caseLineage = null,
}: CompletionGateInput = {}): CompletionGateResult {
  const publishedSet = new Set(
    (Array.isArray(publishedCaseIds) ? publishedCaseIds : [])
      .map((id) => textOrEmpty(id).trim())
      .filter(Boolean),
  );
  const untestedFeatures = collectUntestedFeatures(
    Array.isArray(discoveredFeatures) ? discoveredFeatures : [],
    Array.isArray(mandatoryBoundaries) ? mandatoryBoundaries : [],
    coverage,
  );
  const effectiveCases = Array.isArray(cases) && cases.length > 0 ? cases : (Array.isArray(executions) ? executions : []);
  const caseAudit = inspectCases(effectiveCases, publishedSet, {
    currentDesignVersion,
    currentDesignHash,
    caseLineage,
  });

  const unmarkedPermission = [...caseAudit.unmarkedPermission];
  const permList = Array.isArray(permissionItems) ? permissionItems : [];
  for (let i = 0; i < permList.length; i += 1) {
    const item = permList[i];
    if (isRecord(item) && !BLOCKED_STATUSES.has(normStatus((item as Record<string, unknown>).status))) {
      unmarkedPermission.push(itemId(item, 'permission', i));
    }
  }

  const blockers = buildBlockers(untestedFeatures, caseAudit, unmarkedPermission);
  const canComplete = blockers.length === 0;
  return {
    can_complete: canComplete,
    allowed: canComplete,
    blockers,
    blocker_codes: blockers.map((b) => b.code),
    summary: {
      untested_features: untestedFeatures,
      assertionless_cases: caseAudit.assertionless,
      unverified_cases: caseAudit.unverified,
      stale_version_cases: caseAudit.staleVersion,
      published_failed_cases: caseAudit.publishedFailed,
      unmarked_failed_cases: caseAudit.unmarkedFailed,
      unmarked_permission_items: unmarkedPermission,
    },
  };
}
