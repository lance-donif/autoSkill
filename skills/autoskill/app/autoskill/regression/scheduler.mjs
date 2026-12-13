// Deterministic failed-first regression scheduler with prerequisite-aware topological execution order.
import { IMPACT_LEVELS, matchImpactedCases, REPLAY_MODES } from './case-matcher.mjs';
import { analyzeImpact } from './impact-analysis.mjs';
import { detectInvalidatedCases, INVALIDATION_STATUS } from './invalidation.mjs';

export const PRIORITY_TIERS = Object.freeze([
  'last_failed',
  'last_blocked',
  'direct_impact',
  'transitive_impact',
  'core_regression',
  'remaining_replay',
]);

export const REGRESSION_LAYERS = Object.freeze([
  'prerequisite',
  'last_failed',
  'last_blocked',
  'directly_impacted',
  'dependency_impacted',
  'reusable',
]);

export const EXECUTION_STRATEGIES = Object.freeze({
  MODEL_FREE_REPLAY: 'model_free_replay',
  AI_REPAIR: 'ai_repair',
  AI_REDESIGN: 'ai_redesign',
  SKIP_OBSOLETE: 'skip_obsolete',
});

const TIER_RANK = Object.freeze({
  last_failed: 1,
  last_blocked: 2,
  direct_impact: 3,
  transitive_impact: 4,
  core_regression: 5,
  remaining_replay: 6,
});

const TIER_TO_LAYER = Object.freeze({
  last_failed: 'last_failed',
  last_blocked: 'last_blocked',
  direct_impact: 'directly_impacted',
  transitive_impact: 'dependency_impacted',
  core_regression: 'reusable',
  remaining_replay: 'reusable',
});

const LAYER_RANK = Object.freeze({
  prerequisite: 0,
  last_failed: 1,
  last_blocked: 2,
  directly_impacted: 3,
  dependency_impacted: 4,
  reusable: 5,
});

const FAILED_STATUSES = new Set(['failed', 'fail', 'error', 'assertion_failed']);
const BLOCKED_STATUSES = new Set(['blocked', 'timeout', 'skipped_blocked', 'env_blocked']);

const PRIORITY_RANK = Object.freeze({
  P0: 0,
  高: 0,
  CRITICAL: 0,
  P1: 1,
  中: 1,
  HIGH: 1,
  P2: 2,
  低: 2,
  MEDIUM: 2,
  P3: 3,
  LOW: 3,
});

const STRATEGY_RANK = Object.freeze({
  [EXECUTION_STRATEGIES.MODEL_FREE_REPLAY]: 0,
  [EXECUTION_STRATEGIES.AI_REPAIR]: 1,
  [EXECUTION_STRATEGIES.AI_REDESIGN]: 2,
  [EXECUTION_STRATEGIES.SKIP_OBSOLETE]: 3,
});

function cleanText(value) {
  return String(value ?? '').trim();
}

function populateArrayHistory(list, map) {
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = cleanText(item.case_id ?? item.id);
    if (id) map.set(id, item);
  }
}

function normalizeHistoryMap(history) {
  const map = new Map();
  if (Array.isArray(history)) {
    populateArrayHistory(history, map);
    return map;
  }
  if (!history || typeof history !== 'object') return map;
  for (const [id, entry] of Object.entries(history)) {
    const cleanId = cleanText(id);
    if (cleanId) map.set(cleanId, typeof entry === 'string' ? { status: entry } : entry);
  }
  return map;
}

function resolveLastStatus(caseObj, historyEntry) {
  const raw = historyEntry?.last_status ?? historyEntry?.status ?? caseObj?.last_status ?? caseObj?.status ?? 'unknown';
  return cleanText(raw).toLowerCase() || 'unknown';
}

function resolveTier(lastStatus, impactLevel, replayMode, includeRemainingReplay) {
  if (FAILED_STATUSES.has(lastStatus)) return 'last_failed';
  if (BLOCKED_STATUSES.has(lastStatus)) return 'last_blocked';
  if (impactLevel === IMPACT_LEVELS.DIRECT) return 'direct_impact';
  if (impactLevel === IMPACT_LEVELS.TRANSITIVE) return 'transitive_impact';
  if (impactLevel === IMPACT_LEVELS.CORE) return 'core_regression';
  if (includeRemainingReplay && replayMode === REPLAY_MODES.DIRECT_REPLAY) return 'remaining_replay';
  return null;
}

function resolveExecutionStrategy(replayMode, invalidationStatus) {
  if (invalidationStatus === INVALIDATION_STATUS.OBSOLETE) {
    return { strategy: EXECUTION_STRATEGIES.SKIP_OBSOLETE, aiRequired: false };
  }
  if (invalidationStatus === INVALIDATION_STATUS.NEEDS_REPAIR) {
    return { strategy: EXECUTION_STRATEGIES.AI_REPAIR, aiRequired: true };
  }
  if (replayMode === REPLAY_MODES.DIRECT_REPLAY) {
    return { strategy: EXECUTION_STRATEGIES.MODEL_FREE_REPLAY, aiRequired: false };
  }
  return { strategy: EXECUTION_STRATEGIES.AI_REDESIGN, aiRequired: true };
}

function priorityWeight(caseObj) {
  const key = cleanText(caseObj?.priority).toUpperCase();
  return Object.hasOwn(PRIORITY_RANK, key) ? PRIORITY_RANK[key] : 9;
}

function compareScheduledItems(a, b, caseById) {
  if (a.tier_rank !== b.tier_rank) return a.tier_rank - b.tier_rank;
  const pa = priorityWeight(caseById.get(a.case_id));
  const pb = priorityWeight(caseById.get(b.case_id));
  if (pa !== pb) return pa - pb;
  const sa = STRATEGY_RANK[a.execution_strategy] ?? 9;
  const sb = STRATEGY_RANK[b.execution_strategy] ?? 9;
  if (sa !== sb) return sa - sb;
  return a.case_id < b.case_id ? -1 : (a.case_id > b.case_id ? 1 : 0);
}

function buildEmptyTierBuckets() {
  return {
    last_failed: [],
    last_blocked: [],
    direct_impact: [],
    transitive_impact: [],
    core_regression: [],
    remaining_replay: [],
  };
}

function buildEmptyLayerBuckets() {
  return {
    prerequisite: [],
    last_failed: [],
    last_blocked: [],
    directly_impacted: [],
    dependency_impacted: [],
    reusable: [],
  };
}

function evaluateCandidateEntry(entry, invalidationReport, historyMap, includeRemainingReplay) {
  const caseObj = entry.case;
  const caseId = entry.case_id;
  const inv = invalidationReport.by_case_id[caseId] ?? {
    status: INVALIDATION_STATUS.VALID_FOR_REPLAY,
    reasons: [],
  };
  const lastStatus = resolveLastStatus(caseObj, historyMap.get(caseId));
  const { strategy, aiRequired } = resolveExecutionStrategy(entry.replay_mode, inv.status);
  const title = cleanText(caseObj?.title ?? caseObj?.name ?? caseId);

  if (strategy === EXECUTION_STRATEGIES.SKIP_OBSOLETE) {
    return {
      kind: 'obsolete',
      item: {
        case_id: caseId,
        title,
        invalidation_status: inv.status,
        execution_strategy: strategy,
        reasons: inv.reasons,
      },
    };
  }
  const tier = resolveTier(lastStatus, entry.impact_level, entry.replay_mode, includeRemainingReplay);
  if (!tier) {
    return {
      kind: 'unscheduled',
      item: {
        case_id: caseId,
        title,
        impact_level: entry.impact_level,
        replay_mode: entry.replay_mode,
        last_status: lastStatus,
      },
    };
  }
  const regressionLayer = TIER_TO_LAYER[tier] ?? 'reusable';
  return {
    kind: 'scheduled',
    item: {
      case_id: caseId,
      title,
      tier,
      tier_rank: TIER_RANK[tier],
      regression_layer: regressionLayer,
      layer_rank: LAYER_RANK[regressionLayer],
      impact_level: entry.impact_level,
      replay_mode: entry.replay_mode,
      invalidation_status: inv.status,
      last_status: lastStatus,
      execution_strategy: strategy,
      ai_calls_required: aiRequired,
      reasons: [...new Set([...entry.match_reasons, ...inv.reasons])],
    },
  };
}

export function scheduleRegression({
  cases = [],
  impact = {},
  matchedCases = null,
  invalidation = null,
  inventoryDiff = null,
  history = null,
  includeRemainingReplay = true,
  maxCases = null,
} = {}) {
  const invalidationReport = invalidation ?? detectInvalidatedCases(cases, inventoryDiff ?? {});
  const matchReport = matchedCases ?? matchImpactedCases(cases, impact, { invalidation: invalidationReport });
  const historyMap = normalizeHistoryMap(history);

  const candidates = [];
  const skippedObsolete = [];
  const unscheduled = [];
  const caseById = new Map();

  for (const entry of matchReport.matched) {
    caseById.set(entry.case_id, entry.case);
    const classified = evaluateCandidateEntry(entry, invalidationReport, historyMap, includeRemainingReplay);
    if (classified.kind === 'obsolete') skippedObsolete.push(classified.item);
    else if (classified.kind === 'unscheduled') unscheduled.push(classified.item);
    else candidates.push(classified.item);
  }

  candidates.sort((a, b) => compareScheduledItems(a, b, caseById));
  const limit = Number.isInteger(maxCases) && maxCases > 0 ? maxCases : candidates.length;
  const selected = candidates.slice(0, limit);
  const tiers = buildEmptyTierBuckets();
  const layers = buildEmptyLayerBuckets();
  const queue = [];

  for (let i = 0; i < selected.length; i += 1) {
    const finalized = { order: i + 1, ...selected[i] };
    queue.push(finalized);
    tiers[finalized.tier].push(finalized);
    layers[finalized.regression_layer].push(finalized);
  }

  const modelFreeCount = queue.filter((item) => item.execution_strategy === EXECUTION_STRATEGIES.MODEL_FREE_REPLAY).length;
  const aiRequiredCount = queue.filter((item) => item.ai_calls_required).length;

  return {
    queue,
    skipped_obsolete: skippedObsolete,
    unscheduled,
    tiers,
    layers,
    summary: {
      total_cases: matchReport.matched.length,
      scheduled_count: queue.length,
      model_free_replay_count: modelFreeCount,
      ai_required_count: aiRequiredCount,
      skipped_obsolete_count: skippedObsolete.length,
      unscheduled_count: unscheduled.length,
      by_tier: {
        last_failed: tiers.last_failed.length,
        last_blocked: tiers.last_blocked.length,
        direct_impact: tiers.direct_impact.length,
        transitive_impact: tiers.transitive_impact.length,
        core_regression: tiers.core_regression.length,
        remaining_replay: tiers.remaining_replay.length,
      },
      by_layer: {
        prerequisite: layers.prerequisite.length,
        last_failed: layers.last_failed.length,
        last_blocked: layers.last_blocked.length,
        directly_impacted: layers.directly_impacted.length,
        dependency_impacted: layers.dependency_impacted.length,
        reusable: layers.reusable.length,
      },
    },
  };
}

function extractDirectDependencies(caseObj) {
  if (!caseObj || typeof caseObj !== 'object') return [];
  const raw = [
    ...(Array.isArray(caseObj.depends_on) ? caseObj.depends_on : []),
    ...(Array.isArray(caseObj.extensions?.depends_on) ? caseObj.extensions.depends_on : []),
  ];
  return [...new Set(raw.map((id) => cleanText(id)).filter(Boolean))];
}

function enqueueNeighbors(caseObj, caseById, included, prereqSet, stack) {
  for (const dep of extractDirectDependencies(caseObj)) {
    if (!caseById.has(dep)) continue;
    prereqSet.add(dep);
    if (!included.has(dep)) stack.push(dep);
  }
  for (const post of caseObj.extensions?.postconditions ?? []) {
    const pid = cleanText(post);
    if (pid && caseById.has(pid) && !included.has(pid)) stack.push(pid);
  }
}

function collectPrerequisiteClosure(seedIds, caseById) {
  const included = new Set();
  const prereqSet = new Set();
  const stack = [...seedIds];
  while (stack.length > 0) {
    const id = stack.pop();
    if (!id || !caseById.has(id)) continue;
    included.add(id);
    enqueueNeighbors(caseById.get(id), caseById, included, prereqSet, stack);
  }
  return { included, prereqSet };
}

function isDedicatedPrerequisite(caseId, caseObj, authIds, targetSet, prereqSet) {
  if (authIds.has(caseId)) return true;
  if (!targetSet.has(caseId) && prereqSet.has(caseId)) return true;
  return Boolean(
    caseObj?.is_prerequisite === true
    || caseObj?.extensions?.is_prerequisite === true
    || caseObj?.extensions?.role === 'prerequisite',
  );
}

function buildNodeRank(caseId, caseById, scheduledById, authIds, targetSet, prereqSet) {
  const caseObj = caseById.get(caseId);
  if (isDedicatedPrerequisite(caseId, caseObj, authIds, targetSet, prereqSet)) {
    return {
      case_id: caseId,
      layer: 'prerequisite',
      tier: 'prerequisite',
      layer_rank: 0,
      tier_rank: 0,
      priority_weight: priorityWeight(caseObj),
      prerequisite: !targetSet.has(caseId) || authIds.has(caseId),
      execution_strategy: EXECUTION_STRATEGIES.MODEL_FREE_REPLAY,
      ai_calls_required: false,
    };
  }
  const scheduled = scheduledById.get(caseId);
  return {
    case_id: caseId,
    layer: scheduled?.regression_layer ?? 'reusable',
    tier: scheduled?.tier ?? 'remaining_replay',
    layer_rank: scheduled?.layer_rank ?? LAYER_RANK.reusable,
    tier_rank: scheduled?.tier_rank ?? TIER_RANK.remaining_replay,
    priority_weight: priorityWeight(caseObj),
    prerequisite: !targetSet.has(caseId),
    execution_strategy: EXECUTION_STRATEGIES.MODEL_FREE_REPLAY,
    ai_calls_required: false,
  };
}

function compareNodeRanks(a, b) {
  if (a.layer_rank !== b.layer_rank) return a.layer_rank - b.layer_rank;
  if (a.tier_rank !== b.tier_rank) return a.tier_rank - b.tier_rank;
  if (a.priority_weight !== b.priority_weight) return a.priority_weight - b.priority_weight;
  return a.case_id < b.case_id ? -1 : (a.case_id > b.case_id ? 1 : 0);
}

function buildTopoGraph(idSet, caseById) {
  const inDegree = new Map();
  const dependents = new Map();
  for (const id of idSet) {
    inDegree.set(id, 0);
    dependents.set(id, []);
  }
  for (const id of idSet) {
    for (const dep of extractDirectDependencies(caseById.get(id))) {
      if (idSet.has(dep) && dep !== id) {
        inDegree.set(id, inDegree.get(id) + 1);
        dependents.get(dep).push(id);
      }
    }
  }
  return { inDegree, dependents };
}

function priorityTopologicalSort(nodeIds, caseById, rankById) {
  const idSet = new Set(nodeIds);
  const { inDegree, dependents } = buildTopoGraph(idSet, caseById);
  const ready = [...idSet].filter((id) => inDegree.get(id) === 0);
  const ordered = [];
  while (ready.length > 0) {
    ready.sort((left, right) => compareNodeRanks(rankById.get(left), rankById.get(right)));
    const nextId = ready.shift();
    ordered.push(nextId);
    for (const child of dependents.get(nextId) ?? []) {
      const nextDeg = inDegree.get(child) - 1;
      inDegree.set(child, nextDeg);
      if (nextDeg === 0) ready.push(child);
    }
  }
  return ordered.length === idSet.size ? ordered : [...ordered, ...[...idSet].filter((id) => !ordered.includes(id))];
}

export function buildRegressionExecutionOrder({
  cases = [],
  selectedIds = null,
  auth = null,
  history = null,
  impact = null,
  inventoryDiff = null,
  modelFreeOnly = true,
} = {}) {
  const list = Array.isArray(cases) ? cases : Object.values(cases ?? {});
  const caseById = new Map();
  for (const c of list) {
    const cid = cleanText(c?.id ?? c?.case_id);
    if (cid) caseById.set(cid, c);
  }
  const computedImpact = impact && (impact.direct_nodes || impact.changes)
    ? impact
    : analyzeImpact({ ...(impact ?? {}), cases: list });
  const schedule = scheduleRegression({
    cases: list,
    impact: computedImpact,
    inventoryDiff,
    history,
    includeRemainingReplay: true,
  });

  const requestedSet = Array.isArray(selectedIds) && selectedIds.length
    ? new Set(selectedIds.map(cleanText).filter((id) => caseById.has(id)))
    : null;
  const eligibleQueue = schedule.queue.filter((item) => (
    (!requestedSet || requestedSet.has(item.case_id))
    && (!modelFreeOnly || item.execution_strategy === EXECUTION_STRATEGIES.MODEL_FREE_REPLAY)
  ));
  const scheduledById = new Map(schedule.queue.map((item) => [item.case_id, item]));
  const targetIds = eligibleQueue.map((item) => item.case_id);
  const targetSet = new Set(targetIds);

  const authIds = new Set(
    [auth?.ui_case, auth?.api_case, auth?.api_check_case]
      .map(cleanText)
      .filter((id) => id && caseById.has(id)),
  );
  const { included, prereqSet } = collectPrerequisiteClosure(targetIds, caseById);
  const rankById = new Map();
  for (const id of included) {
    rankById.set(id, buildNodeRank(id, caseById, scheduledById, authIds, targetSet, prereqSet));
  }
  const orderedAll = priorityTopologicalSort([...included], caseById, rankById);
  const orderedSelected = orderedAll.filter((id) => targetSet.has(id));
  const byCaseId = {};
  const executionPlan = orderedAll.map((id, idx) => {
    const meta = { execution_order: idx + 1, ...rankById.get(id) };
    byCaseId[id] = meta;
    return meta;
  });

  return {
    ordered_selected_ids: orderedSelected,
    ordered_all_ids: orderedAll,
    execution_plan: executionPlan,
    by_case_id: byCaseId,
    schedule,
  };
}
