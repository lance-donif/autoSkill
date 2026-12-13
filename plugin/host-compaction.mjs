// Applies the dashboard's "DSH 压缩优化" choice to the host's compaction row and builds stage-minimal
// compaction recovery checkpoints across 128K / 256K / 1M context budgets.
import { isDeepStrictEqual } from 'node:util';
import { BUDGET_TIERS, boundJson, resolveBudgetTier, truncateText } from './context-budget.mjs';
import { extractLifecycleState, LIFECYCLE_FIELDS, mergeLifecycleState } from './host-journal.mjs';

export const COMPACTION_ROW = 'compaction-basic';
export const COMPACTION_TIERS = Object.freeze({
  '128k': Object.freeze({ headroomTokens: 16_384, maxTokens: 8_192 }),
  '256k': Object.freeze({ headroomTokens: 32_768, maxTokens: 16_384 }),
  '1m': Object.freeze({ headroomTokens: 65_536, maxTokens: 32_768 }),
});
export const LIFECYCLE_CHECKPOINT_FIELDS = Object.freeze([
  'project_id',
  'task_id',
  ...LIFECYCLE_FIELDS,
  'frozen_case_ids',
  'frozen_cases_total',
  'failed_cases',
  'failed_cases_total',
  'write_receipts',
  'write_receipts_total',
]);
const OWN_FIELDS = Object.freeze(['headroomTokens', 'maxTokens']);

const PRESET_REASON =
  '这个版本的 DSH 把自动压缩放在会话预设里，这个开关改不到；什么时候压缩由 DSH 里模型配置的上下文窗口决定（把窗口填成模型的真实大小即可）。页面内容上限仍按这里选的档位生效';

const MUTATING_WRITE_OPERATIONS = new Set([
  'design.append',
  'design.review',
  'case.submit',
  'plan.write',
  'plan.append',
  'scope.set',
  'run.start',
  'report.build',
]);

const CORE_PROJECTION_KEYS = Object.freeze([
  'project_id',
  'task_id',
  'phase',
  'design_version',
  'design_hash',
]);
const OPTIONAL_PROJECTION_KEYS = Object.freeze([
  'active_case_id',
  'coverage_summary',
  'next_pending_feature',
]);

const writtenByTier = (config) =>
  Object.values(COMPACTION_TIERS).some((tier) =>
    OWN_FIELDS.every((key) => config[key] === tier[key]),
  );

function cleanStr(val) {
  return typeof val === 'string' ? val.trim() : '';
}

function candidateObjects(source) {
  if (!source || typeof source !== 'object') return [];
  const data = source.data && typeof source.data === 'object' ? source.data : null;
  return [
    source.lifecycle,
    data?.lifecycle,
    data?.design,
    source.design,
    source.identity,
    source.binding,
    data,
    source,
  ].filter((item) => item && typeof item === 'object');
}

function extractTaskId(source) {
  for (const obj of candidateObjects(source)) {
    const val =
      cleanStr(obj.task_id)
      || cleanStr(obj.task_session_id)
      || cleanStr(obj.session_id)
      || cleanStr(obj.session);
    if (val) return truncateText(val, 120);
  }
  return null;
}

function normalizeCaseIdList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const entry of rawList) {
    const id =
      typeof entry === 'string'
        ? cleanStr(entry)
        : entry && typeof entry === 'object'
          ? cleanStr(entry.case_id ?? entry.id)
          : '';
    if (id && !out.includes(id)) out.push(truncateText(id, 80));
  }
  return out;
}

function extractFrozenCaseIds(source) {
  const collected = [];
  for (const obj of candidateObjects(source)) {
    const candidates = [
      obj.frozen_case_ids,
      obj.frozen_cases,
      Array.isArray(obj.cases) ? obj.cases : null,
    ];
    for (const list of candidates) {
      for (const id of normalizeCaseIdList(list)) {
        if (!collected.includes(id)) collected.push(id);
      }
    }
  }
  return collected;
}

function normalizeFailedEntry(entry) {
  if (typeof entry === 'string') {
    const id = cleanStr(entry);
    return id ? { case_id: truncateText(id, 80) } : null;
  }
  if (!entry || typeof entry !== 'object') return null;
  const id = cleanStr(entry.case_id ?? entry.id);
  if (!id) return null;
  const reason = cleanStr(entry.reason ?? entry.actual ?? entry.error);
  return {
    case_id: truncateText(id, 80),
    ...(reason ? { reason: truncateText(reason, 120) } : {}),
  };
}

function extractFailedCases(source) {
  const byId = new Map();
  for (const obj of candidateObjects(source)) {
    for (const list of [obj.failed_cases, obj.failures]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const norm = normalizeFailedEntry(item);
        if (norm && !byId.has(norm.case_id)) byId.set(norm.case_id, norm);
      }
    }
  }
  return [...byId.values()];
}

function normalizeReceiptEntry(entry) {
  if (typeof entry === 'string') {
    const key = cleanStr(entry);
    return key ? { key: truncateText(key, 100) } : null;
  }
  if (!entry || typeof entry !== 'object') return null;
  const key = cleanStr(entry.key ?? entry.request_id ?? entry.idempotency_key);
  if (!key) return null;
  const op = cleanStr(entry.operation ?? entry.op);
  return {
    key: truncateText(key, 100),
    ...(op ? { op: truncateText(op, 60) } : {}),
  };
}

function extractDirectOperationReceipt(source) {
  if (!source || typeof source !== 'object') return null;
  const reqId = cleanStr(source.request_id);
  const op = cleanStr(source.operation);
  if (!reqId || !MUTATING_WRITE_OPERATIONS.has(op) || source.request_state === 'failed') {
    return null;
  }
  return normalizeReceiptEntry({ request_id: reqId, operation: op });
}

function extractWriteReceipts(source) {
  const byKey = new Map();
  for (const obj of candidateObjects(source)) {
    for (const list of [obj.write_receipts, obj.sent_write_receipts, obj.idempotency_receipts]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const norm = normalizeReceiptEntry(item);
        if (norm && !byKey.has(norm.key)) byKey.set(norm.key, norm);
      }
    }
  }
  const direct = extractDirectOperationReceipt(source);
  if (direct && !byKey.has(direct.key)) byKey.set(direct.key, direct);
  return [...byKey.values()];
}

function mergeDistinctStrings(prev = [], next = []) {
  const set = new Set([...(Array.isArray(prev) ? prev : []), ...(Array.isArray(next) ? next : [])]);
  return [...set];
}

function mergeByKey(keyField, prev = [], next = [], removedKeys = new Set()) {
  const map = new Map();
  for (const item of Array.isArray(prev) ? prev : []) {
    if (item?.[keyField] && !removedKeys.has(item[keyField])) map.set(item[keyField], item);
  }
  for (const item of Array.isArray(next) ? next : []) {
    if (item?.[keyField] && !removedKeys.has(item[keyField])) {
      map.set(item[keyField], { ...map.get(item[keyField]), ...item });
    }
  }
  return [...map.values()];
}

function isSameScope(saved, incomingProjectId, incomingTaskId) {
  if (!saved || typeof saved !== 'object') return false;
  if (incomingProjectId && saved.project_id && incomingProjectId !== saved.project_id) return false;
  if (incomingTaskId && saved.task_id && incomingTaskId !== saved.task_id) return false;
  return true;
}

function resolveIncomingProjectId(source, incomingBase) {
  return (
    cleanStr(incomingBase?.project_id)
    || cleanStr(source?.project_id)
    || cleanStr(source?.identity?.project_id)
    || cleanStr(source?.binding?.project_id)
    || null
  );
}

function pickCheckpointFields(merged) {
  const checkpoint = {};
  for (const field of LIFECYCLE_CHECKPOINT_FIELDS) {
    if (merged[field] !== undefined && merged[field] !== null) checkpoint[field] = merged[field];
  }
  return Object.keys(checkpoint).length ? checkpoint : null;
}

/** Build a compact lifecycle checkpoint preserved across DSH context compaction. */
export function compactionCheckpoint(source, saved = null) {
  const incomingBase = extractLifecycleState(source);
  const incomingProjectId = resolveIncomingProjectId(source, incomingBase);
  const incomingTaskId = extractTaskId(source);
  const prior = isSameScope(saved, incomingProjectId, incomingTaskId) ? saved : null;
  const merged = mergeLifecycleState(prior, incomingBase) || (prior ? { ...prior } : {});

  if (incomingProjectId) merged.project_id = incomingProjectId;
  if (incomingTaskId) merged.task_id = incomingTaskId;
  else if (prior?.task_id) merged.task_id = prior.task_id;

  const frozenIds = mergeDistinctStrings(prior?.frozen_case_ids, extractFrozenCaseIds(source));
  if (frozenIds.length) {
    merged.frozen_case_ids = frozenIds;
    merged.frozen_cases_total = Math.max(frozenIds.length, Number(prior?.frozen_cases_total) || 0);
  }

  const resolvedSet = new Set(
    normalizeCaseIdList(source?.resolved_case_ids ?? source?.passed_case_ids ?? []),
  );
  const failedCases = mergeByKey(
    'case_id',
    prior?.failed_cases,
    extractFailedCases(source),
    resolvedSet,
  );
  if (failedCases.length) {
    merged.failed_cases = failedCases;
    merged.failed_cases_total = failedCases.length;
  } else {
    Reflect.deleteProperty(merged, 'failed_cases');
    Reflect.deleteProperty(merged, 'failed_cases_total');
  }

  const receipts = mergeByKey('key', prior?.write_receipts, extractWriteReceipts(source));
  if (receipts.length) {
    merged.write_receipts = receipts;
    merged.write_receipts_total = Math.max(receipts.length, Number(prior?.write_receipts_total) || 0);
  }

  return pickCheckpointFields(merged);
}

const STAGE_ALLOWED_OPTIONAL = Object.freeze({
  INITIALIZED: new Set(['next_pending_feature']),
  DISCOVERING: new Set(['next_pending_feature']),
  DESIGNING: new Set(['next_pending_feature']),
  REVIEWING: new Set(['next_pending_feature']),
  READY: new Set(['active_case_id', 'next_pending_feature']),
  EXECUTING: new Set(['active_case_id', 'coverage_summary', 'next_pending_feature']),
  VERIFYING: new Set(['active_case_id', 'coverage_summary', 'next_pending_feature']),
  AUDITING: new Set(['coverage_summary']),
  COMPLETED: new Set(['coverage_summary']),
});

function copyBoundedListField(projected, checkpoint, listKey, totalKey, limit, fromEnd = false) {
  const list = checkpoint[listKey];
  if (!Array.isArray(list) || !list.length) return;
  projected[listKey] = fromEnd ? list.slice(-limit) : list.slice(0, limit);
  projected[totalKey] = checkpoint[totalKey] ?? list.length;
}

/** Project only the minimal checkpoint information required by the current lifecycle phase and tier budget. */
export function projectCheckpointForPhase(checkpoint, { tier = '256k', phase = null } = {}) {
  if (!checkpoint || typeof checkpoint !== 'object') return null;
  const budget = BUDGET_TIERS[resolveBudgetTier(tier)];
  const effectivePhase = cleanStr(phase || checkpoint.phase).toUpperCase();
  const stageOptional = STAGE_ALLOWED_OPTIONAL[effectivePhase] ?? STAGE_ALLOWED_OPTIONAL.EXECUTING;

  const projected = {};
  for (const key of CORE_PROJECTION_KEYS) {
    if (checkpoint[key] !== undefined && checkpoint[key] !== null) projected[key] = checkpoint[key];
  }
  for (const optKey of OPTIONAL_PROJECTION_KEYS) {
    if (stageOptional.has(optKey) && checkpoint[optKey] !== undefined && checkpoint[optKey] !== null) {
      projected[optKey] = checkpoint[optKey];
    }
  }
  copyBoundedListField(projected, checkpoint, 'frozen_case_ids', 'frozen_cases_total', budget.frozenCases);
  copyBoundedListField(projected, checkpoint, 'failed_cases', 'failed_cases_total', budget.failedCases);
  copyBoundedListField(projected, checkpoint, 'write_receipts', 'write_receipts_total', budget.receipts, true);
  return Object.keys(projected).length ? projected : null;
}

function fitCheckpointToBudget(checkpoint, maxChars) {
  let candidate = { ...checkpoint };
  if (JSON.stringify(candidate).length <= maxChars) return candidate;
  for (const cap of [6, 3, 2]) {
    candidate = {
      ...candidate,
      ...(Array.isArray(candidate.frozen_case_ids)
        ? { frozen_case_ids: candidate.frozen_case_ids.slice(0, cap) }
        : {}),
      ...(Array.isArray(candidate.failed_cases)
        ? { failed_cases: candidate.failed_cases.slice(0, cap) }
        : {}),
      ...(Array.isArray(candidate.write_receipts)
        ? { write_receipts: candidate.write_receipts.slice(-cap) }
        : {}),
    };
    if (JSON.stringify(candidate).length <= maxChars) return candidate;
  }
  return candidate;
}

/** Format the bounded recovery line re-injected when host compaction drops prior turns. */
export function formatCompactionRecovery(checkpoint, maxChars = 1200) {
  if (!checkpoint || typeof checkpoint !== 'object' || !Object.keys(checkpoint).length) return '';
  const fitted = fitCheckpointToBudget(checkpoint, Math.max(240, maxChars - 24));
  return `\n[压缩恢复状态] ${boundJson(fitted, maxChars)}`;
}

/** Simulate multi-turn accumulation + compaction + minimal phase projection under 128K / 256K / 1M budget tiers. */
export function simulateCompactionRecovery(eventsOrSource, { tier = '128k' } = {}) {
  const tierKey = resolveBudgetTier(tier);
  const budget = BUDGET_TIERS[tierKey];
  const steps = Array.isArray(eventsOrSource) ? eventsOrSource : [eventsOrSource];
  let saved = null;
  for (const step of steps) {
    saved = compactionCheckpoint(step, saved);
  }
  const projected = projectCheckpointForPhase(saved, { tier: tierKey });
  const recoveryText = formatCompactionRecovery(projected, Math.min(budget.summary, 1800));
  return {
    tier: tierKey,
    budget,
    fullCheckpoint: saved,
    projected,
    recoveryText,
  };
}

/** Next raw config for the compaction row; switching off removes only a pair of values one of the tiers wrote. */
export function nextCompactionConfig(current, choice) {
  const next = { ...(current ?? {}) };
  const tier = choice?.enabled === true ? COMPACTION_TIERS[choice.tier] : null;
  if (tier) return Object.assign(next, tier);
  if (writtenByTier(next)) {
    for (const key of OWN_FIELDS) Reflect.deleteProperty(next, key);
  }
  return next;
}

function checkCompactionEntryReady(editor) {
  if (!editor) return { reason: '当前 DSH 没有提供配置编辑服务' };
  const entry = editor.entries().find((row) => row.options?.id === COMPACTION_ROW);
  if (!entry) return { reason: '当前 DSH 没有启用自动压缩（compaction-basic）' };
  if (entry.options?.disabled === true || (Object.hasOwn(entry, 'fiber') && entry.fiber === undefined)) {
    return { final: true, reason: PRESET_REASON };
  }
  return { entry };
}

/** One attempt to bring the host's compaction row in line with the choice; the outcome is reported, never thrown. */
export async function applyCompactionChoice(ctx, choice) {
  const wanted = {
    enabled: choice?.enabled === true && Boolean(COMPACTION_TIERS[choice?.tier]),
    tier: choice?.tier ?? null,
  };
  try {
    const check = checkCompactionEntryReady(ctx.get?.('configEditor'));
    if (!check.entry) {
      return { ok: false, ...wanted, ...(check.final ? { final: true } : {}), reason: check.reason };
    }
    const current = check.entry.options.config ?? {};
    if (!isDeepStrictEqual(nextCompactionConfig(current, choice), current)) {
      await ctx.get('configEditor').edit(check.entry, (latest) => nextCompactionConfig(latest, choice));
    }
    return { ok: true, ...wanted, reason: null };
  } catch (error) {
    const message = String(error?.message ?? error);
    if (/no longer available/i.test(message)) {
      return { ok: false, ...wanted, final: true, reason: PRESET_REASON };
    }
    return { ok: false, ...wanted, reason: message.slice(0, 200) };
  }
}

/** Follow the dashboard setting for the lifetime of the plugin: read it every few seconds, apply a change once. */
export function attachCompactionTuning(
  ctx,
  spec,
  { intervalMs = 5000, fetch: request = globalThis.fetch } = {},
) {
  let handled = null;
  let failures = 0;
  let running = null;
  const json = { 'Content-Type': 'application/json' };
  const run = async () => {
    try {
      const response = await request(`${spec.origin}/api/settings`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) return;
      const choice = (await response.json()).dsh_compaction ?? {};
      const signature = JSON.stringify([choice.enabled === true, choice.tier ?? null]);
      if (signature === handled) return;
      if (handled === null && !choice.enabled) {
        handled = signature;
        return;
      }
      const outcome = await applyCompactionChoice(ctx, choice);
      failures = outcome.ok ? 0 : failures + 1;
      if (outcome.ok || outcome.final || failures >= 3) {
        handled = signature;
        failures = 0;
      }
      await request(`${spec.origin}/api/host/compaction-state`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify(outcome),
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      // The dashboard is restarting; the next tick reads it again.
    }
  };
  const tick = () => {
    running ??= run().finally(() => {
      running = null;
    });
    return running;
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  void tick();
  const stop = () => clearInterval(timer);
  if (typeof ctx.effect === 'function') ctx.effect(() => stop, 'autoskill: compaction tuning');
  return { tick, stop };
}
