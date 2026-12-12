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
  return { task: [7200, 14400, 28800][index], page: [3600, 7200, 14400][index], rows: [3, 5, 8][index] };
}
