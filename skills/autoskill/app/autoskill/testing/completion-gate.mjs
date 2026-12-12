// Task completion gate blocking COMPLETED when coverage, verification, defect, or permission rules are unmet.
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
    return String(item.id ?? item.case_id ?? item.feature_id ?? item.name ?? `${fallbackPrefix}-${index + 1}`).trim();
  }
  return `${fallbackPrefix}-${index + 1}`;
}

function collectUntestedFeatures(discoveredFeatures, mandatoryBoundaries, coverage) {
  const untested = [];
  for (let i = 0; i < discoveredFeatures.length; i += 1) {
    const feat = discoveredFeatures[i];
    if (isRecord(feat)) {
      const status = normStatus(feat.status);
      const covered = feat.verified === true || feat.tested === true || PASS_STATUSES.has(status) || BLOCKED_STATUSES.has(status) || feat.out_of_scope === true;
      if (!covered) untested.push(itemId(feat, 'feature', i));
    }
  }
  for (let i = 0; i < mandatoryBoundaries.length; i += 1) {
    const boundary = mandatoryBoundaries[i];
    if (isRecord(boundary)) {
      const status = normStatus(boundary.status);
      const covered = boundary.verified === true || boundary.tested === true || PASS_STATUSES.has(status) || BLOCKED_STATUSES.has(status);
      if (!covered) untested.push(itemId(boundary, 'boundary', i));
    }
  }
  if (isRecord(coverage)) {
    if (Array.isArray(coverage.uncovered_scenarios)) {
      for (const sc of coverage.uncovered_scenarios) {
        const id = String(sc ?? '').trim();
        if (id && !untested.includes(id)) untested.push(id);
      }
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
  return c.replay_verified === true || c.evidence_valid === true || c.verified === true;
}

function inspectCases(cases, publishedSet) {
  const assertionless = [];
  const unverified = [];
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
    }
  }

  return { assertionless, unverified, publishedFailed, unmarkedFailed, unmarkedPermission };
}

export function evaluateCompletionGate({
  discoveredFeatures = [],
  mandatoryBoundaries = [],
  coverage = null,
  cases = [],
  publishedCaseIds = [],
  permissionItems = [],
} = {}) {
  const publishedSet = new Set(
    (Array.isArray(publishedCaseIds) ? publishedCaseIds : []).map((id) => String(id ?? '').trim()).filter(Boolean),
  );
  const untestedFeatures = collectUntestedFeatures(
    Array.isArray(discoveredFeatures) ? discoveredFeatures : [],
    Array.isArray(mandatoryBoundaries) ? mandatoryBoundaries : [],
    coverage,
  );
  const caseAudit = inspectCases(Array.isArray(cases) ? cases : [], publishedSet);

  const unmarkedPermission = [...caseAudit.unmarkedPermission];
  for (let i = 0; i < (Array.isArray(permissionItems) ? permissionItems.length : 0); i += 1) {
    const item = permissionItems[i];
    if (!isRecord(item)) continue;
    if (!BLOCKED_STATUSES.has(normStatus(item.status))) {
      unmarkedPermission.push(itemId(item, 'permission', i));
    }
  }

  const blockers = [];
  if (untestedFeatures.length > 0) {
    blockers.push({
      code: 'UNTESTED_FEATURES_OR_BOUNDARIES',
      message: `Known discovered features or mandatory boundaries remain untested/unverified: ${untestedFeatures.join(', ')}`,
      items: untestedFeatures,
    });
  }
  if (caseAudit.assertionless.length > 0) {
    blockers.push({
      code: 'EXECUTED_CASES_MISSING_ASSERTIONS',
      message: `Executed cases lack valid assertions: ${caseAudit.assertionless.join(', ')}`,
      items: caseAudit.assertionless,
    });
  }
  if (caseAudit.unverified.length > 0) {
    blockers.push({
      code: 'EXECUTED_CASES_MISSING_REPLAY_VERIFICATION',
      message: `Executed cases lack replay verification: ${caseAudit.unverified.join(', ')}`,
      items: caseAudit.unverified,
    });
  }
  if (caseAudit.publishedFailed.length > 0) {
    blockers.push({
      code: 'FAILED_CASES_IN_PUBLISHED_LIBRARY',
      message: `Failing cases must never be published to the case library: ${caseAudit.publishedFailed.join(', ')}`,
      items: caseAudit.publishedFailed,
    });
  }
  if (caseAudit.unmarkedFailed.length > 0) {
    blockers.push({
      code: 'UNMARKED_FAILED_CASES',
      message: `Failing cases must be explicitly marked failed or unresolved: ${caseAudit.unmarkedFailed.join(', ')}`,
      items: caseAudit.unmarkedFailed,
    });
  }
  if (unmarkedPermission.length > 0) {
    blockers.push({
      code: 'UNMARKED_PERMISSION_BLOCKERS',
      message: `Insufficient-permission items must be explicitly marked blocked: ${unmarkedPermission.join(', ')}`,
      items: unmarkedPermission,
    });
  }

  const canComplete = blockers.length === 0;
  return {
    can_complete: canComplete,
    allowed: canComplete,
    blockers,
    summary: {
      untested_features: untestedFeatures,
      assertionless_cases: caseAudit.assertionless,
      unverified_cases: caseAudit.unverified,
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
