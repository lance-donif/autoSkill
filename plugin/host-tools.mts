// Native and PTC executors consume these same public ToolDefinitions.
import {
  boundItems,
  contextBudget,
  fitJsonObject,
  formatQuirkText,
  normalizeGapCounts,
  PRIORITY_BUCKETS,
  truncateText,
} from './context-budget.mts';
import { compactCoverageSummary, compactFeatureRef, extractLifecycleState } from './host-journal.mts';
import {
  ALLOWED_BROWSER_COMMANDS,
  COVERAGE_OPERATIONS,
  MODEL_TASK_OPERATIONS,
  object,
  problem,
  READ_RESOURCES,
  TASK_OPERATIONS,
  validateBrowserCommandArgs,
} from './host-operations.mts';
import { hostSessionId } from './host-service.mts';

// Single source of truth: re-export from host-operations.mjs (superset incl. diag / run-cases / steps).
export { ALLOWED_BROWSER_COMMANDS };

type JsonRecord = Record<string, unknown>;

interface TextContentBlock {
  type: 'text';
  text: string;
}

interface BudgetProfile {
  task?: number;
  summary?: number;
  page?: number;
  items?: number;
  minimalRecovery?: boolean;
  degraded?: boolean;
  tier?: string;
}

interface ControlItem {
  role?: string;
  tag?: string;
  label?: unknown;
  click_target?: string;
  selector?: string;
  in_global_nav?: boolean;
  in_dialog?: boolean;
  container?: unknown;
}

interface PlaybookItem {
  id?: unknown;
  required_scenarios?: Array<{ name?: unknown }>;
}

interface DiscoveryData extends JsonRecord {
  url?: unknown;
  visible_controls: ControlItem[];
  hover_revealed?: ControlItem[];
  file_inputs?: unknown[];
  dialogs?: unknown[];
  required_playbooks?: PlaybookItem[];
  summary?: unknown;
}

interface DiagEntry {
  type?: unknown;
  status?: unknown;
  url?: string;
  message?: string;
  stack?: string;
  count: number;
}

interface ToolArgs extends JsonRecord {
  args?: unknown[];
  operation?: string;
  resource?: string;
  binding_id?: string;
  request_id?: string;
  session?: string;
  payload?: JsonRecord;
}

interface ToolAgent {
  [key: string]: unknown;
}

interface ToolExec {
  agent?: ToolAgent;
  signal?: AbortSignal;
  arguments?: ToolArgs;
}

interface ToolPresentation {
  card: 'generic';
  title: string;
  kind?: string;
  rawInput?: JsonRecord;
}

interface ToolResult {
  isError?: boolean;
  meta?: { autoskill?: { operation?: string } };
  error?: { info?: { code?: string } };
  content?: TextContentBlock[];
}

interface StatusStore {
  ctx: Parameters<typeof contextBudget>[1];
  lastAgent: ToolAgent | null;
  budgets: WeakMap<object, BudgetProfile>;
  resultBudgets: WeakMap<object, BudgetProfile>;
  byArgs: WeakMap<object, JsonRecord>;
  byResult: WeakMap<object, JsonRecord>;
  byFingerprint: Map<string, JsonRecord>;
}

interface ToolService {
  read: (agent: unknown, args: ToolArgs, signal: AbortSignal | undefined) => Promise<unknown>;
  task: (agent: unknown, args: ToolArgs, signal: AbortSignal | undefined) => Promise<unknown>;
  browser: (agent: unknown, args: ToolArgs, signal: AbortSignal | undefined) => Promise<unknown>;
}

interface ToolsContext {
  tools: { register: (definition: unknown) => (() => void) | undefined };
  effect: (fn: () => (() => void) | undefined, label?: string) => void;
}

const text = (value: unknown): TextContentBlock[] => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }];
const canonical = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const isObject = (val: unknown): val is JsonRecord => Boolean(val && typeof val === 'object' && !Array.isArray(val));
const asRecord = (val: unknown): JsonRecord | null => (isObject(val) ? val : null);
const COVERAGE_OPERATION_SET = new Set<string>(COVERAGE_OPERATIONS);
const BROWSER_PRESERVE_KEYS = new Set<string>(['snapshot', 'live_snapshot']);
const COVERAGE_PRESERVE_KEYS = new Set<string>(['qa_depth_audit', 'high_value_missing_gaps', 'risk_summary', 'branch_quota_gaps', 'validation']);

function hasGateFields(obj: unknown): boolean {
  return Boolean(obj && typeof obj === 'object' && ('can_stop' in obj || 'gate' in obj)
    && ((obj as JsonRecord).can_stop !== undefined || (obj as JsonRecord).gate !== undefined));
}

function gateSource(value: unknown, extraStepStatus: unknown = null): JsonRecord | null {
  const extraRec = asRecord(extraStepStatus);
  if (extraRec && hasGateFields(extraRec)) return extraRec;
  const valRec = asRecord(value);
  if (!valRec) return null;
  if (hasGateFields(valRec)) return valRec;
  const privateStep = asRecord(valRec._step_status);
  if (privateStep && hasGateFields(privateStep)) return privateStep;
  const step = asRecord(valRec.step_status);
  if (step && hasGateFields(step)) return step;
  const data = asRecord(valRec.data);
  if (!data) return null;
  // Task receipts carry the gate inside step_status; without it the stop notice vanished right after case.submit.
  return hasGateFields(data) ? data : (asRecord(data.step_status) ?? asRecord(data.summary) ?? null);
}

const MAX_TOOL_TEXT_CHARS = 120_000;
const PAGE_VIEW_CHARS = 3600;
const PAGE_CHANGE_CHARS = 1600;
const UNSAVED_REMINDER_STEPS = 12;
const SECTION_ROLE_RE = /^\s*(?:-\s*)?(?:heading|navigation|region|table)\s+"((?:[^"\\]|\\.)+)"/i;
const SNAPSHOT_SLICE_HINT = '可用 ["snapshot","--grep","关键词"] 或 ["snapshot","--offset","起点","--limit","数量"] 按需查看';

const viewChars = (value: unknown): number => {
  const rec = asRecord(value);
  return typeof rec?.view_chars === 'number' && Number.isInteger(rec.view_chars) && rec.view_chars > 0
    ? rec.view_chars
    : PAGE_VIEW_CHARS;
};

function slimSnapshotLine(line: string, nameChars: number = 40): string {
  const bare = line.replace(/ clickable \[[^\]]*\]\s*$/, '');
  const named = /^(\s*(?:- )?\S+ ")((?:[^"\\]|\\.)*)(".*)$/.exec(bare);
  if (!named) return bare;
  const prefix = named[1] ?? '';
  const rawName = named[2] ?? '';
  const suffix = named[3] ?? '';
  const name = rawName.length > nameChars ? rawName.slice(0, nameChars) + '…' : rawName;
  return prefix + name + (name ? suffix.replace(/ hint="[^"]*"/, '') : suffix);
}

function extractMiddleSections(middleRows: string[], maxCount: number = 5): string[] {
  const names: string[] = [];
  for (const row of middleRows) {
    const match = SECTION_ROLE_RE.exec(row);
    if (!match || match[1] === undefined) continue;
    const label = truncateText(match[1].trim(), 24);
    if (label && !names.includes(label)) {
      names.push(label);
      if (names.length >= maxCount) break;
    }
  }
  return names;
}

function takeRowsWithinRoom(list: string[], room: number, costFn: (row: string) => number): { kept: string[]; used: number } {
  const kept: string[] = [];
  let used = 0;
  for (const row of list) {
    const size = costFn(row);
    if (used + size > room) break;
    kept.push(row);
    used += size;
  }
  return { kept, used };
}

/** A page that does not fit keeps its head (60%) and its tail (40%), plus an overview of omitted middle sections. */
function fitPage(rows: string[], budget: number): string[] {
  // Budget the escaped JSON the model receives, including each encoded newline.
  const cost = (row: string): number => JSON.stringify(row).length;
  const total = rows.reduce((sum, row) => sum + cost(row), 0);
  if (total <= budget) return rows;
  const baseNoticeCost = cost(`… 中间省略 ${rows.length} 行；${SNAPSHOT_SLICE_HINT}`);
  const provisionalUsable = Math.max(0, budget - baseNoticeCost - 8);
  const { kept: head, used: headUsed } = takeRowsWithinRoom(rows, Math.floor(provisionalUsable * 0.6), cost);
  const revRest = rows.slice(head.length).reverse();
  const { kept: provTailRev } = takeRowsWithinRoom(revRest, Math.max(0, provisionalUsable - headUsed), cost);
  const previewSections = extractMiddleSections(rows.slice(head.length, rows.length - provTailRev.length), 5);
  const previewText = previewSections.length ? `（中间区域：${previewSections.join('、')}）` : '';
  const estNoticeCost = cost(`… 中间省略 ${rows.length} 行${previewText}；${SNAPSHOT_SLICE_HINT}`);
  const tailRoom = Math.max(0, budget - headUsed - estNoticeCost - 4);
  const tail = takeRowsWithinRoom(revRest, tailRoom, cost).kept.reverse();
  const finalSections = extractMiddleSections(rows.slice(head.length, rows.length - tail.length), 5);
  const sectionText = finalSections.length ? `（中间区域：${finalSections.join('、')}）` : '';
  const omitted = rows.length - head.length - tail.length;
  return [...head, `… 中间省略 ${omitted} 行${sectionText}；${SNAPSHOT_SLICE_HINT}`, ...tail];
}

/** What the last action changed, as the server's [mark, line] rows: "+" appeared, "-" disappeared, "=" unchanged parent. */
function changeRows(changes: unknown): unknown {
  if (!Array.isArray(changes)) return changes;
  if (!changes.length) return '页面没有变化';
  const rows = changes.map((pair) => {
    const [mark, line] = Array.isArray(pair) ? pair : ['', pair];
    return (mark === '=' ? '  ' : String(mark) + ' ') + slimSnapshotLine(String(line), 60);
  });
  const kept: string[] = [];
  let used = 0;
  for (const row of rows) {
    if (used + row.length + 4 > PAGE_CHANGE_CHARS) break;
    kept.push(row);
    used += row.length + 4;
  }
  if (kept.length < rows.length) kept.push('… 还有 ' + (rows.length - kept.length) + ' 处变化，用 ["snapshot"] 看完整页面');
  return kept;
}

function fitRows(rows: string[], budget: number, hint: string): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const row of rows) {
    if (used + row.length + 1 > budget) break;
    kept.push(row);
    used += row.length + 1;
  }
  if (kept.length < rows.length) kept.push('… 其余 ' + (rows.length - kept.length) + ' 项已省略：' + hint);
  return kept;
}

function slimDiscoveryControls(value: JsonRecord, data: DiscoveryData, budget: number): JsonRecord {
  const row = (item: ControlItem): string => (item.role || item.tag || '') + ' "' + String(item.label ?? '').slice(0, 30) + '" → ' + (item.click_target || item.selector || '');
  const page = data.visible_controls.filter((item) => item?.in_global_nav !== true);
  const main = [
    ...page.filter((item) => item.in_dialog === true).map((item) => '[弹窗] ' + row(item)),
    ...page.filter((item) => item.in_dialog !== true).map(row),
  ];
  const nav = data.visible_controls.filter((item) => item?.in_global_nav === true).map(row);
  const revealed = (data.hover_revealed ?? []).map((item) => '[悬停 ' + String(item.container ?? '').slice(0, 20) + '] ' + row(item));
  const controls = fitRows(
    [...main, ...revealed, ...nav.map((entry) => '[导航] ' + entry)],
    Math.max(400, budget - 600),
    '用 ["snapshot"] 看整页和可点的 @eN 编号',
  );
  return {
    ...value,
    data: {
      url: data.url,
      controls,
      ...(data.file_inputs?.length ? { file_inputs: data.file_inputs } : {}),
      ...(data.dialogs?.length ? { dialogs: data.dialogs } : {}),
      ...(data.required_playbooks?.length
        ? {
            required_playbooks: data.required_playbooks
              .slice(0, 4)
              .map((book) => String(book.id ?? '') + '：' + (book.required_scenarios ?? []).map((sc) => sc.name).join('；')),
          }
        : {}),
      summary: data.summary,
    },
  };
}

const DIAG_MAX_ITEMS = 15;
const DIAG_MAX_TEXT = 199;

function compactSnapshotValue(snapshot: unknown, budget: number): unknown {
  if (typeof snapshot !== 'string') return snapshot;
  if (snapshot.length <= budget) return snapshot;
  const rows = fitPage(
    snapshot.split('\n').map((line) => slimSnapshotLine(line, budget > PAGE_VIEW_CHARS ? 48 : 40)),
    budget,
  );
  return rows.join('\n');
}

function dedupDiagList(items: unknown): unknown {
  if (!Array.isArray(items)) return items;
  const map = new Map<string, DiagEntry>();
  for (const raw of items) {
    let key = '';
    let entry: DiagEntry;
    if (typeof raw === 'string') {
      const msg = truncateText(raw.trim(), DIAG_MAX_TEXT);
      key = msg;
      entry = { message: msg, count: 1 };
    } else if (isObject(raw)) {
      const rawMsg = raw.message ?? raw.text ?? raw.error ?? raw.reason ?? raw.url ?? '';
      const msg = rawMsg ? truncateText(String(rawMsg).trim(), DIAG_MAX_TEXT) : '';
      const status = raw.status ?? raw.status_code;
      const type = raw.type ?? raw.level ?? raw.method;
      const stack = typeof raw.stack === 'string' && raw.stack.trim() ? truncateText(raw.stack.trim(), DIAG_MAX_TEXT) : undefined;
      key = `${String(type ?? '')}|${String(status ?? '')}|${msg}`;
      entry = {
        ...(type !== undefined && type !== '' ? { type } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(raw.url && raw.url !== rawMsg ? { url: truncateText(String(raw.url), DIAG_MAX_TEXT) } : {}),
        ...(msg ? { message: msg } : {}),
        ...(stack ? { stack } : {}),
        count: 1,
      };
    } else {
      const s = truncateText(String(raw), DIAG_MAX_TEXT);
      key = s;
      entry = { message: s, count: 1 };
    }
    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      map.set(key, entry);
    }
  }
  const unique = [...map.values()];
  if (unique.length <= DIAG_MAX_ITEMS) return unique;
  return unique.slice(0, DIAG_MAX_ITEMS);
}

const DIAG_MAX_BUGS = 10;
const DIAG_MAX_STRING = 300;

function trimDiagValue(value: unknown, maxText: number = DIAG_MAX_STRING): unknown {
  if (typeof value === 'string') return truncateText(value, maxText);
  if (Array.isArray(value)) return value.slice(0, DIAG_MAX_ITEMS).map((item) => trimDiagValue(item, maxText));
  if (isObject(value)) {
    const out: JsonRecord = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = typeof v === 'string' ? truncateText(v, maxText) : v;
    }
    return out;
  }
  return value;
}

function slimDiagData(data: JsonRecord): JsonRecord {
  const out: JsonRecord = {};
  if (data.distilled_bugs !== undefined) {
    out.distilled_bugs = Array.isArray(data.distilled_bugs)
      ? data.distilled_bugs.slice(0, DIAG_MAX_BUGS).map((item) => trimDiagValue(item, DIAG_MAX_STRING))
      : trimDiagValue(data.distilled_bugs, DIAG_MAX_STRING);
  }
  const listKeys = [
    'console_errors',
    'console',
    'page_errors',
    'network_errors',
    'network',
    'failed_requests',
    'errors',
    'requests',
    'messages',
  ];
  for (const key of listKeys) {
    if (Array.isArray(data[key])) {
      out[key] = dedupDiagList(data[key]);
    }
  }
  for (const key of ['recent_responses', 'anomalies', 'downloads', 'frames']) {
    if (Array.isArray(data[key])) {
      out[key] = (data[key] as unknown[]).slice(0, DIAG_MAX_ITEMS).map((item) => trimDiagValue(item, DIAG_MAX_STRING));
    }
  }
  if (data.active_dialog !== undefined && data.active_dialog !== null) {
    out.active_dialog = trimDiagValue(data.active_dialog, DIAG_MAX_STRING);
  }
  if (Object.keys(out).length === 0) return data;
  return out;
}

function slimRunCasesData(data: JsonRecord): JsonRecord {
  const out: JsonRecord = {};
  if (data.published_count !== undefined) out.published_count = data.published_count;
  if (data.failed_count !== undefined) out.failed_count = data.failed_count;
  if (Array.isArray(data.results)) {
    out.results = data.results.map((item) => {
      if (!isObject(item)) return item;
      if (item.ok === false || (item.status && item.status !== 'passed' && item.status !== 'published' && item.status !== 'ok' && item.status !== 'staged')) {
        const reasonRaw = item.reason ?? item.error ?? item.message;
        return {
          ...(item.case_id !== undefined ? { case_id: item.case_id } : {}),
          ...(item.code !== undefined ? { code: item.code } : {}),
          ...(reasonRaw !== undefined ? { reason: truncateText(String(reasonRaw), 199) } : {}),
        };
      }
      return {
        ...(item.case_id !== undefined ? { case_id: item.case_id } : {}),
        ...(item.status !== undefined ? { status: item.status } : {}),
        ...(item.published_id !== undefined ? { published_id: item.published_id } : {}),
      };
    });
  }
  return out;
}

/** Page views as the model reads them: Strategy B returns normal pages 100% intact; Strategy C compacts oversized snapshots. */
function slimPageView(source: unknown, args: ToolArgs | null = null): unknown {
  if (!isObject(source)) return source;
  // Bookkeeping the model cannot act on; the gate notice is derived from the original value, not from this view.
  const { view_chars: _budget, draft_steps: _steps, gate: _gate, can_stop: _stop, ...value } = source;
  const budget = viewChars(source);
  const cmd = Array.isArray(args?.args) ? args.args[0] : null;

  // steps failure branch (top-level fields + live_snapshot)
  if (value.ok === false && (value.failed_step_index !== undefined || value.live_snapshot !== undefined)) {
    const failedOut: JsonRecord = {
      ok: false,
      ...(value.code !== undefined ? { code: value.code } : {}),
      ...(value.error !== undefined ? { error: value.error } : {}),
      ...(value.failed_step_index !== undefined ? { failed_step_index: value.failed_step_index } : {}),
      ...(value.failed_step !== undefined ? { failed_step: value.failed_step } : {}),
      ...(value.completed_steps !== undefined ? { completed_steps: value.completed_steps } : {}),
    };
    if (value.live_snapshot !== undefined) {
      if (typeof value.live_snapshot === 'string') {
        failedOut.live_snapshot = compactSnapshotValue(value.live_snapshot, budget);
      } else if (isObject(value.live_snapshot)) {
        const slimLive = asRecord(slimPageView({ data: value.live_snapshot, view_chars: budget }));
        failedOut.live_snapshot = slimLive?.data;
      } else {
        failedOut.live_snapshot = value.live_snapshot;
      }
    }
    return failedOut;
  }

  const data = asRecord(value.data);
  if (!data) return value;

  // steps success branch
  if (value.ok === true && (cmd === 'steps' || (data.completed_steps !== undefined && Object.hasOwn(data, 'last_step')))) {
    const slimLastContainer: JsonRecord | null = isObject(data.last_step)
      ? asRecord(slimPageView({ data: data.last_step, view_chars: budget }))
      : null;
    const slimLast: unknown = slimLastContainer ? slimLastContainer.data : data.last_step;
    return {
      ok: true,
      data: {
        completed_steps: data.completed_steps,
        ...(Object.hasOwn(data, 'last_step') ? { last_step: slimLast } : {}),
      },
    };
  }

  // assert success branch
  if (value.ok === true && cmd === 'assert') {
    const actualRaw = data.actual ?? data.actual_text;
    const noteRaw = data.note ?? data.message;
    return {
      ok: true,
      ...(data.passed !== undefined ? { passed: data.passed } : {}),
      ...(actualRaw !== undefined ? { actual: truncateText(String(actualRaw), 199) } : {}),
      ...(noteRaw !== undefined ? { note: truncateText(String(noteRaw), 199) } : {}),
    };
  }

  // run-cases branch
  if (cmd === 'run-cases' || (Array.isArray(data.results) && (data.published_count !== undefined || data.failed_count !== undefined))) {
    return {
      ...(value.ok !== undefined ? { ok: value.ok } : {}),
      data: slimRunCasesData(data),
    };
  }

  // diag branch
  if (cmd === 'diag' || data.distilled_bugs !== undefined) {
    return {
      ...(value.ok !== undefined ? { ok: value.ok } : {}),
      data: slimDiagData(data),
    };
  }

  if (typeof data.snapshot === 'string') {
    const { removedRefs: _removed, removed_refs: _removedAlt, snapshot, ...rest } = data;
    return { ...value, data: { ...rest, snapshot: compactSnapshotValue(snapshot, budget) } };
  }
  if (data.changes !== undefined) return { ...value, data: { ...data, changes: changeRows(data.changes) } };
  if (Array.isArray(data.visible_controls)) return slimDiscoveryControls(value, data as DiscoveryData, budget);
  return value;
}

const COMPACT_ENTRY_KEYS = [
  'id',
  'case_id',
  'feature_id',
  'scenario_id',
  'category',
  'code',
  'severity',
  'message',
  'module',
  'label',
  'title',
  'name',
  'method',
  'status',
  'priority',
  'reason',
];

const PAGE_META_KEYS = ['total', 'returned', 'offset', 'limit', 'has_more', 'next_cursor', 'revision_changed'];

function slimCompactEntry(entry: unknown): unknown {
  if (typeof entry === 'string') return truncateText(entry, 120);
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const rec = entry as JsonRecord;
  const slim: JsonRecord = {};
  for (const key of COMPACT_ENTRY_KEYS) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) slim[key] = truncateText(val.trim(), 100);
    else if (typeof val === 'number' || typeof val === 'boolean') slim[key] = val;
  }
  return Object.keys(slim).length ? slim : truncateText(JSON.stringify(entry), 100);
}

const COVERAGE_NEXT_ACTION_DEFAULTS: Readonly<Record<string, string>> = Object.freeze({
  'inventory.scan': '盘点完成后调 design.generate 生成结构化测试设计（先设计后执行）',
  'inventory.next': '围绕当前待测功能先确认设计（design.generate / design.review），再逐条执行并 case.submit',
  'design.generate': '调 design.review 评审并锁定 design_version / design_hash；遗漏场景用 design.append 补充',
  'design.review': '评审通过后按 active_case_id / next_pending_feature 逐条执行并 case.submit',
  'design.append': '追加后调 design.review 确认最新设计版本，再继续执行未测用例',
  'coverage.status': '有缺口时调 coverage.gaps 补测；仅当 remaining_pages===0 && design_coverage===100% 或显式 blocked_reason 时才可出报 report.build',
  'coverage.gaps': '按缺口优先级补齐设计（design.append）并逐条实测 case.submit',
  'regression.prepare': '回归集已就绪，按需调 run.start(family:"replay") 执行回归，全部完成后调 report.build',
});

function extractGapEntries(rawGaps: unknown): unknown[] | null {
  if (Array.isArray(rawGaps)) return rawGaps;
  if (!isObject(rawGaps)) return null;
  if (Array.isArray(rawGaps.items)) return rawGaps.items;
  if (isObject(rawGaps.by_priority) && Object.values(rawGaps.by_priority).some(Array.isArray)) {
    return Object.values(rawGaps.by_priority).filter(Array.isArray).flat();
  }
  if (PRIORITY_BUCKETS.some((k) => Array.isArray(rawGaps[k]))) {
    return PRIORITY_BUCKETS.flatMap((k) => (Array.isArray(rawGaps[k]) ? (rawGaps[k] as unknown[]) : []));
  }
  return null;
}

function pickCompactList(
  data: JsonRecord,
  keys: string[],
  maxItems: number,
): ({ key: string; total: number; omitted: number; items: unknown[] }) | null {
  for (const key of keys) {
    if (key === 'gaps') {
      const gapList = extractGapEntries(data.gaps);
      if (gapList) return { key, ...boundItems(gapList, maxItems, slimCompactEntry) };
      continue;
    }
    if (Array.isArray(data[key])) return { key, ...boundItems(data[key], maxItems, slimCompactEntry) };
    const nested = asRecord(data[key]);
    if (nested && Array.isArray(nested.items)) {
      return { key, ...boundItems(nested.items, maxItems, slimCompactEntry) };
    }
  }
  return null;
}

function compactPageMeta(rawPage: unknown): JsonRecord | undefined {
  if (!isObject(rawPage)) return undefined;
  const out: JsonRecord = {};
  for (const key of PAGE_META_KEYS) {
    const val = rawPage[key];
    if (typeof val === 'number' || typeof val === 'boolean' || val === null) out[key] = val;
    else if (typeof val === 'string') out[key] = truncateText(val, 160);
  }
  return Object.keys(out).length ? out : undefined;
}

function compactGateSummary(gate: unknown): JsonRecord | undefined {
  if (!isObject(gate)) return undefined;
  const out: JsonRecord = {};
  for (const key of ['passed', 'ready', 'can_complete', 'can_claim_full_coverage', 'verdict', 'status', 'reason', 'message']) {
    const val = gate[key];
    if (typeof val === 'boolean' || typeof val === 'number') out[key] = val;
    else if (typeof val === 'string' && val.trim()) out[key] = truncateText(val.trim(), 180);
  }
  if (Array.isArray(gate.blocker_codes) && gate.blocker_codes.length) {
    out.blocker_codes = gate.blocker_codes.slice(0, 8).map((code) => truncateText(String(code), 80));
  }
  if (Array.isArray(gate.blockers) && gate.blockers.length) {
    out.blockers = gate.blockers.slice(0, 5).map((item) =>
      typeof item === 'string' ? truncateText(item, 120) : slimCompactEntry(item),
    );
  }
  return Object.keys(out).length ? out : undefined;
}

function copyScalarSummaryFields(summary: JsonRecord, data: JsonRecord): void {
  for (const field of [
    'status',
    'approved',
    'ready',
    'full_gate_passed',
    'gate_scope',
    'can_complete',
    'remaining_pages',
    'design_coverage',
    'regression_id',
    'run_id',
    'message',
    'reason',
  ]) {
    const val = data[field];
    if (typeof val === 'string' && val.trim()) summary[field] = truncateText(val.trim(), 200);
    else if (typeof val === 'boolean' || typeof val === 'number') summary[field] = val;
  }
  if (typeof data.error === 'string' && data.error.trim()) {
    summary.error = truncateText(data.error.trim(), 220);
  } else if (isObject(data.error)) {
    const errObj: JsonRecord = {};
    if (data.error.code) errObj.code = truncateText(String(data.error.code), 80);
    if (data.error.message) errObj.message = truncateText(String(data.error.message), 220);
    if (Object.keys(errObj).length) summary.error = errObj;
  }
}

function buildLifecycleHeader(lifecycle: JsonRecord, data: JsonRecord): JsonRecord {
  const header: JsonRecord = {
    phase: lifecycle.phase ?? (typeof data.phase === 'string' ? truncateText(data.phase, 60) : null),
  };
  if (typeof data.lifecycle_phase === 'string' && data.lifecycle_phase.trim()) {
    header.lifecycle_phase = truncateText(data.lifecycle_phase.trim(), 60);
  }
  if (lifecycle.design_version !== undefined) header.design_version = lifecycle.design_version;
  if (lifecycle.design_hash) header.design_hash = lifecycle.design_hash;
  if (lifecycle.active_case_id) header.active_case_id = lifecycle.active_case_id;
  return header;
}

function hasExplicitPageArgs(args: ToolArgs | null): boolean {
  const payload = args?.payload;
  if (!isObject(payload)) return false;
  return (
    payload.limit !== undefined
    || payload.cursor !== undefined
    || Boolean(payload.feature_id || payload.priority || payload.category)
    || Array.isArray(payload.feature_ids)
    || Array.isArray(payload.priorities)
    || Array.isArray(payload.categories)
  );
}

function resolveCoverageSampleLimit(budget: BudgetProfile | number | null | undefined, args: ToolArgs | null, data: JsonRecord | null): number {
  const defaultLimit = typeof budget === 'object' && budget !== null ? (budget.items ?? 5) : 5;
  if (!hasExplicitPageArgs(args)) return defaultLimit;
  const pageRec = asRecord(data?.page);
  const requested = Number(args?.payload?.limit) || Number(pageRec?.returned) || defaultLimit;
  return Math.max(1, Math.min(requested, 50));
}

function attachGatesAndPage(summary: JsonRecord, data: JsonRecord): void {
  const gapsRec = asRecord(data.gaps);
  const pageMeta = compactPageMeta(data.page ?? gapsRec?.page);
  if (pageMeta) summary.page = pageMeta;
  const gatesRec = asRecord(data.gates);
  const designGate = compactGateSummary(data.design_gate ?? gatesRec?.design);
  if (designGate) summary.design_gate = designGate;
  const completionGate = compactGateSummary(data.completion_gate ?? gatesRec?.completion);
  if (completionGate) summary.completion_gate = completionGate;
}

function attachInventoryMeta(summary: JsonRecord, data: JsonRecord, operation: string): void {
  if (operation === 'inventory.scan') {
    if (typeof data.scanned_count === 'number') summary.scanned_count = data.scanned_count;
    if (isObject(data.risk_summary)) {
      summary.risk_summary = data.risk_summary;
    }
    if (Array.isArray(data.scanned)) {
      summary.scanned = data.scanned.slice(0, 30);
    }
    if (Array.isArray(data.errors) && data.errors.length) {
      summary.errors = data.errors.slice(0, 10);
    }
    if (isObject(data.entry_ledger)) {
      const ledger = data.entry_ledger;
      summary.entry_ledger = {
        total: Number(ledger.total ?? 0),
        scanned_count: Number(ledger.scanned_count ?? 0),
        unscanned_count: Number(ledger.unscanned_count ?? 0),
        ...(Array.isArray(ledger.unscanned_urls)
          ? { next_unscanned_urls: ledger.unscanned_urls.slice(0, 20) }
          : {}),
      };
    }
    if (isObject(data.summary) && typeof data.summary.pages === 'number') {
      summary.inventory_summary = {
        pages: data.summary.pages,
        features: Number(data.summary.features ?? 0),
        controls: Number(data.summary.controls ?? 0),
        transitions: Number(data.summary.transitions ?? 0),
      };
    }
  } else if (operation === 'inventory.next') {
    for (const k of ['total_entries', 'scanned_entries', 'unscanned_entries', 'remaining', 'total_features']) {
      if (typeof data[k] === 'number') summary[k] = data[k];
    }
    if (Array.isArray(data.next_unscanned_urls)) {
      summary.next_unscanned_urls = data.next_unscanned_urls.slice(0, 20);
    }
  }
}

/** Never dump raw full inventory or full coverage matrices into chat context; project a bounded structured summary. */
function slimCoverageResult(value: unknown, budget: BudgetProfile | number, args: ToolArgs | null = null): unknown {
  if (!isObject(value) || typeof value.operation !== 'string' || !COVERAGE_OPERATION_SET.has(value.operation)) return value;
  const data = asRecord(value.data);
  if (!data) return value;
  const lifecycle = asRecord(extractLifecycleState(value)) ?? {};
  const summary = buildLifecycleHeader(lifecycle, data);
  const coverage = lifecycle.coverage_summary ?? compactCoverageSummary(data.coverage_summary ?? data.coverage ?? data.summary ?? data);
  if (coverage) summary.progress = coverage;
  const currentCase = compactFeatureRef(data.current_case ?? data.active_case ?? data.case);
  if (currentCase) summary.current_case = currentCase;
  const nextFeature = lifecycle.next_pending_feature ?? compactFeatureRef(data.next_pending_feature ?? data.next_feature ?? data.feature);
  if (nextFeature) summary.next_pending_feature = nextFeature;
  const normGaps = isObject(data.gaps) ? normalizeGapCounts(data.gaps) : null;
  if (normGaps) {
    summary.gaps = {
      total: normGaps.total,
      ...(normGaps.by_priority ? { by_priority: normGaps.by_priority } : {}),
    };
  }
  const qaDepth = asRecord(data.qa_depth_audit);
  if (qaDepth) {
    summary.qa_depth_audit = {
      overall_score: qaDepth.overall_score,
      threshold: qaDepth.threshold,
      passed: Boolean(qaDepth.passed),
      summary: qaDepth.summary,
      pages: Array.isArray(qaDepth.pages)
        ? qaDepth.pages.slice(0, 20).map((rawPage) => {
            const p = asRecord(rawPage) ?? {};
            return {
              route_pattern: p.route_pattern,
              page_kind: p.page_kind,
              case_count: p.case_count,
              score: p.score,
              passed: p.passed,
              avg_ops: p.avg_ops,
            };
          })
        : [],
    };
  }
  const highValueMissingGaps = data.high_value_missing_gaps ?? qaDepth?.high_value_missing_gaps;
  if (Array.isArray(highValueMissingGaps) && highValueMissingGaps.length) {
    summary.high_value_missing_gaps = highValueMissingGaps.slice(0, 12).map((rawGap) => {
      const g = asRecord(rawGap) ?? {};
      return {
        priority: g.priority,
        route_pattern: g.route_pattern,
        dimension: g.dimension,
        gap_type: g.gap_type,
        reason: truncateText(String(g.reason ?? ''), 90),
      };
    });
  }
  attachGatesAndPage(summary, data);
  const maxItems = resolveCoverageSampleLimit(budget, args, data);
  attachInventoryMeta(summary, data, value.operation);
  const list = pickCompactList(
    data,
    ['gaps', 'scenarios', 'pending_features', 'next_batch', 'cases', 'items', 'features', 'matrix', 'rows'],
    maxItems,
  );
  if (list) summary.sample = { kind: list.key, total: list.total, omitted: list.omitted, items: list.items };
  copyScalarSummaryFields(summary, data);
  return finishCoverageSummary(value, data, summary);
}

interface IssueGroup {
  code?: string;
  category?: string;
  count: number;
  targets: string[];
  sample: unknown;
}

function groupDesignReviewIssues(issues: unknown[]): JsonRecord {
  const errors = issues.filter((issue) => {
    const rec = asRecord(issue);
    return !rec?.severity || rec.severity === 'error';
  });
  const buckets = new Map<string, IssueGroup>();
  for (const rawIssue of errors) {
    const issue = asRecord(rawIssue);
    const code = typeof issue?.code === 'string' && issue.code.trim() ? issue.code.trim() : '';
    const category = typeof issue?.category === 'string' && issue.category.trim() ? issue.category.trim() : '';
    const key = code || category || 'validation_error';
    let group = buckets.get(key);
    if (!group) {
      group = {
        ...(code ? { code } : {}),
        ...(category ? { category } : {}),
        count: 0,
        targets: [],
        sample: slimCompactEntry(rawIssue),
      };
      buckets.set(key, group);
    }
    group.count += 1;
    const targetId = issue?.case_id || issue?.scenario_id || issue?.feature_id || issue?.id || '';
    if (typeof targetId === 'string' && targetId.trim() && !group.targets.includes(targetId.trim()) && group.targets.length < 6) {
      group.targets.push(targetId.trim());
    }
  }
  const byCategory = [...buckets.values()].map((g) => {
    const sampleRec = asRecord(g.sample);
    return {
      ...(g.code ? { code: g.code } : {}),
      ...(g.category ? { category: g.category } : {}),
      count: g.count,
      ...(g.targets.length ? { targets: g.targets } : {}),
      message: sampleRec ? (sampleRec.message || sampleRec.reason || '') : String(g.sample || ''),
    };
  });
  const representatives = [...buckets.values()].map((g) => g.sample).slice(0, 10);
  return {
    total_errors: errors.length,
    category_count: byCategory.length,
    by_category: byCategory,
    issues: representatives,
  };
}

function finishCoverageSummary(value: JsonRecord, data: JsonRecord, summary: JsonRecord): JsonRecord {
  const op = typeof value.operation === 'string' ? value.operation : '';
  if (op === 'design.review' && data.approved === false) {
    const validationRec = asRecord(data.validation);
    const issues = Array.isArray(validationRec?.issues) ? validationRec.issues : [];
    summary.validation = groupDesignReviewIssues(issues);
    const quotaRec = asRecord(data.branch_quota);
    if (Array.isArray(quotaRec?.gap_list) && quotaRec.gap_list.length > 0) {
      summary.branch_quota_gaps = quotaRec.gap_list.slice(0, 8);
    }
    summary.next_action = '按 validation.by_category 逐类修正问题与分支配额缺口后重审 design.review，获批前勿执行';
    return { ...value, data: summary };
  }
  if (op === 'design.review' && data.full_gate_passed === false) {
    summary.next_action = '仅微批次冻结，全站未满，禁结束，继续 inventory.next 补测';
    return {
      ...value,
      ...(typeof value.reason === 'string' ? { reason: truncateText(value.reason, 220) } : {}),
      data: summary,
    };
  }
  if (data.can_complete === false) {
    summary.next_action = '未达全站完成条件，禁提前收工';
    return {
      ...value,
      ...(typeof value.reason === 'string' ? { reason: truncateText(value.reason, 220) } : {}),
      data: summary,
    };
  }
  const rawNext = data.next_action ?? data.recommended_action ?? COVERAGE_NEXT_ACTION_DEFAULTS[op];
  summary.next_action = truncateText(String(rawNext ?? ''), 220);
  return {
    ...value,
    ...(typeof value.reason === 'string' ? { reason: truncateText(value.reason, 220) } : {}),
    data: summary,
  };
}

const FIX_EXAMPLES: Readonly<Record<string, string>> = {
  'case.submit': '{"operation":"case.submit","request_id":"s1","payload":{"case_id":"TC-001","module":"模块","title":"验证...","steps":["1. ..."],"expected":["1. ..."]}}（DSH 下禁传 actions/assertions，先调 autoskill_browser(["assert","contains","@eN","预期"]) 记下断言再提交）',
  'scope.set': '{"operation":"scope.set","request_id":"c1","payload":{"items":["验证新增...","验证发布..."]}}（用户给了文件就传 {"file":"<用例表或需求文档的绝对路径>"}）',
  'report.build': '{"operation":"report.build","request_id":"r1","payload":{}}',
  'run.start': '{"operation":"run.start","request_id":"r1","payload":{"request":{"family":"replay","headed":true}}}',
  'inventory.scan': '{"operation":"inventory.scan","request_id":"inv1","payload":{}}',
  'inventory.next': '{"operation":"inventory.next","request_id":"inv2","payload":{}}',
  'design.generate': '{"operation":"design.generate","request_id":"des1","payload":{}}',
  'design.review': '{"operation":"design.review","request_id":"rev1","payload":{"freeze":true}}',
  'design.append': '{"operation":"design.append","request_id":"app1","payload":{"cases":[{"module":"模块","title":"验证..."}]}}',
  'coverage.status': '{"operation":"coverage.status","request_id":"cov1","payload":{}}',
  'coverage.gaps': '{"operation":"coverage.gaps","request_id":"gap1","payload":{}}',
  'regression.prepare': '{"operation":"regression.prepare","request_id":"reg1","payload":{}}',
  'knowledge.upsert': '{"operation":"knowledge.upsert","request_id":"kb1","payload":{"file":"quirks.md","title":"规则或坑点标题","content":"核实后的事实描述"}}',
};

function fixExampleFor(operation: unknown): string | null {
  return typeof operation === 'string' ? (FIX_EXAMPLES[operation] ?? null) : null;
}

interface ScopeRow {
  n?: unknown;
  case_id?: unknown;
  title?: unknown;
  steps?: unknown[];
  expected?: unknown[];
}

interface CrudGapRow {
  module?: unknown;
  missing?: unknown[];
}

interface PageGapRow {
  page?: unknown;
  total?: number;
  missing?: unknown[];
}

function scopeHint(scope: JsonRecord): string {
  const remaining = Array.isArray(scope.remaining) ? (scope.remaining as ScopeRow[]) : [];
  const [next, ...later] = remaining;
  if (!next) {
    return scope.source === 'design'
      ? `本批计划 ${String(scope.total)}/${String(scope.total)} 已执行完：先核对未盘点入口、inventory.next 与 coverage.gaps；还有可执行缺口就继续下一批盘点→冻结→执行，全站清零后再调 report.build`
      : `清单 ${String(scope.total)}/${String(scope.total)} 全部测完：调 autoskill_task(operation="report.build",request_id="r1",payload={}) 验证并出报告`;
  }
  const how = next.steps?.length ? `（步骤：${next.steps.join(' ')}；预期：${(next.expected ?? []).join(' ')}）`.slice(0, 420) : '';
  const bind = scope.source === 'design' && next.case_id
    ? `先 ["open","<起始网址>","--plan","${String(next.case_id)}"] 绑定，断言后调 case.submit 带 case_id:"${String(next.case_id)}" 和 item:${String(next.n)}`
    : `断言后调 case.submit 并带 item:${String(next.n)}`;
  return `清单已测 ${String(scope.done)}/${String(scope.total)}。现在测第 ${String(next.n)} 条${next.case_id ? `(${String(next.case_id)})` : ''}：${String(next.title)}${how}，${bind}（title/steps/expected 不填就沿用清单原文）`
    + (later.length ? `；之后是 ${later.map((row) => String(row.n) + '. ' + String(row.title)).join('；')}` : '') + '；全部测完再调 report.build';
}

function planHint(sum: JsonRecord, design: number, published: number, executed: number): string {
  const hasRemaining = executed < design || sum.gate === 'PENDING_VERIFY';
  if (hasRemaining && published === 0) return '当前用例库仍为0条：请逐条执行计划用例，每执行完1条立即调 case.submit 保存到用例库';
  return hasRemaining ? '继续执行未测计划用例并逐条 case.submit 入库（每执行完1条立即保存）' : '全部已验真入库，核对报告交付；未要求清理时禁止删除已测数据';
}

function directHint(st: JsonRecord | null, sum: JsonRecord, published: number, staged: number): string {
  const gaps = Array.isArray(st?.crud_gaps) ? (st.crud_gaps as CrudGapRow[]) : [];
  const pages = pageGapText(st);
  // Saved cases the session has not delivered yet: staged ones, and ones already replayed into the library.
  const open = staged > 0 || Number(st?.report_due ?? 0) > 0;
  if (st?.business_cases === 0 && published > 0) {
    return '目前只有登录用例：进入目标页面，核对实际业务结果后逐条 case.submit';
  }
  if (open && gaps.length) {
    return `增删改查还没测完（${gaps.map((row) => `${String(row.module)} 未测 ${(Array.isArray(row.missing) ? row.missing : []).join('、')}`).join('；')}）：仅在授权范围内按 新增→查询→编辑→删除 实测，冒烟范围外的操作注明原因后交付并逐条 case.submit（module 沿用同一名称）${pages ? `；页面上没用过的功能也各测一条（${pages}）` : ''}；全部测完后调 autoskill_task(operation="report.build") 出报告`;
  }
  if (open && pages) {
    return `页面上还有没用过的功能（${pages}）：状态切换（发布/下线/启用/停用等）和每一项配置都算一个功能，各测一条并 case.submit（module 沿用同一名称）；全部测完后调 autoskill_task(operation="report.build") 出报告，确实不用测的在 payload.reason 里写明`;
  }
  if (open) {
    return '继续按上下文实测下一条功能并逐条 case.submit；全部测完后调 autoskill_task(operation="report.build",request_id="r1",payload={}) 交付 Excel/测试报告/Bug清单';
  }
  if (published > 0 && sum.gate !== 'PENDING_VERIFY') {
    return Number(st?.unpublished_cases ?? 0) > 0
      ? '报告已生成：照 [交付] 行的数字如实汇报，没通过回放的用例不要说成通过；未要求清理时禁止删除已测数据'
      : '全部已验真入库，核对报告交付；未要求清理时禁止删除已测数据';
  }
  return '先用 inventory.scan 盘点并调 design.generate → design.review 完成设计，再按设计逐条操作并 case.submit；全部测完调 report.build 出三件套报告';
}

const PHASE_HINTS: Readonly<Record<string, string>> = Object.freeze({
  inventory: '当前处于盘点阶段：调 inventory.scan / inventory.next 登记功能清单后，调 design.generate 先设计后执行',
  design: '当前处于设计阶段：先调 design.generate / design.append 完善用例设计，再调 design.review 确认后执行',
  review: '当前处于设计评审阶段：调 design.review 锁定 design_version 与 design_hash 后再执行业务用例',
  regression: '当前处于回归阶段：调 regression.prepare 准备回归集，再按需 run.start 并调 report.build 交付',
});

function nextActionHint(
  st: JsonRecord | null,
  sum: JsonRecord,
  design: number,
  published: number,
  executed: number,
  writes: number,
  staged: number = 0,
): string {
  if (typeof st?.required_next === 'string' && st.required_next) return st.required_next;
  if (writes > 0) {
    return design > 0
      ? '执行一条用例就保存一次：加完本条业务断言(["assert",...])后立即调 autoskill_task(operation="case.submit") 保存到用例库 示例：{"operation":"case.submit","request_id":"s1","payload":{"case_id":"TC-001","module":"模块","title":"验证...","steps":["1. ..."],"expected":["1. ..."]}}'
      : '本条还没保存：加完本条业务断言(["assert",...])后调 autoskill_task(operation="case.submit") 保存，再测下一条 示例：{"operation":"case.submit","request_id":"s1","payload":{"module":"模块","title":"验证...","steps":["1. ..."],"expected":["1. ..."]}}';
  }
  const phaseKey = st?.phase ?? sum?.phase;
  const phaseHint = typeof phaseKey === 'string' ? PHASE_HINTS[phaseKey] : undefined;
  if (phaseHint) return phaseHint;
  const scopeRec = asRecord(st?.scope);
  if (scopeRec && Number(scopeRec.total) > 0) return scopeHint(scopeRec);
  if (design > 0) return planHint(sum, design, published, executed);
  return directHint(st, sum, published, staged);
}

/** Controls on the visited pages that no saved case has used yet, as the server lists them. */
function pageGapText(st: JsonRecord | null, names: number = 8): string {
  return (Array.isArray(st?.page_gaps) ? (st.page_gaps as PageGapRow[]) : [])
    .map((row) => {
      const missing = Array.isArray(row.missing) ? row.missing : [];
      const total = Number(row.total ?? 0);
      return `${String(row.page)} 还有 ${total} 项没测：${missing.slice(0, names).join('、')}${total > Math.min(names, missing.length) ? ' 等' : ''}`;
    })
    .join('；');
}

/** One short line after a browser step; the full status and next-step text come with open, task results and the per-turn summary. */
function briefProgress(st: JsonRecord | null, staged: number, published: number, writes: number): string {
  const saved = '已保存 ' + (staged + published) + ' 条' + (staged > 0 && published > 0 ? '（' + staged + ' 条出报告时验证）' : '');
  const gaps = (Array.isArray(st?.crud_gaps) ? (st.crud_gaps as CrudGapRow[]) : [])
    .map((row) => String(row.module) + ' 未测 ' + (Array.isArray(row.missing) ? row.missing : []).join('、'))
    .join('；');
  const scopeRec = asRecord(st?.scope);
  const scopeRemaining = Array.isArray(scopeRec?.remaining) ? (scopeRec.remaining as ScopeRow[]) : [];
  const pageGaps = Array.isArray(st?.page_gaps) ? st.page_gaps : [];
  let now = '';
  if (st?.assert_failed) now = '断言没通过：看页面实际显示后改对再断言；确认是产品缺陷才 case.submit 并加 bug 说明';
  else if (st?.required_next) now = '断言已通过，现在调 case.submit 保存本条';
  else if (st?.unsaved_after_pass) now = '上一条已断言通过还没保存：先 case.submit，再测下一个功能';
  else if (st?.path_hint) now = '已进入新页面：继续操作并断言业务结果，导航作为本条用例的前置步骤';
  else if (writes >= UNSAVED_REMINDER_STEPS) now = '本条已操作 ' + writes + ' 步还没保存：做完了就加 assert 再 case.submit；只是在摸索就 ["restart"] 重做本条';
  else if (writes > 0) now = '本条已操作 ' + writes + ' 步';
  else if (scopeRemaining.length && scopeRemaining[0]) {
    now = '清单 ' + String(scopeRec?.done) + '/' + String(scopeRec?.total) + '，现在测第 ' + String(scopeRemaining[0].n) + ' 条：' + String(scopeRemaining[0].title).slice(0, 40);
  }
  else if (gaps) now = gaps;
  else if (pageGapText({ page_gaps: pageGaps.slice(0, 1) }, 3)) now = pageGapText({ page_gaps: pageGaps.slice(0, 1) }, 3);
  else if (staged > 0 || Number(st?.report_due ?? 0) > 0) now = '全部测完后调 report.build 出报告';
  return '\n[进度] ' + saved + (now ? ' | ' + now : '') + (st?.browser_open === false ? ' | 浏览器已关闭' : '');
}

function formatStepStatusBar(value: unknown, extraStepStatus: unknown = null, brief: boolean = false): string {
  if (!isObject(value)) return '';
  const dataRec = asRecord(value.data);
  const st = asRecord(extraStepStatus) ?? asRecord(value._step_status) ?? asRecord(value.step_status) ?? asRecord(dataRec?.step_status) ?? null;
  const sum = st || asRecord(dataRec?.summary) || asRecord(value.summary) || null;
  if (!sum) return '';
  const identityRec = asRecord(value.identity);
  const bindingRec = asRecord(dataRec?.binding);
  const proj = st?.project_id ?? identityRec?.project_id ?? bindingRec?.project_id ?? '未绑定';
  const phase = st?.phase ?? sum.phase ?? dataRec?.phase ?? null;
  const design = Number(sum.design_cases ?? 0);
  const executed = Number(sum.executed_cases ?? sum.published_cases ?? 0);
  const published = Number(sum.published_cases ?? 0);
  const staged = Number(sum.staged_cases ?? 0);
  const writes = Number(sum.unverified_writes ?? value.draft_steps ?? 0);
  if (design === 0 && brief) return briefProgress(st, staged, published, writes);
  const hasError = value.ok === false || value.request_state === 'failed' || Boolean(value.error);
  if (
    brief
    && design > 0
    && !hasError
    && !st?.required_next
    && !st?.assert_failed
    && sum?.can_stop !== false
    && value.can_stop !== false
  ) {
    const browserOpen = st?.browser_open === false ? ' | 浏览器已关闭' : '';
    const writePart = writes > 0 ? ` | 未保存:${writes}步` : '';
    return `\n[进度] 计划:${design} | 用例库:${published}${writePart}${browserOpen}`;
  }
  const browserOpen = st?.browser_open !== undefined ? (st.browser_open ? '开启' : '已关闭') : '就绪';
  const nextReq = nextActionHint(st, sum, design, published, executed, writes, staged);
  const progressCol = design > 0 ? `Excel计划:${design}条` : `暂存:${staged}条`;
  const phaseCol = phase ? ` | 阶段:${String(phase)}` : '';
  return `\n[步骤状态] 项目:${String(proj)}${phaseCol} | ${progressCol} | 用例库:${published}条 | 未入库写操作:${writes} | 浏览器:${browserOpen} | 下一步:${nextReq}`;
}

function firstRunFailureReason(runs: unknown): string {
  if (!Array.isArray(runs)) return '';
  for (const rawRun of runs) {
    const run = asRecord(rawRun);
    const failedCases = Array.isArray(run?.failed_cases) ? run.failed_cases : [];
    for (const rawFc of failedCases) {
      const fc = asRecord(rawFc);
      const msg = [fc?.status, fc?.reason || fc?.actual].filter(Boolean).join(': ');
      if (msg) return truncateText(msg, 240);
    }
    if (run?.reason) return truncateText(`${String(run.status || 'Blocked')}: ${String(run.reason)}`, 240);
  }
  return '';
}

function firstUnpublishedReason(unpublished: unknown): string {
  if (!isObject(unpublished)) return '';
  for (const [cid, info] of Object.entries(unpublished)) {
    const infoRec = asRecord(info);
    const msg = typeof info === 'string' ? info : (infoRec?.reason || infoRec?.status || JSON.stringify(info));
    if (msg) return truncateText(`${cid}: ${String(msg)}`, 240);
  }
  return '';
}

function formatSubmitDiagnostics(data: JsonRecord | null): string {
  const parts: string[] = [];
  const rawDiags = Array.isArray(data?.diagnostics)
    ? data.diagnostics
    : (isObject(data?.diagnostics) ? [data.diagnostics] : []);
  for (const diag of rawDiags.slice(0, 2)) {
    if (!isObject(diag)) continue;
    if (isObject(diag.mask) || typeof diag.mask === 'string') {
      const maskTitle = isObject(diag.mask) ? String(diag.mask.title || diag.mask.selector || '').trim() : String(diag.mask).trim();
      const maskBtns = isObject(diag.mask) && Array.isArray(diag.mask.buttons)
        ? diag.mask.buttons.filter((b): b is string => typeof b === 'string' && Boolean(b.trim())).slice(0, 4)
        : [];
      const maskDesc = [maskTitle, maskBtns.length ? `按钮:${maskBtns.join('/')}` : ''].filter(Boolean).join(' ');
      if (maskDesc) parts.push(`遮罩(${maskDesc})`);
    }
    if (typeof diag.active_frame_url === 'string' && diag.active_frame_url.trim()) {
      parts.push(`iframe:${truncateText(diag.active_frame_url.trim(), 90)}`);
    }
    const actualVal = diag.actual_text ?? diag.actual;
    if (typeof actualVal === 'string' && actualVal.trim()) {
      parts.push(`实际:${truncateText(actualVal.trim(), 80)}`);
    }
  }
  const quirks = Array.isArray(data?.known_quirks) ? data.known_quirks : [];
  const quirkTexts = quirks
    .slice(0, 2)
    .map((q) => formatQuirkText(q, 110))
    .filter(Boolean);
  if (quirkTexts.length) parts.push(`已知坑点:[${quirkTexts.join(' | ')}]`);
  return parts.length ? ` | 诊断: ${parts.join('；')}` : '';
}

function unpublishedSubmitWarning(value: unknown): string {
  const valRec = asRecord(value);
  const data = asRecord(valRec?.data);
  const outcomeRec = asRecord(data?.outcome);
  if (valRec?.operation === 'report.build' && valRec?.request_state === 'completed' && outcomeRec?.message && data?.report_id) {
    return `\n[交付] ${truncateText(String(outcomeRec.message), 300)}`;
  }
  if (valRec?.operation !== 'case.submit' || valRec?.request_state !== 'completed') return '';
  const diagSuffix = formatSubmitDiagnostics(data);
  // A save that was replayed on the spot says in one line how it came out and what to do next.
  const verdictRec = asRecord(data?.verdict);
  if (verdictRec?.message) {
    const failedVerdict = verdictRec.result && verdictRec.result !== 'passed';
    const cap = failedVerdict ? 700 : 300;
    const msg = `${String(verdictRec.message)}${failedVerdict ? diagSuffix : ''}`;
    return `\n[回放] ${truncateText(msg, cap - 1)}`;
  }
  if (!data || data.deferred_verify === true || data.reused_login === true) return '';
  if (!Array.isArray(data.published_ids) || data.published_ids.length > 0) return '';
  const detail = firstRunFailureReason(data.runs) || firstUnpublishedReason(data.unpublished)
    || '冷启回放未通过，请查看运行日志修复后重试';
  return `\n[未入库告警] ${truncateText(`本次 case.submit 冷启验真未通过（published_ids 为空，用例库未新增）：${detail}${diagSuffix}`, 700)}`;
}

function gateStopNotice(value: unknown, extraStepStatus: unknown): string {
  const valRec = asRecord(value);
  const dataRec = asRecord(valRec?.data);
  const st = asRecord(extraStepStatus)
    ?? asRecord(valRec?._step_status)
    ?? asRecord(valRec?.step_status)
    ?? asRecord(dataRec?.step_status)
    ?? asRecord(dataRec?.summary)
    ?? asRecord(valRec?.summary)
    ?? null;
  const writes = Number(st?.unverified_writes ?? valRec?.draft_steps ?? 0);
  const staged = Number(st?.staged_cases ?? 0);
  const due = Number(st?.report_due ?? 0);
  if (staged > 0 && writes === 0) {
    return `\n[未完成门禁] 已保存的 ${staged} 条还没验证和出报告，不要结束：继续实测，或调 autoskill_task(operation="report.build",request_id="r1",payload={}) 验证并生成三件套报告。`;
  }
  if (due > 0 && writes === 0) {
    return `\n[未完成门禁] 已保存的 ${due} 条还没出报告，不要结束：继续实测，或调 autoskill_task(operation="report.build",request_id="r1",payload={}) 生成三件套报告。`;
  }
  return '\n[未完成门禁] 本条操作还没保存，不要结束：加断言后调 autoskill_task(operation="case.submit") 保存当前用例。';
}

function buildGateLine(value: unknown, extraStepStatus: unknown, statusBar: string, brief: boolean): string {
  const src = gateSource(value, extraStepStatus);
  // Browser steps of the direct flow carry the one-line progress only; the stop notice comes with task results.
  const direct = brief && statusBar.startsWith('\n[进度]');
  if (src?.can_stop === false && !direct) {
    return gateStopNotice(value, extraStepStatus);
  }
  if (src?.gate === 'BLOCKED') {
    const extraRec = asRecord(extraStepStatus);
    const stagedLeft = Number((extraRec ?? src)?.staged_cases ?? 0);
    const deliver = stagedLeft > 0
      ? `先调 autoskill_task(operation="report.build") 交付已暂存的 ${stagedLeft} 条用例，再如实说明阻塞范围并停止，不要反复重试。`
      : '可如实说明阻塞范围并交付“未完成”，不要反复重试。';
    return '\n[阻塞放行] 当前会话已记录真实阻塞，' + deliver;
  }
  return '';
}

function resolveRawJsonLimit(
  isCoverage: boolean,
  budgetOrLimit: BudgetProfile | number,
  args: ToolArgs | null,
  value: unknown,
): number {
  if (typeof budgetOrLimit === 'number') return budgetOrLimit;
  const taskLimit = budgetOrLimit?.task ?? 7200;
  if (!isCoverage) return budgetOrLimit?.task ?? MAX_TOOL_TEXT_CHARS;
  const summaryLimit = budgetOrLimit?.summary ?? 1800;
  const isTight = Boolean(budgetOrLimit?.minimalRecovery || budgetOrLimit?.degraded || budgetOrLimit?.tier === '128k');
  const valRec = asRecord(value);
  const dataRec = asRecord(valRec?.data);
  if (valRec?.operation === 'inventory.scan' && Array.isArray(dataRec?.scanned)) {
    const needed = 2600 + dataRec.scanned.length * 1400;
    return isTight ? Math.min(taskLimit, needed) : Math.min(28_000, Math.max(taskLimit, needed));
  }
  if (valRec?.operation === 'inventory.next') {
    return Math.min(4200, taskLimit);
  }
  if (!hasExplicitPageArgs(args)) return summaryLimit;
  const sampleLimit = resolveCoverageSampleLimit(budgetOrLimit, args, dataRec);
  const needed = 1400 + sampleLimit * 260;
  return isTight ? Math.min(taskLimit, needed) : Math.min(24_000, Math.max(taskLimit, needed));
}

const RUN_READ_PASSED_CAP = 20;
const RUN_READ_FAILED_CAP = 10;
const RUN_READ_STR_MAX = 180;
const RUN_PRESERVE_KEYS = new Set([
  'run_id',
  'id',
  'status',
  'summary',
  'failed_or_blocked',
  'published_ids',
  'case_ids',
  'passed_cases',
  'passed_total',
  'failed_or_blocked_count',
]);

function truncateRunText(value: unknown, maxLen: number = RUN_READ_STR_MAX): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

function isPassedRunEntry(item: JsonRecord): boolean {
  const outcome = typeof item.outcome === 'string' ? item.outcome.trim().toLowerCase() : '';
  const status = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
  return outcome === 'pass' || status === 'pass' || status === 'passed';
}

function compactRunFailedEntry(entry: unknown): unknown {
  const item = asRecord(entry);
  if (!item) return truncateRunText(entry);
  const out: JsonRecord = {
    case_id: item.case_id ?? item.id ?? null,
    status: item.status ?? null,
    outcome: item.outcome ?? null,
  };
  const title = item.title ?? item.case_title;
  if (title !== undefined && title !== null && title !== '') out.title = truncateRunText(title, 80);
  const reason = item.reason ?? item.failure_reason ?? item.error ?? item.message;
  if (reason !== undefined && reason !== null && reason !== '') out.reason = truncateRunText(reason, RUN_READ_STR_MAX);
  const failedStep = item.failed_step ?? item.step_index ?? item.step;
  if (failedStep !== undefined && failedStep !== null && failedStep !== '') {
    out.failed_step = typeof failedStep === 'string' ? truncateRunText(failedStep, 80) : failedStep;
  }
  const route = item.route ?? item.url;
  if (route !== undefined && route !== null && route !== '') out.route = truncateRunText(route, 120);
  if (item.duration_ms !== undefined && item.duration_ms !== null) out.duration_ms = item.duration_ms;
  const screenshot = item.screenshot ?? item.evidence_path;
  if (typeof screenshot === 'string' && screenshot.trim()) out.screenshot = truncateRunText(screenshot, 120);
  return out;
}

function compactRunTestReport(rawReport: unknown): JsonRecord | null {
  const rec = asRecord(rawReport);
  if (!rec) return null;
  const out: JsonRecord = {};
  for (const key of ['id', 'report_id', 'status', 'passed', 'failed', 'blocked', 'total', 'summary']) {
    const val = rec[key];
    if (val !== undefined && val !== null && val !== '') {
      out[key] = typeof val === 'string' ? truncateRunText(val, RUN_READ_STR_MAX) : val;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function slimRunDataObject(data: JsonRecord): JsonRecord {
  const out: JsonRecord = { compact: true };
  for (const key of [
    'run_id',
    'id',
    'status',
    'family',
    'trigger',
    'workflow_id',
    'total',
    'passed',
    'failed',
    'blocked',
    'skipped',
    'results_total',
    'published_ids',
    'case_ids',
    'summary',
  ]) {
    const val = data[key];
    if (val !== undefined && val !== null && val !== '') {
      out[key] = typeof val === 'string' ? truncateRunText(val, RUN_READ_STR_MAX) : val;
    }
  }
  const compactReport = compactRunTestReport(data.test_report);
  if (compactReport) out.test_report = compactReport;

  const hasSplit = Array.isArray(data.passed_cases) || Array.isArray(data.failed_or_blocked);
  if (hasSplit) {
    const rawFailed = Array.isArray(data.failed_or_blocked) ? data.failed_or_blocked : [];
    const failedTotal = typeof data.failed_or_blocked_count === 'number' ? data.failed_or_blocked_count : rawFailed.length;
    out.failed_or_blocked_count = failedTotal;
    if (rawFailed.length > RUN_READ_FAILED_CAP || data.failed_or_blocked_truncated === true) {
      out.failed_or_blocked_truncated = true;
    }
    out.failed_or_blocked = rawFailed.slice(0, RUN_READ_FAILED_CAP).map(compactRunFailedEntry);

    const rawPassed = Array.isArray(data.passed_cases) ? data.passed_cases : [];
    const passedIds = rawPassed.map((entry) => {
      if (typeof entry === 'string') return entry;
      const rec = asRecord(entry);
      const cid = rec?.case_id ?? rec?.id;
      return cid !== undefined && cid !== null ? String(cid) : String(entry ?? '');
    }).filter(Boolean);
    const passedTotal = typeof data.passed_total === 'number' ? data.passed_total : passedIds.length;
    out.passed_total = passedTotal;
    out.passed_truncated = passedTotal > RUN_READ_PASSED_CAP || data.passed_truncated === true;
    out.passed_cases = passedIds.slice(0, RUN_READ_PASSED_CAP);
    return out;
  }

  if (Array.isArray(data.results)) {
    const failedOrBlocked: unknown[] = [];
    const passedIds: string[] = [];
    for (const entry of data.results) {
      const rec = asRecord(entry);
      if (!rec) continue;
      if (isPassedRunEntry(rec)) {
        const cid = rec.case_id ?? rec.id;
        if (cid !== undefined && cid !== null && String(cid).trim()) passedIds.push(String(cid));
      } else {
        failedOrBlocked.push(compactRunFailedEntry(rec));
      }
    }
    out.results_total = data.results.length;
    out.failed_or_blocked_count = failedOrBlocked.length;
    if (failedOrBlocked.length > RUN_READ_FAILED_CAP) out.failed_or_blocked_truncated = true;
    out.failed_or_blocked = failedOrBlocked.slice(0, RUN_READ_FAILED_CAP);
    out.passed_total = passedIds.length;
    out.passed_truncated = passedIds.length > RUN_READ_PASSED_CAP;
    out.passed_cases = passedIds.slice(0, RUN_READ_PASSED_CAP);
  }
  return out;
}

function slimRunResult(value: unknown): unknown {
  const valRec = asRecord(value);
  if (!valRec) return value;
  const dataRec = asRecord(valRec.data);
  if (dataRec) {
    return { ...valRec, data: slimRunDataObject(dataRec) };
  }
  return slimRunDataObject(valRec);
}

const COMPACT_DROP_KEYS = new Set([
  'html',
  'raw_html',
  'raw_response',
  'content_html',
  'trace',
  'stack',
  'steps',
  'actions',
  'assertions',
  'network_entries',
  'console_logs',
  'dom_snapshot',
  'screenshots',
]);
const COMPACT_LIST_KEYS = new Set([
  'results',
  'items',
  'cases',
  'entries',
  'sections',
  'details',
  'findings',
  'passed_cases',
]);
const COMPACT_LIST_CAP = 20;
const COMPACT_STR_MAX = 320;
const COMPACT_OUT_PRESERVE_KEYS = new Set([
  'run_id',
  'report_id',
  'id',
  'status',
  'compact',
  'project_id',
  'task_id',
  'published_ids',
  'published_count',
  'failed_count',
  'summary',
  'error',
  'code',
  'message',
]);

function slimCompactValue(node: unknown, depth: number = 0): unknown {
  if (typeof node === 'string') {
    return node.length > COMPACT_STR_MAX ? `${node.slice(0, COMPACT_STR_MAX)}…[truncated ${node.length} chars]` : node;
  }
  if (Array.isArray(node)) {
    const capped = node.length > COMPACT_LIST_CAP ? node.slice(0, COMPACT_LIST_CAP) : node;
    return capped.map((item) => slimCompactValue(item, depth + 1));
  }
  const rec = asRecord(node);
  if (!rec || depth >= 4) return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (COMPACT_DROP_KEYS.has(k)) continue;
    if (Array.isArray(v) && COMPACT_LIST_KEYS.has(k) && v.length > COMPACT_LIST_CAP) {
      out[k] = v.slice(0, COMPACT_LIST_CAP).map((item) => slimCompactValue(item, depth + 1));
      out[`${k}_total`] = v.length;
      out[`${k}_truncated`] = true;
      continue;
    }
    out[k] = slimCompactValue(v, depth + 1);
  }
  return out;
}

function slimCompactEnvelope(value: unknown): unknown {
  const valRec = asRecord(value);
  if (!valRec) return value;
  const dataRec = asRecord(valRec.data);
  if (!dataRec) return slimCompactValue(valRec, 0);
  const slimData = slimCompactValue(dataRec, 0);
  const slimDataRec = asRecord(slimData);
  return {
    ...valRec,
    data: slimDataRec ? { compact: true, ...slimDataRec } : slimData,
  };
}

function renderWithGate(
  value: unknown,
  extraStepStatus: unknown = null,
  budgetOrLimit: BudgetProfile | number = MAX_TOOL_TEXT_CHARS,
  brief: boolean = false,
  args: ToolArgs | null = null,
  isBrowser: boolean = false,
): TextContentBlock[] {
  const valRec = asRecord(value);
  const isCoverage = Boolean(valRec && typeof valRec.operation === 'string' && COVERAGE_OPERATION_SET.has(valRec.operation));
  const valData = asRecord(valRec?.data);
  const queryObj = asRecord(args?.query);
  const payloadObj = asRecord(args?.payload);
  const wantFull = queryObj?.full === true
    || queryObj?.full === 'true'
    || payloadObj?.full === true
    || payloadObj?.full === 'true'
    || queryObj?.all === true
    || queryObj?.all === 'true'
    || payloadObj?.all === true
    || payloadObj?.all === 'true';
  const wantFullRun = wantFull || queryObj?.include_passed === true || queryObj?.include_passed === 'true';
  const isRunRead = Boolean(
    !isCoverage
    && !isBrowser
    && !wantFullRun
    && valRec
    && (
      args?.resource === 'run'
      || valRec.resource === 'run'
      || (valData && (typeof valData.run_id === 'string' || (valData.test_report !== undefined && Array.isArray(valData.results))))
    ),
  );
  const isCompactResourceOrOp = Boolean(
    !isCoverage
    && !isBrowser
    && !isRunRead
    && !wantFull
    && valRec
    && (
      args?.resource === 'report'
      || args?.resource === 'knowledge'
      || args?.resource === 'operation'
      || args?.operation === 'case.submit'
      || args?.operation === 'run.start'
      || valRec.resource === 'report'
      || valRec.resource === 'knowledge'
      || valRec.resource === 'operation'
      || valRec.operation === 'case.submit'
      || valRec.operation === 'run.start'
    ),
  );
  const statusBar = formatStepStatusBar(value, extraStepStatus, brief);
  const errRec = asRecord(valRec?.error);
  const fix = valRec?.request_state === 'failed' && errRec?.code === 'validation_error'
    ? fixExampleFor(valRec.operation)
    : null;
  const fixLine = fix ? '\n[最小合法示例] ' + fix + '（按报错修正后直接重试）' : '';
  const unpubLine = unpublishedSubmitWarning(value);
  const gateLine = buildGateLine(value, extraStepStatus, statusBar, brief);
  const trailer = fixLine + unpubLine + statusBar + gateLine;

  const taskBudget = typeof budgetOrLimit === 'number' ? budgetOrLimit : (budgetOrLimit?.task ?? MAX_TOOL_TEXT_CHARS);
  const baseRawLimit = resolveRawJsonLimit(isCoverage, budgetOrLimit, args, value);
  const rawLimit = valRec?.operation === 'coverage.gaps'
    ? Math.min(Math.max(baseRawLimit, 4500), taskBudget)
    : ((isRunRead || isCompactResourceOrOp) ? Math.min(baseRawLimit, 4000) : baseRawLimit);
  const jsonBudget = Math.max(256, Math.min(rawLimit, MAX_TOOL_TEXT_CHARS - trailer.length));
  const projected = isCoverage
    ? slimCoverageResult(value, budgetOrLimit, args)
    : (isRunRead
        ? slimRunResult(value)
        : (isCompactResourceOrOp ? slimCompactEnvelope(value) : slimPageView(value, args)));
  const base = typeof projected === 'string'
    ? truncateText(projected, jsonBudget)
    : fitJsonObject(
        projected,
        jsonBudget,
        isBrowser
          ? { preserveKeys: BROWSER_PRESERVE_KEYS }
          : (isCoverage
              ? { preserveKeys: COVERAGE_PRESERVE_KEYS }
              : (isRunRead
                  ? { preserveKeys: RUN_PRESERVE_KEYS }
                  : (isCompactResourceOrOp ? { preserveKeys: COMPACT_OUT_PRESERVE_KEYS } : undefined))),
      );
  return [{ type: 'text', text: base + trailer }];
}

function stepFingerprint(args: ToolArgs | null, value: unknown): string {
  try {
    const aPart = args && typeof args === 'object' ? JSON.stringify(args.args ?? args.operation ?? args.resource ?? null) : '';
    const vRaw = JSON.stringify(value);
    const vPart = vRaw.length <= 16_384 ? vRaw : `${vRaw.length}:${vRaw.slice(0, 512)}:${vRaw.slice(-512)}`;
    return `${aPart}|${vPart}`;
  } catch {
    return '';
  }
}

function rememberStepStatus(args: ToolArgs | null, rawRes: unknown, cleanRes: unknown, store: StatusStore): void {
  const rawStep = asRecord(rawRes)?._step_status;
  if (!rawStep || typeof rawStep !== 'object') return;
  const cleanStep = canonical(rawStep);
  if (!isObject(cleanStep)) return;
  if (args && typeof args === 'object') store.byArgs.set(args, cleanStep);
  if (cleanRes && typeof cleanRes === 'object') store.byResult.set(cleanRes, cleanStep);
  const fp = stepFingerprint(args, cleanRes);
  if (fp) {
    if (store.byFingerprint.size >= 32 && !store.byFingerprint.has(fp)) {
      const oldest = store.byFingerprint.keys().next().value;
      if (oldest !== undefined) store.byFingerprint.delete(oldest);
    }
    store.byFingerprint.set(fp, cleanStep);
  }
}

function lookupStepStatus(args: ToolArgs | null, value: unknown, store: StatusStore): JsonRecord | null {
  if (args && typeof args === 'object' && store.byArgs.has(args)) return store.byArgs.get(args) ?? null;
  if (value && typeof value === 'object' && store.byResult.has(value)) return store.byResult.get(value) ?? null;
  const fp = stepFingerprint(args, value);
  return fp && store.byFingerprint.has(fp) ? (store.byFingerprint.get(fp) ?? null) : null;
}

function rememberInvocationBudget(args: ToolArgs | null, agent: ToolAgent | undefined, store: StatusStore, cleanRes: unknown = null): BudgetProfile {
  if (agent) store.lastAgent = agent;
  const budget = contextBudget(agent, store.ctx) as BudgetProfile;
  if (args && typeof args === 'object') store.budgets.set(args, budget);
  if (cleanRes && typeof cleanRes === 'object') store.resultBudgets.set(cleanRes, budget);
  return budget;
}

function resolveRenderBudget(args: ToolArgs | null, value: unknown, store: StatusStore): BudgetProfile {
  if (args && typeof args === 'object' && store.budgets.has(args)) return store.budgets.get(args) ?? (contextBudget(store.lastAgent, store.ctx) as BudgetProfile);
  if (value && typeof value === 'object' && store.resultBudgets.has(value)) return store.resultBudgets.get(value) ?? (contextBudget(store.lastAgent, store.ctx) as BudgetProfile);
  return contextBudget(store.lastAgent, store.ctx) as BudgetProfile;
}

function createTaskOutput(store: StatusStore) {
  return {
    schema: { type: 'object', properties: { version: { type: 'integer' }, request_state: { type: 'string' },
      operation: { type: 'string' }, identity: { type: 'object' } }, required: ['version', 'request_state', 'operation', 'identity'], additionalProperties: true },
    render: (args: ToolArgs | null, value: unknown): TextContentBlock[] => renderWithGate(value, lookupStepStatus(args, value, store), resolveRenderBudget(args, value, store), false, args, false),
    presentationMeta: (_args: ToolArgs | null, value: unknown): JsonRecord => {
      const rec = asRecord(value);
      const identity = asRecord(rec?.identity);
      return { autoskill: { version: 1, ...identity, operation: rec?.operation,
        request_id: rec?.request_id, request_state: rec?.request_state } };
    },
  };
}

function createBrowserOutput(store: StatusStore) {
  return {
    schema: { type: 'object', properties: { ok: { type: 'boolean' }, data: {} }, required: ['ok'], additionalProperties: true },
    render: (args: ToolArgs | null, value: unknown): TextContentBlock[] => {
      const valRec = asRecord(value);
      const budget = resolveRenderBudget(args, value, store);
      const pageLimit = budget.page ?? PAGE_VIEW_CHARS;
      const limit = typeof valRec?.view_chars === 'number' && Number.isInteger(valRec.view_chars) && valRec.view_chars > 0
        ? Math.min(valRec.view_chars, pageLimit)
        : pageLimit;
      return renderWithGate(
        { ...valRec, view_chars: limit },
        lookupStepStatus(args, value, store),
        limit + 900,
        Array.isArray(args?.args) && !['open', 'navigate', 'goto'].includes(String(args.args[0])),
        args,
        true,
      );
    },
    presentationMeta: (args: ToolArgs | null): JsonRecord => ({ autoskill: { version: 1, operation: 'browser.' + String(args?.args?.[0] ?? 'raw') } }),
  };
}

function validate(args: ToolArgs, field: string, values: readonly string[], keys: readonly string[]): void {
  object(args);
  if (!values.includes(String(args[field]))) throw problem('validation_error', '请使用工具声明的' + field);
  if (Object.keys(args).some((key) => !keys.includes(key))) throw problem('validation_error', '工具包含未声明的参数');
  if (args.binding_id !== undefined && typeof args.binding_id !== 'string') throw problem('validation_error', 'binding_id 需要是文字');
}

function buildPresentation(
  operation: string,
  result: ToolResult | undefined,
  { okPrefix, errPrefix, rawInput }: { okPrefix: string; errPrefix: string; rawInput: JsonRecord },
): ToolPresentation {
  const title = result ? (result.isError ? errPrefix : okPrefix) + operation : 'autoSkill：' + operation;
  return { card: 'generic', title, ...(result ? {} : { kind: 'other', rawInput }) };
}

function presentation(args: ToolArgs, result?: ToolResult): ToolPresentation | undefined {
  const meta = result?.meta?.autoskill;
  const operation = meta?.operation ?? args?.operation ?? args?.resource;
  if (typeof operation !== 'string') return undefined;
  return buildPresentation(operation, result, {
    okPrefix: 'autoSkill 回执：',
    errPrefix: 'autoSkill 调用未完成：',
    rawInput: { operation, binding_id: args.binding_id },
  });
}

function browserPresentation(args: ToolArgs, result?: ToolResult): ToolPresentation {
  const op = 'browser.' + String(args?.args?.[0] ?? 'raw');
  return buildPresentation(op, result, {
    okPrefix: 'autoSkill 浏览器：',
    errPrefix: 'autoSkill 浏览器未完成：',
    rawInput: { args: args?.args, session: args?.session },
  });
}

function cancellationContent(exec: ToolExec, result: ToolResult, observed: unknown): TextContentBlock[] | undefined {
  const code = result.error?.info?.code;
  if (code !== 'ABORTED' && code !== 'ABORTED_BEFORE_DISPATCH') return undefined;
  const requestId = exec.arguments?.request_id;
  return [...(result.content ?? []), ...text({
    notice: code === 'ABORTED_BEFORE_DISPATCH' ? '本次工具未派发；业务状态未被改变为取消。'
      : '已停止本次宿主等待；这不代表业务已取消。已接受的运行仍由内核管理，不要换键重复提交。',
    request_id: requestId ?? null, observed_receipt: observed ?? null,
    recovery: requestId ? { tool: 'autoskill_read', resource: 'operation', query: { request_id: requestId } } : null,
  })];
}

export function toolDefinitions(service: ToolService, ctx: Parameters<typeof contextBudget>[1] = null) {
  const observed = new WeakMap<object, unknown>();
  const statusStore: StatusStore = {
    ctx,
    lastAgent: null,
    budgets: new WeakMap<object, BudgetProfile>(),
    resultBudgets: new WeakMap<object, BudgetProfile>(),
    byArgs: new WeakMap<object, JsonRecord>(),
    byResult: new WeakMap<object, JsonRecord>(),
    byFingerprint: new Map<string, JsonRecord>(),
  };
  const output = createTaskOutput(statusStore);
  const browserOutput = createBrowserOutput(statusStore);
  return [{
    name: 'autoskill_read',
    description: '只读查询 context/run/report/operation/knowledge；knowledge 按需查项目历史路径、业务流与避坑知识（传 q 搜关键词、toc=true 看目录大纲、file 配合 section_id/heading 精确读章节或 offset/length 分段读，不传列目录）；report 核验文件供 present 交付。',
    parameters: {
      type: 'object',
      properties: {
        resource: { type: 'string', enum: READ_RESOURCES },
        binding_id: { type: 'string' },
        query: {
          type: 'object',
          properties: {
            request_id: { type: 'string' },
            project_id: { type: 'string' },
            task_session_id: { type: 'string' },
            workflow_id: { type: 'string' },
            cycle_id: { type: 'string' },
            run_id: { type: 'string' },
            report_id: { type: 'string' },
            binding_id: { type: 'string' },
            limit: { type: 'integer' },
            cursor: { type: 'string' },
            all: { type: 'boolean' },
            case: { type: 'string' },
            runs_limit: { type: 'integer' },
            runs_cursor: { type: 'string' },
            revision_only: { type: 'boolean' },
            delivery: { type: 'string', enum: ['initial', 'final'] },
            task_id: { type: 'string', description: '原始任务编号，核对报告归属。' },
            q: { type: 'string', description: '仅 knowledge：按关键词全文搜索项目知识库。' },
            file: { type: 'string', description: '仅 knowledge：按文件名读取知识正文（如 routes.md、flows.md、quirks.md）。' },
            offset: { type: 'integer', description: '仅 knowledge：分段读取起始字符偏移。' },
            length: { type: 'integer', description: '仅 knowledge：单次读取字符长度（默认 4000）。' },
            query: { type: 'string', description: '仅 knowledge：按文件名子串过滤列表。' },
            section_id: { type: 'string', description: '仅 knowledge：配合 file 按章节 ID 精确读取单个叶子章节。' },
            heading: { type: 'string', description: '仅 knowledge：配合 file 按章节标题精确读取单个叶子章节。' },
            toc: { type: 'boolean', description: '仅 knowledge：设为 true 返回项目（或指定 file）的目录大纲与叶子章节索引。' },
          },
          additionalProperties: true,
        },
      },
      required: ['resource'],
      additionalProperties: false,
    },
    output,
    async execute(args: ToolArgs, exec: ToolExec) {
      validate(args, 'resource', READ_RESOURCES, ['resource', 'binding_id', 'query']);
      hostSessionId(exec.agent);
      rememberInvocationBudget(args, exec.agent, statusStore);
      const rawRes = await service.read(exec.agent, args, exec.signal);
      const cleanRes = canonical(rawRes);
      rememberInvocationBudget(args, exec.agent, statusStore, cleanRes);
      rememberStepStatus(args, rawRes, cleanRes, statusStore);
      return cleanRes;
    },
    isConcurrencySafe: (args: ToolArgs): boolean => args?.resource === 'context' || args?.resource === 'knowledge',
    presentCall: (args: ToolArgs) => presentation(args),
    presentResult: (args: ToolArgs, result: ToolResult) => presentation(args, result),
  }, {
    name: 'autoskill_task',
    description: '覆盖驱动任务操作（每次新调用用唯一 request_id，同参数超时重试沿用，改参数请换新键；project_id 默认省略，严禁传 dsh-* 会话 ID 或中文名）：先用 inventory.scan 盘点功能清单并用 inventory.next 取下一待测项（用户给了用例表或需求文档先调 scope.set）；正式执行前先调 design.generate → design.review 完成测试设计评审（遗漏场景用 design.append 追加）；登录成功后调 1 次 case.submit(as_login:true)，再按设计逐条在 autoskill_browser 操作并 ["assert",...] 后立即 case.submit（DSH 下禁传 actions/assertions；断言没通过且确认产品缺陷时加 bug）；用 coverage.status / coverage.gaps 核对覆盖缺口；沉淀站点坑点、弹窗/iframe 规则或业务约束用 knowledge.upsert；回归前调 regression.prepare，全部测完调 report.build 生成 14 列 Excel、测试报告与 Bug 清单。',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: MODEL_TASK_OPERATIONS },
        binding_id: { type: 'string' },
        request_id: { type: 'string', description: '每次新调用换一个 request_id（如 s1、s2、s3 递增）；同参数超时重试沿用原值。' },
        payload: {
          type: 'object',
          properties: {
            project_id: { type: 'string', description: '通常省略以复用绑定项目；严禁传 dsh-* 会话 ID 或中文名。' },
            binding_id: { type: 'string' },
            binding_token: { type: 'string' },
            host_session_id: { type: 'string' },
            task_session_id: { type: 'string' },
            goal: { type: 'string' },
            workflow_id: { type: 'string' },
            cycle_id: { type: 'string' },
            label: { type: 'string' },
            expected_revision: { type: 'integer' },
            case_id: { type: 'string', description: '目标用例 ID。' },
            module: { type: 'string' },
            title: { type: 'string', description: '用例标题或 knowledge.upsert 知识条目标题。' },
            content: { type: 'string', description: '仅 knowledge.upsert：核实后的站点规则、坑点或路径要点（严禁包含凭据）。' },
            route: { type: 'string', description: '仅 knowledge.upsert：关联页面路由或路径前缀（如 /orders）。' },
            kind: { type: 'string', description: '用例类型（ui/api）或 knowledge.upsert 条目类型（如 modal_dismiss / frame_map / nav_prefix / product_bug / ai_note）。' },
            preconditions: { type: 'string' },
            steps: { type: 'array', items: { type: 'string' } },
            expected: { type: 'array', items: { type: 'string' } },
            plan: { type: ['string', 'object'] },
            bug: { type: 'string', description: '仅 case.submit：断言没通过且确认是产品缺陷时，写实际现象；页面正常时不要传。' },
            as_login: { type: 'boolean' },
            no_login: { type: 'boolean', description: '仅 case.submit，登录前校验或公开页无需登录前置时传 true。' },
            update: { type: 'string' },
            update_expected: { type: 'boolean' },
            wait: { type: ['boolean', 'number'] },
            wait_seconds: { type: 'number' },
            defer_verify: { type: 'boolean' },
            from_browser_draft: { type: 'boolean' },
            browser_session: { type: 'string' },
            start_url: { type: 'string' },
            headed: { type: 'boolean' },
            verify: { type: 'boolean' },
            requirement: { type: 'string' },
            delivery_dir: { type: 'string' },
            items: { type: 'array', items: { type: 'string' }, description: '仅 scope.set：要测的条目标题，一条一个。' },
            file: { type: 'string', description: 'scope.set 时传用户给的用例表（.xlsx）或需求文档（.docx/.md/.txt）的绝对路径；knowledge.upsert 时传目标知识库文件名（如 quirks.md / routes.md / flows.md / business-rules.md）。' },
            offset: { type: 'integer' },
            append: { type: 'boolean' },
            item: { type: 'integer', description: '仅 case.submit：本条对应清单里的第几条。' },
            reason: { type: 'string', description: '仅 report.build：页面确实没有某项增删改查功能或无法测试时，写明原因。' },
            design_version: { type: ['integer', 'string'], description: '设计版本号（design.review / design.append / regression.prepare）。' },
            design_hash: { type: 'string', description: '设计摘要哈希，用于评审锁定与压缩恢复核对。' },
            feature_id: { type: 'string', description: '目标功能 ID（含 case.submit 的冻结功能）。' },
            scenario_id: { type: 'string', description: 'case.submit 对应的冻结场景 ID。' },
            covers: { type: 'array', items: { type: 'string' }, description: '仅 case.submit：单条综合用例同时覆盖的多个场景或边界 ID。' },
            boundary_ids: { type: 'array', items: { type: 'string' } },
            equivalence_ids: { type: 'array', items: { type: 'string' } },
            requirement_ids: { type: 'array', items: { type: 'string' } },
            out_of_scope: { type: 'array', items: { type: ['string', 'object'] } },
            claim: { type: 'boolean' },
            claim_more: { type: 'boolean' },
            agent_id: { type: 'string' },
            feature_ids: { type: 'array', items: { type: 'string' }, description: '按功能 ID 列表过滤缺口或设计项（如 ["F04", "F37", "F59"]）。' },
            priority: { type: 'string', description: '按单个优先级过滤（如 P0 / P1 / P2）。' },
            priorities: { type: 'array', items: { type: 'string' }, description: '按多个优先级过滤（如 ["P0", "P1"]）。' },
            category: { type: 'string', description: '按缺口或场景分类过滤。' },
            categories: { type: 'array', items: { type: 'string' }, description: '按多个缺口或场景分类过滤。' },
            case: { type: 'object' },
            cases: { type: 'array', items: { type: 'object' }, description: '仅 design.append / design.review：用例列表。' },
            scenarios: { type: 'array', items: { type: 'object' } },
            features: { type: 'array', items: { type: 'object' } },
            freeze: { type: 'boolean', description: '仅 design.review：评审通过并冻结设计版本与 design_hash。' },
            approved: { type: 'boolean', description: '仅 design.review：是否评审通过（同 freeze）。' },
            feedback: { type: 'string', description: '仅 design.review：评审意见。' },
            require_inventory: { type: 'boolean' },
            limit: { type: 'integer' },
            cursor: { type: 'string' },
            all: { type: 'boolean' },
            summary_only: { type: 'boolean' },
            compact_gaps: { type: 'boolean' },
            strict_revision: { type: 'boolean' },
            force_refresh: { type: 'boolean' },
            url: { type: 'string' },
            urls: { type: 'array', items: { type: 'string' }, description: '仅 inventory.scan：批量同源页面 URL 数组，使用真实无头浏览器并发盘点子页控件与静态锚点。' },
            concurrency: { type: 'integer' },
            source: { type: 'string' },
            discovery: { type: 'object' },
            inventory: { type: 'object' },
            pages: { type: 'array', items: { type: 'object' } },
            controls: { type: 'array', items: { type: 'object' } },
            visible_controls: { type: 'array', items: { type: 'object' } },
            file_inputs: { type: 'array', items: { type: 'object' } },
            transitions: { type: 'array', items: { type: 'object' } },
            rules: { type: 'array', items: { type: 'object' } },
            states: { type: 'array', items: { type: 'object' } },
            parameters: { type: 'array', items: { type: 'object' } },
            changed_files: { type: 'array', items: { type: 'string' } },
            changed_routes: { type: 'array', items: { type: 'string' } },
            changed_features: { type: 'array', items: { type: 'string' } },
            changed_services: { type: 'array', items: { type: 'string' } },
            inventory_diff: { type: 'object' },
            request: { type: 'object' },
            family: { type: 'string' },
            case_ids: { type: 'array', items: { type: 'string' } },
            force_login: { type: 'boolean' },
            engine: { type: 'string' },
            environment_id: { type: 'string' },
            account_id: { type: 'string' },
            inputs: { type: 'object' },
            run_id: { type: 'string' },
            report_id: { type: 'string' },
          },
          additionalProperties: true,
        },
      },
      required: ['operation', 'request_id'],
      additionalProperties: false,
    },
    output,
    async execute(args: ToolArgs, exec: ToolExec) {
      validate(args, 'operation', TASK_OPERATIONS, ['operation', 'binding_id', 'request_id', 'payload']);
      rememberInvocationBudget(args, exec.agent, statusStore);
      const rawRes = await service.task(exec.agent, args, exec.signal);
      const result = canonical(rawRes);
      rememberInvocationBudget(args, exec.agent, statusStore, result);
      rememberStepStatus(args, rawRes, result, statusStore);
      observed.set(exec, result);
      return result;
    },
    finalizeContent(exec: ToolExec, result: ToolResult) {
      const value = observed.get(exec);
      observed.delete(exec);
      return cancellationContent(exec, result, value);
    },
    presentCall: (args: ToolArgs) => presentation(args),
    presentResult: (args: ToolArgs, result: ToolResult) => presentation(args, result),
  }, {
    name: 'autoskill_browser',
    description: '【≥2步已知目标连续动作默认首选 ["steps"] 批处理】：autoskill_browser({args:["steps"],stdin:\'[["fill","@e1","值"],["click","@e2"],["assert","contains","@e3","预期"]]\'})；多条冻结用例优先 ["run-cases"]。DSH 原生纯文本看页、登录与操作录制（首步 ["open","<目标或登录URL>"] 自动建/绑项目，紧接 ["snapshot"] 看整页文字和可点元素的 @eN）：click/fill 等动作的返回里 changes 是页面刚发生的变化（+ 新出现、- 消失，新行里的 @eN 可直接用），messages 是页面弹出的提示，changes 为“页面没有变化”说明这一步没生效；返回里有 dialog 说明浏览器确认框挡住了页面，先 ["dialog","accept"]（确定）或 ["dialog","dismiss"]（取消）再继续；点击/悬停优先 @eN，若 snapshot 中无 @eN 编号（如 StaticText "项目开发"、el-menu/ant-menu/自定义 div 菜单或标签）直接传 ["click","text=项目开发"] 或 ["click","css=选择器"] 一步真鼠标点击并录制（严禁用 eval 手写 .click() 或退回 CLI）；支持 ["steps"]（stdin 传二维步骤数组连续录制与断言）与 ["run-cases"]（stdin 传用例数组批量真实录制、实时断言并并发冷启回放入库）；操作乱了想重做当前这条用例用 ["restart"]；启用 Jev 时连续点菜单/标签进页面可用 ["auto","进入商品列表"] 一次走完（照常录制，返回 auto.status 与 handoff，need_input/blocked/done 时交回你继续）；AI 每轮发送前 ["wait","ai","arm","回复CSS","本轮完成CSS"]，发送后 ["wait","ai","3600"] 再 ["assert","reply_contains","预期"]；支持 discover/hover/fill/press/wait/close、断言 ["assert","contains","@e8","预期"]、验证码 ["captcha","auto","@e14"]（输入框编号，非图片）、跨源 ["auth-transfer","<URL>"]。',
    parameters: {
      type: 'object',
      properties: {
        session: { type: 'string', description: '一般省略（复用当前会话浏览器）；不要传宿主会话 ID。' },
        args: { type: 'array', items: { type: 'string' }, description: '命令数组：≥2步已知目标连续动作默认首选 ["steps"]（示例：autoskill_browser({args:["steps"],stdin:\'[["fill","@e1","值"],["click","@e2"],["assert","contains","@e3","预期"]]\'})）；多条冻结用例优先 ["run-cases"]；单步如 ["open","<URL>"]、["snapshot"]（超长页支持 "--grep","关键词" 或 "--offset","起点","--limit","数量" 或 "-s","<CSS 选择器>"）、["discover"]；无 @eN 的菜单或文字直接 ["click","text=目标文字"] 或用 discover 的 click_target（禁 eval .click()、禁 evaluate 与截图）。' },
        stdin: { type: 'string', description: '默认首选 ["steps"] 的二维步骤 JSON（如 [["fill","@e1","值"],["click","@e2"],["assert","contains","@e3","预期"]]）、多条冻结用例 ["run-cases"] 的 JSON 载荷，或 eval --stdin 的完整 JS 表达式。' },
        headed: { type: 'boolean', description: '首次启动显隐，日常省略。' },
        timeout: { type: 'number' },
        insecure_tls: { type: 'boolean', description: '忽略证书校验，同会话保持。' },
        project_id: { type: 'string', description: '通常省略以自动绑定；严禁传 dsh-* 会话 ID 或中文名。' },
      },
      required: ['args'],
      additionalProperties: false,
    },
    output: browserOutput,
    async execute(args: ToolArgs, exec: ToolExec) {
      object(args);
      const allowed = ['session', 'args', 'stdin', 'headed', 'timeout', 'insecure_tls', 'project_id'];
      if (Object.keys(args).some((key) => !allowed.includes(key))) throw problem('validation_error', '工具包含未声明的参数');
      validateBrowserCommandArgs(args.args);
      rememberInvocationBudget(args, exec.agent, statusStore);
      const rawRes = await service.browser(exec.agent, args, exec.signal);
      // DSH snapshotJsonValue enforces Reflect.ownKeys enumerable-only lossless JSON; never attach non-enumerable properties to cleanRes.
      const cleanRes = canonical(rawRes);
      rememberInvocationBudget(args, exec.agent, statusStore, cleanRes);
      rememberStepStatus(args, rawRes, cleanRes, statusStore);
      return cleanRes;
    },
    presentCall: (args: ToolArgs) => browserPresentation(args),
    presentResult: (args: ToolArgs, result: ToolResult) => browserPresentation(args, result),
  }];
}

export function registerTools(ctx: ToolsContext, service: ToolService): void {
  for (const definition of toolDefinitions(service, ctx as Parameters<typeof contextBudget>[1])) ctx.effect(() => ctx.tools.register(definition), 'autoskill: ' + definition.name);
}
