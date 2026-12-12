// Deterministic 6-tier failed-first regression scheduler with model-free replay optimization.
import { IMPACT_LEVELS, matchImpactedCases, REPLAY_MODES } from './case-matcher.mjs';
import { detectInvalidatedCases, INVALIDATION_STATUS } from './invalidation.mjs';

export const PRIORITY_TIERS = Object.freeze([
  'last_failed',
  'last_blocked',
  'direct_impact',
  'transitive_impact',
  'core_regression',
  'remaining_replay',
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

function normalizeHistoryMap(history) {
  const map = new Map();
  if (Array.isArray(history)) {
    for (const item of history) {
      if (!item || typeof item !== 'object') continue;
      const id = cleanText(item.case_id ?? item.id);
      if (id) map.set(id, item);
    }
    return map;
  }
  if (history && typeof history === 'object') {
    for (const [id, entry] of Object.entries(history)) {
      const cleanId = cleanText(id);
      if (!cleanId) continue;
      map.set(cleanId, typeof entry === 'string' ? { status: entry } : entry);
    }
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
  return a.case_id < b.case_id ? -1 : a.case_id > b.case_id ? 1 : 0;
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
    const caseObj = entry.case;
    const caseId = entry.case_id;
    caseById.set(caseId, caseObj);
    const inv = invalidationReport.by_case_id[caseId] ?? {
      status: INVALIDATION_STATUS.VALID_FOR_REPLAY,
      reasons: [],
    };
    const lastStatus = resolveLastStatus(caseObj, historyMap.get(caseId));
    const { strategy, aiRequired } = resolveExecutionStrategy(entry.replay_mode, inv.status);

    if (strategy === EXECUTION_STRATEGIES.SKIP_OBSOLETE) {
      skippedObsolete.push({
        case_id: caseId,
        title: cleanText(caseObj?.title ?? caseObj?.name ?? caseId),
        invalidation_status: inv.status,
        execution_strategy: strategy,
        reasons: inv.reasons,
      });
      continue;
    }

    const tier = resolveTier(lastStatus, entry.impact_level, entry.replay_mode, includeRemainingReplay);
    if (!tier) {
      unscheduled.push({
        case_id: caseId,
        title: cleanText(caseObj?.title ?? caseObj?.name ?? caseId),
        impact_level: entry.impact_level,
        replay_mode: entry.replay_mode,
        last_status: lastStatus,
      });
      continue;
    }

    candidates.push({
      case_id: caseId,
      title: cleanText(caseObj?.title ?? caseObj?.name ?? caseId),
      tier,
      tier_rank: TIER_RANK[tier],
      impact_level: entry.impact_level,
      replay_mode: entry.replay_mode,
      invalidation_status: inv.status,
      last_status: lastStatus,
      execution_strategy: strategy,
      ai_calls_required: aiRequired,
      reasons: [...new Set([...entry.match_reasons, ...inv.reasons])],
    });
  }

  candidates.sort((a, b) => compareScheduledItems(a, b, caseById));
  const limit = Number.isInteger(maxCases) && maxCases > 0 ? maxCases : candidates.length;
  const selected = candidates.slice(0, limit);
  const tiers = buildEmptyTierBuckets();
  const queue = [];

  for (let i = 0; i < selected.length; i += 1) {
    const finalized = { order: i + 1, ...selected[i] };
    queue.push(finalized);
    tiers[finalized.tier].push(finalized);
  }

  const modelFreeCount = queue.filter((item) => item.execution_strategy === EXECUTION_STRATEGIES.MODEL_FREE_REPLAY).length;
  const aiRequiredCount = queue.filter((item) => item.ai_calls_required).length;

  return {
    queue,
    skipped_obsolete: skippedObsolete,
    unscheduled,
    tiers,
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
    },
  };
}
