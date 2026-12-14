// Strict independent evidence model for test execution, assertion verification, and cold-start replay.
// CRITICAL RULES:
// 1. NEVER infer assertions_passed > 0 or cold_replay = true from status === 'Pass' or static expected prose.
// 2. Passing execution without verified assertions (assertions_total === 0 or assertions_passed < assertions_total)
//    downgrades execution to 'unverified' with assertion_verified = false and evidence_complete = false.
// 3. Stale evidence (upgraded design_version or mismatched case_content_hash) is flagged stale_evidence = true
//    and can NEVER prove the current case passed or completed cold replay.
// 4. Failed cases count in execution_coverage, NEVER in pass_rate.

import { isRecord, sha256, stableJson } from '../files.mjs';

const COLD_REPLAY_TRIGGERS = new Set([
  'cold_replay',
  'candidate_verify',
  'verify',
  'regression',
  'schedule',
]);

const COLD_REPLAY_MODES = new Set([
  'cold_replay',
  'model_free_replay',
  'deterministic_replay',
]);

const TRANSIENT_BINDING_KEYS = new Set([
  'expected_case_content_hash',
  'bound_case_content_hash',
  'candidate_hash',
  'bound_case_id',
  'planned_links',
]);

function cleanText(value) {
  return String(value ?? '').trim();
}

function toStringList(raw) {
  if (typeof raw === 'string') {
    const text = cleanText(raw);
    return text ? [text] : [];
  }
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const text = cleanText(item);
    if (text) out.push(text);
  }
  return out;
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function finiteNonNegInt(value) {
  const num = finiteNumber(value);
  if (num === null || num < 0) return null;
  return Math.trunc(num);
}

function parseDetail(execResult) {
  const raw = execResult?.detail;
  if (isRecord(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function isConcreteCaseDefinition(caseItem) {
  if (!isRecord(caseItem)) return false;
  const kind = cleanText(caseItem.kind).toLowerCase();
  if (kind === 'scenario') return false;
  if (kind === 'ui' || kind === 'api' || kind === 'native') return true;
  return Boolean(
    caseItem.schema_version
    || isRecord(caseItem.extensions?.automation)
    || (cleanText(caseItem.method) && cleanText(caseItem.path)),
  );
}

function isCrossBoundPlanItem(caseItem, execResult, detail) {
  if (!isRecord(caseItem)) return false;
  if (cleanText(caseItem.kind).toLowerCase() === 'scenario') return true;
  const itemId = cleanText(caseItem.id ?? caseItem.case_id);
  const boundId = cleanText(
    caseItem.bound_case_id ?? execResult?.bound_case_id ?? execResult?.case_id ?? detail?.case_id,
  );
  return Boolean(itemId && boundId && itemId !== boundId);
}

function stripTransientBindingFields(caseItem) {
  let hasTransient = false;
  for (const key of TRANSIENT_BINDING_KEYS) {
    if (Object.hasOwn(caseItem, key)) {
      hasTransient = true;
      break;
    }
  }
  if (!hasTransient) return caseItem;
  const copy = {};
  for (const [k, v] of Object.entries(caseItem)) {
    if (!TRANSIENT_BINDING_KEYS.has(k)) copy[k] = v;
  }
  return copy;
}

function computeConcreteCaseHash(caseItem) {
  if (!isConcreteCaseDefinition(caseItem)) return '';
  try {
    return sha256(Buffer.from(stableJson(stripTransientBindingFields(caseItem)), 'utf8'));
  } catch {
    return '';
  }
}

function resolveExpectedCaseHash(caseItem, execResult, detail, replayResult) {
  const replayRec = isRecord(replayResult) ? replayResult : null;
  const explicitCandidates = [
    execResult?.expected_case_content_hash,
    execResult?.bound_case_content_hash,
    execResult?.candidate_hash,
    detail?.expected_case_content_hash,
    detail?.bound_case_content_hash,
    detail?.candidate_hash,
    replayRec?.expected_case_content_hash,
    replayRec?.bound_case_content_hash,
    replayRec?.candidate_hash,
    caseItem?.expected_case_content_hash,
    caseItem?.bound_case_content_hash,
    caseItem?.candidate_hash,
    caseItem?.extensions?.design_binding?.candidate_hash,
    caseItem?.case_content_hash,
    caseItem?.content_hash,
  ];
  for (const candidate of explicitCandidates) {
    const hash = cleanText(candidate);
    if (hash) return hash;
  }
  if (isCrossBoundPlanItem(caseItem, execResult, detail)) return '';
  return computeConcreteCaseHash(caseItem);
}

export function normalizeExecutionStatus(raw) {
  const text = cleanText(raw).toLowerCase();
  if (!text) return 'not_run';
  if (/^(?:pass|passed|ok|success|通过|成功)$/.test(text)) return 'pass';
  if (/^(?:fail|failed|error|failure|失败|异常)$/.test(text)) return 'fail';
  if (/^(?:blocked|block|permission_denied|forbidden|unauthorized|cancelled|canceled|阻塞|无权限|受阻|已取消)$/.test(text)) {
    return 'blocked';
  }
  if (/^(?:unverified|missing_evidence|pending_verification|stale|未验证|待验证|证据缺失|证据过期)$/.test(text)) {
    return 'unverified';
  }
  if (/^(?:not_run|notrun|pending|skipped|unexecuted|未执行|跳过)$/.test(text)) return 'not_run';
  if (/fail|失败/.test(text)) return 'fail';
  if (/block|阻塞|无权限|受阻/.test(text)) return 'blocked';
  if (/pass|通过/.test(text)) return 'pass';
  return 'unverified';
}

export function toCanonicalExecutionLabel(status) {
  if (status === 'pass') return 'passed';
  if (status === 'fail') return 'failed';
  if (status === 'blocked') return 'blocked';
  if (status === 'unverified') return 'unverified';
  return 'not_run';
}

export function isExecutedStatus(status) {
  return status === 'pass' || status === 'fail';
}

function nonCompletedExecText(value) {
  const text = cleanText(value);
  return text.toLowerCase() === 'completed' ? '' : text;
}

function resolveRawExecutionStatus(caseItem, execResult, detail) {
  if (!isRecord(execResult)) {
    return normalizeExecutionStatus(caseItem?.execution_status ?? '');
  }
  const primary = nonCompletedExecText(execResult.execution)
    || cleanText(execResult.status)
    || cleanText(execResult.business_status)
    || nonCompletedExecText(detail?.execution)
    || cleanText(detail?.status)
    || cleanText(detail?.business_status);
  if (primary) return normalizeExecutionStatus(primary);
  const completedFlag = cleanText(execResult.execution).toLowerCase() === 'completed'
    || cleanText(detail?.execution).toLowerCase() === 'completed';
  if (completedFlag) {
    const total = finiteNonNegInt(execResult.assertions_total ?? detail?.assertions_total);
    const passed = finiteNonNegInt(execResult.assertions_passed ?? detail?.assertions_passed);
    if (total !== null && total > 0 && passed !== null) {
      return passed === total ? 'pass' : 'fail';
    }
  }
  return 'not_run';
}

function checkVersionMismatch(caseVer, candidateVer) {
  return caseVer !== null && candidateVer !== null && caseVer > candidateVer;
}

export function isStaleCaseEvidence(caseItem, execResult = null, replayResult = null) {
  const detail = parseDetail(execResult);
  if (execResult?.stale_evidence === true || detail?.stale_evidence === true || replayResult?.stale_evidence === true) {
    return true;
  }
  const caseDesignVer = finiteNumber(caseItem?.design_version);
  const execDesignVer = finiteNumber(execResult?.design_version ?? detail?.design_version);
  const replayDesignVer = isRecord(replayResult) ? finiteNumber(replayResult.design_version) : null;
  if (checkVersionMismatch(caseDesignVer, execDesignVer) || checkVersionMismatch(caseDesignVer, replayDesignVer)) {
    return true;
  }
  if (!isCrossBoundPlanItem(caseItem, execResult, detail)) {
    const caseRev = finiteNumber(caseItem?.revision);
    const execRev = finiteNumber(execResult?.case_revision ?? detail?.case_revision);
    if (checkVersionMismatch(caseRev, execRev)) {
      return true;
    }
  }
  const evHash = cleanText(
    execResult?.case_content_hash ?? detail?.case_content_hash ?? (isRecord(replayResult) ? replayResult.case_content_hash : ''),
  );
  if (!evHash) return false;
  const expectedHash = resolveExpectedCaseHash(caseItem, execResult, detail, replayResult);
  return Boolean(expectedHash && evHash !== expectedHash);
}

function countMapKeys(obj) {
  return isRecord(obj) ? Object.keys(obj).length : 0;
}

function countBodyContainsEntries(val) {
  if (Array.isArray(val)) return val.length;
  return typeof val === 'string' && val.length > 0 ? 1 : 0;
}

const API_RULE_KEYS = new Set([
  'status',
  'header_contains',
  'body_contains',
  'body_not_contains',
  'json_equals',
  'schema',
  'max_ms',
]);

function isApiRuleAssertionObject(rules) {
  if (!isRecord(rules)) return false;
  for (const key of Object.keys(rules)) {
    if (API_RULE_KEYS.has(key)) return true;
  }
  return false;
}

function countApiRuleObjectChecks(rules) {
  if (!isRecord(rules)) return 0;
  const statusCount = Number(Object.hasOwn(rules, 'status') && rules.status !== null && rules.status !== undefined);
  const schemaCount = Number(Object.hasOwn(rules, 'schema') && rules.schema !== null && rules.schema !== undefined);
  const maxMsCount = Number(Object.hasOwn(rules, 'max_ms') && rules.max_ms !== null && rules.max_ms !== undefined);
  const bodyNotCount = Array.isArray(rules.body_not_contains) ? rules.body_not_contains.length : 0;
  return statusCount
    + countMapKeys(rules.header_contains)
    + countBodyContainsEntries(rules.body_contains)
    + bodyNotCount
    + countMapKeys(rules.json_equals)
    + schemaCount
    + maxMsCount;
}

function countPrimaryAssertionField(caseItem) {
  if (Array.isArray(caseItem.assertions)) return caseItem.assertions.length;
  if (isRecord(caseItem.assertions)) {
    if (caseItem.kind === 'api' || isApiRuleAssertionObject(caseItem.assertions)) {
      return countApiRuleObjectChecks(caseItem.assertions);
    }
    return Object.keys(caseItem.assertions).length;
  }
  if (caseItem.kind === 'api') {
    if (Array.isArray(caseItem.expect)) return caseItem.expect.length;
    if (isRecord(caseItem.expect)) return countApiRuleObjectChecks(caseItem.expect);
  }
  return 0;
}

function countDeclaredAssertions(caseItem) {
  if (!isRecord(caseItem)) return 0;
  let count = countPrimaryAssertionField(caseItem);
  const auto = caseItem.extensions?.automation;
  if (Array.isArray(auto?.assertions)) count += auto.assertions.length;
  if (Array.isArray(auto?.actions)) {
    count += auto.actions.filter(
      (s) => isRecord(s) && (Object.hasOwn(s, 'assertion') || isRecord(s.expect)),
    ).length;
  }
  return count;
}

function countDeclaredActions(caseItem) {
  if (!isRecord(caseItem)) return 0;
  const auto = caseItem.extensions?.automation;
  if (Array.isArray(auto?.actions)) {
    return auto.actions.filter((s) => isRecord(s) && !Object.hasOwn(s, 'assertion')).length;
  }
  if (caseItem.kind === 'api') return 1;
  return 0;
}

function isVerifiedDeduplicatedWrite(execResult, detail) {
  const src = detail ?? execResult;
  return Boolean(
    src?.write_deduplicated === true
    && src?.business_verified === true
    && src?.business_status === 'Pass',
  );
}

function extractExplicitActionCounts(execResult, detail) {
  const rawTotal = finiteNonNegInt(execResult?.actions_total ?? detail?.actions_total);
  const rawVerified = finiteNonNegInt(execResult?.actions_verified ?? detail?.actions_verified);
  if (rawTotal === null && rawVerified === null) return null;
  const total = rawTotal ?? rawVerified ?? 0;
  if (total > 0 && (rawVerified ?? 0) === 0 && isVerifiedDeduplicatedWrite(execResult, detail)) {
    return { actions_total: total, actions_verified: total, explicit: true };
  }
  return { actions_total: total, actions_verified: Math.min(total, rawVerified ?? 0), explicit: true };
}

function extractActionEvidence(caseItem, execResult, detail) {
  const explicit = extractExplicitActionCounts(execResult, detail);
  if (explicit) return explicit;
  if (Array.isArray(detail?.steps)) {
    const actionSteps = detail.steps.filter((s) => isRecord(s) && !s.check && s.status !== 'definition_only');
    if (actionSteps.length > 0) {
      const verified = actionSteps.filter((s) => s.status === 'done' || s.status === 'pass' || s.passed === true).length;
      return { actions_total: actionSteps.length, actions_verified: verified, explicit: true };
    }
  }
  const reqObj = detail?.request ?? execResult?.request;
  const respObj = detail?.response ?? execResult?.response;
  if (isRecord(reqObj) || isRecord(respObj)) {
    const verified = isRecord(respObj) && typeof respObj.status === 'number' ? 1 : 0;
    return { actions_total: 1, actions_verified: verified, explicit: true };
  }
  return { actions_total: countDeclaredActions(caseItem), actions_verified: 0, explicit: false };
}

function extractJudgedAssertionRows(execResult, detail) {
  const arr = Array.isArray(detail?.assertions)
    ? detail.assertions
    : (Array.isArray(execResult?.assertions) ? execResult.assertions : null);
  if (!Array.isArray(arr)) return null;
  const judged = arr.filter((item) => isRecord(item) && typeof item.passed === 'boolean');
  return judged.length > 0 ? judged : [];
}

function isAssertionCountVerified(total, passed, rawStatus, invalid) {
  if (invalid || total <= 0) return false;
  return rawStatus === 'pass' ? passed === total : rawStatus === 'fail';
}

function countVerifiedPostconditions(execResult, detail) {
  const rows = Array.isArray(detail?.postcondition_results)
    ? detail.postcondition_results
    : (Array.isArray(execResult?.postcondition_results) ? execResult.postcondition_results : null);
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  let verifiedCount = 0;
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const rowDetail = parseDetail(row);
    const bStatus = cleanText(rowDetail?.business_status ?? row.business_status);
    if (row.status === 'Pass' && (bStatus === 'Pass' || rowDetail?.evidence_complete === true)) {
      verifiedCount += 1;
    }
  }
  return verifiedCount;
}

function hasTrustedPostconditionOrBoolAssertion(execResult, detail, judgedRows) {
  if (execResult?.assertion_verified === true && detail === null && judgedRows === null) return true;
  const src = detail ?? execResult;
  return Boolean(
    src?.business_verified === true
    && src?.business_status === 'Pass'
    && countVerifiedPostconditions(execResult, detail) > 0,
  );
}

function assertionEvidenceFromExplicitCounts(declared, execResult, detail, rawStatus, invalid) {
  const rawTotal = finiteNonNegInt(execResult?.assertions_total ?? detail?.assertions_total);
  const rawPassed = finiteNonNegInt(execResult?.assertions_passed ?? detail?.assertions_passed);
  if (rawTotal === null && rawPassed === null) return null;
  const total = Math.max(declared, rawTotal ?? 0);
  let passed = Math.min(total, rawPassed ?? 0);
  if (passed < total) {
    const postPassed = countVerifiedPostconditions(execResult, detail);
    if (postPassed > 0 && passed + postPassed === total) {
      passed = total;
    }
  }
  return {
    assertions_total: total,
    assertions_passed: passed,
    assertion_verified: isAssertionCountVerified(total, passed, rawStatus, invalid),
  };
}

function extractAssertionEvidence(caseItem, execResult, detail, rawStatus, stale) {
  const declared = countDeclaredAssertions(caseItem);
  const invalid = stale || execResult?.evidence_valid === false;
  const explicit = assertionEvidenceFromExplicitCounts(declared, execResult, detail, rawStatus, invalid);
  if (explicit) return explicit;

  const judgedRows = extractJudgedAssertionRows(execResult, detail);
  if (judgedRows?.length) {
    const total = Math.max(declared, judgedRows.length);
    const passed = judgedRows.filter((item) => item.passed === true).length;
    const unverifiedFlag = Boolean(
      execResult?.execution_only_pass
      || detail?.execution_only_pass
      || execResult?.business_status === 'Unverified'
      || detail?.business_status === 'Unverified',
    );
    return {
      assertions_total: total,
      assertions_passed: passed,
      assertion_verified: isAssertionCountVerified(total, passed, rawStatus, invalid || unverifiedFlag),
    };
  }

  if (hasTrustedPostconditionOrBoolAssertion(execResult, detail, judgedRows)) {
    const postCount = countVerifiedPostconditions(execResult, detail);
    const total = Math.max(1, declared, postCount);
    const passed = rawStatus === 'pass' ? total : 0;
    return {
      assertions_total: total,
      assertions_passed: passed,
      assertion_verified: !invalid && (rawStatus === 'pass' || rawStatus === 'fail'),
    };
  }

  return { assertions_total: declared, assertions_passed: 0, assertion_verified: false };
}

export function evaluateAssertionVerification(caseItem, execResult, executionStatus = null) {
  if (!isRecord(execResult)) return false;
  if (execResult.assertion_verified === false) return false;
  const detail = parseDetail(execResult);
  const stale = isStaleCaseEvidence(caseItem, execResult);
  const rawStatus = executionStatus
    ? normalizeExecutionStatus(executionStatus)
    : resolveRawExecutionStatus(caseItem, execResult, detail);
  if (!isExecutedStatus(rawStatus)) return false;
  return extractAssertionEvidence(caseItem, execResult, detail, rawStatus, stale).assertion_verified;
}

function hasColdModeOrTrigger(source, fallbackDetail = null) {
  if (!isRecord(source)) return false;
  const mode = cleanText(source.mode ?? source.execution_strategy ?? fallbackDetail?.mode ?? fallbackDetail?.execution_strategy).toLowerCase();
  const trigger = cleanText(source.run_trigger ?? source.trigger ?? fallbackDetail?.trigger).toLowerCase();
  return COLD_REPLAY_MODES.has(mode) || COLD_REPLAY_TRIGGERS.has(trigger);
}

function hasPositiveReplayObjectSignal(replayResult) {
  if (replayResult === true) return true;
  if (!isRecord(replayResult)) return false;
  if (replayResult.cold_replay === true || replayResult.cold_replay_passed === true || replayResult.verified === true) {
    return true;
  }
  return hasColdModeOrTrigger(replayResult);
}

function isColdReplayFieldVerified(val) {
  if (val === true) return true;
  if (typeof val === 'string') {
    const clean = val.trim().toLowerCase();
    return clean === 'passed' || clean === 'verified' || clean === 'true';
  }
  return false;
}

function isExplicitlyReusedOrNonCold(replayResult, execResult, detail) {
  if (replayResult === false || detail?.reused === true || execResult?.reused === true) return true;
  const statusFields = [execResult?.cold_replay_status, detail?.cold_replay_status];
  if (statusFields.some((s) => cleanText(s).toLowerCase() === 'reused')) return true;
  return execResult?.cold_replay === false || detail?.cold_replay === false;
}

function hasPositiveColdReplaySignal(replayResult, execResult, detail) {
  if (isExplicitlyReusedOrNonCold(replayResult, execResult, detail)) {
    return false;
  }
  if (
    isColdReplayFieldVerified(execResult?.cold_replay)
    || isColdReplayFieldVerified(detail?.cold_replay)
    || isColdReplayFieldVerified(execResult?.cold_replay_status)
    || isColdReplayFieldVerified(detail?.cold_replay_status)
    || detail?.cold_start === true
  ) {
    return true;
  }
  return hasPositiveReplayObjectSignal(replayResult) || hasColdModeOrTrigger(execResult, detail);
}

function isExplicitReplayFailure(replayResult, execResult, detail) {
  const coldStatus = cleanText(execResult?.cold_replay_status ?? detail?.cold_replay_status).toLowerCase();
  if (coldStatus === 'failed') return true;
  if (execResult?.cold_replay === false && resolveRawExecutionStatus(null, execResult, detail) === 'fail') {
    return true;
  }
  if (detail?.cold_replay === false) return false;
  if (typeof replayResult === 'string') return normalizeExecutionStatus(replayResult) === 'fail';
  if (isRecord(replayResult)) {
    return normalizeExecutionStatus(replayResult.execution ?? replayResult.status) === 'fail';
  }
  return false;
}

function makeReplayVerdict(status, { automatable = true, verified = false, stale = false } = {}) {
  return {
    automatable,
    cold_replay: verified,
    replay_status: status,
    replay_verified: verified,
    stale_evidence: stale,
  };
}

function checkReplayExecutionAssertions(caseItem, execResult, detail) {
  if (!isRecord(execResult)) return null;
  const rawStatus = resolveRawExecutionStatus(caseItem, execResult, detail);
  const assertionEval = extractAssertionEvidence(caseItem, execResult, detail, rawStatus, false);
  if (rawStatus !== 'pass' || !assertionEval.assertion_verified) {
    return makeReplayVerdict(rawStatus === 'fail' ? 'failed' : 'unverified');
  }
  return null;
}

export function evaluateReplayEvidence(caseItem, replayResult = null, execResult = null) {
  if (caseItem?.automatable === false || caseItem?.manual_only === true) {
    return makeReplayVerdict('not_automatable', { automatable: false });
  }
  if (isStaleCaseEvidence(caseItem, execResult, replayResult)) {
    return makeReplayVerdict('stale', { stale: true });
  }
  if (execResult?.evidence_valid === false) {
    return makeReplayVerdict('unverified');
  }
  const detail = parseDetail(execResult);
  if (isExplicitReplayFailure(replayResult, execResult, detail)) {
    return makeReplayVerdict('failed');
  }
  if (!hasPositiveColdReplaySignal(replayResult, execResult, detail)) {
    return makeReplayVerdict('not_replayed');
  }
  return checkReplayExecutionAssertions(caseItem, execResult, detail)
    || makeReplayVerdict('verified', { verified: true });
}

function resolveDesignVersion(caseItem, execResult, detail) {
  const fromEv = finiteNonNegInt(execResult?.design_version ?? detail?.design_version ?? execResult?.case_revision);
  if (fromEv !== null && fromEv > 0) return fromEv;
  const fromCase = finiteNonNegInt(caseItem?.design_version ?? caseItem?.extensions?.design_version ?? caseItem?.revision);
  return fromCase !== null && fromCase > 0 ? fromCase : 1;
}

function computePassDowngradeReason(rawStatus, stale, execResult, assertionInfo, actionInfo) {
  if (rawStatus !== 'pass') return '';
  if (stale) return '用例定义已升版或哈希变化，旧版本通过证据已过期';
  if (execResult?.evidence_valid === false) return '执行证据校验无效';
  if (!assertionInfo.assertion_verified) {
    return assertionInfo.assertions_total === 0
      ? '缺少独立断言执行记录（assertions_total = 0）'
      : `断言未全部验证通过（${assertionInfo.assertions_passed}/${assertionInfo.assertions_total}）`;
  }
  if (actionInfo.explicit && actionInfo.actions_total > 0 && actionInfo.actions_verified < actionInfo.actions_total) {
    return `步骤动作未完整验证（${actionInfo.actions_verified}/${actionInfo.actions_total}）`;
  }
  return '';
}

function hasExplicitIncompleteFlag(execResult, detail) {
  if (execResult?.evidence_valid === false) return true;
  if (isVerifiedDeduplicatedWrite(execResult, detail)) return false;
  return execResult?.evidence_complete === false || detail?.evidence_complete === false;
}

function isStructuredEvidenceComplete({ stale, execResult, detail, finalStatus, actionInfo, assertionInfo, replayEval, coldReplay }) {
  if (stale || finalStatus !== 'pass' || hasExplicitIncompleteFlag(execResult, detail)) {
    return false;
  }
  const actionsComplete = actionInfo.actions_verified === actionInfo.actions_total;
  const assertionsComplete = assertionInfo.assertion_verified
    && assertionInfo.assertions_total > 0
    && assertionInfo.assertions_passed === assertionInfo.assertions_total;
  return Boolean(actionsComplete && assertionsComplete && (!replayEval.automatable || coldReplay));
}

export function buildStructuredEvidence(caseItem, execResult = null, replayResult = null, fallbackId = 'TC-001') {
  const caseId = cleanText(caseItem?.id ?? caseItem?.case_id ?? execResult?.case_id) || fallbackId;
  const detail = parseDetail(execResult);
  const stale = isStaleCaseEvidence(caseItem, execResult, replayResult);
  const rawStatus = resolveRawExecutionStatus(caseItem, execResult, detail);

  const actionInfo = extractActionEvidence(caseItem, execResult, detail);
  const assertionInfo = extractAssertionEvidence(caseItem, execResult, detail, rawStatus, stale);
  const downgradeReason = computePassDowngradeReason(rawStatus, stale, execResult, assertionInfo, actionInfo);
  const finalStatus = downgradeReason ? 'unverified' : rawStatus;

  const replayEval = evaluateReplayEvidence(caseItem, replayResult, execResult);
  const coldReplay = finalStatus === 'pass' && replayEval.cold_replay;
  const evidenceComplete = isStructuredEvidenceComplete({
    stale, execResult, detail, finalStatus, actionInfo, assertionInfo, replayEval, coldReplay,
  });

  return {
    structured: {
      case_id: caseId,
      design_version: resolveDesignVersion(caseItem, execResult, detail),
      execution: toCanonicalExecutionLabel(finalStatus),
      actions_total: actionInfo.actions_total,
      actions_verified: actionInfo.actions_verified,
      assertions_total: assertionInfo.assertions_total,
      assertions_passed: assertionInfo.assertions_passed,
      cold_replay: coldReplay,
      evidence_complete: evidenceComplete,
    },
    execution_status: finalStatus,
    raw_execution_status: rawStatus,
    stale_evidence: stale,
    downgrade_reason: downgradeReason,
    has_assertions: countDeclaredAssertions(caseItem) > 0 || assertionInfo.assertions_total > 0,
    assertion_verified: finalStatus === 'unverified' ? false : assertionInfo.assertion_verified,
    automatable: replayEval.automatable,
    replay_status: coldReplay ? 'verified' : (stale ? 'stale' : replayEval.replay_status),
    replay_verified: coldReplay,
  };
}

function wrapIndexedEntry(val) {
  return typeof val === 'string' ? { status: val } : val;
}

function indexArrayByCaseId(list, map) {
  for (const item of list) {
    if (!isRecord(item)) continue;
    const cid = cleanText(item.case_id ?? item.id);
    if (cid) map.set(cid, item);
  }
}

function indexByCaseId(source) {
  const map = new Map();
  if (!source) return map;
  if (Array.isArray(source)) {
    indexArrayByCaseId(source, map);
    return map;
  }
  const entries = source instanceof Map ? source.entries() : (isRecord(source) ? Object.entries(source) : []);
  for (const [k, v] of entries) {
    map.set(String(k), wrapIndexedEntry(v));
  }
  return map;
}

function summarizeText(value) {
  if (Array.isArray(value)) return value.map(cleanText).filter(Boolean).join('; ');
  if (isRecord(value)) return JSON.stringify(value);
  return cleanText(value);
}

function addToIndex(indexMap, key, value) {
  if (!key) return;
  if (!indexMap.has(key)) indexMap.set(key, []);
  indexMap.get(key).push(value);
}

function computePassRate(passed, failed) {
  const judged = passed + failed;
  return {
    rate: judged > 0 ? Number((passed / judged).toFixed(4)) : null,
    passed,
    failed,
    judged,
  };
}

function canonFeatureLookupKey(value) {
  return cleanText(value)
    .toUpperCase()
    .replace(/[^\p{L}\p{N}.]+/gu, '_')
    .replace(/^_+|_+$/g, '');
}

function unionStringLists(...sources) {
  const out = [];
  const seen = new Set();
  for (const src of sources) {
    const list = Array.isArray(src) ? toStringList(src) : (cleanText(src) ? [cleanText(src)] : []);
    for (const item of list) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

function collectKnownIds(obligations) {
  const features = new Set();
  for (const f of obligations?.features || []) {
    if (!f?.feature_id) continue;
    features.add(f.feature_id);
    const cKey = canonFeatureLookupKey(f.feature_id);
    if (cKey) features.add(cKey);
  }
  const scenarios = new Set((obligations?.scenarios || []).map((s) => s.scenario_id));
  return { features, scenarios };
}

function createEvidenceBuckets() {
  return {
    executed: [],
    passed: [],
    failed: [],
    blocked: [],
    unverified: [],
    not_run: [],
    assertion_verified: [],
    assertionless: [],
    automatable: [],
    replay_verified: [],
    evidence_complete: [],
    stale_evidence: [],
    excluded: [],
    unknown_scope: [],
  };
}

const RECORD_BUCKET_FLAGS = [
  ['executed', 'executed'],
  ['passed', 'passed'],
  ['failed', 'failed'],
  ['blocked', 'blocked'],
  ['unverified', 'unverified'],
  ['automatable', 'automatable'],
  ['replay_verified', 'replay_verified'],
  ['evidence_complete', 'evidence_complete'],
  ['stale_evidence', 'stale_evidence'],
];

function pushRecordToBuckets(buckets, record) {
  if (record.out_of_scope) {
    buckets.excluded.push(record);
    return;
  }
  for (const [prop, bucket] of RECORD_BUCKET_FLAGS) {
    if (record[prop]) buckets[bucket].push(record);
  }
  if (record.execution_status === 'not_run') buckets.not_run.push(record);
  if (record.executed && record.assertion_verified) buckets.assertion_verified.push(record);
  if ((record.executed || record.unverified) && !record.assertion_verified) buckets.assertionless.push(record);
}

function extractCaseCoverageLinks(item) {
  const ext = isRecord(item.extensions) ? item.extensions : {};
  const binding = isRecord(ext.design_binding) ? ext.design_binding : {};
  const planned = isRecord(item.planned_links) ? item.planned_links : {};
  const scenarioIds = unionStringLists(
    item.covers,
    item.scenarios,
    item.scenario,
    item.scenario_id,
    ext.covers,
    ext.scenario_id,
    binding.covers,
    binding.scenario_id,
    planned.covers,
    planned.scenario_id,
  );
  const inferredBoundaryIds = scenarioIds.filter(
    (token) => token.startsWith('B:') || token.includes(':B:') || token.endsWith(':边界'),
  );
  const inferredEqIds = scenarioIds.filter(
    (token) => token.startsWith('EQ:') || token.includes(':EQ:'),
  );
  return {
    feature_id: cleanText(item.feature_id ?? ext.feature_id ?? binding.feature_id ?? planned.feature_id),
    scenario_ids: scenarioIds,
    boundary_ids: unionStringLists(item.boundary_ids, item.boundary_id, ext.boundary_ids, binding.boundary_ids, planned.boundary_ids, inferredBoundaryIds),
    equivalence_ids: unionStringLists(item.equivalence_ids, item.equivalence_id, ext.equivalence_ids, binding.equivalence_ids, planned.equivalence_ids, inferredEqIds),
    requirement_ids: unionStringLists(item.requirement_ids, item.requirement_id, ext.requirement_ids, binding.requirement_ids, planned.requirement_ids),
    method: cleanText(item.method ?? item.design_method ?? ext.method),
    out_of_scope: Boolean(item.out_of_scope || ext.out_of_scope),
  };
}

function buildCollectedCaseRecord(item, caseId, execResult, evaluated) {
  const { structured } = evaluated;
  const execStatus = evaluated.execution_status;
  const baseReason = cleanText(execResult?.blocked_reason ?? execResult?.reason ?? item.reason);
  const links = extractCaseCoverageLinks(item);
  return {
    ...structured,
    ...links,
    title: cleanText(item.title) || caseId,
    input: summarizeText(item.input ?? item.inputs ?? item.test_data),
    expected: summarizeText(item.expected),
    execution_status: execStatus,
    executed: isExecutedStatus(execStatus),
    passed: execStatus === 'pass',
    failed: execStatus === 'fail',
    blocked: execStatus === 'blocked',
    unverified: execStatus === 'unverified',
    stale_evidence: evaluated.stale_evidence,
    has_assertions: evaluated.has_assertions,
    assertion_verified: evaluated.assertion_verified,
    automatable: evaluated.automatable,
    replay_status: evaluated.replay_status,
    replay_verified: evaluated.replay_verified,
    structured_evidence: structured,
    reason: baseReason || evaluated.downgrade_reason,
  };
}

function indexCollectedRecord(record, indexes) {
  indexes.byCaseId.set(record.case_id, record);
  addToIndex(indexes.byFeatureId, record.feature_id, record);
  const canonFid = canonFeatureLookupKey(record.feature_id);
  if (canonFid && canonFid !== record.feature_id) {
    addToIndex(indexes.byFeatureId, canonFid, record);
  }
  for (const sid of record.scenario_ids) addToIndex(indexes.byScenarioId, sid, record);
  for (const bid of record.boundary_ids) addToIndex(indexes.byBoundaryId, bid, record);
  for (const eqId of record.equivalence_ids) addToIndex(indexes.byEquivalenceId, eqId, record);
  for (const reqId of record.requirement_ids) addToIndex(indexes.byRequirementId, reqId, record);
}

function recordUnmappedCaseIfNeeded(record, obligations, known, buckets) {
  if (!obligations || record.out_of_scope) return;
  const mapsToScenario = record.scenario_ids.some((sid) => known.scenarios.has(sid));
  const canonFid = canonFeatureLookupKey(record.feature_id);
  const mapsToFeature = Boolean(record.feature_id) && (known.features.has(record.feature_id) || (canonFid && known.features.has(canonFid)));
  if (!mapsToScenario && !mapsToFeature) {
    buckets.unknown_scope.push({
      kind: 'unmapped_case',
      case_id: record.case_id,
      label: `${record.case_id}(${record.title})`,
      reason: '用例未关联到已登记的功能点或场景义务',
    });
  }
}

export function collectEvidence({ cases = [], executions = null, replays = null, obligations = null } = {}) {
  const execMap = indexByCaseId(executions);
  const replayMap = indexByCaseId(replays);
  const known = collectKnownIds(obligations);
  const caseEvidence = [];
  const structuredList = [];
  const indexes = {
    byCaseId: new Map(),
    byScenarioId: new Map(),
    byFeatureId: new Map(),
    byBoundaryId: new Map(),
    byEquivalenceId: new Map(),
    byRequirementId: new Map(),
  };
  const buckets = createEvidenceBuckets();
  const list = Array.isArray(cases) ? cases : [];

  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!isRecord(item)) continue;
    const caseId = cleanText(item.id ?? item.case_id) || `TC-${String(i + 1).padStart(3, '0')}`;
    const execResult = execMap.get(caseId) || null;
    const replayResult = replayMap.get(caseId) ?? execResult?.replay ?? null;
    const evaluated = buildStructuredEvidence(item, execResult, replayResult, caseId);
    const record = buildCollectedCaseRecord(item, caseId, execResult, evaluated);

    caseEvidence.push(record);
    structuredList.push(evaluated.structured);
    indexCollectedRecord(record, indexes);
    pushRecordToBuckets(buckets, record);
    recordUnmappedCaseIfNeeded(record, obligations, known, buckets);
  }
  const { byCaseId, byScenarioId, byFeatureId, byBoundaryId, byEquivalenceId, byRequirementId } = indexes;

  return {
    cases: caseEvidence,
    structured: structuredList,
    byCaseId,
    byScenarioId,
    byFeatureId,
    byBoundaryId,
    byEquivalenceId,
    byRequirementId,
    buckets,
    pass_rate: computePassRate(buckets.passed.length, buckets.failed.length),
  };
}
