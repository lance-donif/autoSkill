// Applies the dashboard's "DSH 压缩优化" choice to the host's compaction row and builds stage-minimal
// compaction recovery checkpoints across 128K / 256K / 1M context budgets.
import { isDeepStrictEqual } from 'node:util';
import {
  BUDGET_TIERS,
  boundJson,
  formatQuirkText,
  normalizeGapCounts,
  resolveBudgetTier,
  truncateText,
} from './context-budget.mts';
import {
  candidateObjects as rawJournalCandidateObjects,
  extractLifecycleState as rawExtractLifecycleState,
  LIFECYCLE_FIELDS,
  mergeLifecycleState as rawMergeLifecycleState,
} from './host-journal.mts';

type UnknownRecord = Record<string, unknown>;
type CompactionTierKey = '128k' | '256k' | '1m';
type CompactionTierConfig = Readonly<{ headroomTokens: number; maxTokens: number }>;
type OwnFieldKey = 'headroomTokens' | 'maxTokens';

interface FailedCaseEntry {
  case_id: string;
  status?: string;
  reason?: string;
}

interface UnknownWriteEntry {
  request_id: string;
  operation: string;
  at: string;
}

interface WriteReceiptEntry {
  key: string;
  op?: string;
}

interface CompactionGapCounts {
  total: number;
  P0: number;
  P1: number;
  P2: number;
}

interface CompactionChoice {
  enabled?: boolean;
  tier?: string | null;
}

interface CompactionApplyOutcome {
  ok: boolean;
  enabled: boolean;
  tier: string | null;
  final?: boolean;
  reason: string | null;
}

interface ConfigEditorEntry {
  options?: {
    id?: string;
    disabled?: boolean;
    config?: UnknownRecord;
  };
  fiber?: unknown;
}

interface ConfigEditor {
  entries(): ConfigEditorEntry[];
  edit(
    entry: ConfigEditorEntry,
    updater: (latest: UnknownRecord | undefined) => UnknownRecord,
  ): Promise<unknown>;
}

interface CompactionContext {
  get?(name: string): ConfigEditor | undefined;
  effect?(factory: () => () => void, label?: string): void;
}

interface CompactionSpec {
  origin: string;
}

interface AttachCompactionOptions {
  intervalMs?: number;
  fetch?: typeof globalThis.fetch;
}

interface ProjectCheckpointOptions {
  tier?: string | number | null;
  phase?: string | null;
}

interface SimulateCompactionOptions {
  tier?: string | number | null;
}

const journalCandidateObjects = rawJournalCandidateObjects as (
  source: unknown,
  extras?: ((src: UnknownRecord, data: UnknownRecord | null) => unknown[]) | null,
) => UnknownRecord[];

const extractLifecycleState = rawExtractLifecycleState as (
  source: unknown,
) => UnknownRecord | null;

const mergeLifecycleState = rawMergeLifecycleState as (
  saved: unknown,
  incoming: unknown,
) => UnknownRecord | null;

function asRecord(value: unknown): UnknownRecord | null {
  return value && typeof value === 'object' ? (value as UnknownRecord) : null;
}

function getProp(value: unknown, key: string): unknown {
  const rec = asRecord(value);
  return rec ? rec[key] : undefined;
}

function isTierKey(value: unknown): value is CompactionTierKey {
  return typeof value === 'string' && Object.hasOwn(COMPACTION_TIERS, value);
}

export const COMPACTION_ROW = 'compaction-basic';
export const COMPACTION_TIERS: Readonly<Record<CompactionTierKey, CompactionTierConfig>> =
  Object.freeze({
    '128k': Object.freeze({ headroomTokens: 16_384, maxTokens: 8_192 }),
    '256k': Object.freeze({ headroomTokens: 32_768, maxTokens: 16_384 }),
    '1m': Object.freeze({ headroomTokens: 65_536, maxTokens: 32_768 }),
  });
export const LIFECYCLE_CHECKPOINT_FIELDS: readonly string[] = Object.freeze([
  'project_id',
  'task_id',
  'binding_id',
  'agent_id',
  'goal',
  'coverage_mode',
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
const OWN_FIELDS: readonly OwnFieldKey[] = Object.freeze(['headroomTokens', 'maxTokens']);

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
  'coverage_mode',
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

const writtenByTier = (config: UnknownRecord): boolean =>
  Object.values(COMPACTION_TIERS).some((tier) =>
    OWN_FIELDS.every((key) => config[key] === tier[key]),
  );

function cleanStr(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function capGoal(val: unknown): string | null {
  const s = cleanStr(val);
  if (!s) return null;
  return s.length <= 120 ? s : `${s.slice(0, 119)}…`;
}

const candidateObjects = (source: unknown): UnknownRecord[] =>
  journalCandidateObjects(source, (src, data) => [
    data?.design,
    src.design,
    src.identity,
    src.binding,
    data?.binding,
  ]);

function extractTaskId(source: unknown): string | null {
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

function extractBindingId(source: unknown): string | null {
  const data = asRecord(getProp(source, 'data'));
  const direct =
    cleanStr(getProp(source, 'binding_id'))
    || cleanStr(getProp(getProp(source, 'identity'), 'binding_id'))
    || cleanStr(getProp(getProp(source, 'binding'), 'id'))
    || cleanStr(getProp(getProp(source, 'binding'), 'binding_id'))
    || cleanStr(getProp(data?.binding, 'id'))
    || cleanStr(getProp(data?.binding, 'binding_id'))
    || cleanStr(getProp(data?.selection, 'binding_id'))
    || cleanStr(getProp(getProp(source, 'selection'), 'binding_id'));
  return direct ? truncateText(direct, 120) : null;
}

function extractAgentId(source: unknown): string | null {
  const direct =
    cleanStr(getProp(source, 'agent_id'))
    || cleanStr(getProp(getProp(source, 'identity'), 'agent_id'))
    || cleanStr(getProp(getProp(source, 'data'), 'agent_id'));
  return direct ? truncateText(direct, 120) : null;
}

function extractGoal(source: unknown, priorGoal: string | null = null): string | null {
  const data = asRecord(getProp(source, 'data'));
  const primaryCandidates: unknown[] = [
    getProp(source, 'goal'),
    data?.goal,
    getProp(getProp(source, 'scope'), 'title'),
    getProp(data?.scope, 'title'),
    getProp(getProp(getProp(source, '_step_status'), 'scope'), 'title'),
    getProp(getProp(data?.step_status, 'scope'), 'title'),
    getProp(getProp(source, 'binding'), 'label'),
    getProp(data?.binding, 'label'),
  ];
  for (const raw of primaryCandidates) {
    const text = cleanStr(raw);
    if (!text) continue;
    if (priorGoal && text.startsWith('Auto-bound ')) continue;
    return capGoal(text);
  }
  const op = cleanStr(getProp(source, 'operation'));
  if (!priorGoal || GOAL_OVERRIDE_OPS.has(op)) {
    const payload = asRecord(getProp(source, 'payload'));
    for (const raw of [
      payload?.goal,
      payload?.requirement,
      payload?.label,
      payload?.title,
      getProp(source, 'title'),
    ]) {
      const capped = capGoal(raw);
      if (capped) return capped;
    }
  }
  return priorGoal ? capGoal(priorGoal) : null;
}

function normalizeCaseIdList(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) return [];
  const out: string[] = [];
  for (const entry of rawList) {
    const rec = asRecord(entry);
    const id =
      typeof entry === 'string'
        ? cleanStr(entry)
        : rec
          ? cleanStr(rec.case_id ?? rec.id)
          : '';
    if (id && !out.includes(id)) out.push(truncateText(id, 80));
  }
  return out;
}

function extractFrozenCaseIds(source: unknown): string[] {
  const collected: string[] = [];
  for (const obj of candidateObjects(source)) {
    const candidates: unknown[] = [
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

function normalizeFailedEntry(entry: unknown): FailedCaseEntry | null {
  if (typeof entry === 'string') {
    const id = cleanStr(entry);
    return id ? { case_id: truncateText(id, 80) } : null;
  }
  const rec = asRecord(entry);
  if (!rec) return null;
  const id = cleanStr(rec.case_id ?? rec.id);
  if (!id) return null;
  const reason = cleanStr(rec.reason ?? rec.actual ?? rec.error);
  const status = cleanStr(rec.status);
  return {
    case_id: truncateText(id, 80),
    ...(status && status !== 'Fail' ? { status: truncateText(status, 32) } : {}),
    ...(reason ? { reason: truncateText(reason, 120) } : {}),
  };
}

function collectRunResultFailures(obj: UnknownRecord, byId: Map<string, FailedCaseEntry>): void {
  for (const rows of [obj.results, obj.blocked_cases]) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const rec = asRecord(row);
      if (!rec || rec.prerequisite) continue;
      const st = cleanStr(rec.status);
      if (st && st !== 'Fail' && st !== 'Blocked' && rows === obj.results) continue;
      const norm = normalizeFailedEntry(rec);
      if (norm && !byId.has(norm.case_id)) byId.set(norm.case_id, norm);
    }
  }
}

function extractFailedCases(source: unknown): FailedCaseEntry[] {
  const byId = new Map<string, FailedCaseEntry>();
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

function collectPassedFromRuns(obj: UnknownRecord, out: string[], excluded: Set<string>): void {
  const push = (cid: unknown): void => {
    const clean = cleanStr(cid);
    if (clean && !excluded.has(clean) && !out.includes(clean)) out.push(truncateText(clean, 80));
  };
  if (Array.isArray(obj.results)) {
    for (const row of obj.results) {
      const rec = asRecord(row);
      if (rec && !rec.prerequisite && rec.status === 'Pass') {
        push(rec.case_id);
      }
    }
  }
  if (Array.isArray(obj.runs)) {
    for (const run of obj.runs) {
      const runRec = asRecord(run);
      if (!Array.isArray(runRec?.results)) continue;
      for (const row of runRec.results) {
        const rec = asRecord(row);
        if (rec && !rec.prerequisite && rec.status === 'Pass') {
          push(rec.case_id);
        }
      }
    }
  }
}

function extractResolvedCaseIds(
  source: unknown,
  incomingFailedIds: Set<string> = new Set(),
): string[] {
  const srcRec = asRecord(source);
  const data = asRecord(srcRec?.data);
  const verdictKind = cleanStr(getProp(data?.verdict, 'result') ?? getProp(srcRec?.verdict, 'result'));
  if (verdictKind && NON_RESOLVED_VERDICTS.has(verdictKind)) return [];

  const dataUnpublished = asRecord(data?.unpublished);
  const srcUnpublished = asRecord(srcRec?.unpublished);
  const unpublished = new Set<string>([
    ...Object.keys(dataUnpublished ?? {}),
    ...Object.keys(srcUnpublished ?? {}),
    ...incomingFailedIds,
  ]);
  const out: string[] = [];
  const addList = (list: unknown): void => {
    for (const id of normalizeCaseIdList(list)) {
      if (!unpublished.has(id) && !out.includes(id)) out.push(id);
    }
  };
  for (const obj of [srcRec, data]) {
    if (!obj) continue;
    addList(obj.resolved_case_ids);
    addList(obj.published_ids);
    addList(obj.passed_case_ids);
    collectPassedFromRuns(obj, out, unpublished);
  }
  return out;
}

function extractRemainingGapsCounts(source: unknown): CompactionGapCounts | null {
  for (const obj of candidateObjects(source)) {
    const normalized = normalizeGapCounts(obj.remaining_gaps_counts ?? obj.gaps);
    if (normalized) {
      return {
        total: normalized.total,
        P0: normalized.P0,
        P1: normalized.P1,
        P2: normalized.P2,
      };
    }
  }
  return null;
}

function normalizeUnknownWriteEntry(entry: unknown): UnknownWriteEntry | null {
  const rec = asRecord(entry);
  if (!rec) return null;
  const reqId = cleanStr(rec.request_id ?? rec.key ?? rec.idempotency_key);
  const op = cleanStr(rec.operation ?? rec.op);
  if (!reqId || !op) return null;
  const at = cleanStr(rec.at ?? rec.timestamp) || new Date().toISOString();
  return {
    request_id: truncateText(reqId, 100),
    operation: truncateText(op, 60),
    at: truncateText(at, 40),
  };
}

function extractPendingUnknownWrites(source: unknown): UnknownWriteEntry[] {
  const byId = new Map<string, UnknownWriteEntry>();
  const srcRec = asRecord(source);
  for (const obj of [srcRec, asRecord(srcRec?.lifecycle), asRecord(srcRec?.data)]) {
    if (!obj || !Array.isArray(obj.pending_unknown_writes)) continue;
    for (const item of obj.pending_unknown_writes) {
      const norm = normalizeUnknownWriteEntry(item);
      if (norm && !byId.has(norm.request_id)) byId.set(norm.request_id, norm);
    }
  }
  if (
    srcRec?.request_state === 'unknown'
    && cleanStr(srcRec.request_id)
    && MUTATING_WRITE_OPERATIONS.has(cleanStr(srcRec.operation))
  ) {
    const direct = normalizeUnknownWriteEntry({
      request_id: srcRec.request_id,
      operation: srcRec.operation,
      at: srcRec.at,
    });
    if (direct && !byId.has(direct.request_id)) byId.set(direct.request_id, direct);
  }
  return [...byId.values()];
}

function extractResolvedUnknownWriteIds(source: unknown): Set<string> {
  const cleared = new Set<string>();
  const srcRec = asRecord(source);
  const data = asRecord(srcRec?.data);
  for (const list of [
    srcRec?.resolved_unknown_write_ids,
    srcRec?.cleared_unknown_write_ids,
    data?.resolved_unknown_write_ids,
  ]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const id = typeof item === 'string' ? cleanStr(item) : cleanStr(getProp(item, 'request_id'));
      if (id) cleared.add(id);
    }
  }
  const directId = cleanStr(srcRec?.request_id);
  if (directId && (srcRec?.request_state === 'completed' || srcRec?.request_state === 'failed')) {
    cleared.add(directId);
  }
  return cleared;
}

function normalizeReceiptEntry(entry: unknown): WriteReceiptEntry | null {
  if (typeof entry === 'string') {
    const key = cleanStr(entry);
    return key ? { key: truncateText(key, 100) } : null;
  }
  const rec = asRecord(entry);
  if (!rec) return null;
  const key = cleanStr(rec.key ?? rec.request_id ?? rec.idempotency_key);
  if (!key) return null;
  const op = cleanStr(rec.operation ?? rec.op);
  return {
    key: truncateText(key, 100),
    ...(op ? { op: truncateText(op, 60) } : {}),
  };
}

function extractDirectOperationReceipt(source: unknown): WriteReceiptEntry | null {
  const srcRec = asRecord(source);
  if (!srcRec) return null;
  const reqId = cleanStr(srcRec.request_id);
  const op = cleanStr(srcRec.operation);
  if (
    !reqId
    || !MUTATING_WRITE_OPERATIONS.has(op)
    || srcRec.request_state === 'failed'
    || srcRec.request_state === 'unknown'
  ) {
    return null;
  }
  return normalizeReceiptEntry({ request_id: reqId, operation: op });
}

function extractWriteReceipts(source: unknown): WriteReceiptEntry[] {
  const byKey = new Map<string, WriteReceiptEntry>();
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

function mergeDistinctStrings(prev: unknown = [], next: unknown = []): string[] {
  const prevList = Array.isArray(prev) ? prev.filter((item): item is string => typeof item === 'string') : [];
  const nextList = Array.isArray(next) ? next.filter((item): item is string => typeof item === 'string') : [];
  return [...new Set([...prevList, ...nextList])];
}

function mergeByKey<T extends object>(
  keyField: string,
  prev: unknown = [],
  next: unknown = [],
  removedKeys: Set<string> = new Set(),
): UnknownRecord[] {
  const map = new Map<string, UnknownRecord>();
  const addItems = (items: unknown, mergeExisting: boolean): void => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      const rec = asRecord(item as T);
      const rawKey = rec?.[keyField];
      if (typeof rawKey !== 'string' || !rawKey || removedKeys.has(rawKey)) continue;
      map.set(rawKey, mergeExisting ? { ...map.get(rawKey), ...rec } : { ...rec });
    }
  };
  addItems(prev, false);
  addItems(next, true);
  return [...map.values()];
}

function isSameProject(
  saved: unknown,
  incomingProjectId: string | null,
  incomingAgentId: string | null = null,
): boolean {
  const savedRec = asRecord(saved);
  if (!savedRec) return false;
  if (incomingAgentId && savedRec.agent_id && incomingAgentId !== savedRec.agent_id) return false;
  return Boolean(incomingProjectId && savedRec.project_id && incomingProjectId === savedRec.project_id);
}

export function isSameScope(
  saved: unknown,
  incomingProjectId: string | null,
  incomingTaskId: string | null,
  incomingAgentId: string | null = null,
): boolean {
  const savedRec = asRecord(saved);
  if (!savedRec) return false;
  if (incomingAgentId && savedRec.agent_id && incomingAgentId !== savedRec.agent_id) return false;
  if (incomingProjectId && savedRec.project_id && incomingProjectId !== savedRec.project_id) return false;
  if (incomingTaskId && savedRec.task_id && incomingTaskId !== savedRec.task_id) return false;
  return true;
}

function resolveIncomingProjectId(source: unknown, incomingBase: UnknownRecord | null): string | null {
  return (
    cleanStr(incomingBase?.project_id)
    || cleanStr(getProp(source, 'project_id'))
    || cleanStr(getProp(getProp(source, 'identity'), 'project_id'))
    || cleanStr(getProp(getProp(source, 'binding'), 'project_id'))
    || cleanStr(getProp(getProp(source, 'data'), 'project_id'))
    || null
  );
}

function unknownWriteHint(writes: unknown[]): string {
  const ids = writes
    .map((w) => cleanStr(getProp(w, 'request_id')))
    .filter(Boolean)
    .slice(0, 3)
    .join(',');
  return `存在 pending_unknown_writes(${ids})：先调 autoskill_read(resource:"operation") 核对回执，禁止盲目重发；恢复后先重新 ["snapshot"] 获取当前页面有效引用`;
}

function buildNextActionHint(merged: UnknownRecord, source: unknown): string | null {
  if (Array.isArray(merged.pending_unknown_writes) && merged.pending_unknown_writes.length > 0) {
    return unknownWriteHint(merged.pending_unknown_writes);
  }
  const data = asRecord(getProp(source, 'data'));
  const explicit =
    cleanStr(getProp(source, 'next_action'))
    || cleanStr(data?.next_action)
    || cleanStr(getProp(getProp(source, '_step_status'), 'required_next'))
    || cleanStr(getProp(data?.step_status, 'required_next'));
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
    const target = typeof merged.active_case_id === 'string' && merged.active_case_id
      ? ` ${merged.active_case_id}`
      : '下一条待测用例';
    return `恢复后先重新 ["snapshot"] 获取当前页面有效引用，再继续执行${target}并 case.submit`;
  }
  return null;
}

function pickCheckpointFields(merged: UnknownRecord): UnknownRecord | null {
  const checkpoint: UnknownRecord = {};
  for (const field of LIFECYCLE_CHECKPOINT_FIELDS) {
    if (merged[field] !== undefined && merged[field] !== null) checkpoint[field] = merged[field];
  }
  return Object.keys(checkpoint).length ? checkpoint : null;
}

function capSiteQuirks(val: unknown): string | null {
  if (typeof val === 'string') {
    const text = formatQuirkText(val, 299);
    return text || null;
  }
  if (Array.isArray(val)) {
    const parts = val.map((item) => formatQuirkText(item, 299)).filter(Boolean);
    return parts.length ? truncateText(parts.join('；'), 299) : null;
  }
  return null;
}

function extractSiteQuirks(source: unknown, priorQuirks: unknown = null): string | null {
  for (const obj of candidateObjects(source)) {
    const found = capSiteQuirks(obj.site_quirks ?? obj.site_knowledge);
    if (found) return found;
  }
  return capSiteQuirks(priorQuirks);
}

function extractCoverageMode(source: unknown, priorMode: unknown = null): 'targeted' | 'full_coverage' | null {
  let detected: 'targeted' | 'full_coverage' | null = null;
  for (const obj of candidateObjects(source)) {
    const raw = obj.coverage_mode;
    if (raw === 'full_coverage') return 'full_coverage';
    if (raw === 'targeted' && detected === null) detected = 'targeted';
  }
  if (priorMode === 'full_coverage') return 'full_coverage';
  if (detected) return detected;
  return priorMode === 'targeted' ? 'targeted' : null;
}

function applyIdentityFields(
  merged: UnknownRecord,
  prior: UnknownRecord | null,
  source: unknown,
  incomingProjectId: string | null,
  incomingTaskId: string | null,
  incomingAgentId: string | null,
  inheritedCoverageMode: 'targeted' | 'full_coverage' | null = null,
): void {
  if (incomingProjectId) merged.project_id = incomingProjectId;
  if (incomingTaskId) merged.task_id = incomingTaskId;
  else if (prior?.task_id) merged.task_id = prior.task_id;

  const incomingBindingId = extractBindingId(source);
  if (incomingBindingId) merged.binding_id = incomingBindingId;
  else if (prior?.binding_id) merged.binding_id = prior.binding_id;

  if (incomingAgentId) merged.agent_id = incomingAgentId;
  else if (prior?.agent_id) merged.agent_id = prior.agent_id;

  const priorGoal = typeof prior?.goal === 'string' ? prior.goal : null;
  const goal = extractGoal(source, priorGoal);
  if (goal) merged.goal = goal;
  else {
    Reflect.deleteProperty(merged, 'goal');
  }

  const coverageMode = extractCoverageMode(source, prior?.coverage_mode ?? inheritedCoverageMode);
  if (coverageMode) merged.coverage_mode = coverageMode;
  else {
    Reflect.deleteProperty(merged, 'coverage_mode');
  }

  const siteQuirks = extractSiteQuirks(source, prior?.site_quirks ?? null);
  if (siteQuirks) merged.site_quirks = siteQuirks;
  else {
    Reflect.deleteProperty(merged, 'site_quirks');
  }
}

function applyCaseAndWriteLists(
  merged: UnknownRecord,
  prior: UnknownRecord | null,
  source: unknown,
  incomingDesignVersion?: unknown,
): void {
  const srcRec = asRecord(source);
  const incomingFrozen = extractFrozenCaseIds(source);
  if (srcRec?.replace_frozen_case_ids === true) {
    const rawPriorVer = prior?.design_version;
    const rawNextVer = srcRec.design_version ?? incomingDesignVersion;
    const priorVer = rawPriorVer !== null && rawPriorVer !== undefined && rawPriorVer !== '' ? Number(rawPriorVer) : Number.NaN;
    const nextVer = rawNextVer !== null && rawNextVer !== undefined && rawNextVer !== '' ? Number(rawNextVer) : Number.NaN;
    const isStale = Number.isFinite(priorVer) && Number.isFinite(nextVer) && nextVer < priorVer;
    if (!isStale) {
      if (incomingFrozen.length) {
        merged.frozen_case_ids = incomingFrozen;
        merged.frozen_cases_total = incomingFrozen.length;
      } else {
        Reflect.deleteProperty(merged, 'frozen_case_ids');
        Reflect.deleteProperty(merged, 'frozen_cases_total');
      }
    }
  } else {
    const frozenIds = mergeDistinctStrings(prior?.frozen_case_ids, incomingFrozen);
    if (frozenIds.length) {
      merged.frozen_case_ids = frozenIds;
      merged.frozen_cases_total = Math.max(frozenIds.length, Number(prior?.frozen_cases_total) || 0);
    }
  }

  const incomingFailed = extractFailedCases(source);
  const incomingFailedIds = new Set(incomingFailed.map((f) => f.case_id));
  const resolvedSet = new Set(extractResolvedCaseIds(source, incomingFailedIds));
  const failedCases = mergeByKey<FailedCaseEntry>('case_id', prior?.failed_cases, incomingFailed, resolvedSet);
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
  for (const r of incomingReceipts) {
    clearedUnknown.add(r.key);
  }
  const unknownWrites = mergeByKey<UnknownWriteEntry>(
    'request_id',
    prior?.pending_unknown_writes,
    extractPendingUnknownWrites(source),
    clearedUnknown,
  );
  if (unknownWrites.length) merged.pending_unknown_writes = unknownWrites;
  else {
    Reflect.deleteProperty(merged, 'pending_unknown_writes');
  }

  const receipts = mergeByKey<WriteReceiptEntry>('key', prior?.write_receipts, incomingReceipts);
  if (receipts.length) {
    merged.write_receipts = receipts;
    merged.write_receipts_total = Math.max(receipts.length, Number(prior?.write_receipts_total) || 0);
  }
}

/** Build a compact lifecycle checkpoint preserved across DSH context compaction. */
export function compactionCheckpoint(source: unknown, saved: unknown = null): UnknownRecord | null {
  const incomingBase = extractLifecycleState(source);
  const incomingProjectId = resolveIncomingProjectId(source, incomingBase);
  const incomingTaskId = extractTaskId(source);
  const incomingAgentId = extractAgentId(source);
  const savedRec = asRecord(saved);
  const prior = isSameScope(saved, incomingProjectId, incomingTaskId, incomingAgentId)
    ? savedRec
    : null;
  const inheritedCoverageMode =
    !prior
    && isSameProject(savedRec, incomingProjectId, incomingAgentId)
    && savedRec?.coverage_mode === 'full_coverage'
      ? 'full_coverage'
      : null;
  const srcRec = asRecord(source);
  const incomingForMerge = srcRec?.replace_frozen_case_ids === true
    ? { ...incomingBase, replace_frozen_case_ids: true }
    : incomingBase;
  const merged = mergeLifecycleState(prior, incomingForMerge) || (prior ? { ...prior } : {});

  applyIdentityFields(
    merged,
    prior,
    source,
    incomingProjectId,
    incomingTaskId,
    incomingAgentId,
    inheritedCoverageMode,
  );
  applyCaseAndWriteLists(merged, prior, source, incomingBase?.design_version);

  const nextAction = buildNextActionHint(merged, source);
  if (nextAction) merged.next_action = nextAction;
  else {
    Reflect.deleteProperty(merged, 'next_action');
  }

  return pickCheckpointFields(merged);
}

const STAGE_ALLOWED_OPTIONAL: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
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

function copyBoundedListField(
  projected: UnknownRecord,
  checkpoint: UnknownRecord,
  listKey: string,
  totalKey: string | null,
  limit: number,
  fromEnd = false,
): void {
  const list = checkpoint[listKey];
  if (!Array.isArray(list) || !list.length) return;
  projected[listKey] = fromEnd ? list.slice(-limit) : list.slice(0, limit);
  if (totalKey) projected[totalKey] = checkpoint[totalKey] ?? list.length;
}

/** Project only the minimal checkpoint information required by the current lifecycle phase and tier budget. */
export function projectCheckpointForPhase(
  checkpoint: unknown,
  { tier = '256k', phase = null }: ProjectCheckpointOptions = {},
): UnknownRecord | null {
  const cp = asRecord(checkpoint);
  if (!cp) return null;
  const budget = BUDGET_TIERS[resolveBudgetTier(tier)];
  const effectivePhase = cleanStr(phase || cp.phase).toUpperCase();
  const stageOptional = STAGE_ALLOWED_OPTIONAL[effectivePhase] ?? STAGE_ALLOWED_OPTIONAL.EXECUTING ?? new Set<string>();

  const projected: UnknownRecord = {};
  for (const key of CORE_PROJECTION_KEYS) {
    if (cp[key] !== undefined && cp[key] !== null) projected[key] = cp[key];
  }
  for (const optKey of OPTIONAL_PROJECTION_KEYS) {
    if (stageOptional.has(optKey) && cp[optKey] !== undefined && cp[optKey] !== null) {
      projected[optKey] = cp[optKey];
    }
  }
  copyBoundedListField(projected, cp, 'pending_unknown_writes', null, budget.receipts, true);
  copyBoundedListField(projected, cp, 'frozen_case_ids', 'frozen_cases_total', budget.frozenCases);
  copyBoundedListField(projected, cp, 'failed_cases', 'failed_cases_total', budget.failedCases);
  copyBoundedListField(projected, cp, 'write_receipts', 'write_receipts_total', budget.receipts, true);
  return Object.keys(projected).length ? projected : null;
}

function ensureRecoveryActionText(checkpoint: UnknownRecord): string {
  const hasUnknown =
    Array.isArray(checkpoint.pending_unknown_writes) && checkpoint.pending_unknown_writes.length > 0;
  const current = cleanStr(checkpoint.next_action);
  if (hasUnknown) {
    if (current.includes('autoskill_read') && current.includes('snapshot')) return current;
    return unknownWriteHint(checkpoint.pending_unknown_writes as unknown[]);
  }
  if (!current) {
    return '恢复后先重新 ["snapshot"] 获取当前页面有效引用（若有未确认写操作先调 autoskill_read(resource:"operation") 核对回执）';
  }
  if (!current.includes('snapshot')) {
    return truncateText(`${current}；恢复后先重新 ["snapshot"] 获取当前页面有效引用`, 200);
  }
  return current;
}

function shrinkCandidateLists(candidate: UnknownRecord, cap: number): UnknownRecord {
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
          failed_cases: candidate.failed_cases.slice(0, cap).map((item) => {
            const rec = asRecord(item);
            const reason = rec?.reason;
            return {
              case_id: rec?.case_id,
              ...(reason ? { reason: truncateText(String(reason), 48) } : {}),
            };
          }),
        }
      : {}),
    ...(Array.isArray(candidate.write_receipts)
      ? { write_receipts: candidate.write_receipts.slice(-cap) }
      : {}),
  };
}

function fitCheckpointToBudget(checkpoint: UnknownRecord, maxChars: number): UnknownRecord {
  let candidate: UnknownRecord = { ...checkpoint, next_action: ensureRecoveryActionText(checkpoint) };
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
export function formatCompactionRecovery(checkpoint: unknown, maxChars = 1200): string {
  const cp = asRecord(checkpoint);
  if (!cp || !Object.keys(cp).length) return '';
  const hardBudget = Math.min(Math.max(260, Number(maxChars) || 1200), 1200);
  const jsonBudget = Math.max(200, hardBudget - RECOVERY_PREFIX.length);
  const fitted = fitCheckpointToBudget(cp, jsonBudget);
  const body = JSON.stringify(fitted);
  if (body.length <= jsonBudget) return `${RECOVERY_PREFIX}${body}`;
  return `${RECOVERY_PREFIX}${boundJson(fitted, Math.max(120, jsonBudget - 64))}`;
}

/** Simulate multi-turn accumulation + compaction + minimal phase projection under 128K / 256K / 1M budget tiers. */
export function simulateCompactionRecovery(
  eventsOrSource: unknown,
  { tier = '128k' }: SimulateCompactionOptions = {},
): {
  tier: CompactionTierKey;
  budget: (typeof BUDGET_TIERS)[CompactionTierKey];
  fullCheckpoint: UnknownRecord | null;
  projected: UnknownRecord | null;
  recoveryText: string;
} {
  const tierKey = resolveBudgetTier(tier);
  const budget = BUDGET_TIERS[tierKey];
  const steps = Array.isArray(eventsOrSource) ? eventsOrSource : [eventsOrSource];
  let saved: UnknownRecord | null = null;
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
export function nextCompactionConfig(
  current: UnknownRecord | null | undefined,
  choice: CompactionChoice | null | undefined,
): UnknownRecord {
  const next: UnknownRecord = { ...current };
  const tier = choice?.enabled === true && isTierKey(choice.tier) ? COMPACTION_TIERS[choice.tier] : null;
  if (tier) return Object.assign(next, tier);
  if (writtenByTier(next)) {
    for (const key of OWN_FIELDS) {
      Reflect.deleteProperty(next, key);
    }
  }
  return next;
}

function checkCompactionEntryReady(
  editor: ConfigEditor | undefined,
): { entry: ConfigEditorEntry } | { entry?: undefined; final?: boolean; reason: string } {
  if (!editor) return { reason: '当前 DSH 没有提供配置编辑服务' };
  const entry = editor.entries().find((row) => row.options?.id === COMPACTION_ROW);
  if (!entry) return { reason: '当前 DSH 没有启用自动压缩（compaction-basic）' };
  if (entry.options?.disabled === true || (Object.hasOwn(entry, 'fiber') && entry.fiber === undefined)) {
    return { final: true, reason: PRESET_REASON };
  }
  return { entry };
}

/** One attempt to bring the host's compaction row in line with the choice; the outcome is reported, never thrown. */
export async function applyCompactionChoice(
  ctx: CompactionContext,
  choice: CompactionChoice | null | undefined,
): Promise<CompactionApplyOutcome> {
  const wanted = {
    enabled: choice?.enabled === true && isTierKey(choice?.tier),
    tier: choice?.tier ?? null,
  };
  try {
    const editor = ctx.get?.('configEditor');
    const check = checkCompactionEntryReady(editor);
    if (!check.entry) {
      return { ok: false, ...wanted, ...(check.final ? { final: true } : {}), reason: check.reason };
    }
    if (!editor) {
      return { ok: false, ...wanted, reason: '当前 DSH 没有提供配置编辑服务' };
    }
    const current = check.entry.options?.config ?? {};
    if (!isDeepStrictEqual(nextCompactionConfig(current, choice), current)) {
      await editor.edit(check.entry, (latest) => nextCompactionConfig(latest, choice));
    }
    return { ok: true, ...wanted, reason: null };
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error);
    if (/no longer available/i.test(message)) {
      return { ok: false, ...wanted, final: true, reason: PRESET_REASON };
    }
    return { ok: false, ...wanted, reason: message.slice(0, 200) };
  }
}

/** Follow the dashboard setting for the lifetime of the plugin: read it every few seconds, apply a change once. */
export function attachCompactionTuning(
  ctx: CompactionContext,
  spec: CompactionSpec,
  { intervalMs = 5000, fetch: request = globalThis.fetch }: AttachCompactionOptions = {},
): { tick: () => Promise<void>; stop: () => void } {
  let handled: string | null = null;
  let failures = 0;
  let running: Promise<void> | null = null;
  const json = { 'Content-Type': 'application/json' };
  const run = async (): Promise<void> => {
    try {
      const response = await request(`${spec.origin}/api/settings`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) return;
      const body = asRecord(await response.json());
      const choice = (asRecord(body?.dsh_compaction) ?? {}) as CompactionChoice;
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
  const tick = (): Promise<void> => {
    running ??= run().finally(() => {
      running = null;
    });
    return running;
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  void tick();
  const stop = (): void => clearInterval(timer);
  if (typeof ctx.effect === 'function') ctx.effect(() => stop, 'autoskill: compaction tuning');
  return { tick, stop };
}
