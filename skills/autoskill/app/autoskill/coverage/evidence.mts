// Strict independent evidence model for test execution, assertion verification, and cold-start replay.
// CRITICAL RULES:
// 1. NEVER infer assertions_passed > 0 or cold_replay = true from status === 'Pass' or static expected prose.
// 2. Passing execution without verified assertions (assertions_total === 0 or assertions_passed < assertions_total)
//    downgrades execution to 'unverified' with assertion_verified = false and evidence_complete = false.
// 3. Stale evidence (upgraded design_version or mismatched case_content_hash) is flagged stale_evidence = true
//    and can NEVER prove the current case passed or completed cold replay.
// 4. Failed cases count in execution_coverage, NEVER in pass_rate.

import { textOrEmpty } from '../core/text.mts';
import { isRecord as isRecordRaw, sha256, stableJson } from '../files.mts';
import type { DeriveObligationsResult } from './obligations.mts';

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return isRecordRaw(value);
}

export type ExecutionStatus = 'pass' | 'fail' | 'blocked' | 'unverified' | 'not_run';
export type CanonicalExecutionLabel = 'passed' | 'failed' | 'blocked' | 'unverified' | 'not_run';

export interface StructuredEvidence {
  case_id: string;
  design_version: number;
  execution: CanonicalExecutionLabel;
  actions_total: number;
  actions_verified: number;
  assertions_total: number;
  assertions_passed: number;
  cold_replay: boolean;
  evidence_complete: boolean;
}

export interface ActionEvidence {
  actions_total: number;
  actions_verified: number;
  explicit: boolean;
}

export interface AssertionEvidence {
  assertions_total: number;
  assertions_passed: number;
  assertion_verified: boolean;
}

export interface ReplayVerdict {
  automatable: boolean;
  cold_replay: boolean;
  replay_status: string;
  replay_verified: boolean;
  stale_evidence: boolean;
}

export interface BuildStructuredEvidenceResult {
  structured: StructuredEvidence;
  execution_status: ExecutionStatus;
  raw_execution_status: ExecutionStatus;
  stale_evidence: boolean;
  downgrade_reason: string;
  has_assertions: boolean;
  assertion_verified: boolean;
  automatable: boolean;
  replay_status: string;
  replay_verified: boolean;
}

export interface CaseCoverageLinks {
  feature_id: string;
  scenario_ids: string[];
  boundary_ids: string[];
  equivalence_ids: string[];
  requirement_ids: string[];
  method: string;
  out_of_scope: boolean;
  out_of_scope_reason?: string;
  out_of_scope_evidence?: Record<string, unknown>;
}

export interface CollectedCaseRecord extends StructuredEvidence, CaseCoverageLinks {
  title: string;
  input: string;
  expected: string;
  execution_status: ExecutionStatus;
  executed: boolean;
  passed: boolean;
  failed: boolean;
  blocked: boolean;
  unverified: boolean;
  stale_evidence: boolean;
  has_assertions: boolean;
  assertion_verified: boolean;
  automatable: boolean;
  replay_status: string;
  replay_verified: boolean;
  structured_evidence: StructuredEvidence;
  reason: string;
}

export interface UnknownScopeEntry {
  kind: string;
  case_id?: string;
  feature_id?: string;
  label: string;
  reason: string;
  source?: string;
}

export interface EvidenceBuckets {
  executed: CollectedCaseRecord[];
  passed: CollectedCaseRecord[];
  failed: CollectedCaseRecord[];
  blocked: CollectedCaseRecord[];
  unverified: CollectedCaseRecord[];
  not_run: CollectedCaseRecord[];
  assertion_verified: CollectedCaseRecord[];
  assertionless: CollectedCaseRecord[];
  automatable: CollectedCaseRecord[];
  replay_verified: CollectedCaseRecord[];
  evidence_complete: CollectedCaseRecord[];
  stale_evidence: CollectedCaseRecord[];
  excluded: CollectedCaseRecord[];
  unknown_scope: UnknownScopeEntry[];
}

export interface PassRateSummary {
  rate: number | null;
  passed: number;
  failed: number;
  judged: number;
}

export interface CollectEvidenceInput {
  cases?: unknown;
  executions?: unknown;
  replays?: unknown;
  obligations?: DeriveObligationsResult | null;
}

export interface CollectEvidenceResult {
  cases: CollectedCaseRecord[];
  structured: StructuredEvidence[];
  byCaseId: Map<string, CollectedCaseRecord>;
  byScenarioId: Map<string, CollectedCaseRecord[]>;
  byFeatureId: Map<string, CollectedCaseRecord[]>;
  byBoundaryId: Map<string, CollectedCaseRecord[]>;
  byEquivalenceId: Map<string, CollectedCaseRecord[]>;
  byRequirementId: Map<string, CollectedCaseRecord[]>;
  buckets: EvidenceBuckets;
  pass_rate: PassRateSummary;
}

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

function cleanText(value: unknown): string {
  return textOrEmpty(value).trim();
}

function toStringList(raw: unknown): string[] {
  if (typeof raw === 'string') {
    const text = cleanText(raw);
    return text ? [text] : [];
  }
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const text = cleanText(item);
    if (text) out.push(text);
  }
  return out;
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function finiteNonNegInt(value: unknown): number | null {
  const num = finiteNumber(value);
  if (num === null || num < 0) return null;
  return Math.trunc(num);
}

function parseDetail(execResult: unknown): JsonRecord | null {
  const raw = isRecord(execResult) ? execResult.detail : undefined;
  if (isRecord(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function isConcreteCaseDefinition(caseItem: unknown): caseItem is JsonRecord {
  if (!isRecord(caseItem)) return false;
  const kind = cleanText(caseItem.kind).toLowerCase();
  if (kind === 'scenario') return false;
  if (kind === 'ui' || kind === 'api' || kind === 'native') return true;
  const ext = isRecord(caseItem.extensions) ? caseItem.extensions : null;
  return Boolean(
    caseItem.schema_version
    || isRecord(ext?.automation)
    || (cleanText(caseItem.method) && cleanText(caseItem.path)),
  );
}

function isCrossBoundPlanItem(caseItem: unknown, execResult: unknown, detail: JsonRecord | null): boolean {
  if (!isRecord(caseItem)) return false;
  if (cleanText(caseItem.kind).toLowerCase() === 'scenario') return true;
  const execRec = isRecord(execResult) ? execResult : null;
  const itemId = cleanText(caseItem.id ?? caseItem.case_id);
  const boundId = cleanText(
    caseItem.bound_case_id ?? execRec?.bound_case_id ?? execRec?.case_id ?? detail?.case_id,
  );
  return Boolean(itemId && boundId && itemId !== boundId);
}

function stripTransientBindingFields(caseItem: JsonRecord): JsonRecord {
  let hasTransient = false;
  for (const key of TRANSIENT_BINDING_KEYS) {
    if (Object.hasOwn(caseItem, key)) {
      hasTransient = true;
      break;
    }
  }
  if (!hasTransient) return caseItem;
  const copy: JsonRecord = {};
  for (const [k, v] of Object.entries(caseItem)) {
    if (!TRANSIENT_BINDING_KEYS.has(k)) copy[k] = v;
  }
  return copy;
}

function computeConcreteCaseHash(caseItem: unknown): string {
  if (!isConcreteCaseDefinition(caseItem)) return '';
  try {
    return sha256(Buffer.from(stableJson(stripTransientBindingFields(caseItem)), 'utf8'));
  } catch {
    return '';
  }
}

function resolveExpectedCaseHash(
  caseItem: unknown,
  execResult: unknown,
  detail: JsonRecord | null,
  replayResult: unknown,
): string {
  const execRec = isRecord(execResult) ? execResult : null;
  const caseRec = isRecord(caseItem) ? caseItem : null;
  const caseExt = isRecord(caseRec?.extensions) ? caseRec.extensions : null;
  const designBinding = isRecord(caseExt?.design_binding) ? caseExt.design_binding : null;
  const replayRec = isRecord(replayResult) ? replayResult : null;
  const explicitCandidates: unknown[] = [
    execRec?.expected_case_content_hash,
    execRec?.bound_case_content_hash,
    execRec?.candidate_hash,
    detail?.expected_case_content_hash,
    detail?.bound_case_content_hash,
    detail?.candidate_hash,
    replayRec?.expected_case_content_hash,
    replayRec?.bound_case_content_hash,
    replayRec?.candidate_hash,
    caseRec?.expected_case_content_hash,
    caseRec?.bound_case_content_hash,
    caseRec?.candidate_hash,
    designBinding?.candidate_hash,
    caseRec?.case_content_hash,
    caseRec?.content_hash,
  ];
  for (const candidate of explicitCandidates) {
    const hash = cleanText(candidate);
    if (hash) return hash;
  }
  if (isCrossBoundPlanItem(caseItem, execResult, detail)) return '';
  return computeConcreteCaseHash(caseItem);
}

export function normalizeExecutionStatus(raw: unknown): ExecutionStatus {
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

export function toCanonicalExecutionLabel(status: ExecutionStatus): CanonicalExecutionLabel {
  if (status === 'pass') return 'passed';
  if (status === 'fail') return 'failed';
  if (status === 'blocked') return 'blocked';
  if (status === 'unverified') return 'unverified';
  return 'not_run';
}

export function isExecutedStatus(status: ExecutionStatus): boolean {
  return status === 'pass' || status === 'fail';
}

function nonCompletedExecText(value: unknown): string {
  const text = cleanText(value);
  return text.toLowerCase() === 'completed' ? '' : text;
}

function resolveRawExecutionStatus(
  caseItem: unknown,
  execResult: unknown,
  detail: JsonRecord | null,
): ExecutionStatus {
  if (!isRecord(execResult)) {
    const caseRec = isRecord(caseItem) ? caseItem : null;
    return normalizeExecutionStatus(caseRec?.execution_status ?? '');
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

function checkVersionMismatch(caseVer: number | null, candidateVer: number | null): boolean {
  return caseVer !== null && candidateVer !== null && caseVer > candidateVer;
}

function hasExplicitExpectedCaseHash(
  caseItem: unknown,
  execResult: unknown,
  detail: JsonRecord | null,
  replayResult: unknown,
): boolean {
  const execRec = isRecord(execResult) ? execResult : null;
  const caseRec = isRecord(caseItem) ? caseItem : null;
  const caseExt = isRecord(caseRec?.extensions) ? caseRec.extensions : null;
  const designBinding = isRecord(caseExt?.design_binding) ? caseExt.design_binding : null;
  const replayRec = isRecord(replayResult) ? replayResult : null;
  const candidates: unknown[] = [
    execRec?.expected_case_content_hash,
    execRec?.bound_case_content_hash,
    execRec?.candidate_hash,
    detail?.expected_case_content_hash,
    detail?.bound_case_content_hash,
    detail?.candidate_hash,
    replayRec?.expected_case_content_hash,
    replayRec?.bound_case_content_hash,
    replayRec?.candidate_hash,
    caseRec?.expected_case_content_hash,
    caseRec?.bound_case_content_hash,
    caseRec?.candidate_hash,
    designBinding?.candidate_hash,
    caseRec?.case_content_hash,
    caseRec?.content_hash,
  ];
  return candidates.some((candidate) => Boolean(cleanText(candidate)));
}

export function isStaleCaseEvidence(
  caseItem: unknown,
  execResult: unknown = null,
  replayResult: unknown = null,
): boolean {
  const execRec = isRecord(execResult) ? execResult : null;
  const replayRec = isRecord(replayResult) ? replayResult : null;
  const caseRec = isRecord(caseItem) ? caseItem : null;
  const detail = parseDetail(execResult);
  if (execRec?.stale_evidence === true || detail?.stale_evidence === true || replayRec?.stale_evidence === true) {
    return true;
  }
  const caseDesignVer = finiteNumber(caseRec?.design_version);
  const execDesignVer = finiteNumber(execRec?.design_version ?? detail?.design_version);
  const replayDesignVer = replayRec ? finiteNumber(replayRec.design_version) : null;
  if (checkVersionMismatch(caseDesignVer, execDesignVer) || checkVersionMismatch(caseDesignVer, replayDesignVer)) {
    return true;
  }
  if (!isCrossBoundPlanItem(caseItem, execResult, detail)) {
    const caseRev = finiteNumber(caseRec?.revision);
    const execRev = finiteNumber(execRec?.case_revision ?? detail?.case_revision);
    if (checkVersionMismatch(caseRev, execRev)) {
      return true;
    }
  }
  const execHash = cleanText(execRec?.case_content_hash);
  const detailHash = cleanText(detail?.case_content_hash);
  const replayHash = cleanText(replayRec?.case_content_hash);
  const expectedHash = resolveExpectedCaseHash(caseItem, execResult, detail, replayResult);
  const presentHashes = [execHash, detailHash, replayHash].filter(Boolean);
  if (presentHashes.length === 0) {
    if (hasExplicitExpectedCaseHash(caseItem, execResult, detail, replayResult)) return true;
    const explicitlyEmpty = Boolean(
      (execRec && Object.hasOwn(execRec, 'case_content_hash'))
      || (detail && Object.hasOwn(detail, 'case_content_hash'))
      || (replayRec && Object.hasOwn(replayRec, 'case_content_hash')),
    );
    return Boolean(explicitlyEmpty && expectedHash);
  }
  if (expectedHash && presentHashes.some((h) => h !== expectedHash)) {
    return true;
  }
  if (
    expectedHash
    && (
      (execRec && Object.hasOwn(execRec, 'case_content_hash') && !execHash)
      || (detail && Object.hasOwn(detail, 'case_content_hash') && !detailHash)
      || (replayRec && Object.hasOwn(replayRec, 'case_content_hash') && !replayHash)
    )
  ) {
    return true;
  }
  return false;
}

function countMapKeys(obj: unknown): number {
  return isRecord(obj) ? Object.keys(obj).length : 0;
}

function countBodyContainsEntries(val: unknown): number {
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

function isApiRuleAssertionObject(rules: unknown): boolean {
  if (!isRecord(rules)) return false;
  for (const key of Object.keys(rules)) {
    if (API_RULE_KEYS.has(key)) return true;
  }
  return false;
}

function countApiRuleObjectChecks(rules: unknown): number {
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

function countPrimaryAssertionField(caseItem: JsonRecord): number {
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

function countDeclaredAssertions(caseItem: unknown): number {
  if (!isRecord(caseItem)) return 0;
  let count = countPrimaryAssertionField(caseItem);
  const ext = isRecord(caseItem.extensions) ? caseItem.extensions : null;
  const auto = isRecord(ext?.automation) ? ext.automation : null;
  if (Array.isArray(auto?.assertions)) count += auto.assertions.length;
  if (Array.isArray(auto?.actions)) {
    count += auto.actions.filter(
      (s: unknown) => isRecord(s) && (Object.hasOwn(s, 'assertion') || isRecord(s.expect)),
    ).length;
  }
  return count;
}

function countDeclaredActions(caseItem: unknown): number {
  if (!isRecord(caseItem)) return 0;
  const ext = isRecord(caseItem.extensions) ? caseItem.extensions : null;
  const auto = isRecord(ext?.automation) ? ext.automation : null;
  if (Array.isArray(auto?.actions)) {
    return auto.actions.filter((s: unknown) => isRecord(s) && !Object.hasOwn(s, 'assertion')).length;
  }
  if (caseItem.kind === 'api') return 1;
  return 0;
}

function isVerifiedDeduplicatedWrite(execResult: unknown, detail: JsonRecord | null): boolean {
  const execRec = isRecord(execResult) ? execResult : null;
  const src = detail ?? execRec;
  return Boolean(
    src?.write_deduplicated === true
    && src?.business_verified === true
    && src?.business_status === 'Pass',
  );
}

function extractExplicitActionCounts(execResult: unknown, detail: JsonRecord | null): ActionEvidence | null {
  const execRec = isRecord(execResult) ? execResult : null;
  const rawTotal = finiteNonNegInt(execRec?.actions_total ?? detail?.actions_total);
  const rawVerified = finiteNonNegInt(execRec?.actions_verified ?? detail?.actions_verified);
  if (rawTotal === null && rawVerified === null) return null;
  const total = rawTotal ?? rawVerified ?? 0;
  if (total > 0 && (rawVerified ?? 0) === 0 && isVerifiedDeduplicatedWrite(execResult, detail)) {
    return { actions_total: total, actions_verified: total, explicit: true };
  }
  return { actions_total: total, actions_verified: Math.min(total, rawVerified ?? 0), explicit: true };
}

function extractActionEvidence(
  caseItem: unknown,
  execResult: unknown,
  detail: JsonRecord | null,
): ActionEvidence {
  const explicit = extractExplicitActionCounts(execResult, detail);
  if (explicit) return explicit;
  if (Array.isArray(detail?.steps)) {
    const actionSteps = detail.steps.filter(
      (s: unknown): s is JsonRecord => isRecord(s) && !s.check && s.status !== 'definition_only',
    );
    if (actionSteps.length > 0) {
      const verified = actionSteps.filter(
        (s) => s.status === 'done' || s.status === 'pass' || s.passed === true,
      ).length;
      return { actions_total: actionSteps.length, actions_verified: verified, explicit: true };
    }
  }
  const execRec = isRecord(execResult) ? execResult : null;
  const reqObj = detail?.request ?? execRec?.request;
  const respObj = detail?.response ?? execRec?.response;
  if (isRecord(reqObj) || isRecord(respObj)) {
    const verified = isRecord(respObj) && typeof respObj.status === 'number' ? 1 : 0;
    return { actions_total: 1, actions_verified: verified, explicit: true };
  }
  return { actions_total: countDeclaredActions(caseItem), actions_verified: 0, explicit: false };
}

function extractJudgedAssertionRows(execResult: unknown, detail: JsonRecord | null): JsonRecord[] | null {
  const execRec = isRecord(execResult) ? execResult : null;
  const arr = Array.isArray(detail?.assertions)
    ? detail.assertions
    : (Array.isArray(execRec?.assertions) ? execRec.assertions : null);
  if (!Array.isArray(arr)) return null;
  const judged = arr.filter((item: unknown): item is JsonRecord => isRecord(item) && typeof item.passed === 'boolean');
  return judged.length > 0 ? judged : [];
}

function isAssertionCountVerified(
  total: number,
  passed: number,
  rawStatus: ExecutionStatus,
  invalid: boolean,
): boolean {
  if (invalid || total <= 0) return false;
  return rawStatus === 'pass' ? passed === total : rawStatus === 'fail';
}

function countVerifiedPostconditions(execResult: unknown, detail: JsonRecord | null): number {
  const execRec = isRecord(execResult) ? execResult : null;
  const rows = Array.isArray(detail?.postcondition_results)
    ? detail.postcondition_results
    : (Array.isArray(execRec?.postcondition_results) ? execRec.postcondition_results : null);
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

function hasTrustedPostconditionOrBoolAssertion(
  execResult: unknown,
  detail: JsonRecord | null,
  judgedRows: JsonRecord[] | null,
): boolean {
  const execRec = isRecord(execResult) ? execResult : null;
  if (execRec?.assertion_verified === true && detail === null && judgedRows === null) return true;
  const src = detail ?? execRec;
  return Boolean(
    src?.business_verified === true
    && src?.business_status === 'Pass'
    && countVerifiedPostconditions(execResult, detail) > 0,
  );
}

function assertionEvidenceFromExplicitCounts(
  declared: number,
  execResult: unknown,
  detail: JsonRecord | null,
  rawStatus: ExecutionStatus,
  invalid: boolean,
): AssertionEvidence | null {
  const execRec = isRecord(execResult) ? execResult : null;
  const rawTotal = finiteNonNegInt(execRec?.assertions_total ?? detail?.assertions_total);
  const rawPassed = finiteNonNegInt(execRec?.assertions_passed ?? detail?.assertions_passed);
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

function extractAssertionEvidence(
  caseItem: unknown,
  execResult: unknown,
  detail: JsonRecord | null,
  rawStatus: ExecutionStatus,
  stale: boolean,
): AssertionEvidence {
  const execRec = isRecord(execResult) ? execResult : null;
  const declared = countDeclaredAssertions(caseItem);
  const invalid = stale || execRec?.evidence_valid === false;
  const explicit = assertionEvidenceFromExplicitCounts(declared, execResult, detail, rawStatus, invalid);
  if (explicit) return explicit;

  const judgedRows = extractJudgedAssertionRows(execResult, detail);
  if (judgedRows?.length) {
    const total = Math.max(declared, judgedRows.length);
    const passed = judgedRows.filter((item) => item.passed === true).length;
    const unverifiedFlag = Boolean(
      execRec?.execution_only_pass
      || detail?.execution_only_pass
      || execRec?.business_status === 'Unverified'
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

export function evaluateAssertionVerification(
  caseItem: unknown,
  execResult: unknown,
  executionStatus: unknown = null,
): boolean {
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

function hasColdModeOrTrigger(source: unknown, fallbackDetail: JsonRecord | null = null): boolean {
  if (!isRecord(source)) return false;
  const mode = cleanText(source.mode ?? source.execution_strategy ?? fallbackDetail?.mode ?? fallbackDetail?.execution_strategy).toLowerCase();
  const trigger = cleanText(source.run_trigger ?? source.trigger ?? fallbackDetail?.trigger).toLowerCase();
  return COLD_REPLAY_MODES.has(mode) || COLD_REPLAY_TRIGGERS.has(trigger);
}

function hasPositiveReplayObjectSignal(replayResult: unknown): boolean {
  if (replayResult === true) return true;
  if (!isRecord(replayResult)) return false;
  if (replayResult.cold_replay === true || replayResult.cold_replay_passed === true || replayResult.verified === true) {
    return true;
  }
  return hasColdModeOrTrigger(replayResult);
}

function isColdReplayFieldVerified(val: unknown): boolean {
  if (val === true) return true;
  if (typeof val === 'string') {
    const clean = val.trim().toLowerCase();
    return clean === 'passed' || clean === 'verified' || clean === 'true';
  }
  return false;
}

function isExplicitlyReusedOrNonCold(
  replayResult: unknown,
  execResult: unknown,
  detail: JsonRecord | null,
): boolean {
  const execRec = isRecord(execResult) ? execResult : null;
  if (replayResult === false || detail?.reused === true || execRec?.reused === true) return true;
  const statusFields = [execRec?.cold_replay_status, detail?.cold_replay_status];
  if (statusFields.some((s) => cleanText(s).toLowerCase() === 'reused')) return true;
  return execRec?.cold_replay === false || detail?.cold_replay === false;
}

function hasPositiveColdReplaySignal(
  replayResult: unknown,
  execResult: unknown,
  detail: JsonRecord | null,
): boolean {
  if (isExplicitlyReusedOrNonCold(replayResult, execResult, detail)) {
    return false;
  }
  const execRec = isRecord(execResult) ? execResult : null;
  if (
    isColdReplayFieldVerified(execRec?.cold_replay)
    || isColdReplayFieldVerified(detail?.cold_replay)
    || isColdReplayFieldVerified(execRec?.cold_replay_status)
    || isColdReplayFieldVerified(detail?.cold_replay_status)
    || detail?.cold_start === true
  ) {
    return true;
  }
  return hasPositiveReplayObjectSignal(replayResult) || hasColdModeOrTrigger(execResult, detail);
}

function isExplicitReplayFailure(
  replayResult: unknown,
  execResult: unknown,
  detail: JsonRecord | null,
): boolean {
  const execRec = isRecord(execResult) ? execResult : null;
  const coldStatus = cleanText(execRec?.cold_replay_status ?? detail?.cold_replay_status).toLowerCase();
  if (coldStatus === 'failed') return true;
  if (execRec?.cold_replay === false && resolveRawExecutionStatus(null, execResult, detail) === 'fail') {
    return true;
  }
  if (detail?.cold_replay === false) return false;
  if (typeof replayResult === 'string') return normalizeExecutionStatus(replayResult) === 'fail';
  if (isRecord(replayResult)) {
    return normalizeExecutionStatus(replayResult.execution ?? replayResult.status) === 'fail';
  }
  return false;
}

function makeReplayVerdict(
  status: string,
  { automatable = true, verified = false, stale = false }: { automatable?: boolean; verified?: boolean; stale?: boolean } = {},
): ReplayVerdict {
  return {
    automatable,
    cold_replay: verified,
    replay_status: status,
    replay_verified: verified,
    stale_evidence: stale,
  };
}

function checkReplayExecutionAssertions(
  caseItem: unknown,
  execResult: unknown,
  detail: JsonRecord | null,
): ReplayVerdict | null {
  if (!isRecord(execResult)) return null;
  const rawStatus = resolveRawExecutionStatus(caseItem, execResult, detail);
  const assertionEval = extractAssertionEvidence(caseItem, execResult, detail, rawStatus, false);
  if (rawStatus !== 'pass' || !assertionEval.assertion_verified) {
    return makeReplayVerdict(rawStatus === 'fail' ? 'failed' : 'unverified');
  }
  return null;
}

export function evaluateReplayEvidence(
  caseItem: unknown,
  replayResult: unknown = null,
  execResult: unknown = null,
): ReplayVerdict {
  const caseRec = isRecord(caseItem) ? caseItem : null;
  const execRec = isRecord(execResult) ? execResult : null;
  if (caseRec?.automatable === false || caseRec?.manual_only === true) {
    return makeReplayVerdict('not_automatable', { automatable: false });
  }
  if (isStaleCaseEvidence(caseItem, execResult, replayResult)) {
    return makeReplayVerdict('stale', { stale: true });
  }
  if (execRec?.evidence_valid === false) {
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

function resolveDesignVersion(
  caseItem: unknown,
  execResult: unknown,
  detail: JsonRecord | null,
): number {
  const execRec = isRecord(execResult) ? execResult : null;
  const caseRec = isRecord(caseItem) ? caseItem : null;
  const caseExt = isRecord(caseRec?.extensions) ? caseRec.extensions : null;
  const fromEv = finiteNonNegInt(execRec?.design_version ?? detail?.design_version ?? execRec?.case_revision);
  if (fromEv !== null && fromEv > 0) return fromEv;
  const fromCase = finiteNonNegInt(caseRec?.design_version ?? caseExt?.design_version ?? caseRec?.revision);
  return fromCase !== null && fromCase > 0 ? fromCase : 1;
}

function computePassDowngradeReason(
  rawStatus: ExecutionStatus,
  stale: boolean,
  execResult: unknown,
  assertionInfo: AssertionEvidence,
  actionInfo: ActionEvidence,
): string {
  if (rawStatus !== 'pass') return '';
  if (stale) return '用例定义已升版或哈希变化，旧版本通过证据已过期';
  const execRec = isRecord(execResult) ? execResult : null;
  if (execRec?.evidence_valid === false) return '执行证据校验无效';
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

function hasExplicitIncompleteFlag(execResult: unknown, detail: JsonRecord | null): boolean {
  const execRec = isRecord(execResult) ? execResult : null;
  if (execRec?.evidence_valid === false) return true;
  if (isVerifiedDeduplicatedWrite(execResult, detail)) return false;
  return execRec?.evidence_complete === false || detail?.evidence_complete === false;
}

function isStructuredEvidenceComplete({
  stale,
  execResult,
  detail,
  finalStatus,
  actionInfo,
  assertionInfo,
  replayEval,
  coldReplay,
}: {
  stale: boolean;
  execResult: unknown;
  detail: JsonRecord | null;
  finalStatus: ExecutionStatus;
  actionInfo: ActionEvidence;
  assertionInfo: AssertionEvidence;
  replayEval: ReplayVerdict;
  coldReplay: boolean;
}): boolean {
  if (stale || finalStatus !== 'pass' || hasExplicitIncompleteFlag(execResult, detail)) {
    return false;
  }
  const actionsComplete = actionInfo.actions_verified === actionInfo.actions_total;
  const assertionsComplete = assertionInfo.assertion_verified
    && assertionInfo.assertions_total > 0
    && assertionInfo.assertions_passed === assertionInfo.assertions_total;
  return Boolean(actionsComplete && assertionsComplete && (!replayEval.automatable || coldReplay));
}

export function buildStructuredEvidence(
  caseItem: unknown,
  execResult: unknown = null,
  replayResult: unknown = null,
  fallbackId = 'TC-001',
): BuildStructuredEvidenceResult {
  const caseRec = isRecord(caseItem) ? caseItem : null;
  const execRec = isRecord(execResult) ? execResult : null;
  const caseId = cleanText(caseRec?.id ?? caseRec?.case_id ?? execRec?.case_id) || fallbackId;
  const detail = parseDetail(execResult);
  const stale = isStaleCaseEvidence(caseItem, execResult, replayResult);
  const rawStatus = resolveRawExecutionStatus(caseItem, execResult, detail);

  const actionInfo = extractActionEvidence(caseItem, execResult, detail);
  const assertionInfo = extractAssertionEvidence(caseItem, execResult, detail, rawStatus, stale);
  const downgradeReason = computePassDowngradeReason(rawStatus, stale, execResult, assertionInfo, actionInfo);
  const finalStatus: ExecutionStatus = downgradeReason ? 'unverified' : rawStatus;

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

function wrapIndexedEntry(val: unknown): unknown {
  return typeof val === 'string' ? { status: val } : val;
}

function indexArrayByCaseId(list: unknown[], map: Map<string, unknown>): void {
  for (const item of list) {
    if (!isRecord(item)) continue;
    const cid = cleanText(item.case_id ?? item.id);
    if (cid) map.set(cid, item);
  }
}

function indexByCaseId(source: unknown): Map<string, unknown> {
  const map = new Map<string, unknown>();
  if (!source) return map;
  if (Array.isArray(source)) {
    indexArrayByCaseId(source, map);
    return map;
  }
  const entries: Iterable<[unknown, unknown]> = source instanceof Map
    ? source.entries()
    : (isRecord(source) ? Object.entries(source) : []);
  for (const [k, v] of entries) {
    map.set(String(k), wrapIndexedEntry(v));
  }
  return map;
}

function summarizeText(value: unknown): string {
  if (Array.isArray(value)) return value.map(cleanText).filter(Boolean).join('; ');
  if (isRecord(value)) return JSON.stringify(value);
  return cleanText(value);
}

function addToIndex<T>(indexMap: Map<string, T[]>, key: string, value: T): void {
  if (!key) return;
  let bucket = indexMap.get(key);
  if (!bucket) {
    bucket = [];
    indexMap.set(key, bucket);
  }
  bucket.push(value);
}

function computePassRate(passed: number, failed: number): PassRateSummary {
  const judged = passed + failed;
  return {
    rate: judged > 0 ? Number((passed / judged).toFixed(4)) : null,
    passed,
    failed,
    judged,
  };
}

function canonFeatureLookupKey(value: unknown): string {
  return cleanText(value)
    .toUpperCase()
    .replace(/[^\p{L}\p{N}.]+/gu, '_')
    .replace(/^_+|_+$/g, '');
}

function unionStringLists(...sources: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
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

interface KnownIds {
  features: Set<string>;
  scenarios: Set<string>;
}

function collectKnownIds(obligations: DeriveObligationsResult | null | undefined): KnownIds {
  const features = new Set<string>();
  for (const f of obligations?.features || []) {
    if (!f?.feature_id) continue;
    features.add(f.feature_id);
    const cKey = canonFeatureLookupKey(f.feature_id);
    if (cKey) features.add(cKey);
  }
  const scenarios = new Set<string>((obligations?.scenarios || []).map((s) => s.scenario_id));
  return { features, scenarios };
}

function createEvidenceBuckets(): EvidenceBuckets {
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

type BooleanBucketKey =
  | 'executed'
  | 'passed'
  | 'failed'
  | 'blocked'
  | 'unverified'
  | 'automatable'
  | 'replay_verified'
  | 'evidence_complete'
  | 'stale_evidence';

const RECORD_BUCKET_FLAGS: ReadonlyArray<readonly [BooleanBucketKey, BooleanBucketKey]> = [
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

function pushRecordToBuckets(buckets: EvidenceBuckets, record: CollectedCaseRecord): void {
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

function extractCaseCoverageLinks(item: JsonRecord): CaseCoverageLinks {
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
  const outOfScopeReason = cleanText(item.out_of_scope_reason ?? ext.out_of_scope_reason);
  const outOfScopeEvidence = isRecord(item.out_of_scope_evidence)
    ? item.out_of_scope_evidence
    : (isRecord(ext.out_of_scope_evidence) ? ext.out_of_scope_evidence : undefined);
  return {
    feature_id: cleanText(item.feature_id ?? ext.feature_id ?? binding.feature_id ?? planned.feature_id),
    scenario_ids: scenarioIds,
    boundary_ids: unionStringLists(item.boundary_ids, item.boundary_id, ext.boundary_ids, binding.boundary_ids, planned.boundary_ids, inferredBoundaryIds),
    equivalence_ids: unionStringLists(item.equivalence_ids, item.equivalence_id, ext.equivalence_ids, binding.equivalence_ids, planned.equivalence_ids, inferredEqIds),
    requirement_ids: unionStringLists(item.requirement_ids, item.requirement_id, ext.requirement_ids, binding.requirement_ids, planned.requirement_ids),
    method: cleanText(item.method ?? item.design_method ?? ext.method),
    out_of_scope: Boolean(item.out_of_scope || ext.out_of_scope),
    ...(outOfScopeReason ? { out_of_scope_reason: outOfScopeReason } : {}),
    ...(outOfScopeEvidence ? { out_of_scope_evidence: outOfScopeEvidence } : {}),
  };
}

function buildCollectedCaseRecord(
  item: JsonRecord,
  caseId: string,
  execResult: unknown,
  evaluated: BuildStructuredEvidenceResult,
): CollectedCaseRecord {
  const { structured } = evaluated;
  const execStatus = evaluated.execution_status;
  const execRec = isRecord(execResult) ? execResult : null;
  const baseReason = cleanText(execRec?.blocked_reason ?? execRec?.reason ?? item.reason);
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

interface EvidenceIndexes {
  byCaseId: Map<string, CollectedCaseRecord>;
  byScenarioId: Map<string, CollectedCaseRecord[]>;
  byFeatureId: Map<string, CollectedCaseRecord[]>;
  byBoundaryId: Map<string, CollectedCaseRecord[]>;
  byEquivalenceId: Map<string, CollectedCaseRecord[]>;
  byRequirementId: Map<string, CollectedCaseRecord[]>;
}

function indexCollectedRecord(record: CollectedCaseRecord, indexes: EvidenceIndexes): void {
  indexes.byCaseId.set(record.case_id, record);
  addToIndex(indexes.byFeatureId, record.feature_id, record);
  const canonFid = canonFeatureLookupKey(record.feature_id);
  if (canonFid && canonFid !== record.feature_id) {
    addToIndex(indexes.byFeatureId, canonFid, record);
  }
  for (const sid of record.scenario_ids) {
    addToIndex(indexes.byScenarioId, sid, record);
  }
  for (const bid of record.boundary_ids) {
    addToIndex(indexes.byBoundaryId, bid, record);
  }
  for (const eqId of record.equivalence_ids) {
    addToIndex(indexes.byEquivalenceId, eqId, record);
  }
  for (const reqId of record.requirement_ids) {
    addToIndex(indexes.byRequirementId, reqId, record);
  }
}

function recordUnmappedCaseIfNeeded(
  record: CollectedCaseRecord,
  obligations: DeriveObligationsResult | null | undefined,
  known: KnownIds,
  buckets: EvidenceBuckets,
): void {
  if (!obligations || record.out_of_scope) return;
  const mapsToScenario = record.scenario_ids.some((sid) => known.scenarios.has(sid));
  const canonFid = canonFeatureLookupKey(record.feature_id);
  const mapsToFeature = Boolean(record.feature_id) && (known.features.has(record.feature_id) || Boolean(canonFid && known.features.has(canonFid)));
  if (!mapsToScenario && !mapsToFeature) {
    buckets.unknown_scope.push({
      kind: 'unmapped_case',
      case_id: record.case_id,
      label: `${record.case_id}(${record.title})`,
      reason: '用例未关联到已登记的功能点或场景义务',
    });
  }
}

export function collectEvidence({
  cases = [],
  executions = null,
  replays = null,
  obligations = null,
}: CollectEvidenceInput = {}): CollectEvidenceResult {
  const execMap = indexByCaseId(executions);
  const replayMap = indexByCaseId(replays);
  const known = collectKnownIds(obligations);
  const caseEvidence: CollectedCaseRecord[] = [];
  const structuredList: StructuredEvidence[] = [];
  const indexes: EvidenceIndexes = {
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
    const execResult = execMap.get(caseId) ?? null;
    const execRec = isRecord(execResult) ? execResult : null;
    const replayResult = replayMap.get(caseId) ?? execRec?.replay ?? null;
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

const SCENARIO_BOUNDARY_SUFFIX_TO_SLOT: Readonly<Record<string, string>> = Object.freeze({
  MIN: 'min',
  MAX: 'max',
  MIN_MINUS_1: 'min_minus_step',
  MIN_MINUS_STEP: 'min_minus_step',
  MAX_PLUS_1: 'max_plus_step',
  MAX_PLUS_STEP: 'max_plus_step',
  LENGTH_MIN_MINUS_1: 'minlength_minus_1',
  LENGTH_MIN: 'minlength',
  LENGTH_MAX: 'maxlength',
  LENGTH_MAX_PLUS_1: 'maxlength_plus_1',
  MIN_LEN: 'minlength',
  MAX_LEN: 'maxlength',
  DATE_MIN: 'date_min',
  DATE_MIN_MINUS_1: 'date_before_min',
  DATE_MAX: 'date_max',
  DATE_MAX_PLUS_1: 'date_after_max',
  FILE_SIZE_ZERO: 'file_empty',
  FILE_SIZE_MAX_PLUS_1: 'file_oversize',
  INVALID_PATTERN: 'special_chars',
  INVALID_FILE_TYPE: 'invalid_accept',
  EMPTY: 'empty_required',
});

function addDerivedFeatureSlotKeys(target: Set<string>, src: JsonRecord | null): void {
  if (!src) return;
  const featureId = cleanText(src.feature_id);
  const scenarioIds = [
    ...toStringList(src.scenario_ids),
    ...toStringList(src.covers),
    ...(cleanText(src.scenario_id) ? [cleanText(src.scenario_id)] : []),
  ];
  for (const sid of scenarioIds) {
    target.add(sid);
    const match = /[.:](?:BOUNDARY|EQUIVALENCE)[.:]([A-Z0-9_]+)$/i.exec(sid);
    if (!match) continue;
    const rawTok = (match[1] ?? '').toUpperCase();
    const mapped = SCENARIO_BOUNDARY_SUFFIX_TO_SLOT[rawTok] ?? rawTok.toLowerCase();
    if (featureId) {
      target.add(`${featureId}:${mapped}`);
      target.add(`${featureId}:${rawTok.toLowerCase()}`);
    }
  }
}

function addSlotKeysFromSource(target: Set<string>, src: JsonRecord | null): void {
  if (!src) return;
  for (const field of ['ep_bva_keys', 'ep_bva_slots', 'covered_slots']) {
    for (const raw of toStringList(src[field])) {
      if (raw.includes(':')) target.add(raw);
    }
  }
  const controlId = cleanText(src.control_id);
  const slotKind = cleanText(src.slot_kind ?? src.ep_bva_slot);
  if (controlId && slotKind) {
    const base = `${controlId}:${slotKind}`;
    target.add(base);
    const sample = src.slot_sample ?? src.sample;
    if (sample !== undefined && sample !== null && String(sample) !== '') {
      target.add(`${base}:${String(sample)}`);
    }
  }
  const bindings = Array.isArray(src.ep_bva_bindings)
    ? src.ep_bva_bindings
    : (Array.isArray(src.covered_ep_bva) ? src.covered_ep_bva : []);
  for (const rawBinding of bindings) {
    if (!isRecord(rawBinding)) continue;
    const cid = cleanText(rawBinding.control_id);
    const sk = cleanText(rawBinding.slot_kind);
    if (!cid || !sk) continue;
    const base = `${cid}:${sk}`;
    target.add(base);
    const sample = rawBinding.sample;
    if (sample !== undefined && sample !== null && String(sample) !== '') {
      target.add(`${base}:${String(sample)}`);
    }
  }
  addDerivedFeatureSlotKeys(target, src);
}

export function deriveEpBvaCoveredKeys(
  cases: unknown,
  executions: unknown = null,
): Set<string> {
  const covered = new Set<string>();
  const list = Array.isArray(cases) ? cases : [];
  if (list.length === 0) return covered;
  const execMap = indexByCaseId(executions);

  for (const item of list) {
    if (!isRecord(item)) continue;
    const ext = isRecord(item.extensions) ? item.extensions : null;
    if (item.out_of_scope === true || ext?.out_of_scope === true) continue;

    const caseId = cleanText(item.id ?? item.case_id);
    const execResult = caseId ? (execMap.get(caseId) ?? null) : null;
    if (!execResult) continue;
    const execRec = isRecord(execResult) ? execResult : null;
    const replayResult = execRec?.replay ?? null;
    const detail = parseDetail(execResult);

    const evaluated = buildStructuredEvidence(item, execResult, replayResult, caseId || 'TC');
    if (evaluated.execution_status !== 'pass' || !evaluated.assertion_verified || evaluated.stale_evidence) {
      continue;
    }

    const expectedHash = resolveExpectedCaseHash(item, execResult, detail, replayResult);
    const evHash = cleanText(execRec?.case_content_hash ?? detail?.case_content_hash);
    if (expectedHash && evHash !== expectedHash) continue;

    const binding = isRecord(ext?.design_binding) ? ext.design_binding : null;
    const planned = isRecord(item.planned_links) ? item.planned_links : null;
    for (const src of [item, ext, binding, planned, execRec, detail]) {
      addSlotKeysFromSource(covered, src);
    }
  }
  return covered;
}
