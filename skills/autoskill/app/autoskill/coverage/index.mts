// Barrel export and top-level orchestrator for the P0 Coverage Matrix & 8-Metric Coverage Engine.

import type { ControlCardInput, PageEpBvaGapManifest } from '../inventory/ep-bva-card.mts';
import {
  buildStructuredEvidence,
  collectEvidence,
  deriveEpBvaCoveredKeys,
  evaluateAssertionVerification,
  evaluateReplayEvidence,
  isExecutedStatus,
  isStaleCaseEvidence,
  normalizeExecutionStatus,
  toCanonicalExecutionLabel,
} from './evidence.mts';
import { classifyGaps, GAP_CATEGORIES, GAP_PRIORITIES } from './gaps.mts';
import { evaluateCompletionCoverageGate, evaluateDesignCoverageGate } from './gate.mts';
import type { CompletionGateThresholds, ControlAttributionInput, DesignGateThresholds, FrontierInput } from './gate.mts';
import { buildCoverageMatrix, EIGHT_METRIC_DEFS, EIGHT_METRIC_KEYS } from './matrix.mts';
import {
  canonFeatureKey,
  deriveBoundaryObligations,
  deriveEquivalenceObligations,
  deriveFeatureObligations,
  deriveObligations,
  deriveRequirementObligations,
  deriveScenarioObligations,
  deriveUnknownConstraints,
  findOutOfScopeMatch,
  isValidOutOfScopeReason,
  normalizeOutOfScopeList,
} from './obligations.mts';

export interface EvaluateCoverageEngineInput {
  inventory?: Record<string, unknown> | unknown[] | null;
  scope?: Record<string, unknown> | unknown[] | null;
  design?: Record<string, unknown> | null;
  requirements?: unknown[] | null;
  outOfScope?: unknown[] | null;
  cases?: unknown[] | null;
  executions?: unknown;
  replays?: unknown;
  epBvaManifests?: readonly PageEpBvaGapManifest[];
  controls?: readonly ControlCardInput[];
  coveredEpBvaKeys?: ReadonlySet<string> | readonly string[];
  designThresholds?: DesignGateThresholds;
  completionThresholds?: CompletionGateThresholds;
  controlAttribution?: ControlAttributionInput | null;
  frontier?: FrontierInput | null;
}

function asEngineRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractControlsFromInventory(inventory: unknown): ControlCardInput[] {
  const inv = asEngineRecord(inventory);
  if (!inv || !Array.isArray(inv.controls)) return [];
  const pageUrlById = new Map<string, string>();
  if (Array.isArray(inv.pages)) {
    for (const rawPage of inv.pages) {
      const page = asEngineRecord(rawPage);
      if (!page) continue;
      const pid = typeof page.page_id === 'string' ? page.page_id.trim() : '';
      const url = typeof page.sample_url === 'string' && page.sample_url.trim()
        ? page.sample_url.trim()
        : (typeof page.url === 'string' && page.url.trim()
          ? page.url.trim()
          : (typeof page.route_pattern === 'string' ? page.route_pattern.trim() : ''));
      if (pid && url) pageUrlById.set(pid, url);
    }
  }
  const out: ControlCardInput[] = [];
  for (const rawCtrl of inv.controls) {
    const ctrl = asEngineRecord(rawCtrl);
    if (!ctrl || ctrl.in_global_nav === true) continue;
    const controlId = typeof ctrl.control_id === 'string' ? ctrl.control_id.trim() : '';
    if (!controlId) continue;
    const constraints = asEngineRecord(ctrl.constraints) ?? {};
    const pid = typeof ctrl.page_id === 'string' ? ctrl.page_id.trim() : '';
    const pageUrl = (typeof ctrl.page_url === 'string' && ctrl.page_url.trim())
      || (typeof ctrl.url === 'string' && ctrl.url.trim())
      || (typeof ctrl.route === 'string' && ctrl.route.trim())
      || (pid ? (pageUrlById.get(pid) ?? '') : '');
    const rawOpts = constraints.options ?? ctrl.options;
    const options = Array.isArray(rawOpts)
      ? rawOpts
        .map((opt) => {
          if (typeof opt === 'string') return opt;
          const optRec = asEngineRecord(opt);
          return typeof optRec?.value === 'string'
            ? optRec.value
            : (typeof optRec?.label === 'string' ? optRec.label : '');
        })
        .filter(Boolean)
      : undefined;
    const framePath = Array.isArray(ctrl.frame_path)
      ? ctrl.frame_path.filter((p): p is string => typeof p === 'string')
      : (typeof ctrl.frame_path === 'string'
        ? ctrl.frame_path
        : (typeof ctrl.frame_selector === 'string' ? ctrl.frame_selector : undefined));
    const shadowPath = Array.isArray(ctrl.shadow_path)
      ? ctrl.shadow_path.filter((p): p is string => typeof p === 'string')
      : (typeof ctrl.shadow_path === 'string' ? ctrl.shadow_path : undefined);
    out.push({
      control_id: controlId,
      ...(typeof ctrl.feature_id === 'string' ? { feature_id: ctrl.feature_id } : {}),
      ...(typeof ctrl.label === 'string' ? { label: ctrl.label } : {}),
      ...(typeof ctrl.selector === 'string' ? { selector: ctrl.selector } : {}),
      ...(typeof ctrl.control_kind === 'string'
        ? { kind: ctrl.control_kind }
        : (typeof ctrl.kind === 'string' ? { kind: ctrl.kind } : (typeof ctrl.role === 'string' ? { kind: ctrl.role } : {}))),
      ...(typeof ctrl.input_type === 'string'
        ? { type: ctrl.input_type }
        : (typeof ctrl.type === 'string' ? { type: ctrl.type } : {})),
      ...(typeof (constraints.required ?? ctrl.required) === 'boolean' ? { required: (constraints.required ?? ctrl.required) as boolean } : {}),
      ...(constraints.min !== undefined || ctrl.min !== undefined ? { min: (constraints.min ?? ctrl.min) as number | string | null } : {}),
      ...(constraints.max !== undefined || ctrl.max !== undefined ? { max: (constraints.max ?? ctrl.max) as number | string | null } : {}),
      ...(constraints.step !== undefined || ctrl.step !== undefined ? { step: (constraints.step ?? ctrl.step) as number | string | null } : {}),
      ...(typeof (constraints.minlength ?? ctrl.minlength) === 'number' ? { minlength: (constraints.minlength ?? ctrl.minlength) as number } : {}),
      ...(typeof (constraints.maxlength ?? ctrl.maxlength) === 'number' ? { maxlength: (constraints.maxlength ?? ctrl.maxlength) as number } : {}),
      ...(typeof (constraints.pattern ?? ctrl.pattern) === 'string' ? { pattern: (constraints.pattern ?? ctrl.pattern) as string } : {}),
      ...(typeof (constraints.accept ?? ctrl.accept) === 'string' ? { accept: (constraints.accept ?? ctrl.accept) as string } : {}),
      ...(typeof (constraints.maxSize ?? ctrl.maxSize) === 'string' || typeof (constraints.maxSize ?? ctrl.maxSize) === 'number'
        ? { maxSize: (constraints.maxSize ?? ctrl.maxSize) as number | string }
        : {}),
      ...(typeof (constraints.disabled ?? ctrl.disabled) === 'boolean' ? { disabled: (constraints.disabled ?? ctrl.disabled) as boolean } : {}),
      ...(typeof (constraints.readonly ?? ctrl.readonly) === 'boolean' ? { readonly: (constraints.readonly ?? ctrl.readonly) as boolean } : {}),
      ...(typeof (constraints.multiple ?? ctrl.multiple) === 'boolean' ? { multiple: (constraints.multiple ?? ctrl.multiple) as boolean } : {}),
      ...(options && options.length > 0 ? { options } : {}),
      ...(framePath ? { frame_path: framePath } : {}),
      ...(shadowPath ? { shadow_path: shadowPath } : {}),
      ...(pageUrl ? { page_url: pageUrl } : {}),
    });
  }
  return out;
}

export function evaluateCoverageEngine({
  inventory = null,
  scope = null,
  design = null,
  requirements = null,
  outOfScope = null,
  cases = null,
  executions = null,
  replays = null,
  epBvaManifests,
  controls,
  coveredEpBvaKeys,
  designThresholds = {},
  completionThresholds = {},
  controlAttribution = null,
  frontier = null,
}: EvaluateCoverageEngineInput = {}) {
  const obligations = deriveObligations({
    inventory,
    scope,
    design,
    requirements,
    outOfScope,
  });
  const caseList = Array.isArray(cases) ? cases : (Array.isArray(design?.cases) ? design.cases : []);
  const evidence = collectEvidence({
    cases: caseList,
    executions,
    replays,
    obligations,
  });
  const matrixResult = buildCoverageMatrix({ obligations, evidence });
  const effectiveControls = Array.isArray(controls)
    ? controls
    : extractControlsFromInventory(inventory);
  const derivedCoveredKeys = deriveEpBvaCoveredKeys(caseList, executions);
  if (coveredEpBvaKeys) {
    for (const key of coveredEpBvaKeys) {
      if (typeof key === 'string' && key.trim()) derivedCoveredKeys.add(key.trim());
    }
  }
  const gaps = classifyGaps({
    obligations,
    evidence,
    matrixResult,
    ...(Array.isArray(epBvaManifests) && epBvaManifests.length > 0 ? { epBvaManifests } : {}),
    ...(effectiveControls.length > 0 ? { controls: effectiveControls } : {}),
    coveredEpBvaKeys: derivedCoveredKeys,
  });
  const designGate = evaluateDesignCoverageGate({
    obligations,
    matrixResult,
    gaps,
    cases: caseList,
    thresholds: designThresholds,
  });
  const completionGate = evaluateCompletionCoverageGate({
    obligations,
    evidence,
    matrixResult,
    gaps,
    designGate,
    controlAttribution,
    frontier,
    thresholds: completionThresholds,
  });

  const summary = {
    metrics: matrixResult.metrics,
    metric_details: matrixResult.metric_details,
    pass_rate: matrixResult.pass_rate?.rate ?? null,
    passed_count: evidence.buckets.passed.length,
    failed_count: evidence.buckets.failed.length,
    executed_count: evidence.buckets.executed.length,
    not_run_count: evidence.buckets.not_run.length,
    blocked_count: matrixResult.blocked.count,
    unverified_count: matrixResult.unverified.count,
    unknown_scope_count: matrixResult.unknown_scope.count,
    excluded_count: matrixResult.excluded.count,
    evidence_complete_count: evidence.buckets.evidence_complete.length,
    stale_evidence_count: evidence.buckets.stale_evidence.length,
    cases_total: evidence.cases.filter((c) => !c.out_of_scope).length,
    cases_evidence: evidence.structured,
  };

  return {
    obligations,
    evidence,
    summary,
    matrix: matrixResult.matrix,
    metrics: matrixResult.metrics,
    metric_details: matrixResult.metric_details,
    pass_rate: matrixResult.pass_rate,
    blocked: matrixResult.blocked,
    unverified: matrixResult.unverified,
    unknown_scope: matrixResult.unknown_scope,
    excluded: matrixResult.excluded,
    gaps,
    gates: {
      design: designGate,
      completion: completionGate,
    },
  };
}

export {
  buildCoverageMatrix,
  canonFeatureKey,
  buildStructuredEvidence,
  classifyGaps,
  collectEvidence,
  deriveEpBvaCoveredKeys,
  deriveBoundaryObligations,
  deriveEquivalenceObligations,
  deriveFeatureObligations,
  deriveObligations,
  deriveRequirementObligations,
  deriveScenarioObligations,
  deriveUnknownConstraints,
  EIGHT_METRIC_DEFS,
  EIGHT_METRIC_KEYS,
  evaluateAssertionVerification,
  evaluateCompletionCoverageGate,
  evaluateDesignCoverageGate,
  evaluateReplayEvidence,
  findOutOfScopeMatch,
  GAP_CATEGORIES,
  GAP_PRIORITIES,
  isExecutedStatus,
  isStaleCaseEvidence,
  isValidOutOfScopeReason,
  normalizeExecutionStatus,
  normalizeOutOfScopeList,
  toCanonicalExecutionLabel,
};
