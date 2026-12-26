// Classify and prioritize coverage gaps across features, boundaries, equivalence, executions, assertions, cold replay, blocked/permission, and unknown constraints.

import { textOrEmpty } from '../core/text.mts';
import {
  buildPageEpBvaGapManifest,
  type ControlCardInput,
  type PageEpBvaGapManifest,
} from '../inventory/ep-bva-card.mts';
import type { CollectedCaseRecord, CollectEvidenceResult } from './evidence.mts';
import type { BuildCoverageMatrixResult } from './matrix.mts';
import { canonFeatureKey, type DeriveObligationsResult, type FeatureObligation } from './obligations.mts';

export type GapPriority = 'P0' | 'P1' | 'P2';

export interface GapItem {
  category: string;
  priority: GapPriority;
  id: string;
  feature_id?: string;
  scenario_id?: string;
  case_id?: string;
  control_id?: string;
  slot_kind?: string;
  suggested_scenario_id?: string;
  route?: string;
  page_url?: string;
  page?: string;
  module?: string;
  label: string;
  reason: string;
  source?: string;
  permission_insufficient?: boolean;
}

export interface GapBuckets {
  unexecutedCases: GapItem[];
  assertionlessCases: GapItem[];
  unreplayedCases: GapItem[];
  blockedItems: GapItem[];
  permissionInsufficientItems: GapItem[];
  unverifiedItems: GapItem[];
}

export interface ClassifyGapsInput {
  obligations: DeriveObligationsResult;
  evidence: CollectEvidenceResult;
  matrixResult: BuildCoverageMatrixResult;
  epBvaManifests?: readonly PageEpBvaGapManifest[];
  controls?: readonly ControlCardInput[];
  coveredEpBvaKeys?: ReadonlySet<string> | readonly string[];
}

export interface ClassifyGapsResult {
  total: number;
  by_priority: Record<GapPriority, GapItem[]>;
  by_priority_counts: Record<GapPriority, number>;
  by_category: {
    uncovered_features: GapItem[];
    missing_scenarios: GapItem[];
    missing_boundaries: GapItem[];
    missing_equivalence: GapItem[];
    unexecuted_cases: GapItem[];
    assertionless_cases: GapItem[];
    unreplayed_cases: GapItem[];
    blocked_items: GapItem[];
    permission_insufficient_items: GapItem[];
    unverified_items: GapItem[];
    uncovered_requirements: GapItem[];
    unknown_constraints: GapItem[];
  };
  by_category_counts: {
    uncovered_features: number;
    missing_scenarios: number;
    missing_boundaries: number;
    missing_equivalence: number;
    unexecuted_cases: number;
    assertionless_cases: number;
    unreplayed_cases: number;
    blocked_items: number;
    permission_insufficient_items: number;
    unverified_items: number;
    uncovered_requirements: number;
    unknown_constraints: number;
  };
  items: GapItem[];
}

export const GAP_PRIORITIES = Object.freeze({
  P0: 'P0' as const,
  P1: 'P1' as const,
  P2: 'P2' as const,
});

export const GAP_CATEGORIES = Object.freeze({
  UNCOVERED_FEATURE: 'uncovered_feature',
  MISSING_SCENARIO: 'missing_scenario',
  MISSING_BOUNDARY: 'missing_boundary',
  MISSING_EQUIVALENCE: 'missing_equivalence',
  UNEXECUTED_CASE: 'unexecuted_case',
  ASSERTIONLESS_CASE: 'assertionless_case',
  UNREPLAYED_CASE: 'unreplayed_case',
  BLOCKED_ITEM: 'blocked_item',
  UNVERIFIED_ITEM: 'unverified_item',
  UNCOVERED_REQUIREMENT: 'uncovered_requirement',
  UNKNOWN_CONSTRAINT: 'unknown_constraint',
});

const PERMISSION_PATTERN = /(无权限|权限不足|越权|未授权|未登录|401|403|forbidden|unauthorized|permission[_\s-]*denied|access[_\s-]*denied)/i;
const PRIORITY_ORDER: Readonly<Record<GapPriority, number>> = Object.freeze({ P0: 0, P1: 1, P2: 2 });
const CATEGORY_ORDER: Readonly<Record<string, number>> = Object.freeze({
  [GAP_CATEGORIES.UNCOVERED_FEATURE]: 0,
  [GAP_CATEGORIES.MISSING_SCENARIO]: 1,
  [GAP_CATEGORIES.MISSING_BOUNDARY]: 2,
  [GAP_CATEGORIES.UNEXECUTED_CASE]: 3,
  [GAP_CATEGORIES.ASSERTIONLESS_CASE]: 4,
  [GAP_CATEGORIES.UNVERIFIED_ITEM]: 5,
  [GAP_CATEGORIES.UNREPLAYED_CASE]: 6,
});

function isPermissionBlocked(reason: unknown): boolean {
  return PERMISSION_PATTERN.test(String(reason || ''));
}

export function compareGapItems(a: GapItem, b: GapItem): number {
  const priorityDiff = (PRIORITY_ORDER[a.priority] ?? 9) - (PRIORITY_ORDER[b.priority] ?? 9);
  if (priorityDiff !== 0) return priorityDiff;
  const catRankA = CATEGORY_ORDER[String(a.category || '')] ?? 99;
  const catRankB = CATEGORY_ORDER[String(b.category || '')] ?? 99;
  if (catRankA !== catRankB) return catRankA - catRankB;
  const categoryDiff = String(a.category || '').localeCompare(String(b.category || ''));
  if (categoryDiff !== 0) return categoryDiff;
  const featureDiff = String(a.feature_id || '').localeCompare(String(b.feature_id || ''));
  if (featureDiff !== 0) return featureDiff;
  const scenarioDiff = String(a.scenario_id || a.case_id || '').localeCompare(
    String(b.scenario_id || b.case_id || ''),
  );
  if (scenarioDiff !== 0) return scenarioDiff;
  const idDiff = String(a.id || '').localeCompare(String(b.id || ''));
  if (idDiff !== 0) return idDiff;
  return String(a.reason || '').localeCompare(String(b.reason || ''));
}

function isFeatureLinkedToCase(
  feat: FeatureObligation,
  obligations: DeriveObligationsResult,
  evidence: CollectEvidenceResult,
): boolean {
  if ((evidence.byFeatureId.get(feat.feature_id) || []).length > 0) return true;
  const featScenarios = obligations.scenarios.filter((s) => s.feature_id === feat.feature_id && !s.out_of_scope);
  return featScenarios.some((s) => (evidence.byScenarioId.get(s.scenario_id) || []).length > 0);
}

const BVA_EP_SLOT_KINDS = new Set([
  'min_minus_step',
  'min',
  'max',
  'max_plus_step',
  'minlength_minus_1',
  'minlength',
  'maxlength',
  'maxlength_plus_1',
  'date_before_min',
  'date_min',
  'date_max',
  'date_after_max',
  'file_empty',
  'file_oversize',
]);

const BOUNDARY_SUFFIX_TO_SLOT_KIND: Readonly<Record<string, string>> = Object.freeze({
  below_min: 'min_minus_step',
  above_max: 'max_plus_step',
  min_len: 'minlength',
  below_min_len: 'minlength_minus_1',
  max_len: 'maxlength',
  above_max_len: 'maxlength_plus_1',
});

export function epBvaGapDedupKey(
  featureId: string,
  controlId: string,
  slotKind: string,
  sample?: string | number | boolean,
): string {
  const sampleText = sample !== undefined && sample !== null ? String(sample) : '';
  return `${featureId}|${controlId}|${slotKind}|${sampleText}`;
}

function normalizeSlotKindToken(raw: string): string {
  const clean = raw.trim().toLowerCase();
  return Object.hasOwn(BOUNDARY_SUFFIX_TO_SLOT_KIND, clean)
    ? (BOUNDARY_SUFFIX_TO_SLOT_KIND[clean] ?? clean)
    : clean;
}

function locationMeta(
  pageValue: unknown,
  moduleValue: unknown,
): { route?: string; page_url?: string; page?: string; module?: string } {
  const page = typeof pageValue === 'string' ? pageValue.trim() : '';
  const mod = typeof moduleValue === 'string' ? moduleValue.trim() : '';
  return {
    ...(page ? { route: page, page_url: page, page } : {}),
    ...(mod && mod !== '未分组' ? { module: mod } : {}),
  };
}

function buildFeatureMetaLookup(obligations: DeriveObligationsResult): Map<string, FeatureObligation> {
  const map = new Map<string, FeatureObligation>();
  for (const feat of obligations.features || []) {
    if (!feat.feature_id) continue;
    map.set(feat.feature_id, feat);
    const canon = canonFeatureKey(feat.feature_id);
    if (canon && !map.has(canon)) {
      map.set(canon, feat);
    }
  }
  return map;
}

function lookupFeatureMeta(
  featureLookup: Map<string, FeatureObligation>,
  rawFeatureId: unknown,
): FeatureObligation | undefined {
  const clean = typeof rawFeatureId === 'string' ? rawFeatureId.trim() : textOrEmpty(rawFeatureId).trim();
  if (!clean) return undefined;
  const exact = featureLookup.get(clean);
  if (exact) return exact;
  const canon = canonFeatureKey(clean);
  return canon ? featureLookup.get(canon) : undefined;
}

function collectUncoveredFeatureGaps(
  obligations: DeriveObligationsResult,
  evidence: CollectEvidenceResult,
): GapItem[] {
  const uncovered: GapItem[] = [];
  for (const feat of obligations.features) {
    if (feat.out_of_scope) continue;
    if (feat.designed && isFeatureLinkedToCase(feat, obligations, evidence)) continue;
    uncovered.push({
      category: GAP_CATEGORIES.UNCOVERED_FEATURE,
      priority: GAP_PRIORITIES.P0,
      id: feat.feature_id,
      feature_id: feat.feature_id,
      ...locationMeta(feat.page, feat.module),
      label: `${feat.feature_id}(${feat.name})`,
      reason: feat.designed ? '功能点已设计但尚无关联用例' : '已发现功能点尚未进行场景设计',
      source: feat.source,
    });
  }
  return uncovered;
}

function collectMissingScenarioGaps(
  obligations: DeriveObligationsResult,
  evidence: CollectEvidenceResult,
  featureLookup: Map<string, FeatureObligation>,
): GapItem[] {
  const missing: GapItem[] = [];
  for (const sc of obligations.scenarios) {
    if (sc.out_of_scope) continue;
    const linked = evidence.byScenarioId.get(sc.scenario_id) || [];
    if (sc.designed && linked.length > 0) continue;
    const feat = lookupFeatureMeta(featureLookup, sc.feature_id);
    const resolvedFeatureId = feat?.feature_id || sc.feature_id;
    missing.push({
      category: GAP_CATEGORIES.MISSING_SCENARIO,
      priority: sc.mandatory ? GAP_PRIORITIES.P0 : GAP_PRIORITIES.P1,
      id: sc.scenario_id,
      feature_id: resolvedFeatureId,
      scenario_id: sc.scenario_id,
      ...locationMeta(sc.page_url ?? sc.route ?? sc.page ?? feat?.page, sc.module ?? feat?.module),
      label: `${sc.scenario_id}(${sc.name})`,
      reason: sc.designed ? '场景已声明但缺少对应用例' : `缺少必测场景（${sc.scenario_type}）`,
      source: sc.source,
    });
  }
  return missing;
}

function collectFeatureAndScenarioGaps(
  obligations: DeriveObligationsResult,
  evidence: CollectEvidenceResult,
  featureLookup: Map<string, FeatureObligation>,
) {
  return {
    uncoveredFeatures: collectUncoveredFeatureGaps(obligations, evidence),
    missingScenarios: collectMissingScenarioGaps(obligations, evidence, featureLookup),
  };
}

function collectDesignMethodGaps(
  matrixResult: BuildCoverageMatrixResult,
  featureLookup: Map<string, FeatureObligation>,
) {
  const missingBoundaries: GapItem[] = (matrixResult.unverified_boundaries || []).map((b) => {
    const feat = lookupFeatureMeta(featureLookup, b.feature_id);
    const resolvedFeatureId = feat?.feature_id || b.feature_id;
    const suffix = b.id.includes(':B:') ? (b.id.split(':').pop() ?? '') : '';
    const slotKind = suffix && !/^\d+$/.test(suffix) ? normalizeSlotKindToken(suffix) : '';
    return {
      category: GAP_CATEGORIES.MISSING_BOUNDARY,
      priority: GAP_PRIORITIES.P0,
      id: b.id,
      feature_id: resolvedFeatureId,
      ...(b.scenario_id ? { scenario_id: b.scenario_id } : {}),
      ...(slotKind ? { slot_kind: slotKind } : {}),
      ...locationMeta(b.page_url ?? b.route ?? b.page ?? feat?.page, b.module ?? feat?.module),
      label: b.label,
      reason: '必测边界点缺少带独立断言的执行验证',
      source: b.source,
    };
  });

  const missingEquivalence: GapItem[] = (matrixResult.unverified_equivalence || []).map((eq) => {
    const feat = lookupFeatureMeta(featureLookup, eq.feature_id);
    const resolvedFeatureId = feat?.feature_id || eq.feature_id;
    return {
      category: GAP_CATEGORIES.MISSING_EQUIVALENCE,
      priority: GAP_PRIORITIES.P1,
      id: eq.id,
      feature_id: resolvedFeatureId,
      ...(eq.scenario_id ? { scenario_id: eq.scenario_id } : {}),
      ...locationMeta(eq.page_url ?? eq.route ?? eq.page ?? feat?.page, eq.module ?? feat?.module),
      label: eq.label,
      reason: `等价类（${eq.partition_type}）缺少带独立断言的执行验证`,
      source: eq.source,
    };
  });

  const uncoveredRequirements: GapItem[] = (matrixResult.unverified_requirements || []).map((req) => ({
    category: GAP_CATEGORIES.UNCOVERED_REQUIREMENT,
    priority: GAP_PRIORITIES.P0,
    id: req.id,
    ...locationMeta('', req.module),
    label: `${req.id}(${req.title})`,
    reason: '已登记需求缺少独立验证证据',
    source: req.source,
  }));

  return { missingBoundaries, missingEquivalence, uncoveredRequirements };
}

function buildManifestsFromControls(
  controls: readonly ControlCardInput[],
  coveredKeys: ReadonlySet<string> | readonly string[],
): PageEpBvaGapManifest[] {
  const byPage = new Map<string, ControlCardInput[]>();
  for (const ctrl of controls) {
    const pageKey = String(ctrl.page_url ?? ctrl.url ?? ctrl.route ?? '').trim();
    let bucket = byPage.get(pageKey);
    if (!bucket) {
      bucket = [];
      byPage.set(pageKey, bucket);
    }
    bucket.push(ctrl);
  }
  const manifests: PageEpBvaGapManifest[] = [];
  for (const [pageUrl, pageControls] of byPage.entries()) {
    manifests.push(buildPageEpBvaGapManifest(pageUrl, pageControls, coveredKeys));
  }
  return manifests;
}

function mergeEpBvaManifestGaps(
  manifests: readonly PageEpBvaGapManifest[],
  missingBoundaries: GapItem[],
  missingEquivalence: GapItem[],
  featureLookup: Map<string, FeatureObligation>,
  coveredKeys: ReadonlySet<string> | readonly string[] = [],
): void {
  const seenKeys = new Set<string>();
  const unscopedFeatureSlotBudget = new Map<string, number>();
  const seenExplicitScenarioIds = new Set<string>();
  const normalizedCovered = new Set<string>();
  for (const rawKey of coveredKeys) {
    const clean = String(rawKey || '').trim();
    if (!clean) continue;
    normalizedCovered.add(clean);
    const colonIdx = clean.indexOf(':');
    if (colonIdx > 0) {
      const prefix = clean.slice(0, colonIdx).trim();
      const rest = clean.slice(colonIdx + 1).trim();
      const slotPart = rest.split(':')[0] ?? '';
      if (prefix && slotPart) {
        normalizedCovered.add(`${prefix}:${normalizeSlotKindToken(slotPart)}`);
      }
    }
  }

  const indexExisting = (item: GapItem): void => {
    const fid = String(item.feature_id || '').trim();
    const cid = String(item.control_id || '').trim();
    const slot = normalizeSlotKindToken(String(item.slot_kind || ''));
    if (fid && slot) {
      if (cid) {
        seenKeys.add(epBvaGapDedupKey(fid, cid, slot));
      } else {
        const key = `${fid}|${slot}`;
        unscopedFeatureSlotBudget.set(key, (unscopedFeatureSlotBudget.get(key) ?? 0) + 1);
      }
    }
    if (item.scenario_id) seenExplicitScenarioIds.add(item.scenario_id);
  };
  for (const item of missingBoundaries) {
    indexExisting(item);
  }
  for (const item of missingEquivalence) {
    indexExisting(item);
  }

  for (const manifest of manifests) {
    const pageUrl = String(manifest.page_url || '').trim();
    for (const slot of manifest.missing_slots || []) {
      const featureId = String(slot.feature_id || slot.control_id || '').trim();
      const controlId = String(slot.control_id || '').trim();
      const slotKind = String(slot.slot_kind || '').trim();
      const normSlot = normalizeSlotKindToken(slotKind);
      const dedupKey = epBvaGapDedupKey(featureId, controlId, normSlot, slot.sample);
      const baseControlSlotKey = epBvaGapDedupKey(featureId, controlId, normSlot);
      const featNormSlotKey = featureId && normSlot ? `${featureId}:${normSlot}` : '';
      const rawControlSlotKey = controlId && slotKind ? `${controlId}:${slotKind}` : '';
      const rawControlSampleKey = rawControlSlotKey && slot.sample !== undefined ? `${rawControlSlotKey}:${String(slot.sample)}` : '';
      const isCoveredByFeatureSlot = Boolean(
        (rawControlSampleKey && normalizedCovered.has(rawControlSampleKey))
        || (rawControlSlotKey && slot.sample === undefined && normalizedCovered.has(rawControlSlotKey))
        || (featNormSlotKey && normalizedCovered.has(featNormSlotKey))
        || (slot.suggested_scenario_id && normalizedCovered.has(slot.suggested_scenario_id)),
      );
      if (
        isCoveredByFeatureSlot
        || seenKeys.has(dedupKey)
        || (controlId && slot.sample === undefined && seenKeys.has(baseControlSlotKey))
        || (slot.suggested_scenario_id && seenExplicitScenarioIds.has(slot.suggested_scenario_id))
      ) {
        continue;
      }
      // Consume at most one matching unscoped obligation (no control_id) per control slot
      // so control #2 under the same feature_id + slot_kind is never silently suppressed.
      const featSlotKey = `${featureId}|${normSlot}`;
      const remainingBudget = featureId && normSlot ? (unscopedFeatureSlotBudget.get(featSlotKey) ?? 0) : 0;
      if (remainingBudget > 0) {
        unscopedFeatureSlotBudget.set(featSlotKey, remainingBudget - 1);
        seenKeys.add(dedupKey);
        continue;
      }
      seenKeys.add(dedupKey);

      const feat = lookupFeatureMeta(featureLookup, featureId);
      const resolvedFeatureId = feat?.feature_id || featureId;
      const isBva = BVA_EP_SLOT_KINDS.has(normSlot);
      const gap: GapItem = {
        category: isBva ? GAP_CATEGORIES.MISSING_BOUNDARY : GAP_CATEGORIES.MISSING_EQUIVALENCE,
        priority: isBva ? GAP_PRIORITIES.P0 : GAP_PRIORITIES.P1,
        id: slot.suggested_scenario_id || `${controlId}:${slotKind}${slot.sample !== undefined ? `:${String(slot.sample)}` : ''}`,
        feature_id: resolvedFeatureId,
        control_id: controlId,
        slot_kind: slotKind,
        ...(slot.suggested_scenario_id ? { suggested_scenario_id: slot.suggested_scenario_id } : {}),
        ...locationMeta(pageUrl || feat?.page, feat?.module),
        label: `${controlId}:${slotKind}${slot.sample !== undefined ? `(${String(slot.sample)})` : ''}`,
        reason: isBva
          ? `控件 ${controlId} 边界槽位 ${slotKind} 缺少带独立断言的执行验证`
          : `控件 ${controlId} 等价类槽位 ${slotKind} 缺少带独立断言的执行验证`,
        source: 'ep_bva_manifest',
      };
      if (isBva) missingBoundaries.push(gap);
      else {
        missingEquivalence.push(gap);
      }
    }
  }
}

function recordBlockedCaseGap(
  c: CollectedCaseRecord,
  buckets: GapBuckets,
  featureLookup: Map<string, FeatureObligation>,
): void {
  const perm = isPermissionBlocked(c.reason);
  const feat = lookupFeatureMeta(featureLookup, c.feature_id);
  const resolvedFeatureId = feat?.feature_id || c.feature_id;
  const entry: GapItem = {
    category: GAP_CATEGORIES.BLOCKED_ITEM,
    priority: GAP_PRIORITIES.P1,
    id: c.case_id,
    case_id: c.case_id,
    feature_id: resolvedFeatureId,
    ...locationMeta(feat?.page, feat?.module),
    label: `${c.case_id}(${c.title})`,
    permission_insufficient: perm,
    reason: c.reason || (perm ? '账号权限不足导致阻塞' : '执行受阻'),
  };
  buckets.blockedItems.push(entry);
  if (perm) buckets.permissionInsufficientItems.push(entry);
}

function makeCaseGapEntry(
  c: CollectedCaseRecord,
  category: string,
  priority: GapPriority,
  reason: string,
  featureLookup: Map<string, FeatureObligation>,
): GapItem {
  const feat = lookupFeatureMeta(featureLookup, c.feature_id);
  const resolvedFeatureId = feat?.feature_id || c.feature_id;
  return {
    category,
    priority,
    id: c.case_id,
    case_id: c.case_id,
    feature_id: resolvedFeatureId,
    ...locationMeta(feat?.page, feat?.module),
    label: `${c.case_id}(${c.title})`,
    reason,
  };
}

function classifySingleCaseGap(
  c: CollectedCaseRecord,
  buckets: GapBuckets,
  featureLookup: Map<string, FeatureObligation>,
): void {
  if (c.execution_status === 'not_run') {
    buckets.unexecutedCases.push(makeCaseGapEntry(c, GAP_CATEGORIES.UNEXECUTED_CASE, GAP_PRIORITIES.P1, '计划用例尚未执行', featureLookup));
    return;
  }
  if (c.blocked) {
    recordBlockedCaseGap(c, buckets, featureLookup);
    return;
  }
  if (c.unverified) {
    buckets.unverifiedItems.push(makeCaseGapEntry(c, GAP_CATEGORIES.UNVERIFIED_ITEM, GAP_PRIORITIES.P0, c.reason || '缺少独立断言或有效执行证据', featureLookup));
  } else if (c.executed && !c.assertion_verified) {
    const reason = c.has_assertions ? '用例已执行但断言未验证通过独立证据' : '用例缺少断言定义';
    buckets.assertionlessCases.push(makeCaseGapEntry(c, GAP_CATEGORIES.ASSERTIONLESS_CASE, GAP_PRIORITIES.P0, reason, featureLookup));
  }
  if (c.automatable && !c.replay_verified) {
    const reason = c.stale_evidence ? '用例已升版，尚未完成新版冷启动无模型回放' : '尚未完成独立冷启动无模型回放验证';
    buckets.unreplayedCases.push(makeCaseGapEntry(c, GAP_CATEGORIES.UNREPLAYED_CASE, GAP_PRIORITIES.P1, reason, featureLookup));
  }
}

function collectExecutionGaps(
  evidence: CollectEvidenceResult,
  featureLookup: Map<string, FeatureObligation>,
): GapBuckets {
  const buckets: GapBuckets = {
    unexecutedCases: [],
    assertionlessCases: [],
    unreplayedCases: [],
    blockedItems: [],
    permissionInsufficientItems: [],
    unverifiedItems: [],
  };
  for (const c of evidence.cases) {
    if (c.out_of_scope) continue;
    classifySingleCaseGap(c, buckets, featureLookup);
  }
  return buckets;
}

export function classifyGaps({
  obligations,
  evidence,
  matrixResult,
  epBvaManifests,
  controls,
  coveredEpBvaKeys = [],
}: ClassifyGapsInput): ClassifyGapsResult {
  const featureLookup = buildFeatureMetaLookup(obligations);
  const { uncoveredFeatures, missingScenarios } = collectFeatureAndScenarioGaps(obligations, evidence, featureLookup);
  const { missingBoundaries, missingEquivalence, uncoveredRequirements } = collectDesignMethodGaps(matrixResult, featureLookup);
  const manifests = Array.isArray(epBvaManifests) && epBvaManifests.length > 0
    ? epBvaManifests
    : (Array.isArray(controls) && controls.length > 0 ? buildManifestsFromControls(controls, coveredEpBvaKeys) : []);
  if (manifests.length > 0) {
    mergeEpBvaManifestGaps(manifests, missingBoundaries, missingEquivalence, featureLookup, coveredEpBvaKeys);
  }
  const execGaps = collectExecutionGaps(evidence, featureLookup);

  const unknownConstraints: GapItem[] = (matrixResult.unknown_scope?.items || []).map((item, idx) => {
    const fid = item.feature_id || '';
    const feat = lookupFeatureMeta(featureLookup, fid);
    const resolvedFid = feat?.feature_id || fid;
    return {
      category: GAP_CATEGORIES.UNKNOWN_CONSTRAINT,
      priority: GAP_PRIORITIES.P2,
      id: ('case_id' in item ? item.case_id : undefined) || resolvedFid || `UNKNOWN-${idx + 1}`,
      feature_id: resolvedFid,
      ...locationMeta(feat?.page, feat?.module),
      label: item.label || '未知约束/范围',
      reason: item.reason || '约束或范围尚未确认',
      source: item.source || 'inventory',
    };
  });

  const allItems = [
    ...uncoveredFeatures,
    ...missingBoundaries,
    ...uncoveredRequirements,
    ...execGaps.assertionlessCases,
    ...execGaps.unverifiedItems,
    ...missingScenarios,
    ...missingEquivalence,
    ...execGaps.unexecutedCases,
    ...execGaps.unreplayedCases,
    ...execGaps.blockedItems,
    ...unknownConstraints,
  ].sort(compareGapItems);

  const by_priority: Record<GapPriority, GapItem[]> = { P0: [], P1: [], P2: [] };
  for (const item of allItems) {
    by_priority[item.priority]?.push(item);
  }

  const by_category = {
    uncovered_features: uncoveredFeatures,
    missing_scenarios: missingScenarios,
    missing_boundaries: missingBoundaries,
    missing_equivalence: missingEquivalence,
    unexecuted_cases: execGaps.unexecutedCases,
    assertionless_cases: execGaps.assertionlessCases,
    unreplayed_cases: execGaps.unreplayedCases,
    blocked_items: execGaps.blockedItems,
    permission_insufficient_items: execGaps.permissionInsufficientItems,
    unverified_items: execGaps.unverifiedItems,
    uncovered_requirements: uncoveredRequirements,
    unknown_constraints: unknownConstraints,
  };

  const by_priority_counts: Record<GapPriority, number> = {
    P0: by_priority.P0.length,
    P1: by_priority.P1.length,
    P2: by_priority.P2.length,
  };

  const by_category_counts = {
    uncovered_features: uncoveredFeatures.length,
    missing_scenarios: missingScenarios.length,
    missing_boundaries: missingBoundaries.length,
    missing_equivalence: missingEquivalence.length,
    unexecuted_cases: execGaps.unexecutedCases.length,
    assertionless_cases: execGaps.assertionlessCases.length,
    unreplayed_cases: execGaps.unreplayedCases.length,
    blocked_items: execGaps.blockedItems.length,
    permission_insufficient_items: execGaps.permissionInsufficientItems.length,
    unverified_items: execGaps.unverifiedItems.length,
    uncovered_requirements: uncoveredRequirements.length,
    unknown_constraints: unknownConstraints.length,
  };

  return {
    total: allItems.length,
    by_priority,
    by_priority_counts,
    by_category,
    by_category_counts,
    items: allItems,
  };
}
