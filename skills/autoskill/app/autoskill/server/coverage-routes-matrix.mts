// Coverage matrix computation, obligation supplementation, and DSH matrix payload slimming.
import { createHash } from 'node:crypto';
import * as coverageEngine from '../coverage/index.mts';
import {
  summarizeCoverageMatrixCompact,
  type ExtendedBuildCoverageMatrixResult,
} from '../coverage/matrix.mts';
import * as database from '../database.mts';
import * as designEngine from '../design/index.mts';
import * as fileChanges from '../file-changes.mts';
import * as inventoryMod from '../inventory/index.mts';
import { readRequirementRecords } from '../project-files.mts';
import * as projects from '../projects.mts';
import * as testScope from '../test-scope.mts';
import * as testingMod from '../testing/index.mts';
import {
  asRecord,
  asRecordArray,
  isJsonRecord,
  latestExecutionsForProject,
  unionStrTokens,
  type JsonRecord,
} from './coverage-routes-shared.mts';
import * as metricsCache from './metrics-cache.mts';

const MATRIX_COMPACT_GAP_PREVIEW = 50;
const DSH_MATRIX_PREVIEW_ROWS = 200;
const COMPACT_TOP_CAP = 10;
const TREE_MAX_NODES = 30;
const L1_ROW_CAP = 50;
const L1_GAP_CAP = 30;

const OBLIGATION_SLOT_SLUGS: Readonly<Record<string, string>> = Object.freeze({
  正常: 'VALID_NORMAL',
  成功: 'ACTION_SUCCESS',
  失败: 'ACTION_REJECT',
  无效: 'INVALID_INPUT',
  异常: 'FLOW_ERROR',
  边界: 'BOUNDARY_CHECK',
  开启: 'TOGGLE_ON',
  关闭: 'TOGGLE_OFF',
  选项: 'VALID_OPTION',
  无权限: 'FORBIDDEN_403',
});

const generateDeterministicScenariosStrict =
  designEngine.generateDeterministicScenarios as unknown as (
    sourceInput: unknown,
    opts: JsonRecord,
  ) => unknown;

interface ObligationFeature {
  out_of_scope?: boolean;
  kind?: string;
  feature_id: string;
}

interface ObligationScenario {
  out_of_scope?: boolean;
  designed?: boolean;
  feature_id: string;
  feature_name?: string;
  scenario_type: string;
  slot_key?: string;
  name?: string;
  source?: string;
}

interface ObligationsResult {
  features: ObligationFeature[];
  scenarios: ObligationScenario[];
}

export interface PriorityCounts {
  P0: number;
  P1: number;
  P2: number;
  [key: string]: number;
}

export interface GapCounts {
  items: JsonRecord[];
  total: number;
  by_priority_counts: PriorityCounts | JsonRecord;
  by_category_counts: Record<string, number> | JsonRecord;
}

interface DesignPlanRecord {
  task_id?: string;
  features: JsonRecord[];
  scenarios: JsonRecord[];
  cases: JsonRecord[];
  out_of_scope: unknown[];
}

interface ProjectCoverageFull extends JsonRecord {
  project_id: string;
  task_id: unknown;
  lifecycle_phase: unknown;
  design_version: unknown;
  design_hash: unknown;
  metrics: unknown;
  summary: unknown;
  matrix: unknown;
  gaps: JsonRecord;
  pass_rate: unknown;
  blocked: unknown;
  unverified: unknown;
  unknown_scope: unknown;
  design_gate: JsonRecord | null;
  completion_gate: unknown;
  unknown_constraints: unknown[];
  qa_depth_audit: JsonRecord | null;
  high_value_missing_gaps: unknown[];
  coverage_checklist?: CoverageChecklist;
}

export function supplementMissingObligationScenarios(
  baseScenarios: unknown,
  targetInventory: unknown,
  outOfScope: unknown[] = [],
): JsonRecord[] {
  const list = asRecordArray(baseScenarios).map((item) => ({ ...item }));
  if (!isJsonRecord(targetInventory)) return list;
  const hasInvItems =
    (Array.isArray(targetInventory.features) && targetInventory.features.length > 0)
    || (Array.isArray(targetInventory.controls) && targetInventory.controls.length > 0);
  if (!hasInvItems) return list;

  const obligations = coverageEngine.deriveObligations({
    inventory: targetInventory,
    design: { scenarios: list },
    outOfScope,
  }) as ObligationsResult;
  const hasFunctional = obligations.features.some((f) => !f.out_of_scope && f.kind !== 'link');
  const linkFeatureIds = hasFunctional
    ? new Set(obligations.features.filter((f) => f.kind === 'link').map((f) => f.feature_id))
    : null;
  const seenIds = new Set(
    list.map((s) => String(s.scenario_id ?? s.id ?? '').trim()).filter(Boolean),
  );

  for (const obl of obligations.scenarios) {
    if (obl.out_of_scope || obl.designed) continue;
    if (linkFeatureIds?.has(obl.feature_id)) continue;
    const normFid = String(designEngine.normalizeFeatureId(obl.feature_id));
    const isBoundary = obl.scenario_type === '边界';
    const isReject = ['无效', '失败', '异常', '无权限'].includes(obl.scenario_type);
    const optVal = obl.slot_key?.includes(':选项:')
      ? (obl.slot_key.split(':选项:')[1] ?? '').trim()
      : '';
    const baseSlug = optVal
      ? `VALID_OPTION_${String(designEngine.normalizeFeatureId(optVal))}`
      : (OBLIGATION_SLOT_SLUGS[obl.scenario_type] || 'OBLIGATION');
    const methodTag = isBoundary ? 'BOUNDARY' : 'EQUIVALENCE';
    let sid = `${normFid}.${methodTag}.${baseSlug}`;
    let suffixIdx = 2;
    while (seenIds.has(sid)) {
      sid = `${normFid}.${methodTag}.${baseSlug}_${suffixIdx}`;
      suffixIdx += 1;
    }
    seenIds.add(sid);
    let partitionKey = baseSlug.toLowerCase();
    if (obl.scenario_type === '开启') partitionKey = 'toggle_on';
    else if (obl.scenario_type === '关闭') partitionKey = 'toggle_off';
    else if (optVal) partitionKey = `valid_option:${optVal}`;

    const title = obl.name || `${obl.feature_name || obl.feature_id}-${obl.scenario_type}`;
    list.push({
      scenario_id: sid,
      feature_id: obl.feature_id,
      feature_name: obl.feature_name || obl.feature_id,
      type: obl.scenario_type,
      ...(optVal ? { option: optVal } : {}),
      method: isBoundary ? 'boundary' : 'equivalence',
      partition_key: partitionKey,
      title,
      input: optVal ? { option: optVal } : { action: obl.scenario_type },
      expected: isReject
        ? `拦截或拒绝 ${obl.feature_name || obl.feature_id} 的无效/越界输入并保持页面约束一致`
        : `${obl.feature_name || obl.feature_id} 执行 ${obl.scenario_type} 操作后产生可观察的后态结果变化`,
      expect_outcome: isReject ? 'reject' : 'accept',
      priority: isReject ? 'P1' : 'P0',
      deterministic: true,
      constraint_source: obl.source || 'inventory',
    });
  }
  return list;
}

function mergePlannedLinksIntoAsset(asset: JsonRecord, planned: JsonRecord | undefined): JsonRecord {
  if (!planned) return asset;
  const ext = asRecord(asset.extensions);
  const binding = asRecord(ext.design_binding);
  const covers = unionStrTokens(
    asset.covers,
    ext.covers,
    planned.covers,
    binding.scenario_id,
    planned.scenario_id,
  );
  const boundaryIds = unionStrTokens(asset.boundary_ids, ext.boundary_ids, planned.boundary_ids);
  const equivalenceIds = unionStrTokens(
    asset.equivalence_ids,
    ext.equivalence_ids,
    planned.equivalence_ids,
  );
  const requirementIds = unionStrTokens(
    asset.requirement_ids,
    ext.requirement_ids,
    planned.requirement_ids,
  );
  return {
    ...asset,
    planned_links: {
      ...(planned.feature_id ? { feature_id: planned.feature_id } : {}),
      ...(planned.scenario_id ? { scenario_id: planned.scenario_id } : {}),
      ...(covers.length ? { covers } : {}),
      ...(boundaryIds.length ? { boundary_ids: boundaryIds } : {}),
      ...(equivalenceIds.length ? { equivalence_ids: equivalenceIds } : {}),
      ...(requirementIds.length ? { requirement_ids: requirementIds } : {}),
    },
  };
}

function resolveCoverageDesign(
  projectId: string,
  session: string,
  inventory: unknown,
  projectCases: JsonRecord[],
): { persisted: DesignPlanRecord; scenarios: JsonRecord[]; mergedCases: JsonRecord[] } {
  const persisted = testingMod.getDesignPlan(projectId, {
    taskId: session,
    session,
  }) as DesignPlanRecord;
  const generatedRaw = persisted.scenarios.length
    ? null
    : asRecord(generateDeterministicScenariosStrict(inventory, { existingCases: projectCases }));
  const scenarios = persisted.scenarios.length
    ? persisted.scenarios
    : supplementMissingObligationScenarios(
        generatedRaw?.scenarios ?? [],
        inventory,
        persisted.out_of_scope,
      );
  const plannedEntries: Array<[string, JsonRecord]> = [];
  for (const p of persisted.cases) {
    const key = String(p.case_id ?? p.id ?? '').trim();
    if (key) plannedEntries.push([key, p]);
  }
  const plannedById = new Map<string, JsonRecord>(plannedEntries);
  const mergedCases: JsonRecord[] = [];
  const published = new Set<string>();
  const coveredScenarios = new Set<string>();
  const projectTaskId = `project-${projectId}`;
  const isExplicitTaskScope = Boolean(session && session !== 'default' && session !== projectTaskId);
  for (const asset of projectCases) {
    const ext = asRecord(asset.extensions);
    const binding = asRecord(ext.design_binding);
    const boundTaskId = String(binding.task_id ?? '').trim();
    if (
      isExplicitTaskScope
      && persisted.cases.length > 0
      && boundTaskId
      && boundTaskId !== projectTaskId
      && boundTaskId !== persisted.task_id
    ) {
      continue;
    }
    const planSlotId = String(binding.case_id || asset.id || '').trim();
    if (planSlotId) published.add(planSlotId);
    const enrichedAsset = mergePlannedLinksIntoAsset(asset, plannedById.get(planSlotId));
    const plannedLinks = asRecord(enrichedAsset.planned_links);
    for (const token of unionStrTokens(
      enrichedAsset.covers,
      enrichedAsset.scenario_id,
      plannedLinks.covers,
      plannedLinks.scenario_id,
      ext.covers,
      binding.scenario_id,
    )) {
      coveredScenarios.add(token);
      published.add(token);
    }
    mergedCases.push(enrichedAsset);
  }
  for (const planned of persisted.cases) {
    const pid = String(planned.case_id ?? planned.id ?? '').trim();
    const psid = String(planned.scenario_id ?? '').trim();
    if (!published.has(pid) && (!psid || !coveredScenarios.has(psid))) {
      mergedCases.push(planned);
    }
  }
  return { persisted, scenarios, mergedCases };
}

function readRawEntryLedger(projectId: string): JsonRecord | null {
  try {
    const row = database.one(
      'SELECT metadata_json FROM inventory_sources WHERE project_id = ? AND source_id = ?',
      [projectId, 'src-entry-ledger'] as never[],
    ) as { metadata_json?: unknown } | null;
    if (typeof row?.metadata_json === 'string' && row.metadata_json.trim()) {
      const parsed: unknown = JSON.parse(row.metadata_json);
      if (isJsonRecord(parsed)) return parsed;
    }
  } catch {
    // Fall back to inventoryMod.getProjectEntryLedger below.
  }
  try {
    const fallback = inventoryMod.getProjectEntryLedger(projectId);
    return isJsonRecord(fallback) ? fallback : null;
  } catch {
    return null;
  }
}

function buildPageRouteMap(inventory: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (!isJsonRecord(inventory)) return map;
  for (const list of [inventory.pages, inventory.routes]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!isJsonRecord(entry)) continue;
      const pageId = entry.page_id !== undefined && entry.page_id !== null ? String(entry.page_id).trim() : '';
      const route = extractRouteFromEntry(entry, true);
      if (pageId && route) map.set(pageId, route);
    }
  }
  return map;
}

function originOfUrl(raw: unknown): string {
  const text = nonEmptyStr(raw);
  if (!text || !/^https?:\/\//i.test(text)) return '';
  try {
    return new URL(text).origin.toLowerCase();
  } catch {
    return '';
  }
}

function isSameOriginUrl(url: string, baseOrigin: string): boolean {
  if (!baseOrigin) return true;
  const origin = originOfUrl(url);
  if (!origin) return true;
  if (origin === baseOrigin.toLowerCase()) return true;
  try {
    const a = new URL(origin);
    const b = new URL(baseOrigin);
    return a.hostname === b.hostname
      && (a.port || (a.protocol === 'https:' ? '443' : '80')) === (b.port || (b.protocol === 'https:' ? '443' : '80'));
  } catch {
    return false;
  }
}

function formatExternalUrlKey(raw: string): string {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const query = canonicalQueryString(parsed.search);
    const hashRoute = /^#!?\/[^#\s]*$/.test(parsed.hash || '') ? parsed.hash : '';
    return `${parsed.origin}${parsed.pathname || '/'}${query}${hashRoute}`;
  } catch {
    return trimmed;
  }
}

function computeControlAttribution(
  inventory: unknown,
  cases: readonly JsonRecord[],
  outOfScope: readonly unknown[],
): { observed_count: number; attributed_count: number; unattributed_count: number } | null {
  if (!isJsonRecord(inventory)) return null;
  const controls = asRecordArray(inventory.controls);
  if (!controls.length) return null;
  const pageRouteById = buildPageRouteMap(inventory);
  const caseFeatureIds = new Set<string>();
  const caseTokens = new Set<string>();
  for (const c of cases) {
    const ext = asRecord(c.extensions);
    const binding = asRecord(ext.design_binding);
    for (const raw of unionStrTokens(c.feature_id, binding.feature_id, c.covers, ext.covers, c.scenario_id, binding.scenario_id)) {
      caseFeatureIds.add(String(designEngine.normalizeFeatureId(raw)));
      caseTokens.add(raw.toLowerCase());
    }
  }
  const oosTokens = new Set<string>();
  for (const item of outOfScope) {
    if (typeof item === 'string' && item.trim()) oosTokens.add(item.trim().toLowerCase());
    else if (isJsonRecord(item)) {
      for (const tok of unionStrTokens(item.target, item.id, item.feature_id, item.control_id, item.route)) {
        oosTokens.add(tok.toLowerCase());
      }
    }
  }
  let attributedCount = 0;
  for (const ctrl of controls) {
    const fid = ctrl.feature_id ? String(designEngine.normalizeFeatureId(ctrl.feature_id)) : '';
    const cid = nonEmptyStr(ctrl.control_id ?? ctrl.id).toLowerCase();
    const sel = nonEmptyStr(ctrl.selector).toLowerCase();
    const linkedPageRoute = ctrl.page_id !== undefined && ctrl.page_id !== null
      ? pageRouteById.get(String(ctrl.page_id).trim()) ?? ''
      : '';
    const route = (linkedPageRoute || normalizeRouteOrKey(nonEmptyStr(ctrl.page_url ?? ctrl.url ?? ctrl.route))).toLowerCase();
    const isMatched = (fid && caseFeatureIds.has(fid))
      || (cid && (caseTokens.has(cid) || oosTokens.has(cid)))
      || (sel && oosTokens.has(sel))
      || (fid && oosTokens.has(fid.toLowerCase()))
      || (route && oosTokens.has(route));
    if (isMatched) attributedCount += 1;
  }
  return {
    observed_count: controls.length,
    attributed_count: attributedCount,
    unattributed_count: Math.max(0, controls.length - attributedCount),
  };
}

function computeProjectCoverage(
  projectId: string,
  { session = 'default', hostSessionId = '' }: { session?: string; hostSessionId?: string } = {},
): ProjectCoverageFull {
  projects.get(projectId);
  const inventory = inventoryMod.getInventory(projectId);
  const projectCases = projects.cases(projectId, { activeOnly: true }) as JsonRecord[];
  const executions = latestExecutionsForProject(projectId);
  const scopedKey = hostSessionId || (session && session !== 'default')
    ? testScope.taskKey(projectId, hostSessionId, session === 'default' ? '' : session)
    : projectId;
  const scope = testScope.readScope(scopedKey) ?? testScope.readScope(projectId) ?? null;
  const requirements = readRequirementRecords(projectId) ?? [];
  const lifecycle = testingMod.getLifecycle(projectId, { taskId: session, session }) as unknown as JsonRecord;
  const { persisted, scenarios, mergedCases } = resolveCoverageDesign(
    projectId,
    session,
    inventory,
    projectCases,
  );

  const entryLedger = readRawEntryLedger(projectId);
  const controlAttribution = computeControlAttribution(inventory, mergedCases, persisted.out_of_scope);
  const engineInput: Record<string, unknown> = {
    inventory,
    scope: scope as Record<string, unknown> | null,
    design: {
      features: persisted.features,
      scenarios,
      cases: mergedCases,
      out_of_scope: persisted.out_of_scope,
    },
    requirements,
    cases: mergedCases,
    executions,
    ...(controlAttribution ? { controlAttribution } : {}),
    completionThresholds: {
      require_replay: true,
    },
  };
  const evaluation = asRecord(
    coverageEngine.evaluateCoverageEngine(
      engineInput as Parameters<typeof coverageEngine.evaluateCoverageEngine>[0],
    ),
  );

  const qaDepthAuditRaw = testingMod.auditProjectQaDepth({
    projectId,
    inventory,
    cases: projectCases,
  });
  const qaDepthAudit = isJsonRecord(qaDepthAuditRaw) ? qaDepthAuditRaw : null;
  const auth = asRecord(projects.auth(projectId));
  const loginCaseId = String(auth.ui_case || '');
  const businessCaseCount = projectCases.filter((c) => !c.as_login && c.id !== loginCaseId).length;
  const baseSummary = evaluation.summary ?? evaluation.metrics;
  const enrichedSummary = isJsonRecord(baseSummary)
    ? {
        ...baseSummary,
        published_cases: projectCases.length,
        business_cases: businessCaseCount,
      }
    : baseSummary;
  const gates = asRecord(evaluation.gates);
  const obligations = asRecord(evaluation.obligations);

  const gapsRecord = asRecord(evaluation.gaps);
  const coverageChecklist = buildCoverageChecklist({
    inventory,
    matrix: evaluation.matrix,
    gaps: gapsRecord,
    entryLedger,
  });
  let activeRuns = 0;
  try {
    const runRow = database.one(
      "SELECT COUNT(*) AS cnt FROM runs WHERE project_id = ? AND status IN ('Queued', 'Running')",
      [projectId] as never[],
    ) as { cnt?: number } | null;
    activeRuns = Number(runRow?.cnt ?? 0);
  } catch {
    activeRuns = 0;
  }
  const execCaseIds = new Set(executions.map((e) => String(e.case_id ?? '')).filter(Boolean));
  const executedCaseCount = mergedCases.filter((c) => execCaseIds.has(String(c.id ?? c.case_id ?? ''))).length;
  const unexecutedCaseCount = Math.max(0, mergedCases.length - executedCaseCount);
  const verifiedPassReqIds = new Set<string>();
  for (const c of mergedCases) {
    const cid = String(c.id ?? c.case_id ?? '');
    const exec = executions.find((e) => String(e.case_id ?? '') === cid);
    if (!exec || String(exec.status ?? '').toLowerCase() !== 'pass') continue;
    for (const rid of unionStrTokens(c.requirement_ids, asRecord(c.extensions).requirement_ids)) {
      verifiedPassReqIds.add(rid);
    }
  }
  const filteredGaps: JsonRecord = Array.isArray(gapsRecord.items) && verifiedPassReqIds.size > 0
    ? (() => {
        const nextItems = asRecordArray(gapsRecord.items).filter((item) => {
          const cat = String(item.category ?? '').toLowerCase();
          if (cat !== 'uncovered_requirement' && cat !== 'unimplemented_requirement') return true;
          const rid = String(item.requirement_id ?? item.req_id ?? item.id ?? '').trim();
          return !verifiedPassReqIds.has(rid);
        });
        const nextByPriority: Record<string, number> = { P0: 0, P1: 0, P2: 0 };
        const nextByCategory: Record<string, number> = {};
        for (const item of nextItems) {
          const p = String(item.priority ?? '').toUpperCase();
          if (p === 'P0' || p === 'P1' || p === 'P2') nextByPriority[p] = (nextByPriority[p] ?? 0) + 1;
          const c = String(item.category ?? 'other').toLowerCase();
          nextByCategory[c] = (nextByCategory[c] ?? 0) + 1;
        }
        return {
          ...gapsRecord,
          total: nextItems.length,
          by_priority_counts: nextByPriority,
          by_category_counts: nextByCategory,
          items: nextItems,
        };
      })()
    : gapsRecord;
  const effectiveGapCounts = ensureGapCounts(filteredGaps);
  const effectiveOpenP0P1 = Number((asRecord(effectiveGapCounts.by_priority_counts).P0) ?? 0)
    + Number((asRecord(effectiveGapCounts.by_priority_counts).P1) ?? 0);
  const completionGateRec = asRecord(gates.completion);
  const completionGatePassed = completionGateRec.passed !== false;
  const qaDepthPassed = qaDepthAudit?.passed !== false;
  const mergedCaseIdSet = new Set(
    mergedCases.map((c) => String(c.id ?? c.case_id ?? '')).filter(Boolean),
  );
  const failedCasesCount = executions.filter((e) => {
    const cid = String(e.case_id ?? '');
    if (mergedCaseIdSet.size > 0 && !mergedCaseIdSet.has(cid)) return false;
    const st = String(e.status ?? '').trim().toLowerCase();
    return st === 'fail' || st === 'failed';
  }).length;
  const ledgerRec = asRecord(entryLedger);
  let unscannedEntriesCount = 0;
  if (typeof ledgerRec.unscanned_count === 'number') {
    unscannedEntriesCount = Math.max(0, ledgerRec.unscanned_count);
  } else if (isJsonRecord(ledgerRec.entries)) {
    const scannedRec = asRecord(ledgerRec.scanned);
    const statusesRec = asRecord(ledgerRec.statuses);
    for (const pathname of Object.keys(ledgerRec.entries)) {
      if (scannedRec[pathname]) continue;
      const st = String(asRecord(statusesRec[pathname]).status ?? '').toLowerCase();
      if (st === 'unreachable' || st === 'error' || st === 'external' || st === 'duplicate' || st === 'scanned') continue;
      unscannedEntriesCount += 1;
    }
  }
  const frontierQueue = Array.isArray(asRecord(entryLedger).frontier_queue)
    ? (asRecord(entryLedger).frontier_queue as unknown[]).length
    : 0;
  const frontierTruncated = Math.max(0, Number(asRecord(entryLedger).truncated_count ?? 0) || 0);
  const frontierRemainingCount = frontierQueue + frontierTruncated;
  const canStop = activeRuns === 0
    && unexecutedCaseCount === 0
    && effectiveOpenP0P1 === 0
    && effectiveGapCounts.total === 0
    && coverageChecklist.remaining_count === 0
    && unscannedEntriesCount === 0
    && frontierRemainingCount === 0
    && completionGatePassed
    && qaDepthPassed
    && failedCasesCount === 0;
  const gateLabel = activeRuns > 0
    ? 'RUNNING'
    : (canStop
      ? 'VERIFIED'
      : (executedCaseCount > 0 && failedCasesCount > 0
        ? 'FAILED_CASES'
        : (!completionGatePassed
          ? 'COMPLETION_GATE_BLOCKED'
          : (!qaDepthPassed
            ? 'QA_DEPTH_FAILED'
            : (unexecutedCaseCount > 0 ? 'UNEXECUTED_CASES' : 'COVERAGE_GAP')))));
  const summaryWithTruth = isJsonRecord(enrichedSummary)
    ? {
        ...enrichedSummary,
        executed_cases: executedCaseCount,
        unexecuted_cases: unexecutedCaseCount,
        failed_cases: failedCasesCount,
        active_runs: activeRuns,
        unscanned_entries: unscannedEntriesCount,
        frontier_remaining: frontierRemainingCount,
        qa_depth_passed: qaDepthPassed,
        gate: gateLabel,
        can_stop: canStop,
        can_complete: canStop,
      }
    : enrichedSummary;

  return {
    project_id: projectId,
    task_id: lifecycle.task_id,
    lifecycle_phase: lifecycle.phase,
    design_version: lifecycle.design_version ?? null,
    design_hash: lifecycle.design_hash ?? null,
    metrics: evaluation.metrics,
    summary: summaryWithTruth,
    gate: gateLabel,
    can_stop: canStop,
    can_complete: canStop,
    qa_depth_passed: qaDepthPassed,
    unscanned_entries: unscannedEntriesCount,
    frontier_remaining: frontierRemainingCount,
    failed_cases: failedCasesCount,
    active_runs: activeRuns,
    executed_cases: executedCaseCount,
    unexecuted_cases: unexecutedCaseCount,
    matrix: evaluation.matrix,
    gaps: filteredGaps,
    pass_rate: evaluation.pass_rate ?? null,
    blocked: evaluation.blocked ?? null,
    unverified: evaluation.unverified ?? null,
    unknown_scope: evaluation.unknown_scope ?? null,
    design_gate: isJsonRecord(gates.design) ? gates.design : null,
    completion_gate: gates.completion ?? null,
    unknown_constraints: Array.isArray(obligations.unknownConstraints)
      ? obligations.unknownConstraints
      : [],
    qa_depth_audit: qaDepthAudit,
    high_value_missing_gaps: Array.isArray(qaDepthAudit?.high_value_missing_gaps)
      ? qaDepthAudit.high_value_missing_gaps
      : [],
    coverage_checklist: coverageChecklist,
  };
}

export function ensureGapCounts(fullGaps: JsonRecord): GapCounts {
  const items = asRecordArray(fullGaps.items);
  const byPriority = asRecord(fullGaps.by_priority);
  const byPriorityCounts: PriorityCounts | JsonRecord = isJsonRecord(fullGaps.by_priority_counts)
    ? fullGaps.by_priority_counts
    : {
        P0: Array.isArray(byPriority.P0) ? byPriority.P0.length : 0,
        P1: Array.isArray(byPriority.P1) ? byPriority.P1.length : 0,
        P2: Array.isArray(byPriority.P2) ? byPriority.P2.length : 0,
      };
  const byCategoryCounts: Record<string, number> | JsonRecord = isJsonRecord(fullGaps.by_category_counts)
    ? fullGaps.by_category_counts
    : Object.fromEntries(
        Object.entries(asRecord(fullGaps.by_category)).map(([key, list]) => [
          key,
          Array.isArray(list) ? list.length : 0,
        ]),
      );
  return {
    items,
    total: typeof fullGaps.total === 'number' ? fullGaps.total : items.length,
    by_priority_counts: byPriorityCounts,
    by_category_counts: byCategoryCounts,
  };
}

export function compactMatrixGaps(fullGaps: unknown): JsonRecord {
  const { items, total, by_priority_counts, by_category_counts } = ensureGapCounts(
    asRecord(fullGaps),
  );
  return {
    total,
    by_priority_counts,
    by_category_counts,
    items: items.slice(0, MATRIX_COMPACT_GAP_PREVIEW),
  };
}

function boundDshBucket(bucket: unknown, cap: number = MATRIX_COMPACT_GAP_PREVIEW): unknown {
  if (!isJsonRecord(bucket) || !Array.isArray(bucket.items) || bucket.items.length <= cap) {
    return bucket;
  }
  return { ...bucket, items: bucket.items.slice(0, cap), omitted: bucket.items.length - cap };
}

function slimDshMatrixPayload(compacted: JsonRecord): JsonRecord {
  const next: JsonRecord = { ...compacted };
  if (Array.isArray(next.matrix) && next.matrix.length > DSH_MATRIX_PREVIEW_ROWS) {
    next.matrix_total = next.matrix.length;
    next.matrix = next.matrix.slice(0, DSH_MATRIX_PREVIEW_ROWS);
  }
  if (
    isJsonRecord(next.summary)
    && Array.isArray(next.summary.cases_evidence)
    && next.summary.cases_evidence.length > DSH_MATRIX_PREVIEW_ROWS
  ) {
    next.summary = {
      ...next.summary,
      cases_evidence_total: next.summary.cases_evidence.length,
      cases_evidence: next.summary.cases_evidence.slice(0, DSH_MATRIX_PREVIEW_ROWS),
    };
  }
  next.blocked = boundDshBucket(next.blocked);
  next.unverified = boundDshBucket(next.unverified);
  next.unknown_scope = boundDshBucket(next.unknown_scope);
  if (
    Array.isArray(next.unknown_constraints)
    && next.unknown_constraints.length > MATRIX_COMPACT_GAP_PREVIEW
  ) {
    next.unknown_constraints = next.unknown_constraints.slice(0, MATRIX_COMPACT_GAP_PREVIEW);
  }
  return next;
}

function canSummarizeMatrix(cov: ProjectCoverageFull): boolean {
  return Array.isArray(cov.matrix)
    && isJsonRecord(cov.blocked)
    && isJsonRecord(cov.unverified)
    && isJsonRecord(cov.unknown_scope)
    && isJsonRecord(cov.excluded)
    && isJsonRecord(cov.pass_rate)
    && isJsonRecord(cov.metrics);
}

export type ChecklistPageStatus =
  | 'unvisited'
  | 'discovered_unexecuted'
  | 'partial_ep_bva'
  | 'completed'
  | 'blocked_or_excluded';

export interface CoverageChecklistPage {
  route: string;
  status: ChecklistPageStatus;
  executed_cases: number;
  total_cases: number;
  passed_cases: number;
  failed_cases: number;
  gap_count: number;
  blocked_count: number;
  out_of_scope_count: number;
  sources: string[];
}

export interface CoverageChecklistCompactPage {
  route: string;
  status: ChecklistPageStatus;
  executed_cases: number;
  gap_count: number;
}

export interface CoverageChecklist {
  policy: 'unvisited-first';
  total_pages: number;
  completed_count: number;
  remaining_count: number;
  blocked_or_excluded_count: number;
  completed_pages: CoverageChecklistPage[];
  remaining_pages: CoverageChecklistPage[];
  next_frontier: string[];
  invariant_ok: boolean;
}

export interface CoverageChecklistCompact {
  policy: 'unvisited-first';
  total_pages: number;
  completed_count: number;
  remaining_count: number;
  blocked_or_excluded_count: number;
  remaining_pages: CoverageChecklistCompactPage[];
  next_frontier: string[];
  invariant_ok: boolean;
}

const REMAINING_STATUS_ORDER: Readonly<Record<string, number>> = Object.freeze({
  unvisited: 0,
  discovered_unexecuted: 1,
  partial_ep_bva: 2,
});

const TREE_NODE_TIER_ORDER: Readonly<Record<ChecklistPageStatus, number>> = Object.freeze({
  unvisited: 0,
  discovered_unexecuted: 1,
  partial_ep_bva: 2,
  completed: 2,
  blocked_or_excluded: 2,
});

interface MutableChecklistAcc {
  route: string;
  executed_cases: number;
  total_cases: number;
  passed_cases: number;
  failed_cases: number;
  gap_count: number;
  blocked_count: number;
  out_of_scope_count: number;
  inventory_out_of_scope: boolean;
  inventory_blocked: boolean;
  sources: Set<string>;
}

const NON_HTML_ASSET_RE = /\.(?:gif|png|jpe?g|svg|webp|ico|bmp|css|js|mjs|cjs|map|woff2?|ttf|eot|otf|pdf|zip|gz|tar|xml|json|txt|csv|mp[34]|wav|webm|avi|mov)$/i;

function isNavigableInventoryRoute(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^javascript:/i.test(trimmed)) return false;
  if (trimmed === '#') return false;
  if (/^#+\s+/.test(trimmed)) return false;
  const withoutQueryHash = trimmed.split(/[?#]/)[0] ?? trimmed;
  if (NON_HTML_ASSET_RE.test(withoutQueryHash)) return false;
  return true;
}

function isChecklistProseHeading(route: string): boolean {
  return /^#+\s+/.test(route) || (/\s/.test(route) && !/^https?:\/\//i.test(route) && !route.startsWith('/'));
}

function extractRouteFromEntry(entry: unknown, includeLinkTargets: boolean): string {
  if (typeof entry === 'string') {
    return isNavigableInventoryRoute(entry) ? normalizeRouteOrKey(entry) : '';
  }
  if (!isJsonRecord(entry)) return '';
  const candidates: unknown[] = [entry.route, entry.page_url, entry.url, entry.page, entry.path];
  if (includeLinkTargets) {
    candidates.push(entry.href, entry.target_url, entry.target, entry.to);
  }
  for (const cand of candidates) {
    const raw = nonEmptyStr(cand);
    if (isNavigableInventoryRoute(raw)) {
      return normalizeRouteOrKey(raw);
    }
  }
  return '';
}

function classifyChecklistPageStatus(acc: MutableChecklistAcc): ChecklistPageStatus {
  if (acc.total_cases > 0 && acc.out_of_scope_count === acc.total_cases) {
    return 'blocked_or_excluded';
  }
  if (acc.total_cases > 0 && acc.blocked_count > 0 && acc.executed_cases === 0) {
    return 'blocked_or_excluded';
  }
  if (acc.total_cases === 0 && (acc.inventory_out_of_scope || acc.inventory_blocked)) {
    return 'blocked_or_excluded';
  }
  if (acc.total_cases === 0) {
    return 'unvisited';
  }
  if (acc.executed_cases === 0) {
    return 'discovered_unexecuted';
  }
  const activeCases = Math.max(0, acc.total_cases - acc.out_of_scope_count - acc.blocked_count);
  if (
    activeCases > 0
    && acc.executed_cases >= activeCases
    && acc.passed_cases >= activeCases
    && acc.failed_cases === 0
    && acc.gap_count === 0
  ) {
    return 'completed';
  }
  return 'partial_ep_bva';
}

function isMatrixRowExecuted(row: JsonRecord): boolean {
  const status = nonEmptyStr(row.status).toLowerCase();
  if (status === 'covered_pass' || status === 'covered_fail' || status === 'unverified') return true;
  if (row.passed === true || row.failed === true) return true;
  const execution = nonEmptyStr(row.execution).toLowerCase();
  if (execution && execution !== 'not_run' && execution !== 'undesigned' && execution !== 'blocked') {
    return true;
  }
  const executionStatus = nonEmptyStr(row.execution_status).toLowerCase();
  if (executionStatus && executionStatus !== 'not_run' && executionStatus !== 'blocked') {
    return true;
  }
  return false;
}

function isMatrixRowBlocked(row: JsonRecord): boolean {
  const status = nonEmptyStr(row.status).toLowerCase();
  const execution = nonEmptyStr(row.execution).toLowerCase();
  const executionStatus = nonEmptyStr(row.execution_status).toLowerCase();
  return status === 'blocked' || execution === 'blocked' || executionStatus === 'blocked';
}

export function buildCoverageChecklist({
  inventory,
  matrix,
  gaps,
  entryLedger = null,
}: {
  inventory?: unknown;
  matrix?: unknown;
  gaps?: unknown;
  entryLedger?: unknown;
}): CoverageChecklist {
  const byRoute = new Map<string, MutableChecklistAcc>();
  const ensureAcc = (route: string): MutableChecklistAcc => {
    let acc = byRoute.get(route);
    if (!acc) {
      acc = {
        route,
        executed_cases: 0,
        total_cases: 0,
        passed_cases: 0,
        failed_cases: 0,
        gap_count: 0,
        blocked_count: 0,
        out_of_scope_count: 0,
        inventory_out_of_scope: false,
        inventory_blocked: false,
        sources: new Set<string>(),
      };
      byRoute.set(route, acc);
    }
    return acc;
  };

  const pageRouteById = new Map<string, string>();
  if (isJsonRecord(inventory)) {
    const pageLists = [inventory.pages, inventory.routes];
    for (const list of pageLists) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        const route = extractRouteFromEntry(entry, true);
        if (!route) continue;
        if (isJsonRecord(entry) && entry.page_id !== undefined && entry.page_id !== null && String(entry.page_id).trim()) {
          pageRouteById.set(String(entry.page_id).trim(), route);
        }
        const acc = ensureAcc(route);
        acc.sources.add('inventory');
        if (isJsonRecord(entry)) {
          if (entry.out_of_scope === true) acc.inventory_out_of_scope = true;
          if (entry.blocked === true) acc.inventory_blocked = true;
        }
      }
    }
    if (Array.isArray(inventory.features)) {
      for (const rawFeat of inventory.features) {
        const feat = asRecord(rawFeat);
        const isLink = nonEmptyStr(feat.kind).toLowerCase() === 'link';
        const linkedPageRoute = feat.page_id !== undefined && feat.page_id !== null
          ? pageRouteById.get(String(feat.page_id).trim()) ?? ''
          : '';
        const route = (isLink ? extractRouteFromEntry(feat, true) : (linkedPageRoute || extractRouteFromEntry(feat, false)));
        if (!route) continue;
        const acc = ensureAcc(route);
        acc.sources.add(isLink ? 'inventory_link' : 'inventory');
        if (feat.out_of_scope === true) acc.inventory_out_of_scope = true;
        if (feat.blocked === true) acc.inventory_blocked = true;
      }
    }
    if (Array.isArray(inventory.controls)) {
      for (const rawCtrl of inventory.controls) {
        const ctrl = asRecord(rawCtrl);
        const linkedPageRoute = ctrl.page_id !== undefined && ctrl.page_id !== null
          ? pageRouteById.get(String(ctrl.page_id).trim()) ?? ''
          : '';
        const route = linkedPageRoute || extractRouteFromEntry(ctrl, false);
        if (!route) continue;
        const acc = ensureAcc(route);
        acc.sources.add('inventory');
      }
    }
  }

  if (isJsonRecord(entryLedger)) {
    const ledgerOrigin = originOfUrl(entryLedger.origin);
    const entries = isJsonRecord(entryLedger.entries) ? entryLedger.entries : {};
    const scanned = isJsonRecord(entryLedger.scanned) ? entryLedger.scanned : {};
    const statuses = isJsonRecord(entryLedger.statuses) ? entryLedger.statuses : {};
    for (const [key, rawUrl] of Object.entries(entries)) {
      const candidateUrl = nonEmptyStr(rawUrl) || key;
      const statusRec = asRecord(statuses[key] ?? statuses[candidateUrl]);
      const ledgerStatus = nonEmptyStr(statusRec.status).toLowerCase();
      const isExternal = ledgerStatus === 'external'
        || (Boolean(ledgerOrigin) && /^https?:\/\//i.test(candidateUrl) && !isSameOriginUrl(candidateUrl, ledgerOrigin));
      const route = isExternal
        ? formatExternalUrlKey(candidateUrl)
        : normalizeRouteOrKey(candidateUrl);
      if (!route || !isNavigableInventoryRoute(route)) continue;
      const acc = ensureAcc(route);
      acc.sources.add('entry_ledger');
      if (isExternal || ledgerStatus === 'duplicate') {
        acc.inventory_out_of_scope = true;
      } else if (ledgerStatus === 'unreachable' || ledgerStatus === 'error') {
        acc.inventory_blocked = true;
      } else if (!scanned[key] && !scanned[route]) {
        // Keep unscanned reachable entries in remaining/unvisited frontier.
        acc.sources.add('entry_ledger_unscanned');
      }
    }
    for (const [rawKey, rawMeta] of Object.entries(statuses)) {
      const statusRec = asRecord(rawMeta);
      const ledgerStatus = nonEmptyStr(statusRec.status).toLowerCase();
      if (!ledgerStatus) continue;
      const isExternal = ledgerStatus === 'external'
        || (Boolean(ledgerOrigin) && /^https?:\/\//i.test(rawKey) && !isSameOriginUrl(rawKey, ledgerOrigin));
      const route = isExternal
        ? formatExternalUrlKey(rawKey)
        : normalizeRouteOrKey(rawKey);
      if (!route || !isNavigableInventoryRoute(route)) continue;
      if (isExternal || ledgerStatus === 'unreachable' || ledgerStatus === 'error' || ledgerStatus === 'duplicate') {
        const acc = ensureAcc(route);
        acc.sources.add('entry_ledger');
        if (isExternal || ledgerStatus === 'duplicate') acc.inventory_out_of_scope = true;
        else {
          acc.inventory_blocked = true;
        }
      }
    }
    if (Array.isArray(entryLedger.external_links)) {
      for (const rawExt of entryLedger.external_links) {
        const rawStr = nonEmptyStr(rawExt);
        if (!rawStr || !isNavigableInventoryRoute(rawStr)) continue;
        if (ledgerOrigin && /^https?:\/\//i.test(rawStr) && isSameOriginUrl(rawStr, ledgerOrigin)) continue;
        const extKey = formatExternalUrlKey(rawStr);
        const acc = ensureAcc(extKey);
        acc.sources.add('entry_ledger_external');
        acc.inventory_out_of_scope = true;
      }
    }
  }

  for (const row of asRecordArray(matrix)) {
    const key = resolveCoverageGroupKey(row);
    if (!key || isChecklistProseHeading(key) || !isNavigableInventoryRoute(key)) continue;
    const acc = ensureAcc(key);
    acc.total_cases += 1;
    acc.sources.add('matrix');
    if (row.out_of_scope === true) {
      acc.out_of_scope_count += 1;
    }
    if (isMatrixRowBlocked(row)) {
      acc.blocked_count += 1;
    }
    if (isMatrixRowExecuted(row)) {
      acc.executed_cases += 1;
    }
    const status = nonEmptyStr(row.status).toLowerCase();
    if (status === 'covered_pass' || row.passed === true) {
      acc.passed_cases += 1;
    } else if (status === 'covered_fail' || row.failed === true) {
      acc.failed_cases += 1;
    }
  }

  const gapCounts = ensureGapCounts(asRecord(gaps));
  for (const gap of gapCounts.items) {
    const key = resolveCoverageGroupKey(gap);
    if (!key || isChecklistProseHeading(key) || !isNavigableInventoryRoute(key)) continue;
    const acc = ensureAcc(key);
    acc.gap_count += 1;
    acc.sources.add('gaps');
  }

  const completed_pages: CoverageChecklistPage[] = [];
  const remaining_pages: CoverageChecklistPage[] = [];
  let blocked_or_excluded_count = 0;

  for (const acc of byRoute.values()) {
    const status = classifyChecklistPageStatus(acc);
    const page: CoverageChecklistPage = {
      route: acc.route,
      status,
      executed_cases: acc.executed_cases,
      total_cases: acc.total_cases,
      passed_cases: acc.passed_cases,
      failed_cases: acc.failed_cases,
      gap_count: acc.gap_count,
      blocked_count: acc.blocked_count,
      out_of_scope_count: acc.out_of_scope_count,
      sources: [...acc.sources].sort(),
    };
    if (status === 'completed') {
      completed_pages.push(page);
    } else if (status === 'blocked_or_excluded') {
      blocked_or_excluded_count += 1;
    } else {
      remaining_pages.push(page);
    }
  }

  completed_pages.sort((a, b) => a.route.localeCompare(b.route));
  remaining_pages.sort((a, b) => {
    const tierDiff = (REMAINING_STATUS_ORDER[a.status] ?? 9) - (REMAINING_STATUS_ORDER[b.status] ?? 9);
    if (tierDiff !== 0) return tierDiff;
    if (a.executed_cases !== b.executed_cases) return a.executed_cases - b.executed_cases;
    return a.route.localeCompare(b.route);
  });

  const total_pages = byRoute.size;
  const completed_count = completed_pages.length;
  const remaining_count = remaining_pages.length;
  const next_frontier = remaining_pages.slice(0, COMPACT_TOP_CAP).map((p) => p.route);
  const invariant_ok = total_pages === completed_count + remaining_count + blocked_or_excluded_count;

  return {
    policy: 'unvisited-first',
    total_pages,
    completed_count,
    remaining_count,
    blocked_or_excluded_count,
    completed_pages,
    remaining_pages,
    next_frontier,
    invariant_ok,
  };
}

function compactCoverageChecklist(checklist: CoverageChecklist): CoverageChecklistCompact {
  return {
    policy: checklist.policy,
    total_pages: checklist.total_pages,
    completed_count: checklist.completed_count,
    remaining_count: checklist.remaining_count,
    blocked_or_excluded_count: checklist.blocked_or_excluded_count,
    remaining_pages: checklist.remaining_pages.slice(0, COMPACT_TOP_CAP).map((p) => ({
      route: p.route,
      status: p.status,
      executed_cases: p.executed_cases,
      gap_count: p.gap_count,
    })),
    next_frontier: checklist.next_frontier.slice(0, COMPACT_TOP_CAP),
    invariant_ok: checklist.invariant_ok,
  };
}

export interface CoverageTreeNode {
  node_id: string;
  route: string;
  total: number;
  passed: number;
  failed: number;
  gap_count: number;
  executed?: number;
  status?: ChecklistPageStatus;
}

export interface TreeNodeFilter {
  nodeId?: string;
  route?: string;
  module?: string;
  featureId?: string;
}

interface CoverageTreeIndexResult {
  allNodes: CoverageTreeNode[];
  tree: CoverageTreeNode[];
  tree_total: number;
  tree_truncated: boolean;
}

function nonEmptyStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

const TRACKING_QUERY_PARAMS = new Set([
  'fbclid', 'gclid', 'mc_cid', 'mc_eid', 'ref_src', '_ga', '_gl', 'msclkid',
]);

function canonicalQueryString(search: string): string {
  if (!search || search === '?') return '';
  const params = new URLSearchParams(search);
  const kept: Array<[string, string]> = [];
  for (const [k, v] of params.entries()) {
    const lower = k.toLowerCase();
    if (lower.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lower)) continue;
    kept.push([k, v]);
  }
  if (!kept.length) return '';
  kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  return `?${new URLSearchParams(kept).toString()}`;
}

export function normalizeRouteOrKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const base = parsed.pathname || '/';
      const query = canonicalQueryString(parsed.search);
      const hashRoute = /^#!?\/[^#\s]*$/.test(parsed.hash || '') ? parsed.hash : '';
      return `${base}${query}${hashRoute}`;
    } catch {
      return trimmed;
    }
  }
  if (trimmed.startsWith('/')) {
    const hashIdx = trimmed.indexOf('#');
    const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const hashPart = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';
    const qIdx = withoutHash.indexOf('?');
    const pathPart = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
    const searchPart = qIdx >= 0 ? withoutHash.slice(qIdx) : '';
    const query = canonicalQueryString(searchPart);
    const hashRoute = /^#!?\/[^#\s]*$/.test(hashPart) ? hashPart : '';
    return `${pathPart || '/'}${query}${hashRoute}`;
  }
  return trimmed;
}

export function resolveCoverageGroupKey(item: JsonRecord): string {
  const routeCandidates = [
    item.route,
    item.route_pattern,
    item.page_url,
    item.url,
    item.page,
  ];
  for (const cand of routeCandidates) {
    const str = normalizeRouteOrKey(nonEmptyStr(cand));
    if (str) return str;
  }
  const fallbackCandidates = [
    item.module,
    item.feature_id,
    item.feature_name,
  ];
  for (const cand of fallbackCandidates) {
    const str = normalizeRouteOrKey(nonEmptyStr(cand));
    if (str) return str;
  }
  return '__ungrouped__';
}

export function toStableNodeId(routeKey: string): string {
  const digest = createHash('sha256').update(routeKey).digest('hex').slice(0, 8);
  return `n_${digest}`;
}

export function buildCoverageTreeIndex(
  cov: ProjectCoverageFull,
  { maxNodes = TREE_MAX_NODES }: { maxNodes?: number } = {},
): CoverageTreeIndexResult {
  const buckets = new Map<string, CoverageTreeNode>();
  const ensureBucket = (routeKey: string): CoverageTreeNode => {
    let node = buckets.get(routeKey);
    if (!node) {
      node = {
        node_id: toStableNodeId(routeKey),
        route: routeKey,
        total: 0,
        passed: 0,
        failed: 0,
        gap_count: 0,
        executed: 0,
      };
      buckets.set(routeKey, node);
    }
    return node;
  };

  const matrixRows = asRecordArray(cov.matrix);
  for (const row of matrixRows) {
    const key = resolveCoverageGroupKey(row);
    const node = ensureBucket(key);
    node.total += 1;
    if (isMatrixRowExecuted(row)) {
      node.executed = (node.executed ?? 0) + 1;
    }
    const status = nonEmptyStr(row.status).toLowerCase();
    if (status === 'covered_pass' || row.passed === true) {
      node.passed += 1;
    } else if (status === 'covered_fail' || row.failed === true) {
      node.failed += 1;
    }
  }

  const gapCounts = ensureGapCounts(asRecord(cov.gaps));
  for (const gap of gapCounts.items) {
    const key = resolveCoverageGroupKey(gap);
    const node = ensureBucket(key);
    node.gap_count += 1;
  }

  const nodeTier = (node: CoverageTreeNode): number => {
    if (node.total === 0) return TREE_NODE_TIER_ORDER.unvisited;
    if ((node.executed ?? 0) === 0) return TREE_NODE_TIER_ORDER.discovered_unexecuted;
    return TREE_NODE_TIER_ORDER.partial_ep_bva;
  };

  const allNodes = [...buckets.values()].sort((a, b) => {
    const tierDiff = nodeTier(a) - nodeTier(b);
    if (tierDiff !== 0) return tierDiff;
    if (b.gap_count !== a.gap_count) return b.gap_count - a.gap_count;
    if (b.failed !== a.failed) return b.failed - a.failed;
    return a.route.localeCompare(b.route);
  });

  const cap = Number.isInteger(maxNodes) && maxNodes > 0 ? maxNodes : TREE_MAX_NODES;
  return {
    allNodes,
    tree: allNodes.slice(0, cap),
    tree_total: allNodes.length,
    tree_truncated: allNodes.length > cap,
  };
}

function hasActiveNodeFilter(filter: TreeNodeFilter | undefined): boolean {
  if (!filter) return false;
  return Boolean(
    nonEmptyStr(filter.nodeId)
    || nonEmptyStr(filter.route)
    || nonEmptyStr(filter.module)
    || nonEmptyStr(filter.featureId),
  );
}

function matchesTreeFilter(item: JsonRecord, filter: TreeNodeFilter): boolean {
  const fNodeId = nonEmptyStr(filter.nodeId);
  const fRoute = normalizeRouteOrKey(nonEmptyStr(filter.route));
  const fModule = nonEmptyStr(filter.module);
  const fFeatureId = nonEmptyStr(filter.featureId);
  const groupKey = resolveCoverageGroupKey(item);
  if (fNodeId && toStableNodeId(groupKey) !== fNodeId) return false;
  if (fRoute && groupKey !== fRoute) return false;
  if (fModule && nonEmptyStr(item.module) !== fModule) return false;
  if (fFeatureId && nonEmptyStr(item.feature_id) !== fFeatureId) return false;
  return true;
}

function compactTreeRow(row: JsonRecord): JsonRecord {
  const out: JsonRecord = {};
  const keep = [
    'scenario_id',
    'feature_id',
    'feature_name',
    'scenario_name',
    'scenario_type',
    'route',
    'module',
    'status',
    'priority',
    'out_of_scope',
    'case_id',
  ] as const;
  for (const key of keep) {
    if (row[key] !== undefined && row[key] !== null && row[key] !== '') {
      out[key] = row[key];
    }
  }
  return out;
}

export function projectCoverageTreeNodeDetail(
  cov: ProjectCoverageFull,
  filter: TreeNodeFilter,
): JsonRecord {
  const { allNodes } = buildCoverageTreeIndex(cov, { maxNodes: Number.MAX_SAFE_INTEGER });
  const matrixRows = asRecordArray(cov.matrix);
  const gapCounts = ensureGapCounts(asRecord(cov.gaps));
  const filteredRows = matrixRows.filter((row) => matchesTreeFilter(row, filter));
  const filteredGaps = gapCounts.items.filter((gap) => matchesTreeFilter(gap, filter));
  const matchedKeys = new Set<string>([
    ...filteredRows.map(resolveCoverageGroupKey),
    ...filteredGaps.map(resolveCoverageGroupKey),
  ]);
  const fNodeId = nonEmptyStr(filter.nodeId);
  const fRoute = normalizeRouteOrKey(nonEmptyStr(filter.route));
  const matchedNodes = allNodes.filter((node) => {
    if (fNodeId && node.node_id === fNodeId) return true;
    if (fRoute && node.route === fRoute) return true;
    return matchedKeys.has(node.route);
  });
  const compactSummary = canSummarizeMatrix(cov)
    ? summarizeCoverageMatrixCompact(cov as unknown as ExtendedBuildCoverageMatrixResult)
    : null;
  return {
    project_id: cov.project_id,
    task_id: cov.task_id,
    lifecycle_phase: cov.lifecycle_phase,
    design_version: cov.design_version,
    design_hash: cov.design_hash,
    compact: true,
    level: 'L1',
    filter: {
      ...(fNodeId ? { node_id: fNodeId } : {}),
      ...(fRoute ? { route: fRoute } : {}),
      ...(nonEmptyStr(filter.module) ? { module: nonEmptyStr(filter.module) } : {}),
      ...(nonEmptyStr(filter.featureId) ? { feature_id: nonEmptyStr(filter.featureId) } : {}),
    },
    matched_nodes: matchedNodes.length,
    node: matchedNodes.length === 1 ? matchedNodes[0] : null,
    nodes: matchedNodes,
    pass_rate: compactSummary
      ? compactSummary.pass_rate
      : (isJsonRecord(cov.pass_rate) ? (cov.pass_rate.rate ?? null) : null),
    metrics: compactSummary ? compactSummary.metrics : cov.metrics,
    rows_total: filteredRows.length,
    rows_truncated: filteredRows.length > L1_ROW_CAP,
    rows: filteredRows.slice(0, L1_ROW_CAP).map(compactTreeRow),
    gaps_total: filteredGaps.length,
    gaps_truncated: filteredGaps.length > L1_GAP_CAP,
    gaps: filteredGaps.slice(0, L1_GAP_CAP),
  };
}

export function projectCoverageStatusCompact(
  cov: ProjectCoverageFull,
  {
    maxNodes = TREE_MAX_NODES,
    filter,
  }: { maxNodes?: number; filter?: TreeNodeFilter } = {},
): JsonRecord {
  if (hasActiveNodeFilter(filter)) {
    return projectCoverageTreeNodeDetail(cov, filter ?? {});
  }
  const { items, total, by_priority_counts, by_category_counts } = ensureGapCounts(
    asRecord(cov.gaps),
  );
  const warningsRaw = Array.isArray(cov.warnings) ? cov.warnings : [];
  const compactSummary = canSummarizeMatrix(cov)
    ? summarizeCoverageMatrixCompact(cov as unknown as ExtendedBuildCoverageMatrixResult)
    : null;
  const baseMetrics = compactSummary ? compactSummary.metrics : cov.metrics;
  const { tree, tree_total, tree_truncated } = buildCoverageTreeIndex(cov, { maxNodes });
  const rawChecklist = isJsonRecord(cov.coverage_checklist) && Array.isArray(cov.coverage_checklist.remaining_pages)
    ? (cov.coverage_checklist as unknown as CoverageChecklist)
    : buildCoverageChecklist({
        inventory: cov.inventory,
        matrix: cov.matrix,
        gaps: cov.gaps,
      });
  return {
    project_id: cov.project_id,
    task_id: cov.task_id,
    lifecycle_phase: cov.lifecycle_phase,
    design_version: cov.design_version,
    design_hash: cov.design_hash,
    compact: true,
    level: 'L0',
    ...(cov.gate !== undefined ? { gate: cov.gate } : {}),
    ...(cov.can_stop !== undefined ? { can_stop: cov.can_stop } : {}),
    ...(cov.active_runs !== undefined ? { active_runs: cov.active_runs } : {}),
    ...(cov.executed_cases !== undefined ? { executed_cases: cov.executed_cases } : {}),
    ...(cov.unexecuted_cases !== undefined ? { unexecuted_cases: cov.unexecuted_cases } : {}),
    ...(compactSummary
      ? {
          total_rows: compactSummary.total_rows,
          in_scope_rows: compactSummary.in_scope_rows,
          covered_pass_rows: compactSummary.covered_pass_rows,
          covered_fail_rows: compactSummary.covered_fail_rows,
          blocked_count: compactSummary.blocked_count,
          unverified_count: compactSummary.unverified_count,
          unknown_scope_count: compactSummary.unknown_scope_count,
          excluded_count: compactSummary.excluded_count,
          unverified_boundaries_count: compactSummary.unverified_boundaries_count,
          unverified_equivalence_count: compactSummary.unverified_equivalence_count,
          unverified_requirements_count: compactSummary.unverified_requirements_count,
          pass_rate: compactSummary.pass_rate,
        }
      : {
          pass_rate: isJsonRecord(cov.pass_rate) ? (cov.pass_rate.rate ?? null) : null,
        }),
    metrics: baseMetrics,
    tree,
    tree_total,
    tree_truncated,
    coverage_checklist: compactCoverageChecklist(rawChecklist),
    total_gaps: total,
    gaps_by_priority: by_priority_counts,
    gaps_by_category: by_category_counts,
    top_gaps: items.slice(0, COMPACT_TOP_CAP),
    warning_count: warningsRaw.length,
    warnings: warningsRaw.slice(0, COMPACT_TOP_CAP),
  };
}

export function buildProjectCoverage(
  projectId: string,
  {
    session = 'default',
    hostSessionId = '',
    summaryOnly = false,
    compactGaps = false,
    dshCompact = false,
    brief = false,
    compact = false,
    full = false,
    nodeId = '',
    route = '',
    module: moduleName = '',
    featureId = '',
  }: {
    session?: string;
    hostSessionId?: string;
    summaryOnly?: boolean;
    compactGaps?: boolean;
    dshCompact?: boolean;
    brief?: boolean;
    compact?: boolean;
    full?: boolean;
    nodeId?: string;
    route?: string;
    module?: string;
    featureId?: string;
  } = {},
): ProjectCoverageFull | JsonRecord {
  const filter: TreeNodeFilter = {
    nodeId: nonEmptyStr(nodeId),
    route: nonEmptyStr(route),
    module: nonEmptyStr(moduleName),
    featureId: nonEmptyStr(featureId),
  };
  const isNodeFiltered = hasActiveNodeFilter(filter);
  const covFull = metricsCache.reading((cache) => {
    if (!cache) return computeProjectCoverage(projectId, { session, hostSessionId });
    const revRow = database.one('SELECT revision FROM state_revision WHERE id=1') as JsonRecord | null;
    const version = [revRow?.revision ?? 0, fileChanges.fileStamp(database.databasePath())];
    return cache.read(
      ['coverage.matrix', version, projectId, session, hostSessionId],
      () => computeProjectCoverage(projectId, { session, hostSessionId }),
      { public: true },
    );
  });
  if (isNodeFiltered && !full) {
    return metricsCache.reading((cache) => {
      if (!cache) return projectCoverageTreeNodeDetail(covFull, filter);
      const revRow = database.one('SELECT revision FROM state_revision WHERE id=1') as JsonRecord | null;
      const version = [revRow?.revision ?? 0, fileChanges.fileStamp(database.databasePath())];
      return cache.read(
        [
          'coverage.matrix.node',
          version,
          projectId,
          session,
          hostSessionId,
          filter.nodeId ?? '',
          filter.route ?? '',
          filter.module ?? '',
          filter.featureId ?? '',
        ],
        () => projectCoverageTreeNodeDetail(covFull, filter),
        { public: true },
      );
    });
  }
  if ((brief || compact) && !full) {
    return projectCoverageStatusCompact(covFull, { filter });
  }
  if (summaryOnly) {
    const { matrix: _m, gaps: _g, ...rest } = covFull;
    return rest;
  }
  if (!compactGaps && !dshCompact) return covFull;
  const compacted: JsonRecord = { ...covFull, gaps: compactMatrixGaps(covFull.gaps) };
  return dshCompact ? slimDshMatrixPayload(compacted) : compacted;
}

