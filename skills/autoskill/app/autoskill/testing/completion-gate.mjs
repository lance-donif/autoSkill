// Task completion gate blocking COMPLETED when coverage, verification, version lineage, defect, or permission rules are unmet.
import { isRecord } from '../files.mjs';
import { hasValidAssertions } from './design-gate.mjs';

const PASS_STATUSES = new Set(['pass', 'passed', '通过']);
const FAIL_STATUSES = new Set(['fail', 'failed', '失败', 'unresolved']);
const BLOCKED_STATUSES = new Set(['blocked', '阻塞']);
const PERMISSION_RE = /\b403\b|forbidden|insufficient.?permission|permission.?denied|无权限|权限不足/i;

function normStatus(value) {
  return String(value ?? '').trim().toLowerCase();
}

function itemId(item, fallbackPrefix, index) {
  if (typeof item === 'string') return item.trim();
  if (isRecord(item)) {
    return String(
      item.id ?? item.case_id ?? item.feature_id ?? item.name ?? `${fallbackPrefix}-${index + 1}`,
    ).trim();
  }
  return `${fallbackPrefix}-${index + 1}`;
}

function isFeatureCovered(feat) {
  const status = normStatus(feat.status);
  return (
    feat.verified === true
    || feat.tested === true
    || PASS_STATUSES.has(status)
    || BLOCKED_STATUSES.has(status)
    || feat.out_of_scope === true
  );
}

function collectUntestedFeatures(discoveredFeatures, mandatoryBoundaries, coverage) {
  const untested = [];
  for (let i = 0; i < discoveredFeatures.length; i += 1) {
    const feat = discoveredFeatures[i];
    if (isRecord(feat) && !isFeatureCovered(feat)) {
      untested.push(itemId(feat, 'feature', i));
    }
  }
  for (let i = 0; i < mandatoryBoundaries.length; i += 1) {
    const boundary = mandatoryBoundaries[i];
    if (isRecord(boundary) && !isFeatureCovered(boundary)) {
      untested.push(itemId(boundary, 'boundary', i));
    }
  }
  if (isRecord(coverage)) {
    for (const sc of Array.isArray(coverage.uncovered_scenarios) ? coverage.uncovered_scenarios : []) {
      const id = String(sc ?? '').trim();
      if (id && !untested.includes(id)) untested.push(id);
    }
    if (coverage.passed === false && untested.length === 0) {
      untested.push('coverage_gap');
    }
  }
  return untested;
}

function isExecutedCase(c) {
  const status = normStatus(c.status);
  return c.executed === true || PASS_STATUSES.has(status) || FAIL_STATUSES.has(status);
}

function isFailingCase(c) {
  const status = normStatus(c.status);
  const outcome = normStatus(c.outcome);
  const recStatus = normStatus(c.recording_result?.status ?? c.extensions?.recording_result?.status);
  return FAIL_STATUSES.has(status) || FAIL_STATUSES.has(outcome) || recStatus === 'fail';
}

function isPermissionDeniedItem(item) {
  if (!isRecord(item)) return false;
  if (item.insufficient_permission === true || item.permission_denied === true) return true;
  const category = normStatus(item.category);
  if (category === 'insufficient_permission' || category === 'permission_denied') return true;
  return PERMISSION_RE.test(String(item.reason ?? item.error ?? ''));
}

function isExplicitlyFailedOrUnresolved(c) {
  const status = normStatus(c.status);
  return FAIL_STATUSES.has(status) || c.unresolved === true || c.marked_failed === true;
}

function hasReplayVerification(c) {
  return (
    c.replay_verified === true
    || c.cold_replay === true
    || c.evidence_valid === true
    || c.verified === true
  );
}

function isStaleDesignEvidence(c, cid, { currentDesignVersion, currentDesignHash, caseLineage }) {
  const evVersion =
    c.evidence_design_version
    ?? c.verified_design_version
    ?? c.result_design_version
    ?? c.design_version
    ?? null;
  const evHash = String(
    c.evidence_design_hash
      ?? c.verified_design_hash
      ?? c.result_design_hash
      ?? c.design_hash
      ?? '',
  ).trim();
  const evCaseHash = String(c.evidence_case_hash ?? c.verified_case_hash ?? '').trim();
  const lineage = isRecord(caseLineage) ? caseLineage[cid] : null;

  if (lineage) {
    if (evVersion !== null && Number(evVersion) < Number(lineage.design_version)) return true;
    if (evCaseHash && lineage.case_hash && evCaseHash !== lineage.case_hash) return true;
    return false;
  }
  if (evVersion !== null && currentDesignVersion !== null && currentDesignVersion !== undefined) {
    if (Number(evVersion) < Number(currentDesignVersion) && c.design_unchanged !== true) return true;
  }
  if (evHash && currentDesignHash && evHash !== String(currentDesignHash).trim() && c.design_unchanged !== true) {
    return true;
  }
  return false;
}

function inspectCases(cases, publishedSet, versionContext) {
  const assertionless = [];
  const unverified = [];
  const staleVersion = [];
  const publishedFailed = [];
  const unmarkedFailed = [];
  const unmarkedPermission = [];

  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    if (!isRecord(c)) continue;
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

function buildBlockers(untestedFeatures, caseAudit, unmarkedPermission) {
  const specs = [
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
} = {}) {
  const publishedSet = new Set(
    (Array.isArray(publishedCaseIds) ? publishedCaseIds : [])
      .map((id) => String(id ?? '').trim())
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
    if (isRecord(item) && !BLOCKED_STATUSES.has(normStatus(item.status))) {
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

export function assertCompletionAllowed(input = {}) {
  const evaluation = evaluateCompletionGate(input);
  if (!evaluation.can_complete) {
    const reasons = evaluation.blockers.map((b) => b.message).join('; ');
    const error = new Error(`Completion gate blocked COMPLETED: ${reasons}`);
    error.code = 'COMPLETION_GATE_BLOCKED';
    error.blockers = evaluation.blockers;
    throw error;
  }
  return evaluation;
}
