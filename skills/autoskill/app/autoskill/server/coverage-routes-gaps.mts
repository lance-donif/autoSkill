// Coverage gap query parsing, filtering, cursor encoding/decoding, and TTL-bounded snapshot pagination.
import { textOrEmpty } from '../core/text.mts';
import { randomUUID } from 'node:crypto';
import * as coverageEngine from '../coverage/index.mts';
import { sha256, stableJson } from '../files.mts';
import { PageError } from '../paging.mts';
import {
  buildProjectCoverage,
  ensureGapCounts,
  normalizeRouteOrKey,
  resolveCoverageGroupKey,
  toStableNodeId,
  type GapCounts,
  type PriorityCounts,
} from './coverage-routes-matrix.mts';
import {
  asRecord,
  hostSessionFrom,
  isDshRequest,
  isJsonRecord,
  sessionFrom,
  type HttpRequestLike,
  type JsonRecord,
} from './coverage-routes-shared.mts';

const GAP_SNAPSHOT_TTL_MS = 120_000;
const GAP_SNAPSHOT_MAX_SIZE = 64;
const GAP_DEFAULT_LIMIT = 50;
const GAP_COMPACT_DEFAULT_LIMIT = 10;
const GAP_COMPACT_PAGE_MAX_BYTES = 2400;
const GAP_NON_COMPACT_PAGE_MAX_BYTES = 2400;
const GAP_COMPACT_STR_MAX = 120;
const GAP_DSH_FORCED_ALL_LIMIT = 100;
const GAP_MAX_LIMIT = 500;

const CATEGORY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  uncovered_features: 'uncovered_feature',
  missing_scenarios: 'missing_scenario',
  missing_boundaries: 'missing_boundary',
  missing_equivalences: 'missing_equivalence',
  missing_equivalence_items: 'missing_equivalence',
  unexecuted_cases: 'unexecuted_case',
  assertionless_cases: 'assertionless_case',
  unreplayed_cases: 'unreplayed_case',
  blocked_items: 'blocked_item',
  unverified_items: 'unverified_item',
  uncovered_requirements: 'uncovered_requirement',
  unknown_constraints: 'unknown_constraint',
  permission_insufficient_items: 'permission_insufficient',
});

interface GapCursorPayload {
  snapshot_id: string;
  revision: string;
  offset: number;
  filter_key: string;
}

interface GapSnapshotEntry {
  snapshot_id: string;
  project_id: string;
  filter_key: string;
  revision: string;
  created_at: number;
  expires_at: number;
  total: number;
  by_priority_counts: PriorityCounts | JsonRecord;
  by_category_counts: Record<string, number> | JsonRecord;
  items: JsonRecord[];
}

interface GapQueryOptions {
  isDsh: boolean;
  prioritySet: Set<string>;
  categorySet: Set<string>;
  featureSet: Set<string>;
  nodeIdSet: Set<string>;
  routeSet: Set<string>;
  moduleSet: Set<string>;
  hasPriorityFilter: boolean;
  hasCategoryFilter: boolean;
  hasFeatureFilter: boolean;
  hasNodeIdFilter: boolean;
  hasRouteFilter: boolean;
  hasModuleFilter: boolean;
  hasFilter: boolean;
  filterKey: string;
  rawCursor: unknown;
  hasCursor: boolean;
  explicitLimit: number | null;
  allFlag: boolean;
  compactGaps: boolean;
  compactExplicitFalse: boolean;
  fullFlag: boolean;
  strictRevision: boolean | undefined;
  autoResetOnChange: boolean | undefined;
  forceRefresh: boolean;
}

const gapSnapshotPool = new Map<string, GapSnapshotEntry>();

function splitRawTokens(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw.flatMap((entry) => splitRawTokens(entry));
  const text = String(raw).trim();
  if (!text) return [];
  if (text.startsWith('[') && text.endsWith(']')) {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (Array.isArray(parsed)) return parsed.flatMap((entry) => splitRawTokens(entry));
  }
  return text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

function readQueryValues(
  queryParams: HttpRequestLike['query_params'],
  key: string,
): unknown[] {
  if (!queryParams) return [];
  if (typeof queryParams.getlist === 'function') return queryParams.getlist(key);
  if (typeof queryParams.get === 'function') {
    const val = queryParams.get(key, null);
    return val === null || val === undefined ? [] : [val];
  }
  return [];
}

function hasExplicitEmptyArrayInput(
  request: HttpRequestLike | null | undefined,
  body: unknown,
  singularKey: string,
  pluralKey: string,
): boolean {
  const qp = request?.query_params;
  const rec = asRecord(body);
  const nested = isJsonRecord(rec.filter) ? rec.filter : asRecord(rec.query);
  const candidates: unknown[] = [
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

function collectFilterValues(
  request: HttpRequestLike | null | undefined,
  body: unknown,
  singularKey: string,
  pluralKey: string,
): string[] {
  const qp = request?.query_params;
  const rec = asRecord(body);
  const nested = isJsonRecord(rec.filter) ? rec.filter : asRecord(rec.query);
  return splitRawTokens([
    ...readQueryValues(qp, singularKey),
    ...readQueryValues(qp, pluralKey),
    rec[singularKey],
    rec[pluralKey],
    nested[singularKey],
    nested[pluralKey],
  ]);
}

function parseOptionalBoolean(rawVal: unknown, fallback: boolean): boolean;
function parseOptionalBoolean(rawVal: unknown, fallback?: undefined): boolean | undefined;
function parseOptionalBoolean(rawVal: unknown, fallback?: boolean): boolean | undefined {
  if (rawVal === undefined || rawVal === null || rawVal === '') return fallback;
  if (typeof rawVal === 'boolean') return rawVal;
  const text = String(rawVal).trim().toLowerCase();
  if (['1', 'true', 't', 'yes', 'y', 'on'].includes(text)) return true;
  if (['0', 'false', 'f', 'no', 'n', 'off'].includes(text)) return false;
  return fallback;
}

function pickScalarParam(
  request: HttpRequestLike | null | undefined,
  body: unknown,
  key: string,
): unknown {
  const rec = asRecord(body);
  if (rec[key] !== undefined && rec[key] !== null && rec[key] !== '') return rec[key];
  const nested = isJsonRecord(rec.filter) ? rec.filter : asRecord(rec.query);
  if (nested[key] !== undefined && nested[key] !== null && nested[key] !== '') return nested[key];
  if (request?.query_params?.has?.(key)) return request.query_params.get?.(key);
  return undefined;
}

function parseExplicitLimit(rawLimit: unknown): number | null {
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

function nonEmptyStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function extractGapQueryOptions(
  request: HttpRequestLike | null | undefined,
  body: unknown,
): GapQueryOptions {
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
    ...rawFeatureTokens.map((f) => String(coverageEngine.canonFeatureKey(f) ?? '')).filter(Boolean),
  ]);
  const nodeIdSet = new Set(
    collectFilterValues(request, body, 'node_id', 'node_ids').map((t) => t.trim()).filter(Boolean),
  );
  const routeSet = new Set(
    collectFilterValues(request, body, 'route', 'routes')
      .map((t) => normalizeRouteOrKey(t))
      .filter(Boolean),
  );
  const moduleSet = new Set(
    collectFilterValues(request, body, 'module', 'modules').map((t) => t.trim()).filter(Boolean),
  );
  const hasPriorityFilter =
    prioritySet.size > 0 || hasExplicitEmptyArrayInput(request, body, 'priority', 'priorities');
  const hasCategoryFilter =
    categorySet.size > 0 || hasExplicitEmptyArrayInput(request, body, 'category', 'categories');
  const hasFeatureFilter =
    featureSet.size > 0 || hasExplicitEmptyArrayInput(request, body, 'feature_id', 'feature_ids');
  const hasNodeIdFilter =
    nodeIdSet.size > 0 || hasExplicitEmptyArrayInput(request, body, 'node_id', 'node_ids');
  const hasRouteFilter =
    routeSet.size > 0 || hasExplicitEmptyArrayInput(request, body, 'route', 'routes');
  const hasModuleFilter =
    moduleSet.size > 0 || hasExplicitEmptyArrayInput(request, body, 'module', 'modules');
  const hasFilter =
    hasPriorityFilter
    || hasCategoryFilter
    || hasFeatureFilter
    || hasNodeIdFilter
    || hasRouteFilter
    || hasModuleFilter;
  const filterKey = sha256(
    stableJson({
      hasPriorityFilter,
      hasCategoryFilter,
      hasFeatureFilter,
      hasNodeIdFilter,
      hasRouteFilter,
      hasModuleFilter,
      priorities: [...prioritySet].sort(),
      categories: [...categorySet].sort(),
      feature_ids: [...featureSet].sort(),
      node_ids: [...nodeIdSet].sort(),
      routes: [...routeSet].sort(),
      modules: [...moduleSet].sort(),
    }),
  ).slice(0, 12);

  const rawCursor = pickScalarParam(request, body, 'cursor');
  const hasCursor =
    isJsonRecord(rawCursor) || (rawCursor !== undefined && String(rawCursor).trim() !== '');
  const explicitLimit = parseExplicitLimit(pickScalarParam(request, body, 'limit'));
  const allFlag = parseOptionalBoolean(pickScalarParam(request, body, 'all'), false);
  const fullFlag = parseOptionalBoolean(pickScalarParam(request, body, 'full'), false);
  const explicitCompactRaw =
    pickScalarParam(request, body, 'compact_gaps')
    ?? pickScalarParam(request, body, 'compact')
    ?? pickScalarParam(request, body, 'brief');
  const explicitCompactBool = parseOptionalBoolean(explicitCompactRaw, undefined);
  const compactGaps = !fullFlag && explicitCompactBool === true;
  const compactExplicitFalse = explicitCompactBool === false;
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
    nodeIdSet,
    routeSet,
    moduleSet,
    hasPriorityFilter,
    hasCategoryFilter,
    hasFeatureFilter,
    hasNodeIdFilter,
    hasRouteFilter,
    hasModuleFilter,
    hasFilter,
    filterKey,
    rawCursor: hasCursor ? rawCursor : null,
    hasCursor,
    explicitLimit,
    allFlag,
    compactGaps,
    compactExplicitFalse,
    fullFlag,
    strictRevision,
    autoResetOnChange,
    forceRefresh,
  };
}

function matchesGapFilters(item: JsonRecord, opts: GapQueryOptions): boolean {
  if (opts.hasPriorityFilter && !opts.prioritySet.has(String(item.priority || '').toUpperCase())) {
    return false;
  }
  if (opts.hasCategoryFilter) {
    const itemCat = String(item.category || '').toLowerCase();
    const matchedCat =
      opts.categorySet.has(itemCat)
      || (opts.categorySet.has('permission_insufficient') && item.permission_insufficient === true);
    if (!matchedCat) return false;
  }
  if (opts.hasFeatureFilter) {
    const rawFid = String(item.feature_id || '').trim();
    const canonFid = String(coverageEngine.canonFeatureKey(rawFid) ?? '');
    if (!opts.featureSet.has(rawFid) && !(canonFid && opts.featureSet.has(canonFid))) {
      return false;
    }
  }
  if (opts.hasNodeIdFilter || opts.hasRouteFilter) {
    const groupKey = resolveCoverageGroupKey(item);
    const candidateKeys = new Set<string>([groupKey]);
    for (const rawField of [item.route, item.page_url, item.url, item.page]) {
      const normalized = normalizeRouteOrKey(nonEmptyStr(rawField));
      if (normalized) candidateKeys.add(normalized);
    }
    if (opts.hasNodeIdFilter) {
      let matchedNode = false;
      for (const key of candidateKeys) {
        if (opts.nodeIdSet.has(toStableNodeId(key))) {
          matchedNode = true;
          break;
        }
      }
      if (!matchedNode) return false;
    }
    if (opts.hasRouteFilter) {
      let matchedRoute = false;
      for (const key of candidateKeys) {
        if (opts.routeSet.has(key)) {
          matchedRoute = true;
          break;
        }
      }
      if (!matchedRoute) return false;
    }
  }
  if (opts.hasModuleFilter) {
    const itemModule = nonEmptyStr(item.module);
    const matchedModule = opts.moduleSet.has(itemModule)
      || [...opts.moduleSet].some((m) => m.toLowerCase() === itemModule.toLowerCase());
    if (!matchedModule) return false;
  }
  return true;
}

function resolveGapPagingMode({
  isDsh,
  explicitLimit,
  hasCursor,
  allFlag,
  compactGaps,
  fullFlag,
  filteredCount,
}: {
  isDsh: boolean;
  explicitLimit: number | null;
  hasCursor: boolean;
  allFlag: boolean;
  compactGaps: boolean;
  fullFlag: boolean;
  filteredCount: number;
}): { isPaged: boolean; limit: number } {
  if (allFlag && hasCursor) {
    throw new PageError('all 不能与分页游标 cursor 同时使用', 'validation_error');
  }
  if (allFlag) {
    if (isDsh && filteredCount > GAP_MAX_LIMIT) {
      return { isPaged: true, limit: explicitLimit ?? GAP_DSH_FORCED_ALL_LIMIT };
    }
    return { isPaged: false, limit: filteredCount };
  }
  if (isDsh || explicitLimit !== null || hasCursor || compactGaps) {
    const defaultLimit = !fullFlag && (compactGaps || isDsh) ? GAP_COMPACT_DEFAULT_LIMIT : GAP_DEFAULT_LIMIT;
    return { isPaged: true, limit: explicitLimit ?? defaultLimit };
  }
  return { isPaged: false, limit: filteredCount };
}

function computeGapRevision(
  cov: JsonRecord,
  totalGaps: number,
  filteredItems: JsonRecord[],
): string {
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

function encodeGapCursor(payload: GapCursorPayload): string {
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

function parseRawCursorObject(rawCursor: unknown): unknown {
  if (isJsonRecord(rawCursor)) return rawCursor;
  if (typeof rawCursor !== 'string') return null;
  const text = rawCursor.trim();
  if (!text) return null;
  if (text.startsWith('{')) return JSON.parse(text);
  if (!/^[A-Za-z0-9+/_=-]+$/.test(text)) return null;
  return JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
}

function isValidDecodedCursor(parsed: unknown): parsed is GapCursorPayload {
  return (
    isJsonRecord(parsed)
    && typeof parsed.snapshot_id === 'string'
    && Boolean(parsed.snapshot_id.trim())
    && typeof parsed.revision === 'string'
    && Boolean(parsed.revision.trim())
    && typeof parsed.offset === 'number'
    && Number.isSafeInteger(parsed.offset)
    && parsed.offset >= 0
    && typeof parsed.filter_key === 'string'
    && Boolean(parsed.filter_key.trim())
  );
}

function decodeGapCursor(rawCursor: unknown, expectedFilterKey: string): GapCursorPayload {
  let parsed: unknown = null;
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

function pruneGapSnapshots(now: number): void {
  for (const [id, entry] of gapSnapshotPool) {
    if (now >= entry.expires_at) gapSnapshotPool.delete(id);
  }
}

function saveGapSnapshot({
  snapshotId = null,
  projectId,
  filterKey,
  revision,
  counts,
  filteredItems,
  now,
}: {
  snapshotId?: string | null;
  projectId: string;
  filterKey: string;
  revision: string;
  counts: GapCounts;
  filteredItems: JsonRecord[];
  now: number;
}): GapSnapshotEntry {
  pruneGapSnapshots(now);
  const existing = snapshotId ? gapSnapshotPool.get(snapshotId) : undefined;
  const canReuse = Boolean(
    snapshotId && (!existing || (existing.project_id === projectId && existing.filter_key === filterKey)),
  );
  const id = canReuse ? (snapshotId as string) : `s_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  if (!gapSnapshotPool.has(id) && gapSnapshotPool.size >= GAP_SNAPSHOT_MAX_SIZE) {
    const oldestKey = gapSnapshotPool.keys().next().value;
    if (oldestKey !== undefined) gapSnapshotPool.delete(oldestKey);
  }
  const entry: GapSnapshotEntry = {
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

function findMatchingSnapshot(
  cursorObj: GapCursorPayload,
  projectId: string,
  filterKey: string,
  now: number,
): GapSnapshotEntry | null {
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
}: {
  cursorObj: GapCursorPayload;
  projectId: string;
  filterKey: string;
  currentRevision: string;
  counts: GapCounts;
  filteredItems: JsonRecord[];
  opts: GapQueryOptions;
  now: number;
}): { snap: GapSnapshotEntry; offset: number; revisionChanged: boolean } {
  const validSnap = findMatchingSnapshot(cursorObj, projectId, filterKey, now);
  if (
    validSnap
    && !opts.forceRefresh
    && !(opts.strictRevision === true && currentRevision !== validSnap.revision)
  ) {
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
    const relaxed = saveGapSnapshot({
      projectId,
      filterKey,
      revision: currentRevision,
      counts,
      filteredItems,
      now,
    });
    return {
      snap: relaxed,
      offset: Math.min(cursorObj.offset, filteredItems.length),
      revisionChanged: true,
    };
  }
  if (opts.forceRefresh && opts.autoResetOnChange !== false) {
    const refreshed = saveGapSnapshot({
      projectId,
      filterKey,
      revision: currentRevision,
      counts,
      filteredItems,
      now,
    });
    return { snap: refreshed, offset: 0, revisionChanged: true };
  }
  throw new PageError(
    'cursor_expired: 覆盖缺口版本已更新，请不带 cursor 从第一页重新查询',
    'cursor_expired',
  );
}

function truncateCompactText(value: unknown, maxLen: number = GAP_COMPACT_STR_MAX): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

const COMPACT_GAP_KEYS = [
  'id', 'category', 'priority', 'feature_id', 'scenario_id', 'case_id',
  'kind', 'route', 'slot_kind', 'control_id', 'suggested_scenario_id',
] as const;

function compactGapItem(item: JsonRecord): JsonRecord {
  const out: JsonRecord = {};
  for (const key of COMPACT_GAP_KEYS) {
    const val = item[key];
    if (val !== undefined && val !== null && val !== '') out[key] = val;
  }
  const target = truncateCompactText(item.target);
  if (target) out.target = target;
  const reason = truncateCompactText(item.reason ?? item.message);
  if (reason) out.reason = reason;
  return Object.keys(out).length > 0 ? out : item;
}

function buildGapsResponseObject({
  fullGaps,
  activeSnap,
  pageItems,
  useCompactGaps,
  hasFilter,
  hasMore,
}: {
  fullGaps: JsonRecord;
  activeSnap: GapSnapshotEntry;
  pageItems: JsonRecord[];
  useCompactGaps: boolean;
  hasFilter: boolean;
  hasMore: boolean;
}): JsonRecord {
  if (useCompactGaps) {
    return {
      total: activeSnap.total,
      filtered_total: activeSnap.items.length,
      truncated: hasMore,
      by_priority_counts: activeSnap.by_priority_counts,
      by_category_counts: activeSnap.by_category_counts,
      items: pageItems.map(compactGapItem),
    };
  }
  const { by_priority: _bp, by_category: _bc, ...restFullGaps } = fullGaps;
  if (!hasFilter) {
    return {
      ...restFullGaps,
      by_priority: activeSnap.by_priority_counts,
      by_category: activeSnap.by_category_counts,
      by_priority_counts: activeSnap.by_priority_counts,
      by_category_counts: activeSnap.by_category_counts,
      filtered_total: activeSnap.items.length,
      items: pageItems,
    };
  }
  return {
    ...restFullGaps,
    total: activeSnap.total,
    filtered_total: activeSnap.items.length,
    by_priority: activeSnap.by_priority_counts,
    by_category: activeSnap.by_category_counts,
    by_priority_counts: activeSnap.by_priority_counts,
    by_category_counts: activeSnap.by_category_counts,
    items: pageItems,
  };
}

export function paginateCoverageGaps(
  cov: JsonRecord,
  {
    request = null,
    body = null,
    now = Date.now(),
  }: { request?: HttpRequestLike | null; body?: unknown; now?: number } = {},
): JsonRecord {
  const fullGaps = isJsonRecord(cov.gaps)
    ? cov.gaps
    : {
        total: 0,
        by_priority: { P0: 0, P1: 0, P2: 0 },
        by_category: {},
        by_priority_counts: { P0: 0, P1: 0, P2: 0 },
        by_category_counts: {},
        items: [],
      };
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
    compactGaps: opts.compactGaps,
    fullFlag: opts.fullFlag,
    filteredCount: filtered.length,
  });
  const currentRevision = computeGapRevision(cov, counts.total, filtered);
  const projectId = textOrEmpty(cov.project_id);

  let activeSnap: GapSnapshotEntry;
  let offset = 0;
  let revisionChanged = false;
  if (opts.hasCursor) {
    const cursorObj = decodeGapCursor(opts.rawCursor, opts.filterKey);
    const resolved = resolveCursorSnapshot({
      cursorObj,
      projectId,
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
      projectId,
      filterKey: opts.filterKey,
      revision: currentRevision,
      counts,
      filteredItems: filtered,
      now,
    });
  }

  const activeList = activeSnap.items;
  const rawPageItems = pagingMode.isPaged
    ? activeList.slice(offset, offset + pagingMode.limit)
    : activeList;
  const useCompactGaps =
    !opts.fullFlag && !opts.compactExplicitFalse && (opts.isDsh || pagingMode.isPaged || opts.compactGaps);
  let pageItems = rawPageItems;
  if (pagingMode.isPaged && !opts.fullFlag && rawPageItems.length > 1) {
    const maxPageBytes = useCompactGaps ? GAP_COMPACT_PAGE_MAX_BYTES : GAP_NON_COMPACT_PAGE_MAX_BYTES;
    const bounded: JsonRecord[] = [];
    let usedBytes = 0;
    for (const item of rawPageItems) {
      const preview = useCompactGaps ? compactGapItem(item) : item;
      const itemBytes = Buffer.byteLength(JSON.stringify(preview), 'utf8') + 2;
      if (bounded.length > 0 && usedBytes + itemBytes > maxPageBytes) break;
      bounded.push(item);
      usedBytes += itemBytes;
    }
    pageItems = bounded;
  }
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
  const qaDepthAudit = isJsonRecord(cov.qa_depth_audit) ? cov.qa_depth_audit : null;
  const rawHighValue = qaDepthAudit?.high_value_missing_gaps ?? cov.high_value_missing_gaps ?? [];
  const highValueList = Array.isArray(rawHighValue) ? rawHighValue : [];

  const includePageMetaBlocks = opts.fullFlag || !opts.hasCursor;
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
      hasMore,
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
    ...(includePageMetaBlocks
      ? {
          qa_depth_audit: useCompactGaps && qaDepthAudit
            ? {
                ...(qaDepthAudit.score !== undefined ? { score: qaDepthAudit.score } : {}),
                ...(qaDepthAudit.passed !== undefined ? { passed: qaDepthAudit.passed } : {}),
                ...(qaDepthAudit.summary !== undefined ? { summary: qaDepthAudit.summary } : {}),
                high_value_missing_count: highValueList.length,
              }
            : qaDepthAudit,
          ...(useCompactGaps ? {} : { high_value_missing_gaps: highValueList }),
          ...(isJsonRecord(cov.coverage_checklist)
            ? {
                coverage_checklist: useCompactGaps
                  ? {
                      policy: cov.coverage_checklist.policy,
                      total_pages: cov.coverage_checklist.total_pages,
                      completed_count: cov.coverage_checklist.completed_count,
                      remaining_count: cov.coverage_checklist.remaining_count,
                      blocked_or_excluded_count: cov.coverage_checklist.blocked_or_excluded_count,
                      remaining_pages: Array.isArray(cov.coverage_checklist.remaining_pages)
                        ? cov.coverage_checklist.remaining_pages.slice(0, 10).map((item) => {
                            const rec = asRecord(item);
                            return {
                              route: rec.route,
                              status: rec.status,
                              executed_cases: rec.executed_cases,
                              gap_count: rec.gap_count,
                            };
                          })
                        : [],
                      next_frontier: Array.isArray(cov.coverage_checklist.next_frontier)
                        ? cov.coverage_checklist.next_frontier.slice(0, 10)
                        : [],
                      invariant_ok: cov.coverage_checklist.invariant_ok,
                    }
                  : cov.coverage_checklist,
              }
            : {}),
        }
      : {}),
  };
}

export function handleCoverageGaps(
  projectId: string,
  request: HttpRequestLike | null | undefined,
  body: unknown = null,
): JsonRecord {
  const cov = buildProjectCoverage(projectId, {
    session: sessionFrom(request, body),
    hostSessionId: hostSessionFrom(request, body),
  });
  return paginateCoverageGaps(cov, { request, body });
}
