// Full traceability matrix builder and authentic 8-dimension coverage engine.
// CRITICAL RULES:
// 1. When denominator === 0 or denominator is unknown, rate & percentage MUST be null (NEVER 1 / 100%).
// 2. Failed cases count in execution_coverage, NEVER in pass_rate.
// 3. Blocked, unknown, unverified, and excluded (out_of_scope) items are tracked separately.

import { textOrEmpty } from '../core/text.mts';
import type {
  CollectedCaseRecord,
  CollectEvidenceResult,
  ExecutionStatus,
  PassRateSummary,
  UnknownScopeEntry,
} from './evidence.mts';
import type {
  BoundaryObligation,
  DeriveObligationsResult,
  EquivalenceObligation,
  RequirementObligation,
  ScenarioObligation,
  UnknownConstraintEntry,
} from './obligations.mts';

export interface MetricEntry {
  rate: number | null;
  percentage: number | null;
  numerator: number;
  denominator: number;
  unknown: boolean;
}

export interface NavigationMetricEntry extends MetricEntry {
  verified: number;
}

export interface MatrixMetricDetails {
  feature_design_coverage: MetricEntry;
  scenario_design_coverage: MetricEntry;
  equivalence_coverage: MetricEntry;
  boundary_coverage: MetricEntry;
  execution_coverage: MetricEntry;
  assertion_coverage: MetricEntry;
  automated_replay_coverage: MetricEntry;
  replay_coverage: MetricEntry;
  automation_coverage: MetricEntry;
  requirement_coverage: MetricEntry;
  navigation_coverage: NavigationMetricEntry;
}

export interface ExtendedMatrixMetricDetails extends MatrixMetricDetails {
  execution_pass_rate: MetricEntry;
  assertion_pass_rate: MetricEntry;
  replay_pass_rate: MetricEntry;
  happy_path_coverage: MetricEntry;
  negative_path_coverage: MetricEntry;
  state_transition_coverage: MetricEntry;
  evidence_completeness_rate: MetricEntry;
}

export interface MatrixMetrics {
  feature_design_coverage: number | null;
  scenario_design_coverage: number | null;
  equivalence_coverage: number | null;
  boundary_coverage: number | null;
  execution_coverage: number | null;
  assertion_coverage: number | null;
  automated_replay_coverage: number | null;
  replay_coverage: number | null;
  automation_coverage: number | null;
  requirement_coverage: number | null;
  navigation_coverage: number | null;
}

export interface ExtendedMatrixMetrics extends MatrixMetrics {
  execution_pass_rate: number | null;
  assertion_pass_rate: number | null;
  replay_pass_rate: number | null;
  happy_path_coverage: number | null;
  negative_path_coverage: number | null;
  state_transition_coverage: number | null;
  evidence_completeness_rate: number | null;
}

export interface MatrixRow {
  source: string;
  route?: string;
  page_url?: string;
  page?: string;
  module?: string;
  feature_id: string;
  feature_name: string;
  scenario_id: string;
  scenario_name: string;
  scenario_type: string;
  method: string;
  input: string;
  expected: string;
  case_id: string | null;
  design_version?: number;
  execution: string;
  execution_status?: ExecutionStatus;
  assertion_verified: boolean;
  assertion: string;
  cold_replay: boolean;
  replay: string;
  evidence_complete: boolean;
  stale_evidence?: boolean;
  status: string;
  out_of_scope: boolean;
  out_of_scope_reason: string;
}

export interface BlockedItemSummary {
  case_id: string;
  title: string;
  feature_id: string;
  scenario_ids: string[];
  reason: string;
}

export interface UnverifiedItemSummary {
  case_id: string;
  title: string;
  feature_id: string;
  scenario_ids: string[];
  stale_evidence: boolean;
  reason: string;
}

export interface ExcludedItemEntry {
  kind: string;
  id: string;
  label: string;
  reason: string;
}

export interface ExcludedSummary {
  count: number;
  features_count: number;
  scenarios_count: number;
  cases_count: number;
  items: ExcludedItemEntry[];
}

export type MatrixUnknownScopeItem =
  | ({ kind: string } & UnknownConstraintEntry)
  | UnknownScopeEntry;

export interface BuildCoverageMatrixInput {
  obligations: DeriveObligationsResult;
  evidence: CollectEvidenceResult;
}

export interface BuildCoverageMatrixResult {
  matrix: MatrixRow[];
  metrics: MatrixMetrics;
  metric_details: MatrixMetricDetails;
  pass_rate: PassRateSummary;
  blocked: {
    count: number;
    case_ids: string[];
    items: BlockedItemSummary[];
  };
  unverified: {
    count: number;
    case_ids: string[];
    items: UnverifiedItemSummary[];
  };
  unknown_scope: {
    count: number;
    items: MatrixUnknownScopeItem[];
  };
  excluded: ExcludedSummary;
  unverified_boundaries: BoundaryObligation[];
  unverified_equivalence: EquivalenceObligation[];
  unverified_requirements: RequirementObligation[];
}

export interface ExtendedBuildCoverageMatrixResult extends BuildCoverageMatrixResult {
  metrics: ExtendedMatrixMetrics;
  metric_details: ExtendedMatrixMetricDetails;
}

export const EIGHT_METRIC_KEYS = Object.freeze([
  'feature_design_coverage',
  'scenario_design_coverage',
  'equivalence_coverage',
  'boundary_coverage',
  'execution_coverage',
  'assertion_coverage',
  'automated_replay_coverage',
  'requirement_coverage',
]);

export const EIGHT_METRIC_DEFS = Object.freeze([
  { key: 'feature_design_coverage', label: '功能设计覆盖率' },
  { key: 'scenario_design_coverage', label: '场景设计覆盖率' },
  { key: 'equivalence_coverage', label: '等价类覆盖率' },
  { key: 'boundary_coverage', label: '边界值覆盖率' },
  { key: 'execution_coverage', label: '执行覆盖率' },
  { key: 'assertion_coverage', label: '断言覆盖率' },
  { key: 'automated_replay_coverage', label: '自动化回放覆盖率' },
  { key: 'requirement_coverage', label: '需求覆盖率' },
]);

function ratio(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(denominator) || denominator <= 0) return null;
  return Number((numerator / denominator).toFixed(4));
}

function metricEntry(numerator: number, denominator: number, { unknown = false }: { unknown?: boolean } = {}): MetricEntry {
  const validDenom = !unknown && Number.isFinite(denominator) && denominator > 0;
  const rate = validDenom ? ratio(numerator, denominator) : null;
  return {
    rate,
    percentage: rate !== null ? Number((rate * 100).toFixed(2)) : null,
    numerator: validDenom ? numerator : 0,
    denominator: validDenom ? denominator : 0,
    unknown: !validDenom,
  };
}

function deriveRowStatus(scenario: ScenarioObligation, caseEv: CollectedCaseRecord | null): string {
  if (scenario.out_of_scope || caseEv?.out_of_scope) return 'out_of_scope';
  if (!scenario.designed) return 'missing_scenario';
  if (!caseEv) return 'missing_case';
  if (caseEv.passed) return 'covered_pass';
  if (caseEv.failed) return 'covered_fail';
  if (caseEv.blocked) return 'blocked';
  if (caseEv.unverified) return 'unverified';
  return 'not_run';
}

function scenarioLocationMeta(sc: ScenarioObligation): {
  route?: string;
  page_url?: string;
  page?: string;
  module?: string;
} {
  const page = String(sc.page ?? '').trim();
  const route = String(sc.route ?? page).trim();
  const pageUrl = String(sc.page_url ?? page).trim();
  const mod = String(sc.module ?? '').trim();
  return {
    ...(route ? { route } : {}),
    ...(pageUrl ? { page_url: pageUrl } : {}),
    ...(page ? { page } : {}),
    ...(mod ? { module: mod } : {}),
  };
}

function createUnlinkedScenarioRow(sc: ScenarioObligation): MatrixRow {
  return {
    source: sc.source,
    ...scenarioLocationMeta(sc),
    feature_id: sc.feature_id,
    feature_name: sc.feature_name,
    scenario_id: sc.scenario_id,
    scenario_name: sc.name,
    scenario_type: sc.scenario_type,
    method: sc.method || 'functional',
    input: sc.input || '',
    expected: sc.expected || '',
    case_id: null,
    execution: sc.designed ? 'not_run' : 'undesigned',
    assertion_verified: false,
    assertion: 'not_run',
    cold_replay: false,
    replay: 'not_replayed',
    evidence_complete: false,
    status: deriveRowStatus(sc, null),
    out_of_scope: sc.out_of_scope,
    out_of_scope_reason: sc.out_of_scope_reason,
  };
}

function createLinkedScenarioRow(sc: ScenarioObligation, caseEv: CollectedCaseRecord): MatrixRow {
  let assertionStatus = 'unverified';
  if (caseEv.execution_status === 'not_run') assertionStatus = 'not_run';
  else if (caseEv.assertion_verified && caseEv.passed) assertionStatus = 'passed';
  else if (caseEv.failed && caseEv.assertion_verified) assertionStatus = 'failed';
  return {
    source: sc.source,
    ...scenarioLocationMeta(sc),
    feature_id: sc.feature_id,
    feature_name: sc.feature_name,
    scenario_id: sc.scenario_id,
    scenario_name: sc.name,
    scenario_type: sc.scenario_type,
    method: caseEv.method || sc.method || 'functional',
    input: caseEv.input || sc.input || '',
    expected: caseEv.expected || sc.expected || '',
    case_id: caseEv.case_id,
    design_version: caseEv.design_version,
    execution: caseEv.execution,
    execution_status: caseEv.execution_status,
    assertion_verified: caseEv.assertion_verified,
    assertion: assertionStatus,
    cold_replay: caseEv.cold_replay,
    replay: caseEv.replay_status,
    evidence_complete: caseEv.evidence_complete,
    stale_evidence: caseEv.stale_evidence,
    status: deriveRowStatus(sc, caseEv),
    out_of_scope: sc.out_of_scope || caseEv.out_of_scope,
    out_of_scope_reason: sc.out_of_scope_reason,
  };
}

function buildMatrixRows(obligations: DeriveObligationsResult, evidence: CollectEvidenceResult): MatrixRow[] {
  const rows: MatrixRow[] = [];
  for (const sc of obligations.scenarios) {
    const linked = evidence.byScenarioId.get(sc.scenario_id) || [];
    if (linked.length === 0) {
      rows.push(createUnlinkedScenarioRow(sc));
      continue;
    }
    for (const caseEv of linked) {
      rows.push(createLinkedScenarioRow(sc, caseEv));
    }
  }
  return rows;
}

function hasVerifiedExecution(caseList: CollectedCaseRecord[]): boolean {
  return caseList.some((c) => c.executed && c.assertion_verified && !c.stale_evidence);
}

function sameFeatureId(left: unknown, right: unknown): boolean {
  const a = textOrEmpty(left).trim();
  const b = textOrEmpty(right).trim();
  if (!a || !b) return false;
  if (a === b) return true;
  const norm = (s: string) => s.toUpperCase().replace(/[^\p{L}\p{N}.]+/gu, '_').replace(/^_+|_+$/g, '');
  return norm(a) === norm(b);
}

const BOUNDARY_SLOT_ALIASES: Readonly<Record<string, readonly string[]>> = {
  MIN: ['MIN'],
  MAX: ['MAX'],
  BELOW_MIN: ['MIN_MINUS_1', 'MIN_MINUS_STEP', 'BELOW_MIN'],
  ABOVE_MAX: ['MAX_PLUS_1', 'MAX_PLUS_STEP', 'ABOVE_MAX'],
  MIN_PLUS_1: ['MIN_PLUS_1', 'MIN_PLUS_STEP'],
  MIN_PLUS_STEP: ['MIN_PLUS_1', 'MIN_PLUS_STEP'],
  MAX_MINUS_1: ['MAX_MINUS_1', 'MAX_MINUS_STEP'],
  MAX_MINUS_STEP: ['MAX_MINUS_1', 'MAX_MINUS_STEP'],
  BELOW_MIN_LEN: ['LENGTH_MIN_MINUS_1', 'BELOW_MIN_LEN'],
  MIN_LEN: ['LENGTH_MIN', 'MIN_LEN'],
  MAX_LEN: ['LENGTH_MAX', 'MAX_LEN'],
  ABOVE_MAX_LEN: ['LENGTH_MAX_PLUS_1', 'ABOVE_MAX_LEN'],
  DATE_MIN: ['DATE_MIN'],
  DATE_BEFORE_MIN: ['DATE_MIN_MINUS_1', 'DATE_BEFORE_MIN'],
  DATE_MAX: ['DATE_MAX'],
  DATE_AFTER_MAX: ['DATE_MAX_PLUS_1', 'DATE_AFTER_MAX'],
  FILE_OVERSIZE: ['FILE_SIZE_MAX_PLUS_1', 'FILE_OVERSIZE'],
  PATTERN_INVALID: ['INVALID_PATTERN', 'INVALID_EMAIL_FORMAT', 'INVALID_URL_FORMAT', 'INVALID_TEL_FORMAT', 'PATTERN_INVALID'],
  INVALID_ACCEPT: ['INVALID_FILE_TYPE', 'INVALID_ACCEPT'],
  RULE: ['RULE', 'BOUNDARY_CHECK', 'CUSTOM_RULE'],
  EMPTY: ['EMPTY', 'EMPTY_VALUE', 'EMPTY_STRING', 'EMPTY_REQUIRED', 'WHITESPACE', 'WHITESPACE_ONLY'],
};

function extractScenarioInputKeys(sc: ScenarioObligation): string[] {
  const rec = sc as unknown as Record<string, unknown>;
  if (Array.isArray(rec.input_keys)) {
    return rec.input_keys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0);
  }
  const rawInput = rec.input;
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    return Object.keys(rawInput as Record<string, unknown>);
  }
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return Object.keys(parsed as Record<string, unknown>);
        }
      } catch {
        return [];
      }
    }
  }
  return [];
}

function matchesFieldToken(text: string, fieldName: string): boolean {
  if (!text || !fieldName) return false;
  const lower = text.toLowerCase();
  if (lower === fieldName) return true;
  const escaped = fieldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9_])${escaped}(?:$|[^a-z0-9_])`, 'i').test(lower);
}

function scenarioMatchesField(sc: ScenarioObligation, fieldName: string): boolean {
  const keys = extractScenarioInputKeys(sc);
  if (keys.some((k) => k.toLowerCase() === fieldName)) return true;
  if (matchesFieldToken(String(sc.name || ''), fieldName)) return true;
  return matchesFieldToken(String(sc.scenario_id || ''), fieldName);
}

function disambiguateBoundaryScenarios(
  rawMatches: ScenarioObligation[],
  fieldName: string,
): ScenarioObligation[] {
  if (!fieldName || rawMatches.length === 0) return rawMatches;
  const narrowed = rawMatches.filter((sc) => scenarioMatchesField(sc, fieldName));
  if (narrowed.length > 0) return narrowed;
  const hasForeignFieldOwner = rawMatches.some((sc) => {
    const keys = extractScenarioInputKeys(sc).map((k) => k.toLowerCase());
    return keys.length > 0 && !keys.includes(fieldName);
  });
  return hasForeignFieldOwner ? [] : rawMatches;
}

function collectUniqueCasesForScenarios(
  matchedScenarios: ScenarioObligation[],
  evidence: CollectEvidenceResult,
): CollectedCaseRecord[] {
  const seenCaseIds = new Set<string>();
  const collected: CollectedCaseRecord[] = [];
  for (const sc of matchedScenarios) {
    for (const rec of evidence.byScenarioId.get(sc.scenario_id) || []) {
      const cid = String(rec.case_id || '');
      if (cid && seenCaseIds.has(cid)) continue;
      if (cid) seenCaseIds.add(cid);
      collected.push(rec);
    }
  }
  return collected;
}

function matchBoundaryBySlotKey(
  boundary: BoundaryObligation,
  evidence: CollectEvidenceResult,
  scenarios: ScenarioObligation[],
): CollectedCaseRecord[] {
  const slotKey = `${boundary.feature_id}:边界`;
  const bySlot = [
    ...(evidence.byBoundaryId.get(slotKey) || []),
    ...(evidence.byScenarioId.get(slotKey) || []),
  ];
  if (bySlot.length > 0) return bySlot;
  const boundaryScenarios = scenarios.filter(
    (sc) => sameFeatureId(sc.feature_id, boundary.feature_id)
      && (sc.scenario_type === '边界' || ['BVA', 'BOUNDARY'].includes(String(sc.method || '').toUpperCase())),
  );
  return collectUniqueCasesForScenarios(boundaryScenarios, evidence);
}

function matchBoundaryBySuffix(
  boundary: BoundaryObligation,
  rawSuffix: string,
  evidence: CollectEvidenceResult,
  scenarios: ScenarioObligation[],
): CollectedCaseRecord[] {
  const candidates = BOUNDARY_SLOT_ALIASES[rawSuffix] ?? [rawSuffix];
  const allowEquivalence = rawSuffix === 'PATTERN_INVALID' || rawSuffix === 'INVALID_ACCEPT' || rawSuffix === 'EMPTY';
  const rawMatches = scenarios.filter((sc) => {
    if (!sameFeatureId(sc.feature_id, boundary.feature_id)) return false;
    const scUpper = String(sc.scenario_id || '').toUpperCase();
    return candidates.some((tok) => (
      scUpper.endsWith(`.BOUNDARY.${tok}`)
      || scUpper.endsWith(`:BOUNDARY:${tok}`)
      || (allowEquivalence && (scUpper.endsWith(`.EQUIVALENCE.${tok}`) || scUpper.endsWith(`:EQUIVALENCE:${tok}`)))
    ));
  });
  const fieldName = String(boundary.field || '').trim().toLowerCase();
  const matchedScenarios = disambiguateBoundaryScenarios(rawMatches, fieldName);
  return collectUniqueCasesForScenarios(matchedScenarios, evidence);
}

function casesForBoundary(
  boundary: BoundaryObligation,
  evidence: CollectEvidenceResult,
  scenarios: ScenarioObligation[],
): CollectedCaseRecord[] {
  const direct = evidence.byBoundaryId.get(boundary.id) || [];
  if (direct.length > 0) return direct;
  if (boundary.scenario_id) {
    return evidence.byScenarioId.get(boundary.scenario_id) || [];
  }
  if (boundary.feature_id && boundary.id === `${boundary.feature_id}:边界`) {
    return matchBoundaryBySlotKey(boundary, evidence, scenarios);
  }
  const suffixMatch = /:B:\d+:([a-z0-9_]+)$/i.exec(boundary.id);
  if (suffixMatch && boundary.feature_id) {
    const rawSuffix = (suffixMatch[1] ?? '').toUpperCase();
    const collected = matchBoundaryBySuffix(boundary, rawSuffix, evidence, scenarios);
    if (collected.length > 0) return collected;
  }
  return [];
}

function casesForEquivalence(
  eq: EquivalenceObligation,
  evidence: CollectEvidenceResult,
  scenarios: ScenarioObligation[],
): CollectedCaseRecord[] {
  const direct = evidence.byEquivalenceId.get(eq.id) || [];
  if (direct.length > 0) return direct;
  if (eq.scenario_id) {
    return evidence.byScenarioId.get(eq.scenario_id) || [];
  }
  const isGenericPartition = eq.id === `${eq.feature_id}:EQ:valid` || eq.id === `${eq.feature_id}:EQ:invalid`;
  if (!isGenericPartition) return [];
  const wantedType = eq.partition_type === 'invalid' ? '无效' : '正常';
  const matchingScenarios = scenarios.filter(
    (sc) => sameFeatureId(sc.feature_id, eq.feature_id) && sc.scenario_type === wantedType,
  );
  const collected: CollectedCaseRecord[] = [];
  for (const sc of matchingScenarios) {
    collected.push(...(evidence.byScenarioId.get(sc.scenario_id) || []));
  }
  return collected;
}

function casesForRequirement(req: RequirementObligation, evidence: CollectEvidenceResult): CollectedCaseRecord[] {
  const collected: CollectedCaseRecord[] = [...(evidence.byRequirementId.get(req.id) || [])];
  for (const cid of req.case_ids || []) {
    const found = evidence.byCaseId.get(cid);
    if (found) collected.push(found);
  }
  for (const sid of req.scenario_ids || []) {
    collected.push(...(evidence.byScenarioId.get(sid) || []));
  }
  for (const fid of req.feature_ids || []) {
    collected.push(...(evidence.byFeatureId.get(fid) || []));
  }
  return collected;
}

function countVerifiedObligations<T>(
  items: T[],
  resolver: (item: T) => CollectedCaseRecord[],
): { verified: number; unverified: T[] } {
  let verified = 0;
  const unverified: T[] = [];
  for (const item of items) {
    if (hasVerifiedExecution(resolver(item))) verified += 1;
    else {
      unverified.push(item);
    }
  }
  return { verified, unverified };
}

const NEGATED_ERROR_PHRASE_RE = /无(?:异常|未捕获)?(?:脚本)?(?:错误|报错|异常)(?:弹窗)?|未见(?:错误|报错|异常)|不(?:会|应)?(?:报错|失败|异常)|without\s+(any\s+)?errors?|no\s+(?:uncaught\s+)?errors?(?:\s+or\s+exceptions?)?/gi;
const NEGATIVE_OUTCOME_CUE_RE = /(?:error|invalid|reject|rejected|denied|forbid|forbidden|unauthorized|blocked|disabled|prevent|prevented|fail|failed|failure|missing|required|empty|cannot|can't|not\s+allowed|4\d\d|5\d\d|错误|报错|失败|拒绝|阻止|拦截|禁止|不允许|无权限|未登录|越权|无效|非法|异常|缺失|必填|不能为空|为空|校验|超出|超长|格式错误|禁用|只读|不可点击|未提交|不生效|回滚)/iu;
const POSITIVE_ONLY_EXPECTED_RE = /(?:^|\s|[^\p{L}])(?:received!|success|succeeded|submitted|saved|created|ok|200|通过|成功|已提交|已保存)(?:$|\s|[^\p{L}])/iu;

function hasNegativeVerificationEvidence(caseList: CollectedCaseRecord[]): boolean {
  return caseList.some((c) => {
    if (!c.executed || !c.assertion_verified || c.stale_evidence) return false;
    const expected = String(c.expected || '').trim();
    if (!expected) return false;
    const sanitized = expected.replace(NEGATED_ERROR_PHRASE_RE, ' ');
    if (NEGATIVE_OUTCOME_CUE_RE.test(sanitized)) return true;
    if (POSITIVE_ONLY_EXPECTED_RE.test(sanitized)) return false;
    return false;
  });
}

function computeEightMetrics(obligations: DeriveObligationsResult, evidence: CollectEvidenceResult) {
  const inScopeFeatures = obligations.features.filter((f) => !f.out_of_scope);
  const navigationFeatures = inScopeFeatures.filter((f) => f.kind === 'link');
  const functionalFeatures = inScopeFeatures.filter((f) => f.kind !== 'link');
  const primaryFeatures = functionalFeatures.length > 0 ? functionalFeatures : inScopeFeatures;
  const designedFeatures = primaryFeatures.filter((f) => f.designed).length;
  const navFeatureIds = new Set(navigationFeatures.map((f) => f.feature_id));
  const designedNavFeatures = navigationFeatures.filter((f) => f.designed).length;
  const verifiedNavFeatures = navigationFeatures.filter((f) =>
    hasVerifiedExecution(evidence.byFeatureId.get(f.feature_id) || []),
  ).length;

  const allMandatoryScenarios = obligations.scenarios.filter((s) => s.mandatory && !s.out_of_scope);
  const inScopeMandatoryScenarios = functionalFeatures.length > 0
    ? allMandatoryScenarios.filter((s) => !navFeatureIds.has(s.feature_id))
    : allMandatoryScenarios;
  const designedMandatoryScenarios = inScopeMandatoryScenarios.filter((s) => s.designed).length;

  const inScopeBoundaries = obligations.boundaries.filter((b) => !b.out_of_scope);
  const boundaryEval = countVerifiedObligations(
    inScopeBoundaries,
    (b) => casesForBoundary(b, evidence, obligations.scenarios),
  );

  const inScopeEquivalence = obligations.equivalence_classes.filter((eq) => !eq.out_of_scope);
  const equivalenceEval = countVerifiedObligations(
    inScopeEquivalence,
    (eq) => casesForEquivalence(eq, evidence, obligations.scenarios),
  );

  const inScopeScenariosForPaths = functionalFeatures.length > 0
    ? obligations.scenarios.filter((s) => !s.out_of_scope && !navFeatureIds.has(s.feature_id))
    : obligations.scenarios.filter((s) => !s.out_of_scope);
  const happyScenarios = inScopeScenariosForPaths.filter(
    (s) => s.scenario_type === '正常' || s.scenario_type === '成功',
  );
  const happyPathEval = countVerifiedObligations(happyScenarios, (s) => evidence.byScenarioId.get(s.scenario_id) || []);
  const negativeScenarios = inScopeScenariosForPaths.filter(
    (s) => s.scenario_type === '无效' || s.scenario_type === '失败' || s.scenario_type === '异常' || s.scenario_type === '无权限',
  );
  let negativePathVerified = 0;
  for (const s of negativeScenarios) {
    if (hasNegativeVerificationEvidence(evidence.byScenarioId.get(s.scenario_id) || [])) {
      negativePathVerified += 1;
    }
  }
  const negativePathEval = { verified: negativePathVerified };
  const stateTransitionScenarios = inScopeScenariosForPaths.filter(
    (s) => s.scenario_type === '开启' || s.scenario_type === '关闭'
      || /^(?:state|state_transition)$/i.test(String(s.method || '')),
  );
  const stateTransitionEval = countVerifiedObligations(stateTransitionScenarios, (s) => evidence.byScenarioId.get(s.scenario_id) || []);

  const plannedCases = evidence.cases.filter((c) => !c.out_of_scope);
  const executedCases = plannedCases.filter((c) => c.executed);
  const passedCases = plannedCases.filter((c) => c.passed);
  const assertionVerifiedCases = plannedCases.filter((c) => c.executed && c.assertion_verified);
  const passedAssertionCases = assertionVerifiedCases.filter((c) => c.passed);
  const evidenceCompleteCases = plannedCases.filter((c) => c.evidence_complete);
  const automatableCases = plannedCases.filter((c) => c.automatable);
  const replayExecutedCases = automatableCases.filter(
    (c) => c.replay_status === 'verified' || c.replay_status === 'failed' || c.replay_status === 'unverified',
  );
  const replayVerifiedCases = automatableCases.filter((c) => c.replay_verified);

  const inScopeRequirements = obligations.requirements.filter((r) => !r.out_of_scope);
  const requirementEval = countVerifiedObligations(
    inScopeRequirements,
    (req) => casesForRequirement(req, evidence),
  );

  const executionPassRateDetail = metricEntry(passedCases.length, plannedCases.length);
  const assertionPassRateDetail = metricEntry(passedAssertionCases.length, assertionVerifiedCases.length);
  const replayDetail = metricEntry(replayVerifiedCases.length, automatableCases.length);
  const replayCoverageDetail = metricEntry(replayExecutedCases.length, automatableCases.length);
  const replayPassRateDetail = metricEntry(replayVerifiedCases.length, replayExecutedCases.length);
  const metric_details: ExtendedMatrixMetricDetails = {
    feature_design_coverage: metricEntry(designedFeatures, primaryFeatures.length),
    scenario_design_coverage: metricEntry(designedMandatoryScenarios, inScopeMandatoryScenarios.length),
    equivalence_coverage: metricEntry(equivalenceEval.verified, inScopeEquivalence.length),
    boundary_coverage: metricEntry(boundaryEval.verified, inScopeBoundaries.length),
    execution_coverage: metricEntry(executedCases.length, plannedCases.length),
    execution_pass_rate: executionPassRateDetail,
    assertion_coverage: metricEntry(assertionVerifiedCases.length, plannedCases.length),
    assertion_pass_rate: assertionPassRateDetail,
    automated_replay_coverage: replayDetail,
    replay_coverage: replayCoverageDetail,
    replay_pass_rate: replayPassRateDetail,
    automation_coverage: replayDetail,
    requirement_coverage: metricEntry(requirementEval.verified, inScopeRequirements.length),
    navigation_coverage: {
      ...metricEntry(designedNavFeatures, navigationFeatures.length),
      verified: verifiedNavFeatures,
    },
    happy_path_coverage: metricEntry(happyPathEval.verified, happyScenarios.length),
    negative_path_coverage: metricEntry(negativePathEval.verified, negativeScenarios.length),
    state_transition_coverage: metricEntry(stateTransitionEval.verified, stateTransitionScenarios.length),
    evidence_completeness_rate: metricEntry(evidenceCompleteCases.length, plannedCases.length),
  };

  const metrics: ExtendedMatrixMetrics = {
    feature_design_coverage: metric_details.feature_design_coverage.rate,
    scenario_design_coverage: metric_details.scenario_design_coverage.rate,
    equivalence_coverage: metric_details.equivalence_coverage.rate,
    boundary_coverage: metric_details.boundary_coverage.rate,
    execution_coverage: metric_details.execution_coverage.rate,
    execution_pass_rate: executionPassRateDetail.rate,
    assertion_coverage: metric_details.assertion_coverage.rate,
    assertion_pass_rate: assertionPassRateDetail.rate,
    automated_replay_coverage: replayDetail.rate,
    replay_coverage: replayCoverageDetail.rate,
    replay_pass_rate: replayPassRateDetail.rate,
    automation_coverage: replayDetail.rate,
    requirement_coverage: metric_details.requirement_coverage.rate,
    navigation_coverage: metric_details.navigation_coverage.rate,
    happy_path_coverage: metric_details.happy_path_coverage.rate,
    negative_path_coverage: metric_details.negative_path_coverage.rate,
    state_transition_coverage: metric_details.state_transition_coverage.rate,
    evidence_completeness_rate: metric_details.evidence_completeness_rate.rate,
  };

  return {
    metrics,
    metric_details,
    unverifiedBoundaries: boundaryEval.unverified,
    unverifiedEquivalence: equivalenceEval.unverified,
    unverifiedRequirements: requirementEval.unverified,
  };
}

function collectExcludedSummary(obligations: DeriveObligationsResult, evidence: CollectEvidenceResult): ExcludedSummary {
  const excludedFeatures = obligations.features.filter((f) => f.out_of_scope);
  const excludedScenarios = obligations.scenarios.filter((s) => s.out_of_scope);
  const excludedCases = evidence.buckets.excluded || [];
  const declared = obligations.out_of_scope || [];
  const items: ExcludedItemEntry[] = [
    ...declared.map((d) => ({ kind: 'declared', id: d.target, label: d.target, reason: d.reason })),
    ...excludedFeatures.map((f) => ({ kind: 'feature', id: f.feature_id, label: `${f.feature_id}(${f.name})`, reason: f.out_of_scope_reason })),
    ...excludedCases.map((c) => ({ kind: 'case', id: c.case_id, label: `${c.case_id}(${c.title})`, reason: c.reason || '范围外排除' })),
  ];
  const unique: ExcludedItemEntry[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const key = `${item.kind}:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  return {
    count: unique.length,
    features_count: excludedFeatures.length,
    scenarios_count: excludedScenarios.length,
    cases_count: excludedCases.length,
    items: unique,
  };
}

export function buildCoverageMatrix({
  obligations,
  evidence,
}: BuildCoverageMatrixInput): ExtendedBuildCoverageMatrixResult {
  const matrix = buildMatrixRows(obligations, evidence);
  const computed = computeEightMetrics(obligations, evidence);

  const blockedItems: BlockedItemSummary[] = evidence.buckets.blocked.map((c) => ({
    case_id: c.case_id,
    title: c.title,
    feature_id: c.feature_id,
    scenario_ids: c.scenario_ids,
    reason: c.reason || '执行受阻',
  }));
  const unverifiedItems: UnverifiedItemSummary[] = evidence.buckets.unverified.map((c) => ({
    case_id: c.case_id,
    title: c.title,
    feature_id: c.feature_id,
    scenario_ids: c.scenario_ids,
    stale_evidence: c.stale_evidence,
    reason: c.reason || '缺少独立断言或有效执行证据',
  }));
  const unknownScopeItems: MatrixUnknownScopeItem[] = [
    ...obligations.unknown_constraints.map((u) => ({ kind: 'unknown_constraint', ...u })),
    ...evidence.buckets.unknown_scope,
  ];
  const excluded = collectExcludedSummary(obligations, evidence);

  return {
    matrix,
    metrics: computed.metrics,
    metric_details: computed.metric_details,
    pass_rate: evidence.pass_rate,
    blocked: {
      count: blockedItems.length,
      case_ids: blockedItems.map((i) => i.case_id),
      items: blockedItems,
    },
    unverified: {
      count: unverifiedItems.length,
      case_ids: unverifiedItems.map((i) => i.case_id),
      items: unverifiedItems,
    },
    unknown_scope: {
      count: unknownScopeItems.length,
      items: unknownScopeItems,
    },
    excluded,
    unverified_boundaries: computed.unverifiedBoundaries,
    unverified_equivalence: computed.unverifiedEquivalence,
    unverified_requirements: computed.unverifiedRequirements,
  };
}

export interface CompactCoverageMatrixSummary {
  total_rows: number;
  in_scope_rows: number;
  covered_pass_rows: number;
  covered_fail_rows: number;
  blocked_count: number;
  unverified_count: number;
  unknown_scope_count: number;
  excluded_count: number;
  unverified_boundaries_count: number;
  unverified_equivalence_count: number;
  unverified_requirements_count: number;
  pass_rate: number | null;
  metrics: {
    feature_design_coverage: number | null;
    scenario_design_coverage: number | null;
    equivalence_coverage: number | null;
    boundary_coverage: number | null;
    execution_coverage: number | null;
    execution_pass_rate: number | null;
    assertion_coverage: number | null;
    assertion_pass_rate: number | null;
    automated_replay_coverage: number | null;
    replay_coverage: number | null;
    replay_pass_rate: number | null;
    requirement_coverage: number | null;
    happy_path_coverage: number | null;
    negative_path_coverage: number | null;
    state_transition_coverage: number | null;
    evidence_completeness_rate: number | null;
  };
}

export function summarizeCoverageMatrixCompact(
  result: ExtendedBuildCoverageMatrixResult,
): CompactCoverageMatrixSummary {
  let inScopeRows = 0;
  let coveredPassRows = 0;
  let coveredFailRows = 0;
  for (const row of result.matrix) {
    if (!row.out_of_scope) inScopeRows += 1;
    if (row.status === 'covered_pass') coveredPassRows += 1;
    else if (row.status === 'covered_fail') coveredFailRows += 1;
  }
  return {
    total_rows: result.matrix.length,
    in_scope_rows: inScopeRows,
    covered_pass_rows: coveredPassRows,
    covered_fail_rows: coveredFailRows,
    blocked_count: result.blocked.count,
    unverified_count: result.unverified.count,
    unknown_scope_count: result.unknown_scope.count,
    excluded_count: result.excluded.count,
    unverified_boundaries_count: result.unverified_boundaries.length,
    unverified_equivalence_count: result.unverified_equivalence.length,
    unverified_requirements_count: result.unverified_requirements.length,
    pass_rate: result.pass_rate.rate,
    metrics: {
      feature_design_coverage: result.metrics.feature_design_coverage,
      scenario_design_coverage: result.metrics.scenario_design_coverage,
      equivalence_coverage: result.metrics.equivalence_coverage,
      boundary_coverage: result.metrics.boundary_coverage,
      execution_coverage: result.metrics.execution_coverage,
      execution_pass_rate: result.metrics.execution_pass_rate,
      assertion_coverage: result.metrics.assertion_coverage,
      assertion_pass_rate: result.metrics.assertion_pass_rate,
      automated_replay_coverage: result.metrics.automated_replay_coverage,
      replay_coverage: result.metrics.replay_coverage,
      replay_pass_rate: result.metrics.replay_pass_rate,
      requirement_coverage: result.metrics.requirement_coverage,
      happy_path_coverage: result.metrics.happy_path_coverage,
      negative_path_coverage: result.metrics.negative_path_coverage,
      state_transition_coverage: result.metrics.state_transition_coverage,
      evidence_completeness_rate: result.metrics.evidence_completeness_rate,
    },
  };
}

