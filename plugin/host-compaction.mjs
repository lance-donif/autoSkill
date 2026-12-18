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
  'binding_id',
  'agent_id',
  'goal',
  ...LIFECYCLE_FIELDS,
  'remaining_gaps_counts',
  'pending_unknown_writes',
  'next_action',
  'frozen_case_ids',
  'frozen_cases_total',
  'failed_cases',
  'failed_cases_total',
  'write_receipts',
  'write_receipts_total',
  'site_quirks',
]);
const OWN_FIELDS = Object.freeze(['headroomTokens', 'maxTokens']);

const PRESET_REASON =
  '这个版本的 DSH 把自动压缩放在会话预设里，这个开关改不到；什么时候压缩由 DSH 里模型配置的上下文窗口决定（把窗口填成模型的真实大小即可）。页面内容上限仍按这里选的档位生效';

const MUTATING_WRITE_OPERATIONS = new Set([
  'binding.put',
  'binding.select',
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
  'binding_id',
  'agent_id',
  'goal',
  'phase',
  'design_version',
  'design_hash',
  'remaining_gaps_counts',
  'next_action',
  'site_quirks',
]);
const OPTIONAL_PROJECTION_KEYS = Object.freeze([
  'active_case_id',
  'coverage_summary',
  'next_pending_feature',
]);

const GOAL_OVERRIDE_OPS = new Set(['scope.set', 'plan.write', 'binding.put']);
const NON_RESOLVED_VERDICTS = new Set(['bug', 'needs_fix', 'redo', 'blocked']);
const RECOVERY_PREFIX = '\n[压缩恢复状态] ';

const writtenByTier = (config) =>
  Object.values(COMPACTION_TIERS).some((tier) =>
    OWN_FIELDS.every((key) => config[key] === tier[key]),
  );

function cleanStr(val) {
  return typeof val === 'string' ? val.trim() : '';
}

function capGoal(val) {
  const s = cleanStr(val);
  if (!s) return null;
  return s.length <= 120 ? s : `${s.slice(0, 119)}…`;
}

function candidateObjects(source) {
  if (!source || typeof source !== 'object') return [];
  const data = source.data && typeof source.data === 'object' ? source.data : null;
  return [
    source.lifecycle,
    data?.lifecycle,
    data?.step_status,
    source._step_status,
    source.step_status,
    data?.design,
    source.design,
    source.identity,
    source.binding,
    data?.binding,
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

function extractBindingId(source) {
  const direct =
    cleanStr(source?.binding_id)
    || cleanStr(source?.identity?.binding_id)
    || cleanStr(source?.binding?.id)
    || cleanStr(source?.binding?.binding_id)
    || cleanStr(source?.data?.binding?.id)
    || cleanStr(source?.data?.binding?.binding_id)
    || cleanStr(source?.data?.selection?.binding_id)
    || cleanStr(source?.selection?.binding_id);
  return direct ? truncateText(direct, 120) : null;
}

function extractAgentId(source) {
  const direct =
    cleanStr(source?.agent_id)
    || cleanStr(source?.identity?.agent_id)
    || cleanStr(source?.data?.agent_id);
  return direct ? truncateText(direct, 120) : null;
}

function extractGoal(source, priorGoal = null) {
  const data = source?.data && typeof source.data === 'object' ? source.data : null;
  const primaryCandidates = [
    source?.goal,
    data?.goal,
    source?.scope?.title,
    data?.scope?.title,
    source?._step_status?.scope?.title,
    data?.step_status?.scope?.title,
    source?.binding?.label,
    data?.binding?.label,
  ];
  for (const raw of primaryCandidates) {
    const text = cleanStr(raw);
    if (!text) continue;
    if (priorGoal && text.startsWith('Auto-bound ')) continue;
    return capGoal(text);
  }
  const op = cleanStr(source?.operation);
  if (!priorGoal || GOAL_OVERRIDE_OPS.has(op)) {
    const payload = source?.payload && typeof source.payload === 'object' ? source.payload : null;
    for (const raw of [payload?.goal, payload?.requirement, payload?.label, payload?.title, source?.title]) {
      const capped = capGoal(raw);
      if (capped) return capped;
    }
  }
  return priorGoal ? capGoal(priorGoal) : null;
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
  const status = cleanStr(entry.status);
  return {
    case_id: truncateText(id, 80),
    ...(status && status !== 'Fail' ? { status: truncateText(status, 32) } : {}),
    ...(reason ? { reason: truncateText(reason, 120) } : {}),
  };
}

function collectRunResultFailures(obj, byId) {
  for (const rows of [obj.results, obj.blocked_cases]) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!row || typeof row !== 'object' || row.prerequisite) continue;
      const st = cleanStr(row.status);
      if (st && st !== 'Fail' && st !== 'Blocked' && rows === obj.results) continue;
      const norm = normalizeFailedEntry(row);
      if (norm && !byId.has(norm.case_id)) byId.set(norm.case_id, norm);
    }
  }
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
    collectRunResultFailures(obj, byId);
  }
  return [...byId.values()];
}

function collectPassedFromRuns(obj, out, excluded) {
  const push = (cid) => {
    const clean = cleanStr(cid);
    if (clean && !excluded.has(clean) && !out.includes(clean)) out.push(truncateText(clean, 80));
  };
  if (Array.isArray(obj.results)) {
    for (const row of obj.results) {
      if (row && typeof row === 'object' && !row.prerequisite && row.status === 'Pass') {
        push(row.case_id);
      }
    }
  }
  if (Array.isArray(obj.runs)) {
    for (const run of obj.runs) {
      if (!Array.isArray(run?.results)) continue;
      for (const row of run.results) {
        if (row && typeof row === 'object' && !row.prerequisite && row.status === 'Pass') {
          push(row.case_id);
        }
      }
    }
  }
}

function extractResolvedCaseIds(source, incomingFailedIds = new Set()) {
  const data = source?.data && typeof source.data === 'object' ? source.data : null;
  const verdictKind = cleanStr(data?.verdict?.result ?? source?.verdict?.result);
  if (verdictKind && NON_RESOLVED_VERDICTS.has(verdictKind)) return [];

  const unpublished = new Set([
    ...Object.keys((data?.unpublished && typeof data.unpublished === 'object' ? data.unpublished : null) ?? {}),
    ...Object.keys((source?.unpublished && typeof source.unpublished === 'object' ? source.unpublished : null) ?? {}),
    ...incomingFailedIds,
  ]);
  const out = [];
  const addList = (list) => {
    for (const id of normalizeCaseIdList(list)) {
      if (!unpublished.has(id) && !out.includes(id)) out.push(id);
    }
  };
  for (const obj of [source, data]) {
    if (!obj || typeof obj !== 'object') continue;
    addList(obj.resolved_case_ids);
    addList(obj.published_ids);
    addList(obj.passed_case_ids);
    collectPassedFromRuns(obj, out, unpublished);
  }
  return out;
}

function countPriorityBucket(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, Math.trunc(val));
  if (Array.isArray(val)) return val.length;
  return undefined;
}

function tallyGapArray(items) {
  let [p0, p1, p2] = [0, 0, 0];
  for (const item of items) {
    const prio = cleanStr(item?.priority).toUpperCase();
    if (prio === 'P0') p0 += 1;
    else if (prio === 'P1') p1 += 1;
    else if (prio === 'P2') p2 += 1;
  }
  return { total: items.length, P0: p0, P1: p1, P2: p2 };
}

function countsFromGapsObject(gaps) {
  const countsSrc =
    gaps.by_priority_counts && typeof gaps.by_priority_counts === 'object'
      ? gaps.by_priority_counts
      : gaps.by_priority && typeof gaps.by_priority === 'object'
        ? gaps.by_priority
        : null;
  const items = Array.isArray(gaps.items) ? gaps.items : null;
  const rawP0 = countsSrc ? countPriorityBucket(countsSrc.P0 ?? countsSrc.p0) : undefined;
  const rawP1 = countsSrc ? countPriorityBucket(countsSrc.P1 ?? countsSrc.p1) : undefined;
  const rawP2 = countsSrc ? countPriorityBucket(countsSrc.P2 ?? countsSrc.p2) : undefined;
  if (rawP0 === undefined && rawP1 === undefined && rawP2 === undefined && items) {
    const tallied = tallyGapArray(items);
    const total = countPriorityBucket(gaps.total ?? gaps.count) ?? tallied.total;
    return { ...tallied, total };
  }
  const p0 = rawP0 ?? 0;
  const p1 = rawP1 ?? 0;
  const p2 = rawP2 ?? 0;
  const total = countPriorityBucket(gaps.total ?? gaps.count) ?? (items ? items.length : p0 + p1 + p2);
  return { total, P0: p0, P1: p1, P2: p2 };
}

function extractRemainingGapsCounts(source) {
  for (const obj of candidateObjects(source)) {
    const direct = obj.remaining_gaps_counts;
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      const p0 = countPriorityBucket(direct.P0 ?? direct.p0) ?? 0;
      const p1 = countPriorityBucket(direct.P1 ?? direct.p1) ?? 0;
      const p2 = countPriorityBucket(direct.P2 ?? direct.p2) ?? 0;
      const total = countPriorityBucket(direct.total) ?? p0 + p1 + p2;
      return { total, P0: p0, P1: p1, P2: p2 };
    }
    const gaps = obj.gaps;
    if (Array.isArray(gaps)) return tallyGapArray(gaps);
    if (gaps && typeof gaps === 'object') return countsFromGapsObject(gaps);
  }
  return null;
}

function normalizeUnknownWriteEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const reqId = cleanStr(entry.request_id ?? entry.key ?? entry.idempotency_key);
  const op = cleanStr(entry.operation ?? entry.op);
  if (!reqId || !op) return null;
  const at = cleanStr(entry.at ?? entry.timestamp) || new Date().toISOString();
  return {
    request_id: truncateText(reqId, 100),
    operation: truncateText(op, 60),
    at: truncateText(at, 40),
  };
}

function extractPendingUnknownWrites(source) {
  const byId = new Map();
  for (const obj of [source, source?.lifecycle, source?.data]) {
    if (!obj || typeof obj !== 'object' || !Array.isArray(obj.pending_unknown_writes)) continue;
    for (const item of obj.pending_unknown_writes) {
      const norm = normalizeUnknownWriteEntry(item);
      if (norm && !byId.has(norm.request_id)) byId.set(norm.request_id, norm);
    }
  }
  if (
    source?.request_state === 'unknown'
    && cleanStr(source.request_id)
    && MUTATING_WRITE_OPERATIONS.has(cleanStr(source.operation))
  ) {
    const direct = normalizeUnknownWriteEntry({
      request_id: source.request_id,
      operation: source.operation,
      at: source.at,
    });
    if (direct && !byId.has(direct.request_id)) byId.set(direct.request_id, direct);
  }
  return [...byId.values()];
}

function extractResolvedUnknownWriteIds(source) {
  const cleared = new Set();
  for (const list of [
    source?.resolved_unknown_write_ids,
    source?.cleared_unknown_write_ids,
    source?.data?.resolved_unknown_write_ids,
  ]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const id = typeof item === 'string' ? cleanStr(item) : cleanStr(item?.request_id);
      if (id) cleared.add(id);
    }
  }
  const directId = cleanStr(source?.request_id);
  if (directId && (source?.request_state === 'completed' || source?.request_state === 'failed')) {
    cleared.add(directId);
  }
  return cleared;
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
  if (
    !reqId
    || !MUTATING_WRITE_OPERATIONS.has(op)
    || source.request_state === 'failed'
    || source.request_state === 'unknown'
  ) {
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

export function isSameScope(saved, incomingProjectId, incomingTaskId, incomingAgentId = null) {
  if (!saved || typeof saved !== 'object') return false;
  if (incomingAgentId && saved.agent_id && incomingAgentId !== saved.agent_id) return false;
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
    || cleanStr(source?.data?.project_id)
    || null
  );
}

function buildNextActionHint(merged, source) {
  if (Array.isArray(merged.pending_unknown_writes) && merged.pending_unknown_writes.length > 0) {
    const ids = merged.pending_unknown_writes.map((w) => w.request_id).slice(0, 3).join(',');
    return `存在 pending_unknown_writes(${ids})：先调 autoskill_read(resource:"operation") 核对回执，禁止盲目重发；恢复后先重新 ["snapshot"] 获取当前页面有效引用`;
  }
  const explicit =
    cleanStr(source?.next_action)
    || cleanStr(source?.data?.next_action)
    || cleanStr(source?._step_status?.required_next)
    || cleanStr(source?.data?.step_status?.required_next);
  if (explicit) {
    return truncateText(explicit, 180);
  }
  const phase = cleanStr(merged.phase).toUpperCase();
  if (phase === 'INITIALIZED' || phase === 'DISCOVERING') {
    return '恢复后先重新 ["snapshot"] 获取当前页面有效引用，完成盘点后进入设计';
  }
  if (phase === 'DESIGNING' || phase === 'REVIEWING') {
    return '完成设计后调 design.review(freeze:true) 锁定设计版本，恢复页面操作前先 ["snapshot"]';
  }
  if (phase === 'AUDITING') {
    return '核对覆盖率缺口后调 report.build 生成报告；若需补测先重新 ["snapshot"] 获取有效引用';
  }
  if (phase === 'COMPLETED') {
    return '报告已生成，核对交付结果并如实汇报';
  }
  if (phase || merged.project_id || merged.task_id || merged.binding_id) {
    const target = merged.active_case_id ? ` ${merged.active_case_id}` : '下一条待测用例';
    return `恢复后先重新 ["snapshot"] 获取当前页面有效引用，再继续执行${target}并 case.submit`;
  }
  return null;
}

function pickCheckpointFields(merged) {
  const checkpoint = {};
  for (const field of LIFECYCLE_CHECKPOINT_FIELDS) {
    if (merged[field] !== undefined && merged[field] !== null) checkpoint[field] = merged[field];
  }
  return Object.keys(checkpoint).length ? checkpoint : null;
}

function capSiteQuirks(val) {
  if (typeof val === 'string') {
    const text = val.replace(/\s+/g, ' ').trim();
    return text ? truncateText(text, 299) : null;
  }
  if (Array.isArray(val)) {
    const parts = val
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (item && typeof item === 'object') {
          return [item.title, item.content || item.note || item.dismiss_text].filter(Boolean).join(':').trim();
        }
        return '';
      })
      .filter(Boolean);
    return parts.length ? truncateText(parts.join('；'), 299) : null;
  }
  return null;
}

function extractSiteQuirks(source, priorQuirks = null) {
  for (const obj of candidateObjects(source)) {
    const found = capSiteQuirks(obj.site_quirks ?? obj.site_knowledge);
    if (found) return found;
  }
  return capSiteQuirks(priorQuirks);
}

function applyIdentityFields(merged, prior, source, incomingProjectId, incomingTaskId, incomingAgentId) {
  if (incomingProjectId) merged.project_id = incomingProjectId;
  if (incomingTaskId) merged.task_id = incomingTaskId;
  else if (prior?.task_id) merged.task_id = prior.task_id;

  const incomingBindingId = extractBindingId(source);
  if (incomingBindingId) merged.binding_id = incomingBindingId;
  else if (prior?.binding_id) merged.binding_id = prior.binding_id;

  if (incomingAgentId) merged.agent_id = incomingAgentId;
  else if (prior?.agent_id) merged.agent_id = prior.agent_id;

  const goal = extractGoal(source, prior?.goal ?? null);
  if (goal) merged.goal = goal;
  else Reflect.deleteProperty(merged, 'goal');

  const siteQuirks = extractSiteQuirks(source, prior?.site_quirks ?? null);
  if (siteQuirks) merged.site_quirks = siteQuirks;
  else Reflect.deleteProperty(merged, 'site_quirks');
}

function applyCaseAndWriteLists(merged, prior, source) {
  const frozenIds = mergeDistinctStrings(prior?.frozen_case_ids, extractFrozenCaseIds(source));
  if (frozenIds.length) {
    merged.frozen_case_ids = frozenIds;
    merged.frozen_cases_total = Math.max(frozenIds.length, Number(prior?.frozen_cases_total) || 0);
  }

  const incomingFailed = extractFailedCases(source);
  const incomingFailedIds = new Set(incomingFailed.map((f) => f.case_id));
  const resolvedSet = new Set(extractResolvedCaseIds(source, incomingFailedIds));
  const failedCases = mergeByKey('case_id', prior?.failed_cases, incomingFailed, resolvedSet);
  if (failedCases.length) {
    merged.failed_cases = failedCases;
    merged.failed_cases_total = failedCases.length;
  } else {
    Reflect.deleteProperty(merged, 'failed_cases');
    Reflect.deleteProperty(merged, 'failed_cases_total');
  }

  const gapsCounts = extractRemainingGapsCounts(source);
  if (gapsCounts) merged.remaining_gaps_counts = gapsCounts;
  else if (prior?.remaining_gaps_counts) merged.remaining_gaps_counts = prior.remaining_gaps_counts;

  const incomingReceipts = extractWriteReceipts(source);
  const clearedUnknown = extractResolvedUnknownWriteIds(source);
  for (const r of incomingReceipts) clearedUnknown.add(r.key);
  const unknownWrites = mergeByKey(
    'request_id',
    prior?.pending_unknown_writes,
    extractPendingUnknownWrites(source),
    clearedUnknown,
  );
  if (unknownWrites.length) merged.pending_unknown_writes = unknownWrites;
  else Reflect.deleteProperty(merged, 'pending_unknown_writes');

  const receipts = mergeByKey('key', prior?.write_receipts, incomingReceipts);
  if (receipts.length) {
    merged.write_receipts = receipts;
    merged.write_receipts_total = Math.max(receipts.length, Number(prior?.write_receipts_total) || 0);
  }
}

/** Build a compact lifecycle checkpoint preserved across DSH context compaction. */
export function compactionCheckpoint(source, saved = null) {
  const incomingBase = extractLifecycleState(source);
  const incomingProjectId = resolveIncomingProjectId(source, incomingBase);
  const incomingTaskId = extractTaskId(source);
  const incomingAgentId = extractAgentId(source);
  const prior = isSameScope(saved, incomingProjectId, incomingTaskId, incomingAgentId) ? saved : null;
  const merged = mergeLifecycleState(prior, incomingBase) || (prior ? { ...prior } : {});

  applyIdentityFields(merged, prior, source, incomingProjectId, incomingTaskId, incomingAgentId);
  applyCaseAndWriteLists(merged, prior, source);

  const nextAction = buildNextActionHint(merged, source);
  if (nextAction) merged.next_action = nextAction;
  else Reflect.deleteProperty(merged, 'next_action');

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
  if (totalKey) projected[totalKey] = checkpoint[totalKey] ?? list.length;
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
  copyBoundedListField(projected, checkpoint, 'pending_unknown_writes', null, budget.receipts, true);
  copyBoundedListField(projected, checkpoint, 'frozen_case_ids', 'frozen_cases_total', budget.frozenCases);
  copyBoundedListField(projected, checkpoint, 'failed_cases', 'failed_cases_total', budget.failedCases);
  copyBoundedListField(projected, checkpoint, 'write_receipts', 'write_receipts_total', budget.receipts, true);
  return Object.keys(projected).length ? projected : null;
}

function ensureRecoveryActionText(checkpoint) {
  const hasUnknown =
    Array.isArray(checkpoint.pending_unknown_writes) && checkpoint.pending_unknown_writes.length > 0;
  const current = cleanStr(checkpoint.next_action);
  if (hasUnknown) {
    if (current.includes('autoskill_read') && current.includes('snapshot')) return current;
    const ids = checkpoint.pending_unknown_writes.map((w) => w.request_id).slice(0, 3).join(',');
    return `存在 pending_unknown_writes(${ids})：先调 autoskill_read(resource:"operation") 核对回执，禁止盲目重发；恢复后先重新 ["snapshot"] 获取当前页面有效引用`;
  }
  if (!current) {
    return '恢复后先重新 ["snapshot"] 获取当前页面有效引用（若有未确认写操作先调 autoskill_read(resource:"operation") 核对回执）';
  }
  if (!current.includes('snapshot')) {
    return truncateText(`${current}；恢复后先重新 ["snapshot"] 获取当前页面有效引用`, 200);
  }
  return current;
}

function shrinkCandidateLists(candidate, cap) {
  return {
    ...candidate,
    ...(Array.isArray(candidate.pending_unknown_writes)
      ? { pending_unknown_writes: candidate.pending_unknown_writes.slice(-cap) }
      : {}),
    ...(Array.isArray(candidate.frozen_case_ids)
      ? { frozen_case_ids: candidate.frozen_case_ids.slice(0, cap) }
      : {}),
    ...(Array.isArray(candidate.failed_cases)
      ? {
          failed_cases: candidate.failed_cases.slice(0, cap).map((item) => ({
            case_id: item.case_id,
            ...(item.reason ? { reason: truncateText(String(item.reason), 48) } : {}),
          })),
        }
      : {}),
    ...(Array.isArray(candidate.write_receipts)
      ? { write_receipts: candidate.write_receipts.slice(-cap) }
      : {}),
  };
}

function fitCheckpointToBudget(checkpoint, maxChars) {
  let candidate = { ...checkpoint, next_action: ensureRecoveryActionText(checkpoint) };
  if (JSON.stringify(candidate).length <= maxChars) return candidate;
  for (const cap of [6, 3, 2, 1]) {
    candidate = shrinkCandidateLists(candidate, cap);
    if (JSON.stringify(candidate).length <= maxChars) return candidate;
  }
  if (typeof candidate.site_quirks === 'string' && candidate.site_quirks.length > 160) {
    candidate.site_quirks = truncateText(candidate.site_quirks, 159);
    if (JSON.stringify(candidate).length <= maxChars) return candidate;
  }
  for (const droppable of ['frozen_case_ids', 'write_receipts', 'coverage_summary', 'next_pending_feature']) {
    Reflect.deleteProperty(candidate, droppable);
    if (JSON.stringify(candidate).length <= maxChars) return candidate;
  }
  if (typeof candidate.goal === 'string') candidate.goal = truncateText(candidate.goal, 60);
  if (typeof candidate.next_action === 'string') candidate.next_action = truncateText(candidate.next_action, 140);
  return candidate;
}

/** Format the bounded recovery line re-injected when host compaction drops prior turns. */
export function formatCompactionRecovery(checkpoint, maxChars = 1200) {
  if (!checkpoint || typeof checkpoint !== 'object' || !Object.keys(checkpoint).length) return '';
  const hardBudget = Math.min(Math.max(260, Number(maxChars) || 1200), 1200);
  const jsonBudget = Math.max(200, hardBudget - RECOVERY_PREFIX.length);
  const fitted = fitCheckpointToBudget(checkpoint, jsonBudget);
  const body = JSON.stringify(fitted);
  if (body.length <= jsonBudget) return `${RECOVERY_PREFIX}${body}`;
  return `${RECOVERY_PREFIX}${boundJson(fitted, Math.max(120, jsonBudget - 64))}`;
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
  const recoveryText = formatCompactionRecovery(projected, Math.min(budget.summary, 1200));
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
