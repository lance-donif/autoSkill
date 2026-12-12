// Applies the dashboard's "DSH 压缩优化" choice to the host's compaction row through the host's own config editor.
// DSH starts compacting at min(0.8 * window, window - output reserve - headroomTokens). Its 65,536 default headroom
// leaves a 128K model with a 32K output reserve about 29K tokens, which the base prompt alone nearly fills, so the
// host then compacts on every step. Each tier names the model's context window and sets a headroom that fits it.
import { isDeepStrictEqual } from 'node:util';
import { boundJson } from './context-budget.mjs';
import { extractLifecycleState, LIFECYCLE_FIELDS, mergeLifecycleState } from './host-journal.mjs';

export const COMPACTION_ROW = 'compaction-basic';
export const COMPACTION_TIERS = Object.freeze({
  '128k': Object.freeze({ headroomTokens: 16_384, maxTokens: 8_192 }),
  '256k': Object.freeze({ headroomTokens: 32_768, maxTokens: 16_384 }),
  '1m': Object.freeze({ headroomTokens: 65_536, maxTokens: 32_768 }),
});
export const LIFECYCLE_CHECKPOINT_FIELDS = LIFECYCLE_FIELDS;
const OWN_FIELDS = Object.freeze(['headroomTokens', 'maxTokens']);

const PRESET_REASON = '这个版本的 DSH 把自动压缩放在会话预设里，这个开关改不到；什么时候压缩由 DSH 里模型配置的上下文窗口决定（把窗口填成模型的真实大小即可）。页面内容上限仍按这里选的档位生效';

const writtenByTier = (config) => Object.values(COMPACTION_TIERS).some((tier) => OWN_FIELDS.every((key) => config[key] === tier[key]));

/** Build a compact lifecycle checkpoint preserved across DSH context compaction. */
export function compactionCheckpoint(source, saved = null) {
  const incoming = extractLifecycleState(source);
  const merged = mergeLifecycleState(saved, incoming);
  if (!merged) return null;
  const checkpoint = {};
  for (const field of LIFECYCLE_CHECKPOINT_FIELDS) {
    if (merged[field] !== undefined && merged[field] !== null) checkpoint[field] = merged[field];
  }
  return Object.keys(checkpoint).length ? checkpoint : null;
}

/** Format the bounded recovery line re-injected when host compaction drops prior turns. */
export function formatCompactionRecovery(checkpoint, maxChars = 1200) {
  if (!checkpoint || typeof checkpoint !== 'object' || !Object.keys(checkpoint).length) return '';
  return '\n[压缩恢复状态] ' + boundJson(checkpoint, maxChars);
}

/** Next raw config for the compaction row; switching off removes only a pair of values one of the tiers wrote. */
export function nextCompactionConfig(current, choice) {
  const next = { ...(current ?? {}) };
  const tier = choice?.enabled === true ? COMPACTION_TIERS[choice.tier] : null;
  if (tier) return Object.assign(next, tier);
  if (writtenByTier(next)) for (const key of OWN_FIELDS) Reflect.deleteProperty(next, key);
  return next;
}

/** One attempt to bring the host's compaction row in line with the choice; the outcome is reported, never thrown. */
export async function applyCompactionChoice(ctx, choice) {
  const wanted = { enabled: choice?.enabled === true && Boolean(COMPACTION_TIERS[choice?.tier]), tier: choice?.tier ?? null };
  try {
    const editor = ctx.get?.('configEditor');
    if (!editor) return { ok: false, ...wanted, reason: '当前 DSH 没有提供配置编辑服务' };
    const entry = editor.entries().find((row) => row.options?.id === COMPACTION_ROW);
    if (!entry) return { ok: false, ...wanted, reason: '当前 DSH 没有启用自动压缩（compaction-basic）' };
    // Desktop DSH ships this row switched off and runs compaction from each session's preset, which the editor cannot reach.
    if (entry.options?.disabled === true || (Object.hasOwn(entry, 'fiber') && entry.fiber === undefined)) {
      return { ok: false, ...wanted, final: true, reason: PRESET_REASON };
    }
    const current = entry.options.config ?? {};
    if (!isDeepStrictEqual(nextCompactionConfig(current, choice), current)) {
      await editor.edit(entry, (latest) => nextCompactionConfig(latest, choice));
    }
    return { ok: true, ...wanted, reason: null };
  } catch (error) {
    const message = String(error?.message ?? error);
    // The editor refuses a row that is not running; that is the same switched-off row, seen one step later.
    if (/no longer available/i.test(message)) return { ok: false, ...wanted, final: true, reason: PRESET_REASON };
    return { ok: false, ...wanted, reason: message.slice(0, 200) };
  }
}

/** Follow the dashboard setting for the lifetime of the plugin: read it every few seconds, apply a change once. */
export function attachCompactionTuning(ctx, spec, { intervalMs = 5000, fetch: request = globalThis.fetch } = {}) {
  let handled = null;
  let failures = 0;
  let running = null;
  const json = { 'Content-Type': 'application/json' };
  const run = async () => {
    try {
      const response = await request(spec.origin + '/api/settings', { signal: AbortSignal.timeout(3000) });
      if (!response.ok) return;
      const choice = (await response.json()).dsh_compaction ?? {};
      const signature = JSON.stringify([choice.enabled === true, choice.tier ?? null]);
      if (signature === handled) return;
      // An untouched dashboard must never clear an identical preset configured by the host.
      if (handled === null && !choice.enabled) { handled = signature; return; }
      const outcome = await applyCompactionChoice(ctx, choice);
      failures = outcome.ok ? 0 : failures + 1;
      // A row that is still loading at start-up deserves a few more tries; after that the reason stands until the choice changes.
      if (outcome.ok || outcome.final || failures >= 3) { handled = signature; failures = 0; }
      await request(spec.origin + '/api/host/compaction-state', { method: 'POST', headers: json, body: JSON.stringify(outcome),
        signal: AbortSignal.timeout(3000) });
    } catch { /* the dashboard is restarting; the next tick reads it again */ }
  };
  // One read at a time; a caller arriving mid-read waits for that read instead of starting another.
  const tick = () => {
    running ??= run().finally(() => { running = null; });
    return running;
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  void tick();
  const stop = () => clearInterval(timer);
  if (typeof ctx.effect === 'function') ctx.effect(() => stop, 'autoskill: compaction tuning');
  return { tick, stop };
}
