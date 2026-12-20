// Deterministic test design quality and omission validator.
// Always returns both `ok: boolean` and `valid: boolean` (ok === valid) to align all upstream callers.
// Unwraps { value, source } envelopes accurately so unknown bounds never trigger false constraint errors.

import { findReadabilityIssues } from '../case-document.mts';
import {
  cleanText,
  detectControlDesignKind,
  hasKnownPermissionRules,
  isRecord,
  normalizeDesignControl,
  normalizeFeatureId,
  parseByteSize,
  toFiniteNumber,
} from './boundary.mts';
import { evaluateBranchQuota } from './branch-quota.mts';

export interface DesignValidationIssue {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  index?: number;
  scenario_id?: string;
  case_id?: string;
  feature_id?: string;
  field?: string;
  bound?: string;
  route?: string;
}

export interface DesignValidationResult {
  ok: boolean;
  valid: boolean;
  score: number;
  issues: DesignValidationIssue[];
  branch_quota?: ReturnType<typeof evaluateBranchQuota>;
  summary: {
    total_scenarios: number;
    error_count: number;
    warning_count: number;
  };
}

function hasBoundaryConstraint(rawCtrl: unknown): boolean {
  const ctrl = normalizeDesignControl(rawCtrl);
  if (!ctrl || ctrl.in_global_nav) return false;
  const kind = detectControlDesignKind(ctrl);
  if (kind === 'number') {
    return toFiniteNumber(ctrl.min) !== null || toFiniteNumber(ctrl.max) !== null;
  }
  if (kind === 'textbox') {
    return toFiniteNumber(ctrl.minlength) !== null || toFiniteNumber(ctrl.maxlength) !== null || Boolean(ctrl.pattern);
  }
  if (kind === 'date') {
    return Boolean(ctrl.minDate || ctrl.maxDate || ctrl.min || ctrl.max || ctrl.isDateRange);
  }
  if (kind === 'file') {
    return true;
  }
  if (kind === 'pagination') {
    return true;
  }
  return parseByteSize(ctrl.maxSize) !== null || parseByteSize(ctrl.minSize) !== null;
}

function requiredMethodForKind(ctrl: unknown, kind: string | null): string[] | null {
  if (!kind) return null;
  if (kind === 'state_transition') return ['state_transition'];
  if (kind === 'permission') {
    return hasKnownPermissionRules(ctrl) ? ['decision_table', 'equivalence'] : null;
  }
  if (kind === 'filter') return ['equivalence', 'pairwise'];
  return ['equivalence'];
}

function requiresRejectScenario(rawCtrl: unknown): boolean {
  const ctrl = normalizeDesignControl(rawCtrl);
  if (!ctrl || ctrl.in_global_nav) return false;
  const kind = detectControlDesignKind(ctrl);
  if (kind && ['number', 'date', 'enum', 'file', 'pagination', 'state_transition'].includes(kind)) return true;
  if (kind === 'permission') return hasKnownPermissionRules(ctrl);
  if (kind === 'switch') return Boolean(ctrl.required);
  if (kind === 'textbox') {
    const minLen = toFiniteNumber(ctrl.minlength);
    return Boolean(
      ctrl.required
      || ctrl.pattern
      || ['email', 'url', 'tel'].includes(ctrl.input_type)
      || (minLen !== null && minLen > 0)
      || toFiniteNumber(ctrl.maxlength) !== null,
    );
  }
  return false;
}

function checkScenarioIntegrity(scenarios: Record<string, unknown>[], issues: DesignValidationIssue[]): void {
  const seenIds = new Set<string>();
  for (let i = 0; i < scenarios.length; i += 1) {
    const sc = scenarios[i];
    if (!sc) continue;
    const sid = cleanText(sc.scenario_id || sc.id);
    const fid = cleanText(sc.feature_id);
    const expected = cleanText(sc.expected);
    const outcome = cleanText(sc.expect_outcome);

    if (!sid) {
      issues.push({
        code: 'unmapped_scenario_id',
        severity: 'error',
        index: i,
        message: `Scenario at index ${i} is missing scenario_id.`,
      });
    } else if (seenIds.has(sid)) {
      issues.push({
        code: 'duplicate_scenario_id',
        severity: 'error',
        scenario_id: sid,
        message: `Duplicate scenario_id detected: "${sid}".`,
      });
    } else {
      seenIds.add(sid);
    }

    if (!fid) {
      issues.push({
        code: 'unmapped_feature_id',
        severity: 'error',
        scenario_id: sid || `#${i}`,
        message: `Scenario "${sid || `#${i}`}" is missing feature_id.`,
      });
    }

    if (!expected || (outcome && outcome !== 'accept' && outcome !== 'reject')) {
      issues.push({
        code: 'missing_assertion',
        severity: 'error',
        scenario_id: sid || `#${i}`,
        message: `Scenario "${sid || `#${i}`}" is missing a valid expected assertion or expect_outcome.`,
      });
    }
  }
}

function recordMethodForFeature(methodsByFeature: Map<string, Set<string>>, fid: string, method: string): void {
  if (!fid || !method) return;
  let set = methodsByFeature.get(fid);
  if (!set) {
    set = new Set<string>();
    methodsByFeature.set(fid, set);
  }
  set.add(method);
}

const SCENARIO_METHOD_TOKENS = ['BOUNDARY', 'EQUIVALENCE', 'DECISION_TABLE', 'STATE_TRANSITION', 'PAIRWISE'];

function recordMethodsFromScenarioRef(sid: string, methodsByFeature: Map<string, Set<string>>): void {
  const upper = sid.toUpperCase();
  for (const token of SCENARIO_METHOD_TOKENS) {
    const pos = upper.indexOf(`.${token}.`);
    if (pos > 0) {
      recordMethodForFeature(methodsByFeature, normalizeFeatureId(upper.slice(0, pos)), token.toLowerCase());
    }
  }
}

function inferMethodsFromExistingCase(item: unknown, methodsByFeature: Map<string, Set<string>>): void {
  if (!isRecord(item)) return;
  const ext = isRecord(item.extensions) ? item.extensions : {};
  const binding = isRecord(ext.design_binding) ? ext.design_binding : {};
  const rawFid = cleanText(item.feature_id || binding.feature_id);
  const directMethod = cleanText(item.method).toLowerCase();
  if (rawFid && directMethod) {
    recordMethodForFeature(methodsByFeature, normalizeFeatureId(rawFid), directMethod);
  }
  const covers: unknown[] = Array.isArray(item.covers) ? item.covers : [item.covers];
  const refs = [item.scenario_id, binding.scenario_id, ...covers].map(cleanText).filter(Boolean);
  for (const sid of refs) {
    recordMethodsFromScenarioRef(sid, methodsByFeature);
  }
}

function collectMethodsByFeature(scenarios: Record<string, unknown>[], existingCases: unknown[]): Map<string, Set<string>> {
  const methodsByFeature = new Map<string, Set<string>>();
  for (const sc of scenarios) {
    recordMethodForFeature(methodsByFeature, normalizeFeatureId(sc.feature_id), cleanText(sc.method).toLowerCase());
  }
  for (const existing of existingCases) {
    inferMethodsFromExistingCase(existing, methodsByFeature);
  }
  return methodsByFeature;
}

function checkControlCoverage(
  scenarios: Record<string, unknown>[],
  controls: unknown[],
  existingCases: unknown[],
  issues: DesignValidationIssue[],
): void {
  if (!Array.isArray(controls) || controls.length === 0) return;
  const methodsByFeature = collectMethodsByFeature(scenarios, existingCases);

  for (const rawCtrl of controls) {
    const ctrl = normalizeDesignControl(rawCtrl);
    if (!ctrl || ctrl.in_global_nav) continue;
    const fid = ctrl.feature_id;
    const kind = detectControlDesignKind(ctrl);
    const coveredMethods = methodsByFeature.get(fid) || new Set<string>();

    if (hasBoundaryConstraint(ctrl) && !coveredMethods.has('boundary')) {
      issues.push({
        code: 'missing_boundary_coverage',
        severity: 'error',
        feature_id: fid,
        message: `Constrained control "${fid}" lacks boundary value scenarios.`,
      });
    }

    const wantedMethods = requiredMethodForKind(ctrl, kind);
    if (wantedMethods && !wantedMethods.some((m) => coveredMethods.has(m))) {
      issues.push({
        code: 'missing_equivalence_coverage',
        severity: 'error',
        feature_id: fid,
        message: `Control "${fid}" (${kind}) lacks ${wantedMethods[0]} partition scenarios.`,
      });
    }
  }
}

function hasNonHappyEdgePartition(scenarios: Record<string, unknown>[]): boolean {
  return scenarios.some((sc) => {
    const pk = cleanText(sc.partition_key).toLowerCase();
    return pk.includes('miss_empty')
      || pk.includes('reset_restore')
      || pk.includes('tie_stability')
      || pk.includes('repeat_idempotent')
      || pk.includes('clear_restore');
  });
}

function collectRejectFeaturesFromExistingCases(existingCases: readonly unknown[]): Set<string> {
  const rejectFeatures = new Set<string>();
  for (const item of existingCases) {
    if (!isRecord(item)) continue;
    const outcome = cleanText(item.expect_outcome).toLowerCase();
    const caseType = cleanText(item.case_type || item.type).toLowerCase();
    const ext = isRecord(item.extensions) ? item.extensions : {};
    const binding = isRecord(ext.design_binding) ? ext.design_binding : {};
    const bindingOutcome = cleanText(binding.expect_outcome).toLowerCase();
    const isReject = outcome === 'reject' || bindingOutcome === 'reject' || caseType === 'negative';
    if (!isReject) continue;
    const fid = normalizeFeatureId(item.feature_id || binding.feature_id);
    if (fid) rejectFeatures.add(fid);
  }
  return rejectFeatures;
}

function checkShallowHappyPath(
  scenarios: Record<string, unknown>[],
  controls: unknown[],
  existingCases: unknown[],
  issues: DesignValidationIssue[],
): void {
  if (scenarios.length === 0) return;

  const hasExistingCases = Array.isArray(existingCases) && existingCases.length > 0;
  if (hasExistingCases) {
    if (!Array.isArray(controls) || controls.length === 0) return;
    const batchFeatures = new Set(
      scenarios.map((sc) => normalizeFeatureId(sc.feature_id)).filter(Boolean),
    );
    const batchRejectFeatures = new Set(
      scenarios
        .filter((sc) => sc.expect_outcome === 'reject')
        .map((sc) => normalizeFeatureId(sc.feature_id))
        .filter(Boolean),
    );
    const existingRejectFeatures = collectRejectFeaturesFromExistingCases(existingCases);
    const warnedFeatures = new Set<string>();

    for (const rawCtrl of controls) {
      if (!requiresRejectScenario(rawCtrl)) continue;
      const ctrl = normalizeDesignControl(rawCtrl);
      if (!ctrl || !ctrl.feature_id) continue;
      const fid = ctrl.feature_id;
      if (!batchFeatures.has(fid) || warnedFeatures.has(fid)) continue;
      if (batchRejectFeatures.has(fid) || existingRejectFeatures.has(fid)) continue;
      warnedFeatures.add(fid);
      issues.push({
        code: 'shallow_happy_path_only',
        severity: 'warning',
        feature_id: fid,
        message: `Constrained feature "${fid}" in current batch has 0 reject/negative scenarios.`,
      });
    }
    return;
  }

  const rejectCount = scenarios.filter((sc) => sc.expect_outcome === 'reject').length;
  if (rejectCount > 0) return;

  const mustHaveReject = Array.isArray(controls) && controls.some((ctrl) => requiresRejectScenario(ctrl));
  if (mustHaveReject) {
    issues.push({
      code: 'shallow_happy_path_only',
      severity: 'error',
      message: `Design contains ${scenarios.length} scenario(s) with 0 reject/negative cases for constrained controls.`,
    });
    return;
  }

  if (scenarios.length >= 2 && !hasNonHappyEdgePartition(scenarios)) {
    issues.push({
      code: 'shallow_happy_path_only',
      severity: 'warning',
      message: `Design contains ${scenarios.length} scenario(s) with 0 reject/negative cases (shallow happy-path-only design).`,
    });
  }
}

function checkUnknownConstraints(notes: unknown, issues: DesignValidationIssue[]): void {
  if (!Array.isArray(notes)) return;
  for (const note of notes) {
    if (!isRecord(note) || note.code !== 'unknown_bound') continue;
    issues.push({
      code: 'unknown_constraint',
      severity: 'warning',
      feature_id: cleanText(note.feature_id),
      field: cleanText(note.field),
      bound: cleanText(note.bound),
      message: cleanText(note.message) || `Unknown constraint "${cleanText(note.bound)}" on "${cleanText(note.field)}".`,
    });
  }
}

function resolveValidationControls(designOrScenarios: unknown, context: Record<string, unknown>): unknown[] {
  if (Array.isArray(context.controls)) return context.controls;
  if (isRecord(designOrScenarios) && Array.isArray(designOrScenarios.controls)) return designOrScenarios.controls;
  if (isRecord(context.inventory) && Array.isArray(context.inventory.controls)) return context.inventory.controls;
  return [];
}

function extractProseSteps(rawSteps: unknown): string[] {
  if (!Array.isArray(rawSteps)) return [];
  return rawSteps.filter((step): step is string => typeof step === 'string');
}

function checkFieldReadability(
  items: readonly Record<string, unknown>[],
  kind: 'scenario' | 'case',
  issues: DesignValidationIssue[],
): void {
  const isScenario = kind === 'scenario';
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item) continue;
    const id = isScenario
      ? cleanText(item.id || item.scenario_id) || `#${i}`
      : cleanText(item.id || item.case_id) || `#${i}`;
    const labelPrefix = isScenario ? `Scenario "${id}"` : `Case "${id}"`;
    const idField = isScenario ? { scenario_id: id } : { case_id: id };

    const title = cleanText(isScenario ? (item.title || item.name || item.label) : (item.title || item.name));
    const expected = item.expected;
    const proseSteps = extractProseSteps(item.steps);

    const detected = findReadabilityIssues({
      title,
      expected,
      steps: proseSteps,
    });

    const titleIssues = detected.filter((msg) => msg.startsWith('用例标题'));
    if (titleIssues.length > 0) {
      issues.push({
        code: 'title_readability_issue',
        severity: 'error',
        index: i,
        ...idField,
        field: 'title',
        message: `${labelPrefix} ${titleIssues.join('；')}`,
      });
    }

    const expectedIssues = detected.filter(
      (msg) => msg.startsWith('预期结果') && msg.includes('包含选择器/自动化指令或内部编码'),
    );
    if (expectedIssues.length > 0) {
      issues.push({
        code: 'expected_readability_issue',
        severity: 'error',
        index: i,
        ...idField,
        field: 'expected',
        message: `${labelPrefix} ${expectedIssues.join('；')}`,
      });
    }

    const stepIssues = detected.filter(
      (msg) => /^第 \d+ 步/.test(msg) && msg.includes('包含选择器/自动化指令或内部编码'),
    );
    if (stepIssues.length > 0) {
      issues.push({
        code: 'steps_readability_issue',
        severity: 'error',
        index: i,
        ...idField,
        field: 'steps',
        message: `${labelPrefix} ${stepIssues.join('；')}`,
      });
    }
  }
}

function checkTitleReadability(
  scenarios: readonly Record<string, unknown>[],
  existingCases: readonly unknown[],
  issues: DesignValidationIssue[],
): void {
  checkFieldReadability(scenarios, 'scenario', issues);
  checkFieldReadability(existingCases.filter(isRecord), 'case', issues);
}

export function validateDesign(designOrScenarios: unknown, context: unknown = {}): DesignValidationResult {
  const safeContext = isRecord(context) ? context : {};
  const scenarios = Array.isArray(designOrScenarios)
    ? designOrScenarios.filter(isRecord)
    : (isRecord(designOrScenarios) && Array.isArray(designOrScenarios.scenarios) ? designOrScenarios.scenarios.filter(isRecord) : []);
  const controls = resolveValidationControls(designOrScenarios, safeContext);
  const existingCases = Array.isArray(safeContext.cases)
    ? safeContext.cases
    : (Array.isArray(safeContext.existingCases) ? safeContext.existingCases : []);
  const notes = Array.isArray(safeContext.notes)
    ? safeContext.notes
    : (isRecord(designOrScenarios) && Array.isArray(designOrScenarios.notes) ? designOrScenarios.notes : []);

  const issues: DesignValidationIssue[] = [];
  checkScenarioIntegrity(scenarios, issues);
  checkTitleReadability(scenarios, existingCases, issues);
  checkControlCoverage(scenarios, controls, existingCases, issues);
  checkShallowHappyPath(scenarios, controls, existingCases, issues);
  checkUnknownConstraints(notes, issues);

  const branchQuota = evaluateBranchQuota({
    inventory: isRecord(safeContext.inventory) ? safeContext.inventory : null,
    scenarios,
    cases: existingCases,
    strict: safeContext.strictBranchQuota === true || safeContext.branchQuotaStrict === true,
    autoGenerated: safeContext.autoGenerated === true,
    enforce: typeof safeContext.branchQuotaEnforce === 'boolean' ? safeContext.branchQuotaEnforce : undefined,
    minNegativeRatio: typeof safeContext.minNegativeRatio === 'number' ? safeContext.minNegativeRatio : 0.45,
  });
  if (branchQuota.evaluated && Array.isArray(branchQuota.issues) && branchQuota.issues.length > 0) {
    issues.push(...branchQuota.issues);
  }

  const errorCount = issues.filter((item) => item.severity === 'error').length;
  const warningCount = issues.filter((item) => item.severity === 'warning').length;
  const score = Math.max(0, 100 - errorCount * 20 - warningCount * 5);
  const isValid = errorCount === 0;

  return {
    ok: isValid,
    valid: isValid,
    score,
    issues,
    ...(branchQuota.evaluated ? { branch_quota: branchQuota } : {}),
    summary: {
      total_scenarios: scenarios.length,
      error_count: errorCount,
      warning_count: warningCount,
    },
  };
}
