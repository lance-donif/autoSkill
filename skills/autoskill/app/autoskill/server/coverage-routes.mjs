// Coverage-driven HTTP routes: inventory, deterministic design, 8-metric coverage matrix/gaps,
// 9-state lifecycle state machine, SQLite-persisted design.append with idempotency, and regression endpoints.
import { randomUUID } from 'node:crypto';
import * as browserDraft from '../browser-draft.mjs';
import * as candidatePublication from '../candidate-publication.mjs';
import * as coverageEngine from '../coverage/index.mjs';
import * as database from '../database.mjs';
import * as designEngine from '../design/index.mjs';
import { environmentOf, withEnvironment } from '../environments.mjs';
import * as explorationMod from '../exploration/index.mjs';
import * as fileChanges from '../file-changes.mjs';
import { isRecord, sha256, stableJson } from '../files.mjs';
import * as inventoryMod from '../inventory/index.mjs';
import * as knowledgeMod from '../knowledge.mjs';
import * as knowledgeSync from '../knowledge-sync.mjs';
import { PageError } from '../paging.mjs';
import * as planMod from '../plan.mjs';
import { readRequirementRecords } from '../project-files.mjs';
import * as projects from '../projects.mjs';
import * as regressionMod from '../regression/index.mjs';
import * as ir from '../replay/ir.mjs';
import * as servicesMod from '../services/index.mjs';
import * as sessions from '../sessions.mjs';
import * as sourcesMod from '../sources/index.mjs';
import * as testScope from '../test-scope.mjs';
import * as testingMod from '../testing/index.mjs';
import * as metricsCache from './metrics-cache.mjs';

const GAP_SNAPSHOT_TTL_MS = 120_000;
const GAP_SNAPSHOT_MAX_SIZE = 64;
const GAP_DEFAULT_LIMIT = 50;
const GAP_DSH_FORCED_ALL_LIMIT = 100;
const GAP_MAX_LIMIT = 500;
const MATRIX_COMPACT_GAP_PREVIEW = 50;
const DSH_MATRIX_PREVIEW_ROWS = 200;

const CATEGORY_ALIASES = Object.freeze({
  uncovered_features: 'uncovered_feature',
  missing_scenarios: 'missing_scenario',
  missing_boundaries: 'missing_boundary',
  unexecuted_cases: 'unexecuted_case',
  assertionless_cases: 'assertionless_case',
  unreplayed_cases: 'unreplayed_case',
  blocked_items: 'blocked_item',
  unverified_items: 'unverified_item',
  uncovered_requirements: 'uncovered_requirement',
  unknown_constraints: 'unknown_constraint',
  permission_insufficient_items: 'permission_insufficient',
});

const INVENTORY_CLAIM_TTL_MS = 10 * 60 * 1000;
const gapSnapshotPool = new Map();
const inventoryClaimPool = new Map();

export function clearGapSnapshots() {
  gapSnapshotPool.clear();
}

export function clearInventoryClaims() {
  inventoryClaimPool.clear();
}

function isDshRequest(request) {
  return request?.headers?.get?.('x-autoskill-host') === 'dsh';
}

function decodeIdentityHeader(request, name) {
  if (!request?.headers || typeof request.headers.get !== 'function') return '';
  const b64 = request.headers.get(`${name}-b64`, '');
  if (b64) {
    try {
      const decoded = Buffer.from(b64, 'base64url').toString('utf8').trim();
      if (decoded) return decoded;
    } catch {
      // Fall back to plain header below.
    }
  }
  return String(request.headers.get(name, '') || '').trim();
}

function sessionFrom(request, body = null) {
  const rec = isRecord(body) ? body : {};
  const fromBody =
    rec.task_id || rec.taskId || rec.task_session_id || rec.session_id || rec.session || rec.host_session_id || '';
  const fromQuery =
    request?.query_params?.get('task_id', '') || request?.query_params?.get('session', '') || '';
  const fromHeader =
    decodeIdentityHeader(request, 'x-autoskill-session')
    || decodeIdentityHeader(request, 'x-autoskill-host-session');
  return String(fromBody || fromQuery || fromHeader || 'default').trim() || 'default';
}

function hostSessionFrom(request, body = null) {
  const rec = isRecord(body) ? body : {};
  return (
    String(rec.host_session_id || decodeIdentityHeader(request, 'x-autoskill-host-session') || '').trim()
  );
}

function agentClaimKeyFrom(request, body = null) {
  const rec = isRecord(body) ? body : {};
  const q = request?.query_params;
  const rawClaim = String(rec.claim ?? q?.get?.('claim', '') ?? '').trim().toLowerCase();
  if (rawClaim === '0' || rawClaim === 'false') return '';
  const agentId = String(
    rec.agent_id || q?.get?.('agent_id', '') || decodeIdentityHeader(request, 'x-autoskill-agent-id') || '',
  ).trim();
  const hostSess = hostSessionFrom(request, body);
  const taskSess = String(
    rec.task_id
      || rec.task_session_id
      || q?.get?.('task_id', '')
      || q?.get?.('session', '')
      || decodeIdentityHeader(request, 'x-autoskill-session')
      || '',
  ).trim();
  if (!agentId && !hostSess && (!taskSess || taskSess === 'default')) return '';
  return [hostSess || 'host', agentId || 'main', taskSess || 'default'].join('::');
}

function allocateAgentInventoryBatch(projectId, openFeatures, batchLimit, agentKey, { claimMore = false } = {}) {
  const scopeKey = `${database.databasePath()}::${projectId}`;
  const nowMs = Date.now();
  let table = inventoryClaimPool.get(scopeKey);
  if (!table) {
    table = new Map();
    inventoryClaimPool.set(scopeKey, table);
  }
  const openIds = new Set(openFeatures.map((f) => f.feature_id));
  for (const [fid, lease] of table.entries()) {
    if (!openIds.has(fid) || lease.expiresAt <= nowMs) table.delete(fid);
  }
  if (!agentKey) {
    const batch = openFeatures.slice(0, batchLimit);
    return {
      next_feature: batch[0] ?? null,
      next_batch: batch,
      claimMeta: null,
    };
  }
  const myActive = openFeatures.filter((f) => table.get(f.feature_id)?.agentKey === agentKey);
  const unclaimed = openFeatures.filter((f) => !table.has(f.feature_id));
  let chosen;
  if (myActive.length > 0 && !claimMore) {
    chosen = myActive.slice(0, batchLimit);
    for (const f of chosen) {
      table.set(f.feature_id, { agentKey, expiresAt: nowMs + INVENTORY_CLAIM_TTL_MS });
    }
  } else {
    const needed = Math.max(0, batchLimit - (claimMore ? 0 : myActive.length));
    const newlyClaimed = unclaimed.slice(0, needed || batchLimit);
    for (const f of newlyClaimed) {
      table.set(f.feature_id, { agentKey, expiresAt: nowMs + INVENTORY_CLAIM_TTL_MS });
    }
    chosen = claimMore ? newlyClaimed : [...myActive, ...newlyClaimed].slice(0, batchLimit);
  }
  let peerClaimedCount = 0;
  for (const f of openFeatures) {
    const lease = table.get(f.feature_id);
    if (lease && lease.agentKey !== agentKey) peerClaimedCount += 1;
  }
  const stillUnclaimed = openFeatures.filter((f) => !table.has(f.feature_id)).length;
  return {
    next_feature: chosen[0] ?? null,
    next_batch: chosen,
    claimMeta: {
      agent_key: agentKey,
      claimed_feature_ids: chosen.map((f) => f.feature_id),
      claimed_count: chosen.length,
      peer_claimed_count: peerClaimedCount,
      unclaimed_remaining: stillUnclaimed,
      lease_ttl_seconds: Math.round(INVENTORY_CLAIM_TTL_MS / 1000),
      all_claimed_by_peers: openFeatures.length > 0 && chosen.length === 0 && peerClaimedCount > 0,
    },
  };
}

function latestExecutionsForProject(projectId) {
  const resultRows = database.rows(
    `SELECT r.case_id, r.status, r.reason, r.actual, r.detail, r.run_id, r.started_at, r.case_revision, r.case_content_hash
     FROM results r
     INNER JOIN (
       SELECT case_id, MAX(id) AS max_id FROM results WHERE project_id = ? AND prerequisite = 0 GROUP BY case_id
     ) latest ON latest.max_id = r.id
     WHERE r.project_id = ?`,
    [projectId, projectId],
  );
  return resultRows.map((row) => {
    let detail = {};
    try {
      detail = typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail ?? {});
    } catch {
      detail = {};
    }
    const assertionsTotal = Number(detail?.assertions_total);
    const assertionVerified = Boolean(
      assertionsTotal > 0 && detail?.assertions_passed === assertionsTotal,
    );
    const coldReplay = detail?.cold_replay === true;
    return {
      case_id: row.case_id,
      case_revision: row.case_revision,
      case_content_hash: row.case_content_hash,
      status: row.status,
      reason: row.reason,
      actual: row.actual,
      run_id: row.run_id,
      started_at: row.started_at,
      assertion_verified: assertionVerified,
      cold_replay: coldReplay,
      replay: coldReplay,
      detail,
    };
  });
}

function unionStrTokens(...lists) {
  const out = [];
  const seen = new Set();
  for (const raw of lists) {
    const items = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    for (const entry of items) {
      const s = String(entry ?? '').trim();
      if (s && !seen.has(s)) {
        seen.add(s);
        out.push(s);
      }
    }
  }
  return out;
}

function mergePlannedLinksIntoAsset(asset, planned) {
  if (!planned) return asset;
  const ext = isRecord(asset.extensions) ? asset.extensions : {};
  const binding = isRecord(ext.design_binding) ? ext.design_binding : {};
  const covers = unionStrTokens(asset.covers, ext.covers, planned.covers, binding.scenario_id, planned.scenario_id);
  const boundaryIds = unionStrTokens(asset.boundary_ids, ext.boundary_ids, planned.boundary_ids);
  const equivalenceIds = unionStrTokens(asset.equivalence_ids, ext.equivalence_ids, planned.equivalence_ids);
  const requirementIds = unionStrTokens(asset.requirement_ids, ext.requirement_ids, planned.requirement_ids);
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

function resolveCoverageDesign(projectId, session, inventory, projectCases) {
  const persisted = testingMod.getDesignPlan(projectId, { taskId: session, session });
  const scenarios = persisted.scenarios.length
    ? persisted.scenarios
    : supplementMissingObligationScenarios(
        designEngine.generateDeterministicScenarios(inventory, { existingCases: projectCases }).scenarios ?? [],
        inventory,
        persisted.out_of_scope,
      );
  const plannedById = new Map(
    persisted.cases
      .map((p) => [String(p?.case_id ?? p?.id ?? '').trim(), p])
      .filter(([k]) => Boolean(k)),
  );
  const mergedCases = [];
  const published = new Set();
  const coveredScenarios = new Set();
  for (const asset of projectCases) {
    const ext = isRecord(asset.extensions) ? asset.extensions : {};
    const binding = ext.design_binding;
    if (persisted.cases.length && binding?.task_id && binding.task_id !== persisted.task_id) continue;
    const planSlotId = String(binding?.case_id || asset.id || '').trim();
    if (planSlotId) published.add(planSlotId);
    const enrichedAsset = mergePlannedLinksIntoAsset(asset, plannedById.get(planSlotId));
    for (const token of unionStrTokens(
      enrichedAsset.covers,
      enrichedAsset.scenario_id,
      enrichedAsset.planned_links?.covers,
      enrichedAsset.planned_links?.scenario_id,
      ext.covers,
      binding?.scenario_id,
    )) {
      coveredScenarios.add(token);
      published.add(token);
    }
    mergedCases.push(enrichedAsset);
  }
  for (const planned of persisted.cases) {
    const pid = String(planned?.case_id ?? planned?.id ?? '').trim();
    const psid = String(planned?.scenario_id ?? '').trim();
    if (!published.has(pid) && (!psid || !coveredScenarios.has(psid))) {
      mergedCases.push(planned);
    }
  }
  return { persisted, scenarios, mergedCases };
}

function computeProjectCoverage(projectId, { session = 'default', hostSessionId = '' } = {}) {
  projects.get(projectId);
  const inventory = inventoryMod.getInventory(projectId);
  const projectCases = projects.cases(projectId, { activeOnly: true });
  const executions = latestExecutionsForProject(projectId);
  const scopedKey = hostSessionId || (session && session !== 'default')
    ? testScope.taskKey(projectId, hostSessionId, session === 'default' ? '' : session)
    : projectId;
  const scope = testScope.readScope(scopedKey) ?? testScope.readScope(projectId) ?? null;
  const requirements = readRequirementRecords(projectId) ?? [];
  const lifecycle = testingMod.getLifecycle(projectId, { taskId: session, session });
  const { persisted, scenarios, mergedCases } = resolveCoverageDesign(
    projectId,
    session,
    inventory,
    projectCases,
  );

  const evaluation = coverageEngine.evaluateCoverageEngine({
    inventory,
    scope,
    design: { features: persisted.features, scenarios, cases: mergedCases, out_of_scope: persisted.out_of_scope },
    requirements,
    cases: mergedCases,
    executions,
  });

  const qaDepthAudit = testingMod.auditProjectQaDepth({
    projectId,
    inventory,
    cases: projectCases,
  });
  const loginCaseId = projects.auth(projectId)?.ui_case || '';
  const businessCaseCount = projectCases.filter((c) => !c.as_login && c.id !== loginCaseId).length;
  const baseSummary = evaluation.summary ?? evaluation.metrics;
  const enrichedSummary = isRecord(baseSummary)
    ? {
        ...baseSummary,
        published_cases: projectCases.length,
        business_cases: businessCaseCount,
      }
    : baseSummary;

  return {
    project_id: projectId,
    task_id: lifecycle.task_id,
    lifecycle_phase: lifecycle.phase,
    design_version: lifecycle.design_version ?? null,
    design_hash: lifecycle.design_hash ?? null,
    metrics: evaluation.metrics,
    summary: enrichedSummary,
    matrix: evaluation.matrix,
    gaps: evaluation.gaps,
    pass_rate: evaluation.pass_rate ?? null,
    blocked: evaluation.blocked ?? null,
    unverified: evaluation.unverified ?? null,
    unknown_scope: evaluation.unknown_scope ?? null,
    design_gate: evaluation.gates?.design ?? null,
    completion_gate: evaluation.gates?.completion ?? null,
    unknown_constraints: evaluation.obligations?.unknownConstraints ?? [],
    qa_depth_audit: qaDepthAudit,
    high_value_missing_gaps: qaDepthAudit.high_value_missing_gaps,
  };
}

function ensureGapCounts(fullGaps) {
  const items = Array.isArray(fullGaps?.items) ? fullGaps.items : [];
  const byPriorityCounts = fullGaps?.by_priority_counts ?? {
    P0: Array.isArray(fullGaps?.by_priority?.P0) ? fullGaps.by_priority.P0.length : 0,
    P1: Array.isArray(fullGaps?.by_priority?.P1) ? fullGaps.by_priority.P1.length : 0,
    P2: Array.isArray(fullGaps?.by_priority?.P2) ? fullGaps.by_priority.P2.length : 0,
  };
  const byCategoryCounts = fullGaps?.by_category_counts
    ?? Object.fromEntries(
      Object.entries(fullGaps?.by_category ?? {}).map(([key, list]) => [
        key,
        Array.isArray(list) ? list.length : 0,
      ]),
    );
  return {
    items,
    total: fullGaps?.total ?? items.length,
    by_priority_counts: byPriorityCounts,
    by_category_counts: byCategoryCounts,
  };
}

function compactMatrixGaps(fullGaps) {
  const { items, total, by_priority_counts, by_category_counts } = ensureGapCounts(fullGaps);
  return {
    total,
    by_priority: by_priority_counts,
    by_priority_counts,
    by_category_counts,
    items: items.slice(0, MATRIX_COMPACT_GAP_PREVIEW),
  };
}

function boundDshBucket(bucket, cap = MATRIX_COMPACT_GAP_PREVIEW) {
  if (!isRecord(bucket) || !Array.isArray(bucket.items) || bucket.items.length <= cap) return bucket;
  return { ...bucket, items: bucket.items.slice(0, cap), omitted: bucket.items.length - cap };
}

function slimDshMatrixPayload(compacted) {
  const next = { ...compacted };
  if (Array.isArray(next.matrix) && next.matrix.length > DSH_MATRIX_PREVIEW_ROWS) {
    next.matrix_total = next.matrix.length;
    next.matrix = next.matrix.slice(0, DSH_MATRIX_PREVIEW_ROWS);
  }
  if (
    isRecord(next.summary)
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
  if (Array.isArray(next.unknown_constraints) && next.unknown_constraints.length > MATRIX_COMPACT_GAP_PREVIEW) {
    next.unknown_constraints = next.unknown_constraints.slice(0, MATRIX_COMPACT_GAP_PREVIEW);
  }
  return next;
}

function buildProjectCoverage(
  projectId,
  { session = 'default', hostSessionId = '', summaryOnly = false, compactGaps = false, dshCompact = false } = {},
) {
  const full = metricsCache.reading((cache) => {
    if (!cache) return computeProjectCoverage(projectId, { session, hostSessionId });
    const revRow = database.one('SELECT revision FROM state_revision WHERE id=1');
    const version = [revRow?.revision ?? 0, fileChanges.fileStamp(database.databasePath())];
    return cache.read(
      ['coverage.matrix', version, projectId, session, hostSessionId],
      () => computeProjectCoverage(projectId, { session, hostSessionId }),
      { public: true },
    );
  });
  if (summaryOnly) {
    const { matrix: _m, gaps: _g, ...rest } = full;
    return rest;
  }
  if (!compactGaps && !dshCompact) return full;
  const compacted = { ...full, gaps: compactMatrixGaps(full.gaps) };
  return dshCompact ? slimDshMatrixPayload(compacted) : compacted;
}

function splitRawTokens(raw) {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw.flatMap(splitRawTokens);
  const text = String(raw).trim();
  if (!text) return [];
  if (text.startsWith('[') && text.endsWith(']')) {
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (Array.isArray(parsed)) return parsed.flatMap(splitRawTokens);
  }
  return text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

function readQueryValues(queryParams, key) {
  if (!queryParams) return [];
  if (typeof queryParams.getlist === 'function') return queryParams.getlist(key);
  if (typeof queryParams.get === 'function') {
    const val = queryParams.get(key, null);
    return val === null || val === undefined ? [] : [val];
  }
  return [];
}

function hasExplicitEmptyArrayInput(request, body, singularKey, pluralKey) {
  const qp = request?.query_params;
  const rec = isRecord(body) ? body : {};
  const nested = isRecord(rec.filter) ? rec.filter : (isRecord(rec.query) ? rec.query : {});
  const candidates = [
    ...readQueryValues(qp, singularKey),
    ...readQueryValues(qp, pluralKey),
    rec[singularKey],
    rec[pluralKey],
    nested[singularKey],
    nested[pluralKey],
  ];
  return candidates.some(
    (val) =>
      (Array.isArray(val) && splitRawTokens(val).length === 0)
      || (typeof val === 'string' && val.trim() === '[]'),
  );
}

function collectFilterValues(request, body, singularKey, pluralKey) {
  const qp = request?.query_params;
  const rec = isRecord(body) ? body : {};
  const nested = isRecord(rec.filter) ? rec.filter : (isRecord(rec.query) ? rec.query : {});
  return splitRawTokens([
    ...readQueryValues(qp, singularKey),
    ...readQueryValues(qp, pluralKey),
    rec[singularKey],
    rec[pluralKey],
    nested[singularKey],
    nested[pluralKey],
  ]);
}

function parseOptionalBoolean(rawVal, fallback = undefined) {
  if (rawVal === undefined || rawVal === null || rawVal === '') return fallback;
  if (typeof rawVal === 'boolean') return rawVal;
  const text = String(rawVal).trim().toLowerCase();
  if (['1', 'true', 't', 'yes', 'y', 'on'].includes(text)) return true;
  if (['0', 'false', 'f', 'no', 'n', 'off'].includes(text)) return false;
  return fallback;
}

function pickScalarParam(request, body, key) {
  const rec = isRecord(body) ? body : {};
  if (rec[key] !== undefined && rec[key] !== null && rec[key] !== '') return rec[key];
  const nested = isRecord(rec.filter) ? rec.filter : (isRecord(rec.query) ? rec.query : {});
  if (nested[key] !== undefined && nested[key] !== null && nested[key] !== '') return nested[key];
  if (request?.query_params?.has?.(key)) return request.query_params.get(key);
  return undefined;
}

function parseExplicitLimit(rawLimit) {
  if (rawLimit === undefined) return null;
  const text = String(rawLimit).trim();
  if (!/^[+-]?[0-9]+$/.test(text)) {
    throw new PageError('每页数量 limit 需要是正整数', 'validation_error');
  }
  const parsed = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new PageError('每页数量 limit 需要是正整数', 'validation_error');
  }
  return Math.min(GAP_MAX_LIMIT, parsed);
}

function extractGapQueryOptions(request, body) {
  const prioritySet = new Set(
    collectFilterValues(request, body, 'priority', 'priorities').map((t) => t.toUpperCase()),
  );
  const categorySet = new Set(
    collectFilterValues(request, body, 'category', 'categories').map((t) => {
      const lower = t.toLowerCase();
      return CATEGORY_ALIASES[lower] || lower;
    }),
  );
  const rawFeatureTokens = collectFilterValues(request, body, 'feature_id', 'feature_ids');
  const featureSet = new Set([
    ...rawFeatureTokens,
    ...rawFeatureTokens.map((f) => coverageEngine.canonFeatureKey(f)).filter(Boolean),
  ]);
  const hasPriorityFilter =
    prioritySet.size > 0 || hasExplicitEmptyArrayInput(request, body, 'priority', 'priorities');
  const hasCategoryFilter =
    categorySet.size > 0 || hasExplicitEmptyArrayInput(request, body, 'category', 'categories');
  const hasFeatureFilter =
    featureSet.size > 0 || hasExplicitEmptyArrayInput(request, body, 'feature_id', 'feature_ids');
  const hasFilter = hasPriorityFilter || hasCategoryFilter || hasFeatureFilter;
  const filterKey = sha256(
    stableJson({
      hasPriorityFilter,
      hasCategoryFilter,
      hasFeatureFilter,
      priorities: [...prioritySet].sort(),
      categories: [...categorySet].sort(),
      feature_ids: [...featureSet].sort(),
    }),
  ).slice(0, 12);

  const rawCursor = pickScalarParam(request, body, 'cursor');
  const hasCursor =
    isRecord(rawCursor) || (rawCursor !== undefined && String(rawCursor).trim() !== '');
  const explicitLimit = parseExplicitLimit(pickScalarParam(request, body, 'limit'));
  const allFlag = parseOptionalBoolean(pickScalarParam(request, body, 'all'), false);
  const compactGaps = parseOptionalBoolean(pickScalarParam(request, body, 'compact_gaps'), false);
  const strictRevision = parseOptionalBoolean(
    pickScalarParam(request, body, 'strict_revision'),
    undefined,
  );
  const autoResetOnChange = parseOptionalBoolean(
    pickScalarParam(request, body, 'auto_reset_on_change'),
    undefined,
  );
  const forceRefresh = parseOptionalBoolean(
    pickScalarParam(request, body, 'force_refresh'),
    false,
  );

  return {
    isDsh: isDshRequest(request),
    prioritySet,
    categorySet,
    featureSet,
    hasPriorityFilter,
    hasCategoryFilter,
    hasFeatureFilter,
    hasFilter,
    filterKey,
    rawCursor: hasCursor ? rawCursor : null,
    hasCursor,
    explicitLimit,
    allFlag,
    compactGaps,
    strictRevision,
    autoResetOnChange,
    forceRefresh,
  };
}

function matchesGapFilters(
  item,
  { prioritySet, categorySet, featureSet, hasPriorityFilter, hasCategoryFilter, hasFeatureFilter },
) {
  if (hasPriorityFilter && !prioritySet.has(String(item.priority || '').toUpperCase())) {
    return false;
  }
  if (hasCategoryFilter) {
    const itemCat = String(item.category || '').toLowerCase();
    const matchedCat =
      categorySet.has(itemCat)
      || (categorySet.has('permission_insufficient') && item.permission_insufficient === true);
    if (!matchedCat) return false;
  }
  if (hasFeatureFilter) {
    const rawFid = String(item.feature_id || '').trim();
    const canonFid = coverageEngine.canonFeatureKey(rawFid);
    if (!featureSet.has(rawFid) && !(canonFid && featureSet.has(canonFid))) {
      return false;
    }
  }
  return true;
}

function resolveGapPagingMode({ isDsh, explicitLimit, hasCursor, allFlag, filteredCount }) {
  if (allFlag && hasCursor) {
    throw new PageError('all 不能与分页游标 cursor 同时使用', 'validation_error');
  }
  if (allFlag) {
    if (isDsh && filteredCount > GAP_MAX_LIMIT) {
      return { isPaged: true, limit: explicitLimit ?? GAP_DSH_FORCED_ALL_LIMIT };
    }
    return { isPaged: false, limit: filteredCount };
  }
  if (isDsh || explicitLimit !== null || hasCursor) {
    return { isPaged: true, limit: explicitLimit ?? GAP_DEFAULT_LIMIT };
  }
  return { isPaged: false, limit: filteredCount };
}

function computeGapRevision(cov, totalGaps, filteredItems) {
  const itemsFingerprint = sha256(JSON.stringify(filteredItems));
  return sha256(
    JSON.stringify({
      design_version: cov.design_version ?? null,
      design_hash: cov.design_hash ?? null,
      gaps_total: totalGaps,
      filtered_count: filteredItems.length,
      items_sha256: itemsFingerprint,
    }),
  ).slice(0, 16);
}

function encodeGapCursor(payload) {
  return Buffer.from(
    JSON.stringify({
      snapshot_id: payload.snapshot_id,
      revision: payload.revision,
      offset: payload.offset,
      filter_key: payload.filter_key,
    }),
    'utf8',
  ).toString('base64url');
}

function parseRawCursorObject(rawCursor) {
  if (isRecord(rawCursor)) return rawCursor;
  if (typeof rawCursor !== 'string') return null;
  const text = rawCursor.trim();
  if (!text) return null;
  if (text.startsWith('{')) return JSON.parse(text);
  if (!/^[A-Za-z0-9+/_=-]+$/.test(text)) return null;
  return JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
}

function isValidDecodedCursor(parsed) {
  return (
    isRecord(parsed)
    && typeof parsed.snapshot_id === 'string'
    && Boolean(parsed.snapshot_id.trim())
    && typeof parsed.revision === 'string'
    && Boolean(parsed.revision.trim())
    && Number.isSafeInteger(parsed.offset)
    && parsed.offset >= 0
    && typeof parsed.filter_key === 'string'
    && Boolean(parsed.filter_key.trim())
  );
}

function decodeGapCursor(rawCursor, expectedFilterKey) {
  let parsed = null;
  try {
    parsed = parseRawCursorObject(rawCursor);
  } catch {
    parsed = null;
  }
  if (!isValidDecodedCursor(parsed)) {
    throw new PageError(
      'cursor_invalid: 分页游标格式非法，请不带 cursor 从第一页重新查询',
      'cursor_invalid',
    );
  }
  if (parsed.filter_key !== expectedFilterKey) {
    throw new PageError(
      'cursor_invalid: 分页游标与当前过滤条件不匹配，请不带 cursor 从第一页重新查询',
      'cursor_invalid',
    );
  }
  return parsed;
}

function pruneGapSnapshots(now) {
  for (const [id, entry] of gapSnapshotPool) {
    if (now >= entry.expires_at) gapSnapshotPool.delete(id);
  }
}

function saveGapSnapshot({ snapshotId = null, projectId, filterKey, revision, counts, filteredItems, now }) {
  pruneGapSnapshots(now);
  const id = snapshotId || `s_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  if (!gapSnapshotPool.has(id) && gapSnapshotPool.size >= GAP_SNAPSHOT_MAX_SIZE) {
    const oldestKey = gapSnapshotPool.keys().next().value;
    if (oldestKey !== undefined) gapSnapshotPool.delete(oldestKey);
  }
  const entry = {
    snapshot_id: id,
    project_id: projectId,
    filter_key: filterKey,
    revision,
    created_at: now,
    expires_at: now + GAP_SNAPSHOT_TTL_MS,
    total: counts.total,
    by_priority_counts: counts.by_priority_counts,
    by_category_counts: counts.by_category_counts,
    items: filteredItems,
  };
  gapSnapshotPool.set(id, entry);
  return entry;
}

function findMatchingSnapshot(cursorObj, projectId, filterKey, now) {
  pruneGapSnapshots(now);
  const existing = gapSnapshotPool.get(cursorObj.snapshot_id);
  if (!existing) return null;
  if (existing.project_id !== projectId || existing.filter_key !== filterKey) return null;
  if (existing.revision !== cursorObj.revision) return null;
  return existing;
}

function resolveCursorSnapshot({
  cursorObj,
  projectId,
  filterKey,
  currentRevision,
  counts,
  filteredItems,
  opts,
  now,
}) {
  const validSnap = findMatchingSnapshot(cursorObj, projectId, filterKey, now);
  if (validSnap && !opts.forceRefresh && !(opts.strictRevision === true && currentRevision !== validSnap.revision)) {
    return {
      snap: validSnap,
      offset: cursorObj.offset,
      revisionChanged: currentRevision !== validSnap.revision,
    };
  }
  if (currentRevision === cursorObj.revision) {
    const rehydrated = saveGapSnapshot({
      snapshotId: cursorObj.snapshot_id,
      projectId,
      filterKey,
      revision: currentRevision,
      counts,
      filteredItems,
      now,
    });
    return { snap: rehydrated, offset: cursorObj.offset, revisionChanged: false };
  }
  if (opts.strictRevision === false) {
    const relaxed = saveGapSnapshot({ projectId, filterKey, revision: currentRevision, counts, filteredItems, now });
    return { snap: relaxed, offset: Math.min(cursorObj.offset, filteredItems.length), revisionChanged: true };
  }
  if (opts.forceRefresh && opts.autoResetOnChange !== false) {
    const refreshed = saveGapSnapshot({ projectId, filterKey, revision: currentRevision, counts, filteredItems, now });
    return { snap: refreshed, offset: 0, revisionChanged: true };
  }
  throw new PageError(
    'cursor_expired: 覆盖缺口版本已更新，请不带 cursor 从第一页重新查询',
    'cursor_expired',
  );
}

function groupItemsByPriority(items) {
  const grouped = { P0: [], P1: [], P2: [] };
  for (const item of items) {
    if (grouped[item.priority]) grouped[item.priority].push(item);
  }
  return grouped;
}

function buildGapsResponseObject({ fullGaps, activeSnap, pageItems, useCompactGaps, hasFilter }) {
  if (useCompactGaps) {
    return {
      total: activeSnap.total,
      filtered_total: activeSnap.items.length,
      by_priority: activeSnap.by_priority_counts,
      by_priority_counts: activeSnap.by_priority_counts,
      by_category_counts: activeSnap.by_category_counts,
      items: pageItems,
    };
  }
  if (!hasFilter) {
    return {
      ...fullGaps,
      by_priority_counts: activeSnap.by_priority_counts,
      by_category_counts: activeSnap.by_category_counts,
      filtered_total: activeSnap.items.length,
      items: pageItems,
    };
  }
  return {
    ...fullGaps,
    total: activeSnap.total,
    filtered_total: activeSnap.items.length,
    by_priority: groupItemsByPriority(pageItems),
    by_priority_counts: activeSnap.by_priority_counts,
    by_category_counts: activeSnap.by_category_counts,
    items: pageItems,
  };
}

export function paginateCoverageGaps(cov, { request = null, body = null, now = Date.now() } = {}) {
  const fullGaps = cov.gaps ?? { total: 0, by_priority: { P0: [], P1: [], P2: [] }, by_category: {}, items: [] };
  const counts = ensureGapCounts(fullGaps);
  const opts = extractGapQueryOptions(request, body);
  const filtered = opts.hasFilter
    ? counts.items.filter((item) => matchesGapFilters(item, opts))
    : counts.items;
  const pagingMode = resolveGapPagingMode({
    isDsh: opts.isDsh,
    explicitLimit: opts.explicitLimit,
    hasCursor: opts.hasCursor,
    allFlag: opts.allFlag,
    filteredCount: filtered.length,
  });
  const currentRevision = computeGapRevision(cov, counts.total, filtered);

  let activeSnap;
  let offset = 0;
  let revisionChanged = false;
  if (opts.hasCursor) {
    const cursorObj = decodeGapCursor(opts.rawCursor, opts.filterKey);
    const resolved = resolveCursorSnapshot({
      cursorObj,
      projectId: cov.project_id,
      filterKey: opts.filterKey,
      currentRevision,
      counts,
      filteredItems: filtered,
      opts,
      now,
    });
    activeSnap = resolved.snap;
    offset = resolved.offset;
    revisionChanged = resolved.revisionChanged;
  } else {
    activeSnap = saveGapSnapshot({
      projectId: cov.project_id,
      filterKey: opts.filterKey,
      revision: currentRevision,
      counts,
      filteredItems: filtered,
      now,
    });
  }

  const activeList = activeSnap.items;
  const pageItems = pagingMode.isPaged
    ? activeList.slice(offset, offset + pagingMode.limit)
    : activeList;
  const nextOffset = offset + pageItems.length;
  const hasMore = pagingMode.isPaged && nextOffset < activeList.length;
  const nextCursor = hasMore
    ? encodeGapCursor({
        snapshot_id: activeSnap.snapshot_id,
        revision: activeSnap.revision,
        offset: nextOffset,
        filter_key: opts.filterKey,
      })
    : null;
  const useCompactGaps = opts.isDsh || pagingMode.isPaged || opts.compactGaps;

  return {
    project_id: cov.project_id,
    task_id: cov.task_id,
    lifecycle_phase: cov.lifecycle_phase,
    design_version: cov.design_version ?? null,
    design_hash: cov.design_hash ?? null,
    gaps: buildGapsResponseObject({
      fullGaps,
      activeSnap,
      pageItems,
      useCompactGaps,
      hasFilter: opts.hasFilter,
    }),
    page: {
      snapshot_id: activeSnap.snapshot_id,
      total: activeList.length,
      returned: pageItems.length,
      offset,
      limit: pagingMode.limit,
      has_more: hasMore,
      next_cursor: nextCursor,
      revision: activeSnap.revision,
      latest_revision: currentRevision,
      revision_changed: revisionChanged,
    },
    metrics: cov.metrics,
    completion_gate: cov.completion_gate,
    qa_depth_audit: cov.qa_depth_audit ?? null,
    high_value_missing_gaps: cov.high_value_missing_gaps ?? cov.qa_depth_audit?.high_value_missing_gaps ?? [],
  };
}

export function handleCoverageGaps(projectId, request, body = null) {
  const cov = buildProjectCoverage(projectId, {
    session: sessionFrom(request, body),
    hostSessionId: hostSessionFrom(request, body),
  });
  return paginateCoverageGaps(cov, { request, body });
}

function buildKnowledgeEnvelope(projectId, { url = '', route = '' } = {}) {
  try {
    const digest = knowledgeSync.buildSiteKnowledgeDigest(projectId, { url, route });
    const rules = knowledgeSync.lookupRuntimeRules(projectId, { url, route });
    const hasRules = Boolean(
      rules.modal_dismissals.length || rules.frame_maps.length || rules.nav_prefixes.length,
    );
    return {
      ...(digest ? { site_knowledge: digest } : {}),
      ...(hasRules ? { runtime_rules: rules } : {}),
    };
  } catch {
    return {};
  }
}

function resolveScanBrowserOptions(projectId, body) {
  let effectiveConfig = {};
  try {
    const cfg = projects.config(projectId);
    effectiveConfig = withEnvironment(cfg, environmentOf(cfg));
  } catch {
    effectiveConfig = {};
  }
  const explicitTls = typeof body?.ignore_https_errors === 'boolean'
    ? body.ignore_https_errors
    : (typeof body?.insecure_tls === 'boolean' ? body.insecure_tls : null);
  const ignoreHttpsErrors = explicitTls !== null
    ? explicitTls
    : Boolean(ir.ignore_https_errors(effectiveConfig, body?.urls?.[0] || null));

  let storageState = body?.storage_state ?? body?.storageState ?? null;
  if (!storageState) {
    try {
      const saved = sessions.load(projectId);
      if (isRecord(saved?.ui)) storageState = saved.ui;
    } catch {
      storageState = null;
    }
  }
  return {
    concurrency: body.concurrency,
    module: body.module ?? '',
    source: body.source ?? 'dom',
    insecureTls: ignoreHttpsErrors,
    ignore_https_errors: ignoreHttpsErrors,
    ...(storageState ? { storageState } : {}),
  };
}

export async function handleInventoryScan(projectId, body) {
  projects.get(projectId);
  if (Array.isArray(body?.urls) && body.urls.length > 0) {
    const scanOpts = resolveScanBrowserOptions(projectId, body);
    const batchOut = await inventoryMod.scanUrlsInBrowser(projectId, body.urls, scanOpts);
    const inventory = inventoryMod.getInventory(projectId, { includeTransitions: true });
    knowledgeSync.syncInventoryKnowledge(projectId, body, inventory);
    const knowledgeEnvelope = buildKnowledgeEnvelope(projectId, { url: body.urls[0] || '' });
    return {
      project_id: projectId,
      scanned_count: batchOut.scanned_count,
      scanned: batchOut.scanned,
      ...(batchOut.risk_summary ? { risk_summary: batchOut.risk_summary } : {}),
      ...(batchOut.errors.length ? { errors: batchOut.errors } : {}),
      entry_ledger: batchOut.entry_ledger,
      summary: {
        pages: inventory.pages.length,
        features: inventory.features.length,
        controls: inventory.controls.length,
        transitions: (inventory.transitions ?? []).length,
      },
      ...knowledgeEnvelope,
    };
  }
  const payload =
    body?.discovery && typeof body.discovery === 'object' ? body.discovery : (body ?? {});
  const targetUrl = body?.url ?? payload?.url ?? '';
  const ingested = inventoryMod.ingestDiscovery(projectId, payload, {
    url: targetUrl,
    title: body?.title ?? payload?.title ?? '',
    module: body?.module ?? payload?.module ?? '',
    source: body?.source ?? 'dom',
  });
  if (targetUrl) {
    inventoryMod.recordDiscoveredEntries(projectId, [], { scannedUrls: [targetUrl] });
  }
  const inventory = inventoryMod.getInventory(projectId, { includeTransitions: true });
  knowledgeSync.syncInventoryKnowledge(projectId, body, inventory);
  const knowledgeEnvelope = buildKnowledgeEnvelope(projectId, { url: targetUrl });
  return {
    project_id: projectId,
    revision_id: ingested?.revision_id ?? null,
    ingested,
    summary: {
      pages: inventory.pages.length,
      features: inventory.features.length,
      controls: inventory.controls.length,
      transitions: (inventory.transitions ?? []).length,
    },
    ...knowledgeEnvelope,
  };
}

const OBLIGATION_SLOT_SLUGS = Object.freeze({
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

function supplementMissingObligationScenarios(baseScenarios, targetInventory, outOfScope = []) {
  const list = Array.isArray(baseScenarios) ? [...baseScenarios] : [];
  if (!isRecord(targetInventory)) return list;
  const hasInvItems =
    (Array.isArray(targetInventory.features) && targetInventory.features.length > 0)
    || (Array.isArray(targetInventory.controls) && targetInventory.controls.length > 0);
  if (!hasInvItems) return list;

  const obligations = coverageEngine.deriveObligations({
    inventory: targetInventory,
    design: { scenarios: list },
    outOfScope,
  });
  const hasFunctional = obligations.features.some((f) => !f.out_of_scope && f.kind !== 'link');
  const linkFeatureIds = hasFunctional
    ? new Set(obligations.features.filter((f) => f.kind === 'link').map((f) => f.feature_id))
    : null;
  const seenIds = new Set(list.map((s) => String(s?.scenario_id ?? s?.id ?? '').trim()).filter(Boolean));

  for (const obl of obligations.scenarios) {
    if (obl.out_of_scope || obl.designed) continue;
    if (linkFeatureIds?.has(obl.feature_id)) continue;
    const normFid = designEngine.normalizeFeatureId(obl.feature_id);
    const isBoundary = obl.scenario_type === '边界';
    const isReject = ['无效', '失败', '异常', '无权限'].includes(obl.scenario_type);
    const optVal = obl.slot_key?.includes(':选项:') ? obl.slot_key.split(':选项:')[1].trim() : '';
    const baseSlug = optVal
      ? `VALID_OPTION_${designEngine.normalizeFeatureId(optVal)}`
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

function buildScenarioContextLookup(targetInv) {
  const byFeature = new Map();
  const pageById = new Map();
  if (!isRecord(targetInv)) return { byFeature, pageById };
  for (const page of Array.isArray(targetInv.pages) ? targetInv.pages : []) {
    if (isRecord(page) && page.page_id) pageById.set(page.page_id, page);
  }
  for (const ctrl of Array.isArray(targetInv.controls) ? targetInv.controls : []) {
    if (!isRecord(ctrl) || !ctrl.feature_id) continue;
    const normFid = designEngine.normalizeFeatureId(ctrl.feature_id);
    const page = pageById.get(ctrl.page_id) || null;
    if (!byFeature.has(normFid)) byFeature.set(normFid, { ctrl, page });
  }
  for (const feat of Array.isArray(targetInv.features) ? targetInv.features : []) {
    if (!isRecord(feat) || !feat.feature_id) continue;
    const normFid = designEngine.normalizeFeatureId(feat.feature_id);
    if (!byFeature.has(normFid)) {
      byFeature.set(normFid, { ctrl: null, feat, page: pageById.get(feat.page_id) || null });
    }
  }
  return { byFeature, pageById };
}

export function formatScenarioOptionValue(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') return String(raw).trim();
  if (Array.isArray(raw)) {
    return raw.map((item) => formatScenarioOptionValue(item)).filter(Boolean).join('、');
  }
  if (isRecord(raw)) {
    for (const key of ['label', 'text', 'name', 'value', 'title', 'id']) {
      const candidate = formatScenarioOptionValue(raw[key]);
      if (candidate) return candidate;
    }
    return Object.values(raw).map((item) => formatScenarioOptionValue(item)).filter(Boolean).join(' / ');
  }
  return '';
}

function synthesizeMultiStepProse(sc, ctxEntry) {
  const fid = String(sc?.feature_id || '目标功能').trim();
  const title = String(sc?.title || sc?.name || fid).trim();
  const ctrl = ctxEntry?.ctrl;
  const page = ctxEntry?.page;
  const pageName = String(page?.title || page?.route_pattern || '目标页面').trim();
  const ctrlLabel = String(ctrl?.label || ctrl?.name || sc?.feature_name || fid).trim();
  const profile = page?.metadata?.interaction_profile || '';
  const pKey = String(sc?.partition_key || '').toLowerCase();
  const isReject = sc?.expect_outcome === 'reject';

  if (profile === 'static_or_blank' || ctrl?.control_kind === 'display') {
    const anchors = page?.metadata?.display_anchors || {};
    if (anchors.empty_document) {
      return {
        steps: [
          `1. 打开 ${pageName} 并等待主文档加载完成`,
          '2. 检查页面根节点与正文容器的渲染状态',
        ],
        expected: [
          '1. 主文档返回正常响应且无异常报错弹窗',
          '2. 页面符合预期空文档结构，未出现错误占位或崩溃文本',
        ],
      };
    }
    const anchorDesc = anchors.table_cells?.[0]?.text
      ? `表格数据单元格「${anchors.table_cells[0].text}」`
      : anchors.images_with_alt?.[0]?.alt
        ? `图片替代文本「${anchors.images_with_alt[0].alt}」`
        : anchors.headings?.[0]?.text
          ? `标题「${anchors.headings[0].text}」`
          : ctrlLabel;
    return {
      steps: [
        `1. 打开 ${pageName} 并等待静态文档与子资源渲染稳态`,
        `2. 核对页面核心展示区与 ${anchorDesc}`,
      ],
      expected: [
        `1. 页面成功加载并渲染 ${pageName} 主体结构`,
        `2. 页面准确呈现 ${anchorDesc} 且内容完整可见`,
      ],
    };
  }

  if (pKey.startsWith('toggle_') || ctrl?.control_kind === 'switch' || ['checkbox', 'radio', 'switch'].includes(String(ctrl?.role || '').toLowerCase())) {
    const turnOn = !pKey.includes('off');
    return {
      steps: [
        `1. 打开 ${pageName} 并检查「${ctrlLabel}」的初始选中状态`,
        `2. 操作「${ctrlLabel}」切换至${turnOn ? '开启/勾选' : '关闭/取消勾选'}状态并核验即时变化`,
        `3. 再次验证「${ctrlLabel}」状态保持或关联界面联动反馈`,
      ],
      expected: [
        `1. 「${ctrlLabel}」在页面中可见且可正常交互`,
        `2. 「${ctrlLabel}」状态准确更新为${turnOn ? '已选中(checked=true)' : '未选中(checked=false)'}`,
        '3. 关联属性或页面反馈与最新开关状态保持一致',
      ],
    };
  }

  if (pKey.startsWith('valid_option') || ctrl?.control_kind === 'enum' || ['combobox', 'listbox', 'select'].includes(String(ctrl?.role || '').toLowerCase())) {
    const optVal = formatScenarioOptionValue(sc?.option) || formatScenarioOptionValue(isRecord(sc?.input) ? Object.values(sc.input)[0] : '') || '目标选项';
    return {
      steps: [
        `1. 打开 ${pageName} 并核对下拉/枚举控件「${ctrlLabel}」的默认选中项`,
        `2. 在「${ctrlLabel}」中选择枚举项「${optVal}」`,
        `3. 触发确认/提交或核对「${ctrlLabel}」当前选中值及页面联动状态`,
      ],
      expected: [
        `1. 「${ctrlLabel}」展开正常且包含选项「${optVal}」`,
        `2. 「${ctrlLabel}」当前值准确变更为「${optVal}」`,
        '3. 选项切换后关联表单值或联动显示区域同步生效',
      ],
    };
  }

  const inputSummary = isRecord(sc?.input)
    ? Object.entries(sc.input).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join('，')
    : title;
  const hasSubmitForm = Array.isArray(page?.metadata?.forms) && page.metadata.forms.some((f) => f.submit_selector);
  const submitLabel = hasSubmitForm
    ? (page.metadata.forms.find((f) => f.submit_selector)?.submit_label || '提交按钮')
    : '';

  if (hasSubmitForm) {
    return {
      steps: [
        `1. 打开 ${pageName} 并核对「${ctrlLabel}」及关联表单控件的初始默认值与可编辑状态`,
        `2. 在「${ctrlLabel}」输入/设置测试数据（${inputSummary}），并补齐必要的关联前置字段`,
        `3. 点击「${submitLabel}」触发表单提交或前端校验，核验后态结果`,
      ],
      expected: [
        `1. 表单初始加载正常，「${ctrlLabel}」处于可输入状态`,
        `2. 「${ctrlLabel}」准确接收输入数据或触发约束校验`,
        isReject
          ? '3. 系统拦截无效/越界提交，显示校验提示或保持在原表单未发生错误入库'
          : '3. 表单成功提交并跳转/更新结果区域，回显参数与提交值一致',
      ],
    };
  }

  return {
    steps: [
      `1. 打开 ${pageName} 并确认控件「${ctrlLabel}」初始状态`,
      `2. 对「${ctrlLabel}」执行目标操作（${inputSummary}）`,
      `3. 核验操作后「${ctrlLabel}」取值、DOM 状态变化或结果区回显`,
    ],
    expected: [
      `1. 页面加载完成且「${ctrlLabel}」可交互`,
      '2. 交互动作正常响应且无未捕获脚本异常',
      isReject
        ? `3. 系统按约束拦截异常输入（${title}）并给出对应状态反馈`
        : `3. 页面产生明确的后态变化，结果满足「${sc?.expected || title}」`,
    ],
  };
}

export function handleDesignGenerate(projectId, body, session, hostSessionId = '') {
  projects.get(projectId);
  const inventory = inventoryMod.getInventory(projectId);
  const existingCases = projects.cases(projectId, { activeOnly: true });
  const knowledgeEnvelope = buildKnowledgeEnvelope(projectId, {
    url: body?.url || '',
    route: body?.route || '',
  });
  const hasExplicitDesign =
    (Array.isArray(body?.features) && body.features.length > 0)
    || (Array.isArray(body?.scenarios) && body.scenarios.length > 0)
    || (Array.isArray(body?.cases) && body.cases.length > 0)
    || (Array.isArray(body?.out_of_scope) && body.out_of_scope.length > 0);
  if (hasExplicitDesign) {
    handleDesignAppend(projectId, body, session, hostSessionId);
    const persisted = testingMod.getDesignPlan(projectId, { taskId: session, session });
    const validation = designEngine.validateDesign(persisted.scenarios, {
      inventory,
      cases: [...existingCases, ...persisted.cases],
    });
    const lifecycle = testingMod.getLifecycle(projectId, { taskId: session, session });
    return {
      project_id: projectId,
      task_id: lifecycle.task_id,
      lifecycle_phase: lifecycle.phase,
      scenarios: persisted.scenarios,
      cases: persisted.cases,
      summary: {
        total: persisted.scenarios.length,
        synthesized_cases: persisted.cases.length,
      },
      validation,
      ...knowledgeEnvelope,
    };
  }
  const sourceInput = body?.inventory ?? body?.controls ?? inventory;
  const generated = designEngine.generateDeterministicScenarios(sourceInput, {
    existingCases,
    rules: body?.rules ?? [],
    states: body?.states ?? [],
    parameters: body?.parameters ?? [],
  });
  const targetInv = isRecord(body?.inventory) ? body.inventory : (Array.isArray(body?.controls) ? null : inventory);
  const scenarios = targetInv
    ? supplementMissingObligationScenarios(generated.scenarios ?? [], targetInv, body?.out_of_scope ?? [])
    : (generated.scenarios ?? []);
  const projectRules = knowledgeEnvelope.runtime_rules ?? knowledgeSync.lookupRuntimeRules(projectId);
  const synthesizedCases = synthesizeCasesFromScenarios(scenarios, targetInv ?? inventory, projectRules);
  const validation = designEngine.validateDesign(scenarios, {
    inventory: targetInv ?? inventory,
    cases: [...existingCases, ...synthesizedCases],
  });
  const lifecycle = testingMod.getLifecycle(projectId, { taskId: session, session });
  return {
    project_id: projectId,
    task_id: lifecycle.task_id,
    lifecycle_phase: lifecycle.phase,
    scenarios,
    cases: synthesizedCases,
    summary: {
      ...generated.summary,
      total: scenarios.length,
      synthesized_cases: synthesizedCases.length,
    },
    validation,
    ...knowledgeEnvelope,
  };
}

function syncPersistedDesignArtifacts(projectId, session, hostSessionId = '') {
  const persisted = testingMod.getDesignPlan(projectId, { taskId: session, session });
  if (typeof planMod.persistTaskDesignSnapshot === 'function') {
    planMod.persistTaskDesignSnapshot(projectId, persisted, { session, taskId: session });
  }
  if (persisted.cases.length > 0 && (hostSessionId || (session && session !== 'default'))) {
    const key = testScope.taskKey(
      projectId,
      hostSessionId,
      session === 'default' ? '' : session,
    );
    testScope.setScope(key, persisted.cases, {
      source: 'design',
      append: false,
      syncLifecycle: false,
    });
  }
  return persisted;
}

function routeMatchesRule(pageRoute, ruleRoute) {
  if (!ruleRoute) return true;
  if (!pageRoute) return false;
  const cleanPage = String(pageRoute).toLowerCase();
  const cleanRule = String(ruleRoute).toLowerCase();
  return cleanPage === cleanRule || cleanPage.includes(cleanRule) || cleanRule.includes(cleanPage);
}

function appendKnowledgePreconditions(baseText, pageRoute, projectRules) {
  if (!projectRules) return baseText;
  const hints = [];
  const modal = (projectRules.modal_dismissals || []).find((m) => routeMatchesRule(pageRoute, m.route));
  if (modal) {
    const act = modal.dismiss_text ? `点击「${modal.dismiss_text}」` : (modal.dismiss_selector || '关闭弹窗');
    hints.push(`弹窗处理：${act}`);
  }
  const frame = (projectRules.frame_maps || []).find((f) => routeMatchesRule(pageRoute, f.route));
  if (frame) {
    hints.push(`目标子帧：${frame.frame_selector || frame.frame_url_pattern}`);
  }
  const prefix = (projectRules.nav_prefixes || []).find((p) => routeMatchesRule(pageRoute, p.route));
  if (prefix && Array.isArray(prefix.prefix_actions) && prefix.prefix_actions.length > 0) {
    hints.push(`可复用导航前缀：${prefix.prefix_actions.length} 步`);
  }
  if (!hints.length) return baseText;
  return `${baseText}；${hints.join('；')}`;
}

function synthesizeCasesFromScenarios(scenarios, targetInventory = null, projectRules = null) {
  const { byFeature } = buildScenarioContextLookup(targetInventory);
  return (Array.isArray(scenarios) ? scenarios : []).map((sc, idx) => {
    const num = String(idx + 1).padStart(3, '0');
    const sid = String(sc?.scenario_id ?? sc?.id ?? `S-${num}`).trim();
    const fid = String(sc?.feature_id ?? `F-${num}`).trim();
    const title = String(sc?.title ?? sc?.name ?? sid).trim();
    const normFid = designEngine.normalizeFeatureId(fid);
    const ctxEntry = byFeature.get(normFid) || null;
    const pageModule = String(sc?.module || ctxEntry?.page?.module || '默认模块').trim();
    const pageRoute = ctxEntry?.page?.sample_url || ctxEntry?.page?.route_pattern || '';
    const rich = synthesizeMultiStepProse(sc, ctxEntry);
    const hasCustomSteps = Array.isArray(sc?.steps) && sc.steps.length >= 2;
    const hasCustomExpected = Array.isArray(sc?.expected) && sc.expected.length >= 1;
    const basePreconditions = String(
      sc?.preconditions
      || (pageRoute ? `目标服务可访问，已打开 ${pageRoute}` : '已进入目标测试模块'),
    ).trim();
    return {
      case_id: `TC-${num}`,
      feature_id: fid,
      scenario_id: sid,
      module: pageModule,
      title,
      ...(pageRoute ? { page: pageRoute } : {}),
      preconditions: appendKnowledgePreconditions(basePreconditions, pageRoute, projectRules),
      steps: hasCustomSteps ? sc.steps : rich.steps,
      expected: hasCustomExpected ? sc.expected : rich.expected,
    };
  });
}

function resolveDesignGateReady(validationPassed, coverage, inventory, body, hasDesignContent) {
  if (!validationPassed) return false;
  if (body?.require_inventory === false) return true;
  const emptyInventory = inventory.features.length === 0 && inventory.controls.length === 0;
  if (emptyInventory && hasDesignContent) return true;
  return coverage.design_gate?.passed !== false;
}

export function handleDesignReview(projectId, body, session, hostSessionId = '', { dshHost = false } = {}) {
  projects.get(projectId);
  const inventory = inventoryMod.getInventory(projectId);
  const existingCases = projects.cases(projectId, { activeOnly: true });
  const persisted = testingMod.getDesignPlan(projectId, { taskId: session, session });
  const hasExplicitScenarios = Array.isArray(body?.scenarios) && body.scenarios.length > 0;
  const hasExplicitCases = Array.isArray(body?.cases) && body.cases.length > 0;
  const autoGenerated = !Array.isArray(body?.scenarios) && persisted.scenarios.length === 0;
  const rawScenarios = Array.isArray(body?.scenarios)
    ? body.scenarios
    : persisted.scenarios.length > 0
      ? persisted.scenarios
      : (designEngine.generateDeterministicScenarios(inventory, { existingCases }).scenarios ?? []);
  const scenarios = autoGenerated
    ? supplementMissingObligationScenarios(rawScenarios, inventory, body?.out_of_scope ?? persisted.out_of_scope ?? [])
    : rawScenarios;
  const needsSynthesizedCases = !hasExplicitCases && persisted.cases.length === 0 && scenarios.length > 0;
  const synthesizedCases = needsSynthesizedCases ? synthesizeCasesFromScenarios(scenarios, inventory) : [];
  const casesForValidation = hasExplicitCases
    ? body.cases
    : persisted.cases.length > 0
      ? persisted.cases
      : [...existingCases, ...synthesizedCases];

  const normFid = (v) => designEngine.normalizeFeatureId(String(v ?? '').trim());
  const designedFeatureIds = new Set(
    [
      ...(Array.isArray(body?.features) ? body.features : []),
      ...(Array.isArray(persisted.features) ? persisted.features : []),
      ...scenarios,
      ...casesForValidation,
    ]
      .map((item) => normFid(item?.feature_id ?? item?.id ?? item?.extensions?.design_binding?.feature_id))
      .filter(Boolean),
  );
  const functionalInvFeatures = inventory.features.filter(
    (f) => String(f.category || f.kind || '').toLowerCase() !== 'link',
  );
  const isRollingMicroBatch =
    !autoGenerated
    && designedFeatureIds.size > 0
    && body?.full_site_gate !== true
    && functionalInvFeatures.some((f) => !designedFeatureIds.has(normFid(f.feature_id)));
  const scopedControls = isRollingMicroBatch
    ? inventory.controls.filter((c) => designedFeatureIds.has(normFid(c.feature_id)))
    : inventory.controls;
  const scopedInventory = isRollingMicroBatch
    ? {
        ...inventory,
        features: inventory.features.filter((f) => designedFeatureIds.has(normFid(f.feature_id))),
        controls: scopedControls,
      }
    : inventory;
  const customDesignFeatures = [
    ...(Array.isArray(persisted.features) ? persisted.features : []),
    ...(Array.isArray(body?.features) ? body.features : []),
  ];
  const validationInventory = {
    ...scopedInventory,
    features: [...scopedInventory.features, ...customDesignFeatures],
  };

  const branchQuotaStrict =
    body?.strict_branch_quota === true
    || body?.branch_quota_gate === true
    || body?.quota_mode === 'strict';
  const branchQuotaEnforce =
    typeof body?.branch_quota_gate === 'boolean'
      ? body.branch_quota_gate
      : (branchQuotaStrict ? true : (isRollingMicroBatch ? false : undefined));
  const validation = designEngine.validateDesign(scenarios, {
    inventory: validationInventory,
    controls: scopedControls,
    cases: casesForValidation,
    strictBranchQuota: branchQuotaStrict,
    branchQuotaEnforce,
    autoGenerated,
    ...(typeof body?.min_negative_ratio === 'number' ? { minNegativeRatio: body.min_negative_ratio } : {}),
  });
  let coverage = buildProjectCoverage(projectId, { session, hostSessionId });
  const needsCandidateGateEval =
    isRollingMicroBatch
    || Array.isArray(body?.scenarios)
    || hasExplicitCases
    || Array.isArray(body?.features)
    || Array.isArray(body?.out_of_scope)
    || needsSynthesizedCases;
  const candidateOutOfScope = Array.isArray(body?.out_of_scope) ? body.out_of_scope : persisted.out_of_scope;
  const gateCoverage = needsCandidateGateEval
    ? coverageEngine.evaluateCoverageEngine({
        inventory: scopedInventory,
        design: {
          features: Array.isArray(body?.features) && body.features.length ? body.features : persisted.features,
          scenarios,
          cases: casesForValidation,
          out_of_scope: candidateOutOfScope,
        },
        cases: casesForValidation,
        executions: latestExecutionsForProject(projectId),
      })
    : coverage;
  const effectiveGateView = needsCandidateGateEval
    ? { ...coverage, design_gate: gateCoverage.gates?.design ?? coverage.design_gate }
    : coverage;
  const validationPassed = (validation?.ok ?? validation?.valid) === true;
  const hasDesignContent = scenarios.length > 0 || casesForValidation.length > 0;
  const ready = resolveDesignGateReady(validationPassed, effectiveGateView, scopedInventory, body, hasDesignContent);

  let freeze = null;
  if ((body?.freeze === true || body?.approved === true) && ready) {
    freeze = testingMod.freezeDesignPlan(
      projectId,
      {
        ...(Array.isArray(body?.features) && body.features.length > 0 ? { features: body.features } : {}),
        ...(Array.isArray(body?.out_of_scope) && body.out_of_scope.length > 0 ? { out_of_scope: body.out_of_scope } : {}),
        ...(hasExplicitScenarios || (persisted.scenarios.length === 0 && needsSynthesizedCases) ? { scenarios } : {}),
        ...(hasExplicitCases
          ? { cases: body.cases }
          : needsSynthesizedCases
            ? { cases: synthesizedCases }
            : {}),
        designVersion: body?.design_version ?? null,
      },
      { taskId: session, session },
    );
    if (hostSessionId && hostSessionId !== session) {
      testingMod.bindDesignFreeze(projectId, {
        taskId: hostSessionId,
        session: hostSessionId,
        designVersion: freeze.design_version,
        designHash: freeze.design_hash,
        design: freeze.design,
      });
    }
    syncPersistedDesignArtifacts(projectId, session, hostSessionId);
    browserDraft.clearProjectDrafts(projectId, { session, hostSessionId });
    coverage = buildProjectCoverage(projectId, { session, hostSessionId });
  }

  return {
    project_id: projectId,
    task_id: session,
    ready,
    approved: ready,
    validation,
    ...(validation?.branch_quota ? { branch_quota: validation.branch_quota } : {}),
    design_gate: effectiveGateView.design_gate,
    metrics: coverage.metrics,
    gaps: dshHost ? compactMatrixGaps(coverage.gaps) : coverage.gaps,
    freeze,
    ...(freeze
      ? {
          design_version: freeze.design_version,
          design_hash: freeze.design_hash,
          frozen_at: freeze.frozen_at,
          lifecycle: {
            phase: freeze.phase,
            design_version: freeze.design_version,
            design_hash: freeze.design_hash,
          },
        }
      : {}),
  };
}

export function handleDesignAppend(projectId, body, session, hostSessionId = '') {
  projects.get(projectId);
  const appended = testingMod.appendDesignPlan(projectId, body ?? {}, {
    taskId: session,
    session,
  });
  if (Array.isArray(body?.out_of_scope) && body.out_of_scope.length > 0) {
    knowledgeSync.syncOutOfScopeKnowledge(projectId, body.out_of_scope);
  }
  if ((appended.appended > 0 || appended.updated > 0) && !appended.idempotent_replay) {
    const persisted = syncPersistedDesignArtifacts(projectId, session, hostSessionId);
    if (hostSessionId && hostSessionId !== session && appended.frozen_at) {
      testingMod.bindDesignFreeze(projectId, {
        taskId: hostSessionId,
        session: hostSessionId,
        designVersion: appended.design_version,
        designHash: appended.design_hash,
        design: persisted,
      });
    }
  }
  return appended;
}

function loadRegressionHintsForPrepare(projectId, body, schedule) {
  try {
    const allHints = knowledgeMod.queryRegressionHints(projectId, {});
    if (!allHints.length) return [];
    const changedRoutes = new Set(
      (Array.isArray(body?.changed_routes) ? body.changed_routes : []).map((r) => String(r || '').trim().toLowerCase()).filter(Boolean),
    );
    const changedFeatures = new Set(
      (Array.isArray(body?.changed_features) ? body.changed_features : []).map((f) => String(f || '').trim().toLowerCase()).filter(Boolean),
    );
    const scheduledIds = new Set(
      (Array.isArray(schedule?.queue) ? schedule.queue : []).map((item) => String(item?.case_id || '').trim()).filter(Boolean),
    );
    const hintByCase = new Map();
    for (const h of allHints) {
      for (const cid of Array.isArray(h.case_ids) ? h.case_ids : []) {
        if (cid && !hintByCase.has(cid)) hintByCase.set(cid, h);
      }
    }
    for (const item of Array.isArray(schedule?.queue) ? schedule.queue : []) {
      const matched = hintByCase.get(item.case_id);
      if (matched) {
        item.regression_hint = {
          key: matched.key,
          replay_mode: matched.replay_mode,
          route: matched.route,
          status: matched.status,
          summary: matched.summary,
          verified_at: matched.verified_at,
        };
      }
    }
    if (changedRoutes.size === 0 && changedFeatures.size === 0) return allHints;
    const filtered = allHints.filter((h) => (
      (h.route && changedRoutes.has(h.route.toLowerCase()))
      || (h.feature && changedFeatures.has(h.feature.toLowerCase()))
      || (Array.isArray(h.case_ids) && h.case_ids.some((cid) => scheduledIds.has(cid)))
    ));
    return filtered.length > 0 ? filtered : allHints;
  } catch {
    return [];
  }
}

export function handleRegressionPrepare(projectId, body) {
  projects.get(projectId);
  const activeCases = projects.cases(projectId, { activeOnly: true });
  const defectCandidates = candidatePublication.retestableDefectCandidates(projectId);
  const projectCases = [...activeCases, ...defectCandidates];
  const rawExecutions = latestExecutionsForProject(projectId);
  const execIds = new Set(rawExecutions.map((e) => e.case_id));
  const executions = [
    ...rawExecutions,
    ...defectCandidates
      .filter((c) => !execIds.has(c.id))
      .map((c) => ({ case_id: c.id, status: 'Fail', reason: 'recorded_defect' })),
  ];
  const inventory = inventoryMod.getInventory(projectId);
  const stateGraph = inventoryMod.getStateGraph(projectId);
  const impact = regressionMod.analyzeImpact({
    changedFiles: body?.changed_files ?? [],
    changedRoutes: body?.changed_routes ?? [],
    changedFeatures: body?.changed_features ?? [],
    changedServices: body?.changed_services ?? [],
    changedStates: body?.changed_states ?? [],
    stateGraph,
    cases: projectCases,
  });
  const invalidation = regressionMod.detectInvalidatedCases(projectCases, {
    inventory,
    diff: body?.inventory_diff ?? null,
    changedFeatures: body?.changed_features ?? [],
  });
  const matched = regressionMod.matchImpactedCases(projectCases, impact, { invalidation });
  const schedule = regressionMod.scheduleRegression({
    cases: projectCases,
    history: executions,
    impact,
    matchedCases: matched,
    invalidation,
  });
  const regressionHints = loadRegressionHintsForPrepare(projectId, body, schedule);
  const knowledgeEnvelope = buildKnowledgeEnvelope(projectId, {
    route: Array.isArray(body?.changed_routes) ? (body.changed_routes[0] || '') : '',
  });
  return {
    project_id: projectId,
    impact,
    invalidation,
    schedule,
    regression_hints: regressionHints,
    ...knowledgeEnvelope,
  };
}

export function register(app) {
  app.get('/api/projects/{project_id}/inventory', ({ request }) => {
    const projectId = request.path_params.project_id;
    const base = metricsCache.reading((cache) => {
      const build = () => {
        projects.get(projectId);
        const inventory = inventoryMod.getInventory(projectId);
        const graph = inventoryMod.getStateGraph(projectId);
        return { project_id: projectId, ...inventory, state_graph: graph };
      };
      return cache ? cache.read(['inventory', projectId], build, { public: true }) : build();
    });
    return { ...base, ...buildKnowledgeEnvelope(projectId) };
  });

  app.post(
    '/api/projects/{project_id}/inventory/scan',
    { body: { required: false, default: {} } },
    ({ request, body }) => handleInventoryScan(request.path_params.project_id, body ?? {}),
  );

  app.get('/api/projects/{project_id}/inventory/next', ({ request }) => {
    const projectId = request.path_params.project_id;
    const rawLimit = Number.parseInt(request?.query_params?.get?.('limit', '') || '20', 10);
    const batchLimit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 30) : 20;
    const agentKey = agentClaimKeyFrom(request);
    const rawClaimMore = String(request?.query_params?.get?.('claim_more', '') || '').trim().toLowerCase();
    const claimMore = rawClaimMore === '1' || rawClaimMore === 'true';

    const build = () => {
      projects.get(projectId);
      const inventory = inventoryMod.getInventory(projectId);
      const ledger = inventoryMod.getProjectEntryLedger(projectId);
      const openFeatures = inventory.features.filter(
        (f) => f.status !== 'verified' && f.status !== 'out_of_scope',
      );
      const entryMeta = {
        total_entries: ledger.total,
        scanned_entries: ledger.scanned_count,
        unscanned_entries: ledger.unscanned_count,
        next_unscanned_urls: ledger.unscanned_urls.slice(0, batchLimit),
      };
      if (!agentKey) {
        const next = inventoryMod.nextPendingFeature(projectId);
        return {
          project_id: projectId,
          next_feature: next,
          next_batch: openFeatures.slice(0, batchLimit),
          remaining: openFeatures.length,
          total_features: inventory.features.length,
          ...entryMeta,
        };
      }
      const allocated = allocateAgentInventoryBatch(projectId, openFeatures, batchLimit, agentKey, { claimMore });
      return {
        project_id: projectId,
        next_feature: allocated.next_feature,
        next_batch: allocated.next_batch,
        agent_claim: allocated.claimMeta,
        remaining: openFeatures.length,
        unclaimed_remaining: allocated.claimMeta.unclaimed_remaining,
        total_features: inventory.features.length,
        ...entryMeta,
      };
    };

    if (agentKey) return build();
    return metricsCache.reading((cache) =>
      cache ? cache.read(['inventory.next', projectId, batchLimit], build, { public: true }) : build(),
    );
  });

  app.get('/api/projects/{project_id}/design', ({ request }) => {
    const projectId = request.path_params.project_id;
    projects.get(projectId);
    const session = sessionFrom(request);
    return testingMod.getDesignPlan(projectId, { taskId: session, session });
  });

  app.post(
    '/api/projects/{project_id}/design/generate',
    { body: { required: false, default: {} } },
    ({ request, body }) =>
      handleDesignGenerate(
        request.path_params.project_id,
        body ?? {},
        sessionFrom(request, body),
        hostSessionFrom(request, body),
      ),
  );

  app.post(
    '/api/projects/{project_id}/design/review',
    { body: { required: false, default: {} } },
    ({ request, body }) =>
      handleDesignReview(
        request.path_params.project_id,
        body ?? {},
        sessionFrom(request, body),
        hostSessionFrom(request, body),
        { dshHost: isDshRequest(request) },
      ),
  );

  app.post(
    '/api/projects/{project_id}/design/append',
    { body: { required: false, default: {} } },
    ({ request, body }) =>
      handleDesignAppend(
        request.path_params.project_id,
        body ?? {},
        sessionFrom(request, body),
        hostSessionFrom(request, body),
      ),
  );

  app.get('/api/projects/{project_id}/coverage/matrix', {
    query: {
      summary_only: { type: 'bool', default: false },
      compact_gaps: { type: 'bool', default: false },
    },
  }, ({ request, summary_only: summaryOnly, compact_gaps: compactGaps }) => {
    const dshCompact = isDshRequest(request);
    return buildProjectCoverage(request.path_params.project_id, {
      session: sessionFrom(request),
      hostSessionId: hostSessionFrom(request),
      summaryOnly,
      compactGaps: compactGaps || dshCompact,
      dshCompact,
    });
  });

  app.get('/api/projects/{project_id}/coverage/gaps', ({ request }) =>
    handleCoverageGaps(request.path_params.project_id, request, null),
  );

  app.post(
    '/api/projects/{project_id}/coverage/gaps',
    { body: { required: false, default: {} } },
    ({ request, body }) =>
      handleCoverageGaps(request.path_params.project_id, request, body ?? {}),
  );

  app.post(
    '/api/projects/{project_id}/regression/prepare',
    { body: { required: false, default: {} } },
    ({ request, body }) => handleRegressionPrepare(request.path_params.project_id, body ?? {}),
  );

  app.get('/api/projects/{project_id}/lifecycle', ({ request }) => {
    const projectId = request.path_params.project_id;
    projects.get(projectId);
    const session = sessionFrom(request);
    return testingMod.getLifecycle(projectId, { taskId: session, session });
  });

  app.post(
    '/api/projects/{project_id}/lifecycle/transition',
    { body: { required: true } },
    ({ request, body }) => {
      const projectId = request.path_params.project_id;
      projects.get(projectId);
      const session = sessionFrom(request, body);
      return testingMod.transitionPhase(projectId, body.phase, {
        taskId: session,
        session,
        reason: body.reason ?? '',
        metadata: body.meta ?? body.metadata ?? null,
      });
    },
  );

  app.get('/api/projects/{project_id}/services', ({ request }) => {
    const projectId = request.path_params.project_id;
    projects.get(projectId);
    const services = servicesMod.listServices(projectId);
    const graph = servicesMod.buildDependencyMap(services);
    return { project_id: projectId, services, dependency_map: graph };
  });

  app.post(
    '/api/projects/{project_id}/services/impact',
    { body: { required: false, default: {} } },
    ({ request, body }) => {
      const projectId = request.path_params.project_id;
      projects.get(projectId);
      const services = Array.isArray(body?.services)
        ? body.services
        : servicesMod.listServices(projectId);
      return servicesMod.computeCrossServiceImpact(services, body?.changes ?? body ?? {});
    },
  );

  app.post(
    '/api/projects/{project_id}/sources/reconcile',
    { body: { required: false, default: {} } },
    ({ request, body }) => {
      const projectId = request.path_params.project_id;
      projects.get(projectId);
      const inventory = inventoryMod.getInventory(projectId);
      return sourcesMod.reconcileSources({
        dom: body?.dom ?? inventory,
        routes: body?.routes ?? [],
        schemas: body?.schemas ?? [],
        openapi: body?.openapi ?? null,
        requirements: body?.requirements ?? readRequirementRecords(projectId) ?? [],
        gitDiff: body?.git_diff ?? null,
      });
    },
  );

  app.get('/api/projects/{project_id}/exploration/checkpoint', ({ request }) => {
    const projectId = request.path_params.project_id;
    projects.get(projectId);
    return {
      project_id: projectId,
      checkpoint: explorationMod.loadExplorationCheckpoint({
        projectId,
        sessionId: sessionFrom(request),
      }),
    };
  });

  app.post(
    '/api/projects/{project_id}/exploration/safety-check',
    { body: { required: true } },
    ({ request, body }) => {
      const projectId = request.path_params.project_id;
      projects.get(projectId);
      return explorationMod.classifyActionSafety(body.action ?? body, body.options ?? {});
    },
  );
}
