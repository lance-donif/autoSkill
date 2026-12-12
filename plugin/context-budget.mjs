// DSH owns compaction. Limit only the model-facing projection of this tool call.
export function contextBudget(agent, ctx) {
  const session = agent?.session;
  let window = 128000;
  let used = 0;
  try {
    window = Number(session?.requestContext?.()?.contextWindow) || window;
    used = Number(ctx?.get?.('tokenMeter')?.measure(session)?.totalTokens) || 0;
  } catch { /* Older hosts may expose neither the meter nor request context. */ }
  const tier = window >= 1000000 ? 2 : window >= 256000 ? 1 : 0;
  const index = used >= window * 0.7 ? 0 : tier;
  return {
    task: [7200, 14400, 28800][index],
    page: [3600, 7200, 14400][index],
    rows: [3, 5, 8][index],
    summary: [1800, 3200, 4800][index],
    items: [5, 8, 12][index],
  };
}

export function truncateText(value, maxChars = 160) {
  if (typeof value !== 'string') return value;
  return value.length > maxChars ? value.slice(0, maxChars) + '…' : value;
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
  return raw.slice(0, maxChars) + '\n[已按上下文预算截断：共 ' + raw.length + ' 字符，仅展示前 ' + maxChars + ' 字符]';
}
