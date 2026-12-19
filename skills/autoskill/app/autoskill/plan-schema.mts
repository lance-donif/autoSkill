// Schema constants, shared types, and pure normalization/merge helpers for plan sheets.
import { resolve } from 'node:path';
import * as executionInputs from './execution-inputs.mts';
import { isFile, sha256File } from './files.mts';

export type JsonRecord = Record<string, unknown>;

export interface PlanColumnDef {
  readonly key: PlanColumnKey;
  readonly label: string;
  readonly width: number;
}

export type PlanColumnKey =
  | 'id'
  | 'module'
  | 'title'
  | 'type'
  | 'priority'
  | 'preconditions'
  | 'steps'
  | 'expected'
  | 'status'
  | 'note'
  | 'replay';

export type PlanColumns = Partial<Record<PlanColumnKey, number>> & Record<string, number>;

export type PlanStatus = '未执行' | '通过' | '失败';

export interface PlanRow extends JsonRecord {
  id: string;
  module?: string;
  title?: string;
  type?: string;
  priority?: string;
  preconditions?: string;
  steps?: string;
  expected?: string;
  status?: string;
  note?: string;
  replay?: string;
  business_path?: unknown;
  execution_source?: unknown;
  needs_reverify?: boolean;
  reverify_reason?: string;
  scenario_id?: string;
  covers?: string[];
}

export interface SheetCellLike {
  value: unknown;
  column: number;
  column_letter: string;
  data_type: string;
  literalString: boolean;
  fill: unknown;
  font: unknown;
  alignment: unknown;
}

export interface WorksheetLike {
  title: string;
  max_row: number;
  max_column: number;
  freeze_panes: string;
  column_dimensions: Record<string, { width: number }>;
  row(index: number): SheetCellLike[];
  cell(row: number, column: number, value?: unknown): SheetCellLike;
  append(values: unknown[]): void;
  iter_rows(options?: { min_row?: number }): Iterable<SheetCellLike[]>;
}

export interface WorkbookLike {
  worksheets: WorksheetLike[];
  active: WorksheetLike;
  has(name: string): boolean;
  getSheet(name: string): WorksheetLike;
  create_sheet(name: string): WorksheetLike;
  save(path: string): void;
  close(): void;
}

export interface OutOfScopeItem {
  target: string;
  reason: string;
}

export interface DesignFreezeRecord {
  schema: number;
  project_id: string | null;
  design_version: number;
  design_hash: string;
  frozen_at: string;
}

export interface DesignChangesSummary {
  updated_existing: boolean;
  added: string[];
  modified: string[];
  unchanged: string[];
  removed: string[];
  needs_reverify: string[];
}

export interface CoverageReportLike extends JsonRecord {
  measured?: boolean;
  passed?: boolean;
  warnings?: string[];
  uncovered_scenarios?: string[];
  fail_impacted_scenarios?: unknown[];
  next_required_action?: string;
  gates?: {
    design?: {
      blockers?: unknown[];
    };
  };
  matrix?: unknown;
  traceability_matrix?: unknown;
  metric_details?: unknown;
  structured_evidence?: unknown;
  unattributed_controls?: unknown;
  gaps?: unknown;
}

export interface ExecutionGateResult {
  task_complete: boolean;
  can_claim_done: boolean;
  execution_gate: string;
  executed_cases: number;
  published_cases_count: number;
  unpublished_passed_cases: string[];
  smoke_cases?: string[];
  fail_impacted_scenarios?: unknown[];
  coverage_gap?: boolean;
  next_required_action: string;
}

export interface PlanTrackBundle {
  dag_plan: JsonRecord;
  report_track: JsonRecord;
}

export interface RememberedPlanEntry extends JsonRecord {
  folder: string;
  session?: string;
  visited_routes?: string[];
  updated_at?: string;
}

export interface ObservedControlsLike {
  routes?: Record<string, unknown>;
  all_testids?: string[];
  controls?: Record<string, unknown>;
  all_controls?: unknown[];
}

export interface PlanWriteOptions {
  session?: string;
  taskId?: string;
  task_id?: string;
  delivery?: boolean;
  sourceDoc?: string | null;
  source_doc?: string | null;
  prdPath?: string | null;
  prd?: string | null;
  prd_path?: string | null;
  requirement?: string | null;
  strictStructure?: boolean;
  strict_structure?: boolean;
  preserveBindings?: boolean;
  preserve_bindings?: boolean;
  visitedRoutes?: unknown;
  visited_routes?: unknown;
  route?: string | null;
  root?: string;
}

export interface PlanWriteInternalOptions {
  delivery?: boolean;
  sourceDoc?: string | null;
  prdPath?: string | null;
  requirement?: string | null;
  strictStructure?: boolean;
  preserveBindings?: boolean;
  isAppend?: boolean;
  visitedRoutes?: unknown;
  root?: string;
}

export interface PlanShowOptions {
  recording?: boolean;
  projectId?: string | null;
  taskId?: string | null;
  folder?: string | null;
  root?: string;
}

export interface PlanMarkOptions {
  manual?: boolean;
  projectId?: string | null;
  root?: string;
}

export interface PlanLinkOptions {
  root?: string;
}

export interface BindExecutionOptions {
  folder?: string | null;
  candidateId?: string | null;
  candidate_id?: string | null;
  sync?: boolean;
  root?: string;
}

export interface BindExecutionBatchEntry {
  planCase: string;
  candidateCase: string;
  runId?: string | null;
}

export interface BindExecutionBatchOptions {
  folder?: string | null;
  candidateId?: string | null;
  candidate_id?: string | null;
  root?: string;
}

export interface PlanSyncOptions {
  quiet?: boolean;
  folder?: string | null;
  runId?: string | null;
  run_id?: string | null;
  root?: string;
}

export interface PlanFolderResolveOptions {
  folder?: string | null;
  taskId?: string | null;
  root?: string;
}

export interface PlanRouteOptions {
  session?: string | null;
  root?: string;
}

export interface PlanProgressOptions {
  folder?: string | null;
  root?: string;
}

export interface TaskDesignSnapshotOptions {
  session?: string;
  taskId?: string;
  root?: string;
}

export interface PreparedExecutionRef {
  plan_path: string;
  project_id: string;
}

export const COLUMNS: ReadonlyArray<readonly [PlanColumnKey, string, number]> = [
  ['id', '用例编号', 12],
  ['module', '子项目', 14],
  ['title', '用例标题', 32],
  ['type', '操作类型', 10],
  ['priority', '优先级', 8],
  ['preconditions', '前置条件', 24],
  ['steps', '操作步骤', 50],
  ['expected', '预期结果', 40],
  ['status', '执行结果', 10],
  ['note', '备注', 40],
  ['replay', '回放用例', 22],
];

export const FUNCTIONAL_FIELDS: ReadonlyArray<string> = [
  'description', 'author', 'remarks', 'source', 'requirement_ids',
  'business_path', 'prefix', 'needs_reverify', 'reverify_reason',
  'feature_id', 'feature_name', 'scenario_id', 'scenario_type', 'scenario_name', 'covers',
];

export const ALIASES: Readonly<Record<string, PlanColumnKey>> = Object.freeze({
  编号: 'id',
  用例ID: 'id',
  模块: 'module',
  标题: 'title',
  用例名称: 'title',
  类型: 'type',
  步骤: 'steps',
  测试步骤: 'steps',
  期望结果: 'expected',
  结果: 'status',
  是否通过: 'status',
});

export const PRIORITY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  p0: 'P0', 高: 'P0', 高优: 'P0', 高风险: 'P0', high: 'P0', critical: 'P0',
  p1: 'P1', 中: 'P1', 中优: 'P1', 中风险: 'P1', medium: 'P1', normal: 'P1',
  p2: 'P2', 低: 'P2', 低优: 'P2', 低风险: 'P2', low: 'P2',
});

export const STATUS: Readonly<{ NotRun: '未执行'; Pass: '通过'; Fail: '失败' }> = Object.freeze({
  NotRun: '未执行',
  Pass: '通过',
  Fail: '失败',
});

export const STATUS_VALUES: ReadonlySet<string> = new Set<string>(Object.values(STATUS));

export const FILL: Readonly<Record<string, string>> = Object.freeze({
  通过: 'E2F0D9',
  失败: 'FCE4D6',
});

export const SAFE_PLAN_KEY_RE = /[^A-Za-z0-9._-]/g;

export const VOLATILE_DESIGN_KEYS: ReadonlySet<string> = new Set([
  'status', 'note', 'replay', 'execution_source', 'needs_reverify', 'reverify_reason',
]);

export const SKILL_TEMPLATE = `---
name: autoskill-cases
description: autoSkill 内部读取的测试用例表（Excel），由同一技能执行和汇报；用户无需另行调用。整个文件夹可以替换成同名的另一份用例。
---
# 测试用例表

用例在本目录的内部编辑表（{file}），共 {count} 条{project}。该 11 列表供命令读写，不作为用户交付 Excel。
按上传 test-cases 规范生成的正式 14 列设计文档在 {delivery}；向用户提供正式文件，设计阶段执行结论为未执行。

执行本目录的用例表时，把当前任务进程的 \`AUTOSKILL_CASE_SKILL\` 设置为本 \`SKILL.md\` 所在目录，确保读取的是这一份表。
正在使用命名会话时，下面每条命令都继续使用相同的 \`--session\` 标识；不要切换到另一个任务的录制。以下示例省略了该全局前缀。

1. \`autoskill plan show\` 读出全部用例及初版报告编号。首份正式表按该回执的 SHA-256 核对，先交付独立的初版 Excel，再执行各行。
2. 按用例逐条执行：\`autoskill record start <项目>\` → 按「操作步骤」操作页面 → 用 \`autoskill check\` 写上「预期结果」→
   \`autoskill record stop --title <用例标题> --subproject <子项目> --plan <用例编号>\`。
3. 普通 \`record stop --plan\` 会安排候选验证；用 \`autoskill run-status <运行ID>\` 等待实际结果。正式14列 Excel 与内部结果同步回填，失败不因未入库而消失。
4. 无法自动执行的用例：\`autoskill plan mark <用例编号> 未执行 --note <原因>\`。
`;

export function isPlainRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function asRecord(value: unknown): JsonRecord {
  return isPlainRecord(value) ? value : {};
}

export function errorCode(error: unknown): string {
  if (isPlainRecord(error) && typeof error.code === 'string') return error.code;
  return '';
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isPlainRecord(error) && typeof error.message === 'string') return error.message;
  return String(error);
}

export function normalizeStatusValue(status: unknown): PlanStatus {
  const key = typeof status === 'string' ? status : '';
  const map: Record<string, PlanStatus> = {
    NotRun: STATUS.NotRun,
    Pass: STATUS.Pass,
    Fail: STATUS.Fail,
    [STATUS.NotRun]: STATUS.NotRun,
    [STATUS.Pass]: STATUS.Pass,
    [STATUS.Fail]: STATUS.Fail,
  };
  return map[key] ?? STATUS.NotRun;
}

export function normalizePriority(value: unknown): string {
  if (value === null || value === undefined) return 'P1';
  const cleaned = String(value).trim();
  if (!cleaned) return 'P1';
  return PRIORITY_ALIASES[cleaned.toLowerCase()] ?? cleaned;
}

export function splitReplayRef(value: unknown): [string, string, string] {
  const text = String(value ?? '').trim();
  const slash = text.indexOf('/');
  return slash === -1 ? [text, '', text] : [text.slice(0, slash), text.slice(slash + 1), text.slice(slash + 1)];
}

export function _source_hash(row: unknown): string {
  const rec = isPlainRecord(row) ? row : {};
  const picked: Record<string, string> = {};
  for (const [key] of COLUMNS.slice(0, 8)) {
    picked[key] = String(rec[key] ?? '');
  }
  return String(executionInputs.contentHash(picked));
}

export function canonicalDesignCase(item: unknown): unknown {
  if (!isPlainRecord(item)) return item;
  const out: JsonRecord = {};
  for (const [k, v] of Object.entries(item)) {
    if (!VOLATILE_DESIGN_KEYS.has(k) && v !== undefined) out[k] = v;
  }
  return out;
}

export function computeDesignHash(designOrRows: unknown): string {
  if (Array.isArray(designOrRows)) {
    return String(executionInputs.contentHash({ cases: designOrRows.map(canonicalDesignCase) }));
  }
  if (isPlainRecord(designOrRows)) {
    const payload: JsonRecord = {
      ...(designOrRows.project_id ? { project_id: designOrRows.project_id } : {}),
      ...(Array.isArray(designOrRows.features) ? { features: designOrRows.features } : {}),
      ...(Array.isArray(designOrRows.scenarios)
        ? { scenarios: designOrRows.scenarios.map(canonicalDesignCase) }
        : {}),
      ...(Array.isArray(designOrRows.cases) ? { cases: designOrRows.cases.map(canonicalDesignCase) } : {}),
      ...(Array.isArray(designOrRows.out_of_scope) ? { out_of_scope: designOrRows.out_of_scope } : {}),
    };
    return String(executionInputs.contentHash(payload));
  }
  return String(executionInputs.contentHash(designOrRows ?? null));
}

export function normalizeDesignText(item: JsonRecord): JsonRecord {
  const value: JsonRecord = { ...item };
  for (const field of ['steps', 'expected'] as const) {
    const raw = value[field];
    if (Array.isArray(raw)) {
      if (!raw.every((line): line is string => typeof line === 'string')) {
        throw new Error(`设计字段 ${field} 需要文字或文字数组`);
      }
      const lines = field === 'steps'
        ? raw.map((line, i) => (/^\d+\.\s/.test(line) ? line : `${i + 1}. ${line}`))
        : raw;
      value[field] = lines.join('\n');
    }
  }
  return value;
}

export function validateCaseCount(items: unknown, expected: number): void {
  if (expected < 1) throw new Error('--expected-cases 需要填写根据验收目标确定的正整数');
  if (!Array.isArray(items)) throw new Error('用例文件需要是 JSON 数组，每项代表一条用例');
  if (items.length !== expected) {
    const guidance = expected === 1
      ? '请把通往同一目标的连续操作写进一条用例的 steps，把对应的检查写进 expected。'
      : '请按可独立验收的目标核对每条用例，然后重新提交。';
    throw new Error(`本次计划期望 ${expected} 条用例，设计文件实际有 ${items.length} 条。${guidance}`);
  }
}

export function buildDesignRows(items: unknown): PlanRow[] {
  if (!Array.isArray(items) || !items.length || !items.every((item) => isPlainRecord(item) && Boolean(item.title))) {
    throw new Error('用例文件需要是数组，每条至少有 title；可用字段：id module title type priority preconditions steps expected');
  }
  const numbers = new Map<string, number>();
  const rows: PlanRow[] = [];
  items.forEach((item, idx) => {
    const number = idx + 1;
    const rawId = item.id ?? `TC-${String(number).padStart(3, '0')}`;
    if (typeof rawId !== 'string' || !rawId.trim()) {
      throw new Error(`第 ${number} 行的用例编号需要是非空文字，省略 id 可按行自动编号`);
    }
    const existing = numbers.get(rawId);
    if (existing !== undefined) {
      throw new Error(`用例编号 ${rawId} 重复，设计文件第 ${existing} 行和第 ${number} 行需要不同编号`);
    }
    numbers.set(rawId, number);
    rows.push({ ...normalizeDesignText(item), id: rawId });
  });
  return rows;
}

export function deliveryNextMessage(report: unknown): string {
  const rec = isPlainRecord(report) ? report : {};
  if (rec.status === 'ready') {
    return '请先按本次报告的 sha256 核对初版正式 14 列 Excel，用 initial_excel 交付独立副本。'
      + '宿主交付成功后沿用本次会话，按 autoskill plan show 逐条执行，录制结束时加 --plan <用例编号>。';
  }
  const recovery = rec.code === 'delivery_conflict'
    ? '保留手工修改的 Excel，按回执核对 report_artifacts 中的冻结原件，处理文件冲突后'
    : '请先按回执中的错误修复导出条件，再';
  return `首份正式 14 列 Excel 尚待交付。${recovery}执行 autoskill task-report ${String(rec.report_id ?? '')} --retry，`
    + '从原任务快照恢复文件。回执为 ready 后核对 SHA-256 并交付初版，再继续执行本任务。';
}

export function documentHash(sourceDoc: string | null | undefined): string | null {
  if (!sourceDoc) return null;
  const file = resolve(String(sourceDoc));
  if (!isFile(file)) throw new Error(`找不到需求文档：${file}`);
  return String(sha256File(file));
}

export function normalizeRoutePath(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  if (!text || text === 'about:blank' || text.startsWith('chrome-error:')) return '';
  if (/^https?:\/\//i.test(text)) {
    try {
      const parsed = new URL(text);
      const basePath = (parsed.pathname || '/').replace(/\/+$/, '') || '/';
      const hashRaw = parsed.hash && /^#!?\//.test(parsed.hash) ? parsed.hash.split('?')[0] ?? '' : '';
      const hash = hashRaw.replace(/\/+$/, '');
      return hash ? `${basePath === '/' ? '/' : basePath}${hash}` : basePath;
    } catch {
      return '';
    }
  }
  if (text.startsWith('/')) {
    const qIdx = text.indexOf('?');
    const hashIdx = text.indexOf('#');
    if (hashIdx !== -1 && /^#!?\//.test(text.slice(hashIdx))) {
      const basePart = text.slice(0, qIdx !== -1 && qIdx < hashIdx ? qIdx : hashIdx).replace(/\/+$/, '') || '/';
      const hashPart = (text.slice(hashIdx).split('?')[0] ?? '').replace(/\/+$/, '');
      return `${basePart === '/' ? '/' : basePart}${hashPart}`;
    }
    const clean = (text.split(/[?#]/, 1)[0] ?? '').replace(/\/+$/, '');
    return clean || '/';
  }
  return '';
}

export function collectInputRoutes(
  rawInput: unknown,
  options: { visitedRoutes?: unknown; visited_routes?: unknown; route?: unknown } = {},
): string[] {
  const candidates: unknown[] = [];
  const pushList = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const item of list) candidates.push(item);
  };
  pushList(options.visitedRoutes);
  pushList(options.visited_routes);
  if (options.route) candidates.push(options.route);
  if (isPlainRecord(rawInput)) {
    pushList(rawInput.visited_routes);
    if (rawInput.route) candidates.push(rawInput.route);
    if (Array.isArray(rawInput.features)) {
      for (const feat of rawInput.features) {
        if (isPlainRecord(feat) && feat.route) candidates.push(feat.route);
      }
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of candidates) {
    const norm = normalizeRoutePath(item);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export function filterObservedForRoutes(observed: ObservedControlsLike | null | undefined, visitedRoutes: unknown): ObservedControlsLike {
  if (!observed || !Array.isArray(visitedRoutes) || visitedRoutes.length === 0) {
    return observed ?? { all_testids: [], all_controls: [] };
  }
  const routeSet = new Set(visitedRoutes.map((r) => normalizeRoutePath(r)).filter(Boolean));
  if (routeSet.size === 0) return observed;
  const filteredRoutes: Record<string, unknown> = {};
  const testids = new Set<string>();
  for (const [route, ids] of Object.entries(observed.routes || {})) {
    if (!routeSet.has(normalizeRoutePath(route))) continue;
    filteredRoutes[route] = ids;
    if (Array.isArray(ids)) {
      for (const id of ids) {
        if (typeof id === 'string' && id) testids.add(id);
      }
    }
  }
  const filteredControls: Record<string, unknown> = {};
  for (const [route, list] of Object.entries(observed.controls || {})) {
    if (routeSet.has(normalizeRoutePath(route))) filteredControls[route] = list;
  }
  const allControls = (Array.isArray(observed.all_controls) ? observed.all_controls : []).filter((ctrl) => {
    const rec = isPlainRecord(ctrl) ? ctrl : {};
    return routeSet.has(normalizeRoutePath(rec.route || ''));
  });
  return {
    routes: filteredRoutes,
    all_testids: [...testids].sort(),
    controls: filteredControls,
    all_controls: allControls,
  };
}

export function isSameTaskSession(existingExec: unknown, currentSession = ''): boolean {
  if (!isPlainRecord(existingExec)) return true;
  const savedSess = String(existingExec.session || '').trim();
  const curSess = String(currentSession || '').trim();
  if (!savedSess && !curSess) return true;
  return savedSess === curSess;
}

export function resolveRowModule(item: JsonRecord): string {
  const explicit = String(item.module || '').trim();
  if (explicit) return explicit;
  const path = item.business_path;
  if (Array.isArray(path)) {
    for (let i = path.length - 1; i >= 0; i -= 1) {
      const part = String(path[i] || '').trim();
      if (part) return part;
    }
  }
  return '未分组';
}

export function normalizeOutOfScopeItems(list: unknown): OutOfScopeItem[] {
  if (!Array.isArray(list)) return [];
  const out: OutOfScopeItem[] = [];
  for (const item of list) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ target: item.trim(), reason: '未说明原因' });
    } else if (isPlainRecord(item)) {
      const target = String(item.target ?? item.name ?? item.id ?? '').trim();
      if (target) {
        out.push({ target, reason: String(item.reason || '未说明原因').trim() || '未说明原因' });
      }
    }
  }
  return out;
}

export function mergeFeaturesList(baseFeatures: unknown, deltaFeatures: unknown): JsonRecord[] {
  const merged: JsonRecord[] = (Array.isArray(baseFeatures) ? baseFeatures : []).map((f) => asRecord(structuredClone(f)));
  const indexById = new Map<string, number>();
  merged.forEach((feat, idx) => {
    const fid = String(feat.id || '').trim();
    if (fid) indexById.set(fid, idx);
  });
  for (const rawFeat of Array.isArray(deltaFeatures) ? deltaFeatures : []) {
    if (!isPlainRecord(rawFeat)) throw new Error('增量 features 中的功能点必须是 JSON 对象');
    const fid = String(rawFeat.id || '').trim();
    if (!fid) throw new Error('增量 features 中的功能点缺少 id');
    const existingIdx = indexById.get(fid);
    if (existingIdx === undefined) {
      indexById.set(fid, merged.length);
      merged.push(structuredClone(rawFeat));
      continue;
    }
    const existing = merged[existingIdx];
    if (!existing) continue;
    for (const field of ['name', 'module', 'kind', 'route', 'rules'] as const) {
      if (rawFeat[field] !== undefined && rawFeat[field] !== null && String(rawFeat[field]).trim() !== '') {
        existing[field] = String(rawFeat[field]).trim();
      }
    }
    const incomingControls = Array.isArray(rawFeat.controls)
      ? rawFeat.controls.map((c) => String(c || '').trim()).filter(Boolean)
      : [];
    if (incomingControls.length) {
      const existingControls = Array.isArray(existing.controls)
        ? existing.controls.map((c) => String(c || '').trim()).filter(Boolean)
        : [];
      existing.controls = [...new Set([...existingControls, ...incomingControls])];
    }
    const incomingOptions = Array.isArray(rawFeat.options)
      ? rawFeat.options.map((o) => String(o || '').trim()).filter(Boolean)
      : [];
    if (incomingOptions.length) {
      const existingOptions = Array.isArray(existing.options)
        ? existing.options.map((o) => String(o || '').trim()).filter(Boolean)
        : [];
      existing.options = [...new Set([...existingOptions, ...incomingOptions])];
    }
    const existingScenarios: JsonRecord[] = Array.isArray(existing.scenarios)
      ? existing.scenarios.map((s) => asRecord(s))
      : [];
    const scIdxById = new Map<string, number>();
    existingScenarios.forEach((sc, idx) => {
      const sid = String(sc.id || '').trim();
      if (sid) scIdxById.set(sid, idx);
    });
    for (const rawSc of Array.isArray(rawFeat.scenarios) ? rawFeat.scenarios : []) {
      if (!isPlainRecord(rawSc)) throw new Error(`功能点 ${fid} 的增量场景必须是 JSON 对象`);
      const sid = String(rawSc.id || '').trim();
      if (!sid) throw new Error(`功能点 ${fid} 的增量场景缺少 id`);
      const scIdx = scIdxById.get(sid);
      if (scIdx !== undefined) {
        existingScenarios[scIdx] = { ...existingScenarios[scIdx], ...structuredClone(rawSc), id: sid };
      } else {
        scIdxById.set(sid, existingScenarios.length);
        existingScenarios.push(structuredClone(rawSc));
      }
    }
    existing.scenarios = existingScenarios;
  }
  return merged;
}

export function nextAutoCaseId(usedIds: ReadonlySet<string>, startNum: number): string {
  let num = Math.max(1, startNum);
  while (usedIds.has(`TC-${String(num).padStart(3, '0')}`)) {
    num += 1;
  }
  return `TC-${String(num).padStart(3, '0')}`;
}

export function mergeCasesList(baseCases: unknown, deltaCases: unknown): JsonRecord[] {
  const merged: JsonRecord[] = (Array.isArray(baseCases) ? baseCases : []).map((c) => asRecord(structuredClone(c)));
  const indexById = new Map<string, number>();
  const usedIds = new Set<string>();
  merged.forEach((c, idx) => {
    const cid = String(c.id || '').trim();
    if (cid) {
      indexById.set(cid, idx);
      usedIds.add(cid);
    }
  });
  for (const rawCase of Array.isArray(deltaCases) ? deltaCases : []) {
    if (!isPlainRecord(rawCase)) throw new Error('增量 cases 中的用例必须是 JSON 对象');
    let cid = String(rawCase.id || '').trim();
    if (!cid) {
      cid = nextAutoCaseId(usedIds, merged.length + 1);
    }
    const existingIdx = indexById.get(cid);
    if (existingIdx !== undefined) {
      const prev = merged[existingIdx] ?? {};
      const next: JsonRecord = { ...prev, ...structuredClone(rawCase), id: cid };
      const hasExplicitCovers = Object.hasOwn(rawCase, 'covers') || Object.hasOwn(rawCase, 'scenarios');
      const hasNewSingleScenario = Object.hasOwn(rawCase, 'scenario') || Object.hasOwn(rawCase, 'scenario_id');
      if (!hasExplicitCovers && hasNewSingleScenario) {
        Reflect.deleteProperty(next, 'covers');
      }
      merged[existingIdx] = next;
    } else {
      usedIds.add(cid);
      indexById.set(cid, merged.length);
      merged.push({ ...structuredClone(rawCase), id: cid });
    }
  }
  return merged;
}

export function mergeOutOfScopeList(baseList: unknown, deltaList: unknown): OutOfScopeItem[] {
  const merged: OutOfScopeItem[] = [];
  const indexByTarget = new Map<string, number>();
  for (const item of [...normalizeOutOfScopeItems(baseList), ...normalizeOutOfScopeItems(deltaList)]) {
    const idx = indexByTarget.get(item.target);
    if (idx === undefined) {
      indexByTarget.set(item.target, merged.length);
      merged.push({ ...item });
    } else if (item.reason && item.reason !== '未说明原因') {
      const existing = merged[idx];
      if (existing) existing.reason = item.reason;
    }
  }
  return merged;
}

export function compactCoverageForResponse(report: unknown): unknown {
  if (!isPlainRecord(report)) return report;
  const {
    matrix: _m,
    traceability_matrix: _tm,
    metric_details: _md,
    structured_evidence: _se,
    unattributed_controls,
    gaps,
    ...rest
  } = report;
  const extraControls: JsonRecord = Array.isArray(unattributed_controls) && unattributed_controls.length > 20
    ? { unattributed_controls: unattributed_controls.slice(0, 20), unattributed_controls_total: unattributed_controls.length }
    : (unattributed_controls !== undefined ? { unattributed_controls } : {});
  let compactGaps: unknown = gaps;
  if (isPlainRecord(gaps)) {
    const { by_priority, by_category, items, ...gapRest } = gaps;
    const cappedItems: JsonRecord = Array.isArray(items) && items.length > 20
      ? { items: items.slice(0, 20), items_truncated: true }
      : (items !== undefined ? { items } : {});
    compactGaps = {
      ...gapRest,
      ...cappedItems,
      ...(isPlainRecord(by_priority)
        ? {
          by_priority_counts: Object.fromEntries(
            Object.entries(by_priority).map(([k, v]) => [k, Array.isArray(v) ? v.length : Number(v) || 0]),
          ),
        }
        : {}),
      ...(isPlainRecord(by_category)
        ? {
          by_category_counts: Object.fromEntries(
            Object.entries(by_category).map(([k, v]) => [k, Array.isArray(v) ? v.length : Number(v) || 0]),
          ),
        }
        : {}),
    };
  }
  return { ...rest, ...extraControls, ...(gaps !== undefined ? { gaps: compactGaps } : {}) };
}

export function isSmokeCase(caseObj: unknown): boolean {
  if (!isPlainRecord(caseObj)) return false;
  if (caseObj.kind === 'ui') {
    const extensions = isPlainRecord(caseObj.extensions) ? caseObj.extensions : {};
    const auto = isPlainRecord(extensions.automation) ? extensions.automation : {};
    const actions = Array.isArray(auto.actions) ? auto.actions : [];
    const assertions = Array.isArray(auto.assertions) ? auto.assertions : [];
    const hasInlineAssertion = actions.some((step) => isPlainRecord(step) && Object.hasOwn(step, 'assertion'));
    return actions.length === 0 || (!hasInlineAssertion && assertions.length === 0);
  }
  if (caseObj.kind === 'api') {
    return !isPlainRecord(caseObj.assertions) || !Number.isInteger(caseObj.assertions.status);
  }
  return false;
}
