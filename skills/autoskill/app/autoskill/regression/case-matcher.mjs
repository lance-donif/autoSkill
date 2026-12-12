// Match impacted features, routes, modules, and APIs to project cases and determine replay eligibility.
import { INVALIDATION_STATUS } from './invalidation.mjs';

export const IMPACT_LEVELS = Object.freeze({
  DIRECT: 'direct_impact',
  TRANSITIVE: 'transitive_impact',
  CORE: 'core_regression',
  UNIMPACTED: 'unimpacted',
});

export const REPLAY_MODES = Object.freeze({
  DIRECT_REPLAY: 'direct_replay',
  AI_REDESIGN: 'ai_redesign',
});

const CORE_TAG_RE = /^(?:p0|core|smoke|auth|login|sso|critical|核心|冒烟|登录|鉴权|认证)$/i;
const CORE_TITLE_RE = /(?:登录|鉴权|认证|核心|冒烟|auth|login|smoke|checkout|payment)/i;

function cleanText(value) {
  return String(value ?? '').trim();
}

function normalizePath(value) {
  const raw = cleanText(value).replaceAll('\\', '/');
  if (!raw) return '';
  const withoutOrigin = raw.replace(/^https?:\/\/[^/]+/i, '');
  const withoutQuery = withoutOrigin.split(/[?#]/, 1)[0];
  return withoutQuery.replace(/\/+$/, '') || '/';
}

function toLowerSet(values, transform = (v) => cleanText(v).toLowerCase()) {
  const items = Array.isArray(values) || values instanceof Set ? [...values] : (values ? [values] : []);
  const set = new Set();
  for (const item of items) {
    const token = transform(item);
    if (token) set.add(token);
  }
  return set;
}

function caseIdOf(caseObj, index) {
  return cleanText(caseObj?.case_id ?? caseObj?.id) || `case_${index + 1}`;
}

function pathMatches(candidate, target) {
  if (!candidate || !target) return false;
  return candidate === target || candidate.startsWith(`${target}/`) || target.startsWith(`${candidate}/`);
}

function extractCaseSignals(caseObj, caseId) {
  const automation = caseObj?.extensions?.automation;
  const featureTokens = toLowerSet([
    caseId,
    caseObj?.feature,
    caseObj?.feature_id,
    caseObj?.module,
    caseObj?.page_role,
    caseObj?.service,
    ...(Array.isArray(caseObj?.features) ? caseObj.features : []),
    ...(Array.isArray(caseObj?.modules) ? caseObj.modules : []),
    ...(Array.isArray(caseObj?.services) ? caseObj.services : []),
    ...(Array.isArray(caseObj?.tags) ? caseObj.tags : []),
  ]);
  const routeTokens = toLowerSet(
    [
      caseObj?.route,
      caseObj?.url,
      caseObj?.start_url,
      automation?.start_url,
      ...(Array.isArray(caseObj?.routes) ? caseObj.routes : []),
    ],
    (v) => normalizePath(v).toLowerCase(),
  );
  const apiTokens = toLowerSet(
    [
      caseObj?.api,
      caseObj?.endpoint,
      caseObj?.http?.url,
      caseObj?.http?.path,
      caseObj?.request?.url,
      caseObj?.request?.path,
      automation?.http?.url,
      ...(Array.isArray(caseObj?.apis) ? caseObj.apis : []),
    ],
    (v) => normalizePath(v).toLowerCase(),
  );
  const fileTokens = toLowerSet(
    [
      caseObj?.file,
      ...(Array.isArray(caseObj?.files) ? caseObj.files : []),
      ...(Array.isArray(caseObj?.source_files) ? caseObj.source_files : []),
    ],
    (v) => cleanText(v).replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase(),
  );
  return { featureTokens, routeTokens, apiTokens, fileTokens };
}

function isCoreRegressionCase(caseObj) {
  if (caseObj?.is_core === true || caseObj?.core === true) return true;
  const priority = cleanText(caseObj?.priority).toUpperCase();
  if (priority === 'P0' || priority === '高' || priority === 'CRITICAL') return true;
  const tags = Array.isArray(caseObj?.tags) ? caseObj.tags : [];
  if (tags.some((tag) => CORE_TAG_RE.test(cleanText(tag)))) return true;
  const category = cleanText(caseObj?.category ?? caseObj?.module ?? caseObj?.feature);
  if (CORE_TAG_RE.test(category)) return true;
  const title = cleanText(caseObj?.title ?? caseObj?.name);
  return CORE_TITLE_RE.test(title);
}

function hasExecutableReplayPayload(caseObj) {
  if (caseObj?.replayable === true) return true;
  if (caseObj?.replayable === false) return false;
  const automation = caseObj?.extensions?.automation;
  if (Array.isArray(automation?.actions) && automation.actions.length > 0) return true;
  if (automation?.http && typeof automation.http === 'object') return true;
  if (caseObj?.extensions?.http && typeof caseObj.extensions.http === 'object') return true;
  if (caseObj?.http && typeof caseObj.http === 'object') return true;
  if (caseObj?.request && typeof caseObj.request === 'object') return true;
  if (Array.isArray(caseObj?.actions) && caseObj.actions.length > 0) return true;
  const script = cleanText(caseObj?.script ?? caseObj?.playwright_script ?? caseObj?.replay_script);
  if (script.length > 0) return true;
  if (cleanText(caseObj?.kind).toLowerCase() === 'api' && cleanText(caseObj?.endpoint ?? caseObj?.url)) return true;
  return false;
}

export function isEligibleForModelFreeReplay(caseObj, invalidationStatus = null) {
  if (!caseObj || typeof caseObj !== 'object') return false;
  if (caseObj.needs_redesign === true || caseObj.invalidated === true || caseObj.obsolete === true) return false;
  if (
    invalidationStatus === INVALIDATION_STATUS.NEEDS_REPAIR
    || invalidationStatus === INVALIDATION_STATUS.OBSOLETE
  ) {
    return false;
  }
  return hasExecutableReplayPayload(caseObj);
}

function buildImpactSets(impact = {}) {
  const changes = impact?.changes ?? {};
  return {
    directTokens: toLowerSet([
      ...(impact?.direct_nodes ?? []),
      ...(impact?.direct_features ?? []),
      ...(changes?.features ?? []),
      ...(changes?.modules ?? []),
      ...(changes?.services ?? []),
    ]),
    transitiveTokens: toLowerSet([
      ...(impact?.transitive_nodes ?? []),
      ...(impact?.upstream_nodes ?? []),
      ...(impact?.downstream_nodes ?? []),
      ...(impact?.transitive_features ?? []),
    ]),
    changedRoutes: toLowerSet(changes?.routes ?? [], (v) => normalizePath(v).toLowerCase()),
    changedApis: toLowerSet(changes?.apis ?? [], (v) => normalizePath(v).toLowerCase()),
    changedFiles: toLowerSet(changes?.files ?? [], (v) => cleanText(v).replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase()),
  };
}

function findDirectReasons(signals, sets) {
  const reasons = [];
  for (const token of signals.featureTokens) {
    if (sets.directTokens.has(token)) reasons.push(`direct:${token}`);
  }
  for (const route of signals.routeTokens) {
    for (const changed of sets.changedRoutes) {
      if (pathMatches(route, changed)) reasons.push(`route:${changed}`);
    }
  }
  for (const api of signals.apiTokens) {
    for (const changed of sets.changedApis) {
      if (pathMatches(api, changed)) reasons.push(`api:${changed}`);
    }
  }
  for (const file of signals.fileTokens) {
    for (const changed of sets.changedFiles) {
      if (pathMatches(file, changed)) reasons.push(`file:${changed}`);
    }
  }
  return [...new Set(reasons)];
}

function findTransitiveReasons(signals, sets) {
  const reasons = [];
  for (const token of signals.featureTokens) {
    if (sets.transitiveTokens.has(token)) reasons.push(`transitive:${token}`);
  }
  return [...new Set(reasons)];
}

export function matchImpactedCases(cases = [], impact = {}, options = {}) {
  const list = Array.isArray(cases) ? cases : [];
  const sets = buildImpactSets(impact);
  const invalidationByCaseId = options?.invalidation?.by_case_id ?? options?.invalidationByCaseId ?? {};

  const matched = [];
  const byLevel = {
    [IMPACT_LEVELS.DIRECT]: [],
    [IMPACT_LEVELS.TRANSITIVE]: [],
    [IMPACT_LEVELS.CORE]: [],
    [IMPACT_LEVELS.UNIMPACTED]: [],
  };
  let directReplayCount = 0;
  let aiRedesignCount = 0;

  for (let i = 0; i < list.length; i += 1) {
    const caseObj = list[i];
    if (!caseObj || typeof caseObj !== 'object') continue;
    const caseId = caseIdOf(caseObj, i);
    const signals = extractCaseSignals(caseObj, caseId);

    const directReasons = findDirectReasons(signals, sets);
    let impactLevel = IMPACT_LEVELS.UNIMPACTED;
    let matchReasons = [];

    if (directReasons.length > 0) {
      impactLevel = IMPACT_LEVELS.DIRECT;
      matchReasons = directReasons;
    } else {
      const transitiveReasons = findTransitiveReasons(signals, sets);
      if (transitiveReasons.length > 0) {
        impactLevel = IMPACT_LEVELS.TRANSITIVE;
        matchReasons = transitiveReasons;
      } else if (isCoreRegressionCase(caseObj)) {
        impactLevel = IMPACT_LEVELS.CORE;
        matchReasons = ['core_regression'];
      }
    }

    const invStatus = invalidationByCaseId[caseId]?.status ?? null;
    const replayMode = isEligibleForModelFreeReplay(caseObj, invStatus)
      ? REPLAY_MODES.DIRECT_REPLAY
      : REPLAY_MODES.AI_REDESIGN;

    if (replayMode === REPLAY_MODES.DIRECT_REPLAY) directReplayCount += 1;
    else aiRedesignCount += 1;

    const entry = {
      case_id: caseId,
      case: caseObj,
      impact_level: impactLevel,
      replay_mode: replayMode,
      match_reasons: matchReasons,
    };
    matched.push(entry);
    byLevel[impactLevel].push(entry);
  }

  return {
    matched,
    by_level: byLevel,
    summary: {
      total: matched.length,
      direct_impact: byLevel[IMPACT_LEVELS.DIRECT].length,
      transitive_impact: byLevel[IMPACT_LEVELS.TRANSITIVE].length,
      core_regression: byLevel[IMPACT_LEVELS.CORE].length,
      unimpacted: byLevel[IMPACT_LEVELS.UNIMPACTED].length,
      direct_replay_count: directReplayCount,
      ai_redesign_count: aiRedesignCount,
    },
  };
}
