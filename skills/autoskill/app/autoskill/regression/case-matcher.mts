// Match impacted features, routes, modules, and APIs to project cases and determine replay eligibility.
import { INVALIDATION_STATUS, type CaseInvalidationEntry, type InvalidationReport, type InvalidationStatus } from './invalidation.mts';
import { caseIdOf, cleanText, isRecord, normalizePath, toLowerSet, type UnknownRecord } from './shared.mts';

export const IMPACT_LEVELS = Object.freeze({
  DIRECT: 'direct_impact',
  TRANSITIVE: 'transitive_impact',
  CORE: 'core_regression',
  UNIMPACTED: 'unimpacted',
} as const);

export type ImpactLevel = (typeof IMPACT_LEVELS)[keyof typeof IMPACT_LEVELS];

export const REPLAY_MODES = Object.freeze({
  DIRECT_REPLAY: 'direct_replay',
  AI_REDESIGN: 'ai_redesign',
} as const);

export type ReplayMode = (typeof REPLAY_MODES)[keyof typeof REPLAY_MODES];

export interface MatchedCaseEntry {
  case_id: string;
  case: UnknownRecord;
  impact_level: ImpactLevel;
  replay_mode: ReplayMode;
  match_reasons: string[];
}

export interface MatchImpactedCasesReport {
  matched: MatchedCaseEntry[];
  by_level: Record<ImpactLevel, MatchedCaseEntry[]>;
  summary: {
    total: number;
    direct_impact: number;
    transitive_impact: number;
    core_regression: number;
    unimpacted: number;
    direct_replay_count: number;
    ai_redesign_count: number;
  };
}

export interface MatchOptions {
  invalidation?: Partial<InvalidationReport> | null;
  invalidationByCaseId?: Record<string, Partial<CaseInvalidationEntry>> | null;
}

interface CaseSignals {
  featureTokens: Set<string>;
  routeTokens: Set<string>;
  apiTokens: Set<string>;
  fileTokens: Set<string>;
}

interface ImpactSets {
  directTokens: Set<string>;
  transitiveTokens: Set<string>;
  changedRoutes: Set<string>;
  changedApis: Set<string>;
  changedFiles: Set<string>;
}

function asRecord(value: unknown): UnknownRecord | null {
  return isRecord(value) ? value : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

const CORE_TAG_RE = /^(?:p0|core|smoke|auth|login|sso|critical|核心|冒烟|登录|鉴权|认证)$/i;
const CORE_TITLE_RE = /(?:登录|鉴权|认证|核心|冒烟|auth|login|smoke|checkout|payment)/i;

function pathMatches(candidate: string, target: string): boolean {
  if (!candidate || !target) return false;
  return candidate === target || candidate.startsWith(`${target}/`) || target.startsWith(`${candidate}/`);
}

function extractCaseSignals(caseObj: UnknownRecord, caseId: string): CaseSignals {
  const extensions = asRecord(caseObj.extensions);
  const automation = asRecord(extensions?.automation);
  const automationHttp = asRecord(automation?.http);
  const http = asRecord(caseObj.http);
  const request = asRecord(caseObj.request);
  const featureTokens = toLowerSet([
    caseId,
    caseObj.feature,
    caseObj.feature_id,
    extensions?.feature_id,
    extensions?.category,
    caseObj.module,
    caseObj.page_role,
    caseObj.service,
    ...asArray(caseObj.features),
    ...asArray(caseObj.modules),
    ...asArray(caseObj.services),
    ...asArray(caseObj.tags),
  ]);
  const routeTokens = toLowerSet(
    [
      caseObj.route,
      caseObj.url,
      caseObj.start_url,
      automation?.start_url,
      ...asArray(caseObj.routes),
    ],
    (v) => normalizePath(v).toLowerCase(),
  );
  const apiTokens = toLowerSet(
    [
      caseObj.api,
      caseObj.endpoint,
      caseObj.path,
      http?.url,
      http?.path,
      request?.url,
      request?.path,
      automationHttp?.url,
      ...asArray(caseObj.apis),
    ],
    (v) => normalizePath(v).toLowerCase(),
  );
  const fileTokens = toLowerSet(
    [
      caseObj.file,
      ...asArray(caseObj.files),
      ...asArray(caseObj.source_files),
    ],
    (v) => cleanText(v).replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase(),
  );
  return { featureTokens, routeTokens, apiTokens, fileTokens };
}

function isCoreRegressionCase(caseObj: UnknownRecord): boolean {
  if (caseObj.is_core === true || caseObj.core === true) return true;
  const priority = cleanText(caseObj.priority).toUpperCase();
  if (priority === 'P0' || priority === '高' || priority === 'CRITICAL') return true;
  const tags = asArray(caseObj.tags);
  if (tags.some((tag) => CORE_TAG_RE.test(cleanText(tag)))) return true;
  const extensions = asRecord(caseObj.extensions);
  const category = cleanText(caseObj.category ?? extensions?.category ?? caseObj.module ?? caseObj.feature);
  if (CORE_TAG_RE.test(category)) return true;
  return CORE_TITLE_RE.test(cleanText(caseObj.title ?? caseObj.name));
}

function hasAutomationSteps(automation: unknown): boolean {
  if (!isRecord(automation)) return false;
  if (Array.isArray(automation.actions) && automation.actions.length > 0) return true;
  if (cleanText(automation.start_url) && Array.isArray(automation.assertions) && automation.assertions.length > 0) {
    return true;
  }
  return isRecord(automation.http);
}

function hasExecutableReplayPayload(caseObj: UnknownRecord): boolean {
  if (caseObj.replayable === true) return true;
  if (caseObj.replayable === false) return false;
  const extensions = asRecord(caseObj.extensions);
  if (hasAutomationSteps(extensions?.automation)) return true;
  if (isRecord(extensions?.http)) return true;
  if (isRecord(caseObj.http)) return true;
  if (isRecord(caseObj.request)) return true;
  if (Array.isArray(caseObj.actions) && caseObj.actions.length > 0) return true;
  if (cleanText(caseObj.script ?? caseObj.playwright_script ?? caseObj.replay_script).length > 0) return true;
  return cleanText(caseObj.kind).toLowerCase() === 'api'
    && Boolean(cleanText(caseObj.path ?? caseObj.endpoint ?? caseObj.url));
}

export function isEligibleForModelFreeReplay(
  caseObj: unknown,
  invalidationStatus: InvalidationStatus | string | null = null,
): boolean {
  if (!isRecord(caseObj)) return false;
  if (caseObj.needs_redesign === true || caseObj.invalidated === true || caseObj.obsolete === true) return false;
  if (
    invalidationStatus === INVALIDATION_STATUS.NEEDS_REPAIR
    || invalidationStatus === INVALIDATION_STATUS.OBSOLETE
  ) {
    return false;
  }
  return hasExecutableReplayPayload(caseObj);
}

function buildImpactSets(impact: unknown = {}): ImpactSets {
  const imp = asRecord(impact) ?? {};
  const changes = asRecord(imp.changes) ?? {};
  return {
    directTokens: toLowerSet([
      ...asArray(imp.direct_nodes),
      ...asArray(imp.direct_features),
      ...asArray(changes.features),
      ...asArray(changes.modules),
      ...asArray(changes.services),
    ]),
    transitiveTokens: toLowerSet([
      ...asArray(imp.transitive_nodes),
      ...asArray(imp.upstream_nodes),
      ...asArray(imp.downstream_nodes),
      ...asArray(imp.transitive_features),
    ]),
    changedRoutes: toLowerSet(changes.routes ?? [], (v) => normalizePath(v).toLowerCase()),
    changedApis: toLowerSet(changes.apis ?? [], (v) => normalizePath(v).toLowerCase()),
    changedFiles: toLowerSet(changes.files ?? [], (v) => cleanText(v).replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase()),
  };
}

function collectPathHits(candidates: Set<string>, changedSet: Set<string>, prefix: string): string[] {
  const hits: string[] = [];
  for (const cand of candidates) {
    for (const changed of changedSet) {
      if (pathMatches(cand, changed)) hits.push(`${prefix}:${changed}`);
    }
  }
  return hits;
}

function findDirectReasons(signals: CaseSignals, sets: ImpactSets): string[] {
  const reasons: string[] = [];
  for (const token of signals.featureTokens) {
    if (sets.directTokens.has(token)) reasons.push(`direct:${token}`);
  }
  reasons.push(
    ...collectPathHits(signals.routeTokens, sets.changedRoutes, 'route'),
    ...collectPathHits(signals.apiTokens, sets.changedApis, 'api'),
    ...collectPathHits(signals.fileTokens, sets.changedFiles, 'file'),
  );
  return [...new Set(reasons)];
}

function findTransitiveReasons(signals: CaseSignals, sets: ImpactSets): string[] {
  const reasons: string[] = [];
  for (const token of signals.featureTokens) {
    if (sets.transitiveTokens.has(token)) reasons.push(`transitive:${token}`);
  }
  return [...new Set(reasons)];
}

function classifyImpactLevel(
  caseObj: UnknownRecord,
  signals: CaseSignals,
  sets: ImpactSets,
): { impactLevel: ImpactLevel; matchReasons: string[] } {
  const directReasons = findDirectReasons(signals, sets);
  if (directReasons.length > 0) {
    return { impactLevel: IMPACT_LEVELS.DIRECT, matchReasons: directReasons };
  }
  const transitiveReasons = findTransitiveReasons(signals, sets);
  if (transitiveReasons.length > 0) {
    return { impactLevel: IMPACT_LEVELS.TRANSITIVE, matchReasons: transitiveReasons };
  }
  if (isCoreRegressionCase(caseObj)) {
    return { impactLevel: IMPACT_LEVELS.CORE, matchReasons: ['core_regression'] };
  }
  return { impactLevel: IMPACT_LEVELS.UNIMPACTED, matchReasons: [] };
}

export function matchImpactedCases(
  cases: unknown = [],
  impact: unknown = {},
  options: MatchOptions = {},
): MatchImpactedCasesReport {
  const list = Array.isArray(cases) ? cases : [];
  const sets = buildImpactSets(impact);
  const invalidationByCaseId = options.invalidation?.by_case_id ?? options.invalidationByCaseId ?? {};

  const matched: MatchedCaseEntry[] = [];
  const byLevel: Record<ImpactLevel, MatchedCaseEntry[]> = {
    [IMPACT_LEVELS.DIRECT]: [],
    [IMPACT_LEVELS.TRANSITIVE]: [],
    [IMPACT_LEVELS.CORE]: [],
    [IMPACT_LEVELS.UNIMPACTED]: [],
  };
  let directReplayCount = 0;
  let aiRedesignCount = 0;

  for (let i = 0; i < list.length; i += 1) {
    const caseObj = list[i];
    if (!isRecord(caseObj)) continue;
    const caseId = caseIdOf(caseObj, i);
    const signals = extractCaseSignals(caseObj, caseId);
    const { impactLevel, matchReasons } = classifyImpactLevel(caseObj, signals, sets);
    const invStatus = invalidationByCaseId[caseId]?.status ?? null;
    const replayMode: ReplayMode = isEligibleForModelFreeReplay(caseObj, invStatus)
      ? REPLAY_MODES.DIRECT_REPLAY
      : REPLAY_MODES.AI_REDESIGN;

    if (replayMode === REPLAY_MODES.DIRECT_REPLAY) directReplayCount += 1;
    else aiRedesignCount += 1;

    const entry: MatchedCaseEntry = {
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
