// DSH owns compaction. Limit only the model-facing projection of each tool call across 128K / 256K / 1M tiers.
export const BUDGET_TIERS = Object.freeze({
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

const TIER_ORDER = Object.freeze(['128k', '256k', '1m']);

export function resolveBudgetTier(windowOrTier) {
  if (typeof windowOrTier === 'string') {
    const key = windowOrTier.trim().toLowerCase();
    if (Object.hasOwn(BUDGET_TIERS, key)) return key;
    const parsed = Number(key);
    if (Number.isFinite(parsed) && parsed > 0) return resolveBudgetTier(parsed);
    return '128k';
  }
  const win = Number(windowOrTier) || 128_000;
  if (win >= 1_000_000) return '1m';
  if (win >= 256_000) return '256k';
  return '128k';
}

export function simulateBudgetTier(windowOrTier, { usedTokens = 0 } = {}) {
  const nominalKey = resolveBudgetTier(windowOrTier);
  const nominal = BUDGET_TIERS[nominalKey];
  const win =
    typeof windowOrTier === 'number' && Number.isFinite(windowOrTier) && windowOrTier > 0
      ? windowOrTier
      : nominal.contextWindow;
  const degraded = Number(usedTokens) >= win * 0.7;
  const effectiveKey = degraded ? TIER_ORDER[0] : nominalKey;
  const effective = BUDGET_TIERS[effectiveKey];
  return {
    ...effective,
    nominalTier: nominalKey,
    degraded,
    contextWindow: win,
  };
}

export function contextBudget(agent, ctx) {
  const session = agent?.session;
  let window = 128_000;
  let used = 0;
  try {
    window = Number(session?.requestContext?.()?.contextWindow) || window;
    used = Number(ctx?.get?.('tokenMeter')?.measure(session)?.totalTokens) || 0;
  } catch {
    // Older hosts may expose neither the meter nor request context.
  }
  return simulateBudgetTier(window, { usedTokens: used });
}

export function truncateText(value, maxChars = 160) {
  if (typeof value !== 'string') return value;
  return value.length > maxChars ? `${value.slice(0, maxChars)}…` : value;
}

export function boundItems(list, maxItems = 5, mapItem = (item) => item) {
  if (!Array.isArray(list)) return { items: [], total: 0, omitted: 0 };
  const limit = Math.max(0, Number(maxItems) || 0);
  const sliced = list.slice(0, limit).map(mapItem);
  return {
    items: sliced,
    total: list.length,
    omitted: Math.max(0, list.length - sliced.length),
  };
}

export function boundJson(value, maxChars = 1800) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  if (raw.length <= maxChars) return raw;
  return (
    `${raw.slice(0, maxChars)}\n`
    + `[已按上下文预算截断：共 ${raw.length} 字符，仅展示前 ${maxChars} 字符]`
  );
}
