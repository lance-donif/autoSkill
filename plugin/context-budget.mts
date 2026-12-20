// DSH owns compaction. Limit only the model-facing projection of each tool call across 128K / 256K / 1M tiers.
export type BudgetTierKey = '128k' | '256k' | '1m';
export type BudgetStrategy = 'B' | 'B+C' | 'C' | 'minimal';
export type PriorityBucket = 'P0' | 'P1' | 'P2' | 'P3';

export interface BudgetTier {
  readonly tier: BudgetTierKey;
  readonly contextWindow: number;
  readonly task: number;
  readonly page: number;
  readonly rows: number;
  readonly summary: number;
  readonly items: number;
  readonly frozenCases: number;
  readonly failedCases: number;
  readonly receipts: number;
}

export interface SimulatedBudget extends BudgetTier {
  nominalTier: BudgetTierKey;
  usageRatio: number;
  strategy: BudgetStrategy;
  degraded: boolean;
  minimalRecovery: boolean;
  contextWindow: number;
}

export interface SimulateBudgetOptions {
  usedTokens?: number;
  usedRatio?: number;
}

export interface AgentLike {
  session?: {
    requestContext?: () => { contextWindow?: number } | null | undefined;
  } | null;
}

export interface ContextLike {
  get?: (key: string) => {
    measure?: (session: AgentLike['session']) => { totalTokens?: number } | null | undefined;
  } | null | undefined;
}

export interface GapCounts {
  total: number;
  P0: number;
  P1: number;
  P2: number;
  by_priority?: Record<string, number>;
}

export interface BoundedItems<T> {
  items: T[];
  total: number;
  omitted: number;
}

export interface FitJsonOptions {
  maxStringChars?: number;
  preserveKeys?: Set<string> | string[] | null;
  dropMetaBeforeSample?: boolean;
}

export const BUDGET_TIERS: Readonly<Record<BudgetTierKey, BudgetTier>> = Object.freeze({
  '128k': Object.freeze({
    tier: '128k',
    contextWindow: 128_000,
    task: 7200,
    page: 3600,
    rows: 3,
    summary: 1800,
    items: 5,
    frozenCases: 8,
    failedCases: 8,
    receipts: 10,
  }),
  '256k': Object.freeze({
    tier: '256k',
    contextWindow: 256_000,
    task: 14400,
    page: 7200,
    rows: 5,
    summary: 3200,
    items: 8,
    frozenCases: 20,
    failedCases: 16,
    receipts: 25,
  }),
  '1m': Object.freeze({
    tier: '1m',
    contextWindow: 1_000_000,
    task: 28800,
    page: 14400,
    rows: 8,
    summary: 4800,
    items: 12,
    frozenCases: 60,
    failedCases: 40,
    receipts: 60,
  }),
});

const MIXED_256K_TIER: BudgetTier = Object.freeze({
  ...BUDGET_TIERS['256k'],
  task: 10800,
  page: 5400,
  summary: 2400,
  items: 6,
});

const MINIMAL_RECOVERY_TIER: BudgetTier = Object.freeze({
  ...BUDGET_TIERS['128k'],
  task: 3600,
  page: 2400,
  summary: 1200,
  items: 3,
});

const PROTECTED_TOP_KEYS = new Set<string>([
  'ok',
  'version',
  'operation',
  'request_id',
  'request_state',
  'identity',
  'error',
  'data',
]);

const PROTECTED_DATA_KEYS = new Set<string>([
  'phase',
  'lifecycle_phase',
  'design_version',
  'design_hash',
  'active_case_id',
  'gaps',
  'page',
  'completion_gate',
  'design_gate',
  'next_action',
  'reason',
  'error',
]);

const isPlainObject = (val: unknown): val is Record<string, unknown> =>
  Boolean(val && typeof val === 'object' && !Array.isArray(val));

export function resolveBudgetTier(windowOrTier: string | number | null | undefined): BudgetTierKey {
  if (typeof windowOrTier === 'string') {
    const key = windowOrTier.trim().toLowerCase();
    if (Object.hasOwn(BUDGET_TIERS, key)) return key as BudgetTierKey;
    const parsed = Number(key);
    if (Number.isFinite(parsed) && parsed > 0) return resolveBudgetTier(parsed);
    return '128k';
  }
  const win = Number(windowOrTier) || 128_000;
  if (win >= 1_000_000) return '1m';
  if (win >= 256_000) return '256k';
  return '128k';
}

interface DynamicTierSelection {
  effective: BudgetTier;
  strategy: BudgetStrategy;
  degraded: boolean;
  minimalRecovery: boolean;
}

function selectDynamicTier(nominalKey: BudgetTierKey, usageRatio: number): DynamicTierSelection {
  if (usageRatio >= 0.85) {
    return {
      effective: MINIMAL_RECOVERY_TIER,
      strategy: 'minimal',
      degraded: true,
      minimalRecovery: true,
    };
  }
  if (usageRatio >= 0.7) {
    return {
      effective: BUDGET_TIERS['128k'],
      strategy: 'C',
      degraded: true,
      minimalRecovery: false,
    };
  }
  if (usageRatio >= 0.5) {
    const effective =
      nominalKey === '1m'
        ? BUDGET_TIERS['256k']
        : nominalKey === '256k'
          ? MIXED_256K_TIER
          : BUDGET_TIERS['128k'];
    return {
      effective,
      strategy: 'B+C',
      degraded: false,
      minimalRecovery: false,
    };
  }
  return {
    effective: BUDGET_TIERS[nominalKey],
    strategy: 'B',
    degraded: false,
    minimalRecovery: false,
  };
}

export function simulateBudgetTier(
  windowOrTier: string | number | null | undefined,
  { usedTokens = 0, usedRatio }: SimulateBudgetOptions = {},
): SimulatedBudget {
  const nominalKey = resolveBudgetTier(windowOrTier);
  const nominal = BUDGET_TIERS[nominalKey];
  const win =
    typeof windowOrTier === 'number' && Number.isFinite(windowOrTier) && windowOrTier > 0
      ? windowOrTier
      : nominal.contextWindow;
  const usageRatio =
    usedRatio !== undefined
      ? Math.max(0, Number(usedRatio) || 0)
      : Math.max(0, Number(usedTokens) || 0) / win;
  const { effective, strategy, degraded, minimalRecovery } = selectDynamicTier(
    nominalKey,
    usageRatio,
  );
  return {
    ...effective,
    nominalTier: nominalKey,
    usageRatio,
    strategy,
    degraded,
    minimalRecovery,
    contextWindow: win,
  };
}

export function contextBudget(
  agent: AgentLike | null | undefined,
  ctx: ContextLike | null | undefined,
): SimulatedBudget {
  const session = agent?.session;
  let window = 128_000;
  let used = 0;
  try {
    window = Number(session?.requestContext?.()?.contextWindow) || window;
    used = Number(ctx?.get?.('tokenMeter')?.measure?.(session)?.totalTokens) || 0;
  } catch {
    // Older hosts may expose neither the meter nor request context.
  }
  return simulateBudgetTier(window, { usedTokens: used });
}

export const PRIORITY_BUCKETS: ReadonlyArray<PriorityBucket> = Object.freeze(['P0', 'P1', 'P2', 'P3']);

export function truncateText<T>(value: T, maxChars: number = 160): T | string {
  if (typeof value !== 'string') return value;
  return value.length > maxChars ? `${value.slice(0, maxChars)}…` : value;
}

export function formatQuirkText(item: unknown, maxChars: number = 110): string {
  let text = '';
  if (typeof item === 'string') {
    text = item.replace(/\s+/g, ' ').trim();
  } else if (isPlainObject(item)) {
    text = [item.title, item.content || item.note || item.dismiss_text]
      .filter(Boolean)
      .join(':')
      .replace(/\s+/g, ' ')
      .trim();
  }
  return text ? String(truncateText(text, maxChars)) : '';
}

function countPriorityBucket(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, Math.trunc(val));
  if (Array.isArray(val)) return val.length;
  return undefined;
}

function tallyGapArray(items: ReadonlyArray<unknown>): { total: number; by_priority: Record<string, number> } {
  const counts: Record<string, number> = {};
  for (const item of items) {
    const rawPriority = isPlainObject(item) ? item.priority : undefined;
    const prio = typeof rawPriority === 'string' ? rawPriority.trim().toUpperCase() : '';
    if ((PRIORITY_BUCKETS as ReadonlyArray<string>).includes(prio)) {
      counts[prio] = (counts[prio] ?? 0) + 1;
    }
  }
  return { total: items.length, by_priority: counts };
}

export function normalizeGapCounts(rawGaps: unknown): GapCounts | null {
  if (Array.isArray(rawGaps)) {
    const tallied = tallyGapArray(rawGaps);
    return {
      total: tallied.total,
      P0: tallied.by_priority.P0 ?? 0,
      P1: tallied.by_priority.P1 ?? 0,
      P2: tallied.by_priority.P2 ?? 0,
      by_priority: tallied.by_priority,
    };
  }
  if (!isPlainObject(rawGaps)) return null;
  const directPri: Record<string, unknown> | null =
    !isPlainObject(rawGaps.by_priority)
    && !isPlainObject(rawGaps.by_priority_counts)
    && PRIORITY_BUCKETS.some((k) => Object.hasOwn(rawGaps, k) || Object.hasOwn(rawGaps, k.toLowerCase()))
      ? Object.fromEntries(
          PRIORITY_BUCKETS.flatMap((k): Array<[string, unknown]> => {
            if (Object.hasOwn(rawGaps, k)) return [[k, rawGaps[k]]];
            const lower = k.toLowerCase();
            return Object.hasOwn(rawGaps, lower) ? [[k, rawGaps[lower]]] : [];
          }),
        )
      : null;
  const rawByPri = isPlainObject(rawGaps.by_priority_counts)
    ? rawGaps.by_priority_counts
    : isPlainObject(rawGaps.by_priority)
      ? rawGaps.by_priority
      : directPri;
  const normByPri: Record<string, number> | null = isPlainObject(rawByPri)
    ? Object.fromEntries(
        Object.entries(rawByPri).map(([k, v]) => [k, countPriorityBucket(v) ?? 0]),
      )
    : null;
  const items = Array.isArray(rawGaps.items) ? rawGaps.items : null;
  const p0 = normByPri ? (normByPri.P0 ?? normByPri.p0) : undefined;
  const p1 = normByPri ? (normByPri.P1 ?? normByPri.p1) : undefined;
  const p2 = normByPri ? (normByPri.P2 ?? normByPri.p2) : undefined;
  if (p0 === undefined && p1 === undefined && p2 === undefined && items) {
    const tallied = tallyGapArray(items);
    const total = countPriorityBucket(rawGaps.total ?? rawGaps.count) ?? tallied.total;
    return {
      total,
      P0: tallied.by_priority.P0 ?? 0,
      P1: tallied.by_priority.P1 ?? 0,
      P2: tallied.by_priority.P2 ?? 0,
      by_priority: tallied.by_priority,
    };
  }
  const explicitTotal = countPriorityBucket(rawGaps.total ?? rawGaps.count);
  if (!normByPri && explicitTotal === undefined) return null;
  const sum = normByPri ? Object.values(normByPri).reduce((acc, count) => acc + count, 0) : 0;
  const total = explicitTotal ?? (items ? items.length : sum);
  return {
    total,
    P0: p0 ?? 0,
    P1: p1 ?? 0,
    P2: p2 ?? 0,
    ...(normByPri ? { by_priority: normByPri } : {}),
  };
}

export function boundItems<T, R = T>(
  list: ReadonlyArray<T> | null | undefined,
  maxItems: number = 5,
  mapItem: (item: T, index: number, array: T[]) => R = (item) => item as unknown as R,
): BoundedItems<R> {
  if (!Array.isArray(list)) return { items: [], total: 0, omitted: 0 };
  const limit = Math.max(0, Number(maxItems) || 0);
  const sliced = list.slice(0, limit).map(mapItem);
  return {
    items: sliced,
    total: list.length,
    omitted: Math.max(0, list.length - sliced.length),
  };
}

interface ShrinkableSlot {
  holder: Record<string, unknown>;
  key: string;
  trackOmitted: boolean;
}

function sanitizeNode(
  value: unknown,
  strLimit: number,
  preserveKeys: Set<string> | null,
  preservedLimit: number,
  depth: number = 0,
  ancestors: WeakSet<object> = new WeakSet(),
): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return truncateText(String(value), strLimit);
  if (typeof value === 'string') return truncateText(value, strLimit);
  if (typeof value !== 'object') return undefined;
  if (ancestors.has(value)) return '[Circular]';
  if (depth > 10) return Array.isArray(value) ? [] : '[Truncated]';
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const cleaned = sanitizeNode(item, strLimit, preserveKeys, preservedLimit, depth + 1, ancestors);
        return cleaned === undefined ? null : cleaned;
      });
    }
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value.toISOString();
    }
    if (value instanceof Error) {
      return {
        name: truncateText(String(value.name ?? 'Error'), strLimit),
        message: truncateText(String(value.message ?? ''), strLimit),
      };
    }
    if (value instanceof URL || value instanceof RegExp) {
      return truncateText(value.toString(), strLimit);
    }
    if (value instanceof Set) {
      return Array.from(value, (item) => {
        const cleaned = sanitizeNode(item, strLimit, preserveKeys, preservedLimit, depth + 1, ancestors);
        return cleaned === undefined ? null : cleaned;
      });
    }
    if (value instanceof Map) {
      return Array.from(value.entries(), ([k, v]) => {
        const ck = sanitizeNode(k, strLimit, preserveKeys, preservedLimit, depth + 1, ancestors);
        const cv = sanitizeNode(v, strLimit, preserveKeys, preservedLimit, depth + 1, ancestors);
        return [ck === undefined ? null : ck, cv === undefined ? null : cv];
      });
    }
    if (!isPlainObject(value)) return undefined;
    const out: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(value)) {
      if (raw === undefined || typeof raw === 'function' || typeof raw === 'symbol') continue;
      if (typeof raw === 'string' && preserveKeys?.has(key)) {
        out[key] = truncateText(raw, preservedLimit);
        continue;
      }
      const cleaned = sanitizeNode(raw, strLimit, preserveKeys, preservedLimit, depth + 1, ancestors);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function collapsePriorityArrays(target: unknown): void {
  if (!isPlainObject(target)) return;
  const data = isPlainObject(target.data) ? target.data : null;
  for (const gaps of [data?.gaps, target.gaps]) {
    if (!isPlainObject(gaps) || !isPlainObject(gaps.by_priority)) continue;
    const entries = Object.entries(gaps.by_priority);
    if (!entries.some(([, val]) => Array.isArray(val))) continue;
    gaps.by_priority = Object.fromEntries(
      entries.map(([key, val]) => [key, Array.isArray(val) ? val.length : Number(val) || 0]),
    );
  }
}

function collectShrinkableSlots(clean: Record<string, unknown>): ShrinkableSlot[] {
  const slots: ShrinkableSlot[] = [];
  const data = isPlainObject(clean.data) ? clean.data : null;
  if (isPlainObject(data?.sample) && Array.isArray(data.sample.items)) {
    slots.push({ holder: data.sample, key: 'items', trackOmitted: true });
  }
  if (isPlainObject(data?.gaps) && Array.isArray(data.gaps.items)) {
    slots.push({ holder: data.gaps, key: 'items', trackOmitted: true });
  }
  for (const field of ['items', 'results', 'controls', 'cases', 'scenarios', 'features', 'completed', 'recent_responses', 'anomalies', 'errors', 'frames', 'steps']) {
    if (data && Array.isArray(data[field])) {
      slots.push({ holder: data, key: field, trackOmitted: field === 'items' });
    }
  }
  for (const field of ['completed', 'recent_responses', 'anomalies', 'errors', 'frames', 'steps']) {
    if (Array.isArray(clean[field])) {
      slots.push({ holder: clean, key: field, trackOmitted: false });
    }
  }
  if (isPlainObject(clean.sample) && Array.isArray(clean.sample.items)) {
    slots.push({ holder: clean.sample, key: 'items', trackOmitted: true });
  }
  if (isPlainObject(clean.gaps) && Array.isArray(clean.gaps.items)) {
    slots.push({ holder: clean.gaps, key: 'items', trackOmitted: true });
  }
  if (Array.isArray(clean.items)) {
    slots.push({ holder: clean, key: 'items', trackOmitted: true });
  }
  return slots;
}

const PAGED_SAMPLE_META_DROP_KEYS = [
  'qa_depth_audit',
  'high_value_missing_gaps',
  'coverage_checklist',
  'progress',
  'tree',
  'component_table_summary',
] as const;

function dropPagedMetaKeys(holder: Record<string, unknown>, root: unknown, maxChars: number): string {
  const candidates = PAGED_SAMPLE_META_DROP_KEYS
    .filter((key) => Object.hasOwn(holder, key))
    .sort((a, b) => JSON.stringify(holder[b]).length - JSON.stringify(holder[a]).length);
  let serialized = JSON.stringify(root);
  for (const key of candidates) {
    if (serialized.length <= maxChars) break;
    Reflect.deleteProperty(holder, key);
    serialized = JSON.stringify(root);
  }
  return serialized;
}

function markPagedSlotTruncated(root: unknown, slot: ShrinkableSlot, originalLen: number, keptLen: number): void {
  if (!isPlainObject(root) || !isPlainObject(root.data) || !isPlainObject(root.data.page)) return;
  const isSampleItems =
    (slot.key === 'items' && (slot.holder === root.data.sample || slot.holder === root.data.gaps));
  if (!isSampleItems || keptLen >= originalLen) return;
  const page = root.data.page;
  page.client_truncated = true;
  page.server_returned = originalLen;
  page.returned = keptLen;
  if (page.has_more === true || typeof page.next_cursor === 'string') {
    page.next_cursor_unsafe = true;
  }
}

function shrinkSlotBinary(
  root: unknown,
  slot: ShrinkableSlot,
  maxChars: number,
  markPagedTruncation: boolean = false,
): string {
  const original = slot.holder[slot.key];
  if (!Array.isArray(original) || original.length === 0) return JSON.stringify(root);
  const baseOmitted = Number(slot.holder.omitted) || 0;
  const applyKeep = (keep: number): string => {
    slot.holder[slot.key] = original.slice(0, keep);
    if (slot.trackOmitted) {
      slot.holder.omitted = baseOmitted + (original.length - keep);
    }
    if (markPagedTruncation) {
      markPagedSlotTruncated(root, slot, original.length, keep);
    }
    return JSON.stringify(root);
  };
  const emptySerialized = applyKeep(0);
  if (emptySerialized.length > maxChars) return emptySerialized;
  let low = 1;
  let high = original.length;
  let bestKeep = 0;
  let bestSerialized = emptySerialized;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = applyKeep(mid);
    if (candidate.length <= maxChars) {
      bestKeep = mid;
      bestSerialized = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  applyKeep(bestKeep);
  return bestSerialized;
}

function dropNonProtectedKeys(
  holder: unknown,
  protectedSet: ReadonlySet<string>,
  root: unknown,
  maxChars: number,
  deferKey: string | null = null,
): string {
  if (!isPlainObject(holder)) return JSON.stringify(root);
  const removable = Object.keys(holder)
    .filter((key) => !protectedSet.has(key) && key !== deferKey)
    .sort((a, b) => JSON.stringify(holder[b]).length - JSON.stringify(holder[a]).length);
  if (deferKey && Object.hasOwn(holder, deferKey) && !protectedSet.has(deferKey)) {
    removable.push(deferKey);
  }
  let serialized = JSON.stringify(root);
  for (const key of removable) {
    if (serialized.length <= maxChars) break;
    Reflect.deleteProperty(holder, key);
    serialized = JSON.stringify(root);
  }
  return serialized;
}

function tightenNestedArrays(value: unknown, maxLen: number = 2, depth: number = 0): unknown {
  if (depth > 8 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.slice(0, maxLen).map((item) => tightenNestedArrays(item, maxLen, depth + 1));
  }
  const obj = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(obj)) {
    obj[key] = tightenNestedArrays(child, maxLen, depth + 1);
  }
  return obj;
}

export function fitJsonObject(
  obj: unknown,
  maxChars: number = 1800,
  options: FitJsonOptions = {},
): string {
  const numChars = Number(maxChars);
  const limit = Math.max(64, Number.isFinite(numChars) ? numChars : 1800);
  if (obj === null || obj === undefined || typeof obj !== 'object') {
    if (typeof obj === 'bigint') {
      return JSON.stringify(truncateText(String(obj), Math.max(1, limit - 12)));
    }
    if (typeof obj === 'symbol' || typeof obj === 'function' || obj === undefined) {
      return 'null';
    }
    const raw = JSON.stringify(obj);
    if (raw.length <= limit) return raw;
    return JSON.stringify(truncateText(String(obj), Math.max(1, limit - 12)));
  }
  if (Array.isArray(obj)) {
    const wrapped = { items: obj };
    const fitted = JSON.parse(fitJsonObject(wrapped, limit, options)) as Record<string, unknown>;
    return JSON.stringify(fitted.items ?? []);
  }
  const strLimit = Number(options.maxStringChars) || 360;
  const preserveKeys = options.preserveKeys instanceof Set
    ? options.preserveKeys
    : (Array.isArray(options.preserveKeys) ? new Set(options.preserveKeys) : null);
  const preservedLimit = Math.max(strLimit, limit - 160);
  let clean = sanitizeNode(obj, strLimit, preserveKeys, preservedLimit);
  if (clean === undefined) return 'null';
  let serialized = JSON.stringify(clean) ?? 'null';
  if (serialized.length <= limit) return serialized;

  collapsePriorityArrays(clean);
  serialized = JSON.stringify(clean);
  if (serialized.length <= limit) return serialized;

  if (isPlainObject(clean)) {
    const dropMetaFirst = Boolean(options.dropMetaBeforeSample);
    if (dropMetaFirst && isPlainObject(clean.data)) {
      serialized = dropPagedMetaKeys(clean.data, clean, limit);
      if (serialized.length <= limit) return serialized;
    }
    for (const slot of collectShrinkableSlots(clean)) {
      serialized = shrinkSlotBinary(clean, slot, limit, dropMetaFirst);
      if (serialized.length <= limit) return serialized;
    }

    if (isPlainObject(clean.data)) {
      serialized = dropNonProtectedKeys(clean.data, PROTECTED_DATA_KEYS, clean, limit, 'sample');
      if (serialized.length <= limit) return serialized;
    }
  }
  serialized = dropNonProtectedKeys(clean, PROTECTED_TOP_KEYS, clean, limit);
  if (serialized.length <= limit) return serialized;

  for (const tighterChars of [120, 48]) {
    clean = tightenNestedArrays(sanitizeNode(clean, tighterChars, null, tighterChars), 2);
    serialized = JSON.stringify(clean);
    if (serialized.length <= limit) return serialized;
  }
  return serialized;
}

export function boundJson(value: unknown, maxChars: number = 1800): string {
  const numChars = Number(maxChars);
  const limit = Number.isFinite(numChars) ? Math.max(0, numChars) : 1800;
  if (value && typeof value === 'object') {
    return fitJsonObject(value, limit);
  }
  const raw =
    typeof value === 'string'
      ? value
      : typeof value === 'bigint'
        ? JSON.stringify(String(value))
        : (JSON.stringify(value) ?? String(value));
  if (raw.length <= limit) return raw;
  return (
    `${raw.slice(0, limit)}\n`
    + `[已按上下文预算截断：共 ${raw.length} 字符，仅展示前 ${limit} 字符]`
  );
}
