// Render and read back the 14-column functional-case workbook contract plus coverage, gaps, and evidence sheets.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { isRecord, sha256File } from './files.mts';
import { EIGHT_METRIC_DEFS } from './coverage/index.mts';
import { SKILL } from './paths.mts';
import * as taskReportData from './task-report-data.mts';
import * as taskWorkbookData from './task-workbook-data.mts';
import * as workbookOverview from './workbook-overview.mts';
import { Alignment, Border, Comment, Font, PatternFill, Side } from './xlsx.mts';

const require = createRequire(import.meta.url);
const { validateSheet } = require('../../references/test-cases/scripts/validate-test-cases.mjs') as {
  validateSheet: (sheet: SheetLike, options: { expectedCases: number }) => SheetValidationResult;
};

interface SheetValidationResult {
  ok: boolean;
  errors: string[];
  [key: string]: unknown;
}

interface CellLike {
  value: unknown;
  font?: { name?: string };
  alignment?: Alignment;
  border?: Border;
  fill?: PatternFill;
  comment?: Comment;
  column_letter: string;
}

interface MergedRangeLike {
  min_row: number;
  max_row: number;
}

interface SheetLike {
  title: string;
  max_row: number;
  max_column: number;
  freeze_panes: string;
  print_title_rows: string;
  PAPERSIZE_A3: unknown;
  sheet_view: { zoomScale: number };
  sheet_properties: { pageSetUpPr: { fitToPage: boolean } };
  page_setup: { orientation: string; paperSize: unknown; fitToWidth: number; fitToHeight: number };
  row_dimensions: Record<number, { height: number }>;
  column_dimensions: Record<string, { width: number }>;
  merged_cells: { ranges: MergedRangeLike[] };
  row(index: number): CellLike[];
  cell(row: number, col: number): CellLike;
  merge_cells(range: { start_row: number; end_row: number; start_column: number; end_column: number }): void;
  iter_rows(options?: { min_row?: number; values_only?: false }): Iterable<CellLike[]>;
  iter_rows(options: { min_row?: number; values_only: true }): Iterable<unknown[]>;
}

interface WorkbookLike {
  active?: SheetLike;
  sheetnames: string[];
  worksheets: SheetLike[];
  create_sheet(title: string, index?: number): SheetLike;
  has(title: string): boolean;
  getSheet(title: string): SheetLike;
}

interface StructuredEvidence {
  case_id: unknown;
  design_version: unknown;
  execution: unknown;
  actions_total: unknown;
  actions_verified: unknown;
  assertions_total: unknown;
  assertions_passed: unknown;
  cold_replay: unknown;
  evidence_complete: unknown;
}

interface CaseDefinitionLike {
  id: string;
  design_version?: unknown;
  revision?: unknown;
}

interface CaseGroupLike {
  definition: CaseDefinitionLike;
  definition_hash: string;
  status: string;
  business_path: string[];
  original_business_path?: string[];
  folder_path?: string[];
  run_ids?: string[];
}

interface WorkbookRowLike {
  id: string;
  name: string;
  trace: string;
  description: string;
  preconditions: string;
  steps: string;
  expected: string;
  author: string;
  actual: string;
  conclusion: string;
  executor: string;
  environment: string;
  remarks: string;
  screenshots: string[];
  step_mapping: unknown;
  group: CaseGroupLike;
  structured_evidence?: StructuredEvidence;
  deviation?: taskWorkbookData.RequirementDeviationRecord | null;
  [key: string]: unknown;
}

interface DataFragmentItem {
  id: string;
  value: string;
}

type LongTextRow = [string, number, string];
type AppendCellsFn = (sheet: SheetLike, values: unknown[], longText: LongTextRow[]) => void;
type TableFn = (
  book: WorkbookLike,
  title: string,
  columns: ReadonlyArray<readonly [string, string, number]>,
  rows: Array<Record<string, unknown>>,
  longText: LongTextRow[],
) => void;

interface TreeNode {
  children: Map<string, TreeNode>;
  rows: WorkbookRowLike[];
}

interface MetricDetail {
  numerator: number;
  denominator: number;
  rate: number | null;
  unknown?: boolean;
}

interface PassRate {
  passed?: number;
  failed?: number;
  judged: number;
  rate: number | null;
}

interface BucketCount {
  count?: number;
}

interface TraceMatrixRow {
  feature_id?: string;
  feature_name?: string;
  scenario_id?: string;
  scenario_name?: string;
  assertion?: string;
  assertion_verified?: boolean;
  replay?: string;
  cold_replay?: boolean;
  out_of_scope?: boolean;
  out_of_scope_reason?: string;
  method?: string;
  status?: string;
  case_id?: string;
  execution?: string;
}

interface GapItem {
  id?: string;
  priority?: string;
  category?: string;
  feature_id?: string;
  scenario_id?: string;
  case_id?: string;
  label?: string;
  title?: string;
  reason?: string;
  source?: string;
}

interface CoverageResult {
  metric_details?: Record<string, MetricDetail>;
  pass_rate?: PassRate;
  blocked?: BucketCount;
  unverified?: BucketCount;
  unknown_scope?: BucketCount;
  excluded?: BucketCount;
  matrix?: TraceMatrixRow[];
  gaps?: { items?: GapItem[] };
  evidence?: { structured?: StructuredEvidence[] };
  component_table?: unknown[];
}

interface SnapshotLike {
  kind?: string;
  task_id?: string;
  project?: { name?: string };
  [key: string]: unknown;
}

export const TEMPLATE_ID = 'test-cases-14-column-v1';
export const HEADERS = [
  '用例标识', '用例名称', '功能需求追踪', '测试说明', '前置条件',
  '测试步骤', '预期结果', '用例编制人', '实际结果', '测试结论',
  '测试执行人', '验证环境', '备注', '截图',
];
export const FIELDS = [
  'id', 'name', 'trace', 'description', 'preconditions',
  'steps', 'expected', 'author', 'actual', 'conclusion',
  'executor', 'environment', 'remarks', 'screenshots',
] as const;
export const WIDTHS = [26, 34, 24, 36, 30, 52, 52, 20, 46, 22, 18, 30, 48, 36];
export const COLORS = ['FFD966', 'A9D18E', 'F4B183', 'BFBFBF'];
export const FILLS: Readonly<Record<string, string>> = Object.freeze({
  Pass: 'E2F0D9',
  Fail: 'FCE4D6',
  NotRun: 'EDEDED',
  通过: 'E2F0D9',
  失败: 'FCE4D6',
  未执行: 'EDEDED',
  未验证: 'FFF2CC',
  受阻: 'FFF2CC',
});

export const EVIDENCE_COLUMNS: ReadonlyArray<readonly [string, string, number]> = Object.freeze([
  ['case_id', 'case_id', 20],
  ['design_version', 'design_version', 16],
  ['execution', 'execution', 16],
  ['actions_total', 'actions_total', 15],
  ['actions_verified', 'actions_verified', 17],
  ['assertions_total', 'assertions_total', 17],
  ['assertions_passed', 'assertions_passed', 18],
  ['cold_replay', 'cold_replay', 14],
  ['evidence_complete', 'evidence_complete', 18],
]);

export const COVERAGE_MATRIX_COLUMNS: ReadonlyArray<readonly [string, string, number]> = Object.freeze([
  ['section', '统计分类', 16],
  ['item_id', '指标或功能标识', 30],
  ['name', '名称', 28],
  ['numerator', '分子', 10],
  ['denominator', '分母', 10],
  ['rate_text', '覆盖率/状态', 16],
  ['case_id', '关联用例', 18],
  ['execution', '执行状态', 14],
  ['assertion', '断言验证', 14],
  ['replay', '冷启回放', 14],
  ['note', '说明', 44],
]);

export const COVERAGE_GAPS_COLUMNS: ReadonlyArray<readonly [string, string, number]> = Object.freeze([
  ['priority', '优先级', 10],
  ['category_label', '缺口类别', 20],
  ['category', '类别代码', 22],
  ['target_id', '对象标识', 22],
  ['feature_id', '功能 ID', 18],
  ['scenario_id', '场景 ID', 18],
  ['case_id', '用例 ID', 18],
  ['label', '缺口项', 32],
  ['reason', '缺口原因与补齐要求', 48],
  ['source', '来源', 14],
]);

export const DEVIATION_COLUMNS: ReadonlyArray<readonly [string, string, number]> = Object.freeze([
  ['case_id', 'case_id', 20],
  ['display_id', 'display_id', 20],
  ['req_id', 'req_id', 16],
  ['deviation_flag', 'deviation_flag', 14],
  ['deviation_type', 'deviation_type', 24],
  ['requirement_expected', 'requirement_expected', 38],
  ['observed_actual', 'observed_actual', 42],
  ['evidence_ref', 'evidence_ref', 26],
  ['source', 'source', 20],
  ['resolution_status', 'resolution_status', 18],
]);

export const COMPONENT_COLUMNS: ReadonlyArray<readonly [string, string, number]> = Object.freeze([
  ['component_id', 'component_id', 22],
  ['page_url', 'page_url', 32],
  ['component_label', 'component_label', 24],
  ['control_kind', 'control_kind', 14],
  ['dimension_type', 'dimension_type', 14],
  ['partition_or_bound_id', 'partition_or_bound_id', 26],
  ['expected_behavior', 'expected_behavior', 36],
  ['case_id', 'case_id', 20],
  ['display_id', 'display_id', 20],
  ['execution_status', 'execution_status', 16],
  ['evidence_complete', 'evidence_complete', 16],
]);

export const REQUIRED_COMPANION_SHEETS = Object.freeze([
  '覆盖率矩阵',
  '未覆盖缺口',
  '执行证据',
  '需求偏差',
  '组件等价类边界',
] as const);

const GAP_CATEGORY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  uncovered_feature: '未设计功能',
  missing_scenario: '缺失必测场景',
  missing_boundary: '缺失边界场景',
  missing_equivalence: '缺失等价类场景',
  unexecuted_case: '未执行用例',
  assertionless_case: '无独立断言证据',
  unreplayed_case: '未冷启回放验证',
  blocked_item: '执行受阻项',
  unverified_item: '未验证项',
  uncovered_requirement: '未覆盖需求',
  unknown_constraint: '未知约束清单',
});

function makeFont({ bold = false } = {}) {
  return new Font({ name: '宋体', size: 11, bold });
}

function styleRow(sheet: SheetLike, number: number, { header = false, group = false } = {}) {
  let height = 1;
  const cells = sheet.row(number);
  const thin = new Side({ style: 'thin', color: 'D9D9D9' });
  const border = new Border({ left: thin, right: thin, top: thin, bottom: thin });
  const isTitle = header || group;
  const alignment = new Alignment({ vertical: isTitle ? 'center' : 'top', wrap_text: true });
  const font = makeFont({ bold: isTitle });
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i];
    if (!cell) continue;
    cell.font = font;
    cell.alignment = alignment;
    cell.border = border;
    if (header) cell.fill = new PatternFill('solid', 'BFBFBF');
    if (cell.value !== null && cell.value !== undefined && !group) {
      height = Math.max(height, taskWorkbookData.displayLines(String(cell.value), WIDTHS[i] ?? 20));
    }
  }
  const dim = sheet.row_dimensions[number];
  if (dim) {
    dim.height = isTitle ? 28 : Math.min(409, Math.max(48, height * 16 + 8));
  }
}

function writeGroupRow(
  sheet: SheetLike,
  name: string,
  depth: number,
  appendCells: AppendCellsFn,
  longText: LongTextRow[],
  { note = '' } = {},
) {
  appendCells(sheet, [name, ...Array<string>(11).fill(''), note, ''], longText);
  const number = sheet.max_row;
  styleRow(sheet, number, { group: true });
  const fill = new PatternFill('solid', COLORS[Math.min(depth, 4) - 1] ?? 'BFBFBF');
  for (let col = 1; col <= 12; col += 1) {
    sheet.cell(number, col).fill = fill;
  }
  sheet.merge_cells({ start_row: number, end_row: number, start_column: 1, end_column: 12 });
  sheet.cell(number, 1).comment = new Comment(`autoskill:business-level=${depth}`, 'autoSkill');
}

function truncateDisplay(value: unknown, sheet: SheetLike, column: number, longText: LongTextRow[]): unknown {
  if (typeof value !== 'string' || taskWorkbookData.displayLines(value, WIDTHS[column - 1] ?? 20) <= 20) {
    return value;
  }
  const reference = `${sheet.title}!R${sheet.max_row + 1}C${column}`;
  const fragments = taskWorkbookData.textFragments(value);
  for (let idx = 0; idx < fragments.length; idx += 1) {
    longText.push([reference, idx + 1, fragments[idx] ?? '']);
  }
  return `${value.slice(0, 180)}\n全文见「长文本」：${reference}`;
}

function writeCaseRow(sheet: SheetLike, row: WorkbookRowLike, appendCells: AppendCellsFn, longText: LongTextRow[]) {
  const values: unknown[] = FIELDS.map((key) => (key === 'screenshots' ? row.screenshots.join('\n') : row[key]));
  for (const index of [4, 5, 9, 12, 13, 14]) {
    values[index - 1] = truncateDisplay(values[index - 1], sheet, index, longText);
  }
  appendCells(sheet, values, longText);
  const number = sheet.max_row;
  styleRow(sheet, number);
  const fillHex = FILLS[row.conclusion] ?? FILLS[row.group.status] ?? 'EDEDED';
  sheet.cell(number, 10).fill = new PatternFill('solid', fillHex);
  sheet.cell(number, 1).comment = new Comment(
    `原始用例标识：${row.group.definition.id}\n定义哈希：${row.group.definition_hash}`,
    'autoSkill',
  );
}

function buildTree(rows: WorkbookRowLike[]): TreeNode {
  const root: TreeNode = { children: new Map(), rows: [] };
  for (const row of rows) {
    let node = root;
    for (const part of row.group.business_path) {
      let child = node.children.get(part);
      if (!child) {
        child = { children: new Map(), rows: [] };
        node.children.set(part, child);
      }
      node = child;
    }
    node.rows.push(row);
  }
  return root;
}

function writeTree(sheet: SheetLike, tree: TreeNode, depth: number, appendCells: AppendCellsFn, longText: LongTextRow[]) {
  for (const [name, node] of tree.children.entries()) {
    writeGroupRow(sheet, name, depth, appendCells, longText);
    for (const row of node.rows) {
      writeCaseRow(sheet, row, appendCells, longText);
    }
    writeTree(sheet, node, depth + 1, appendCells, longText);
  }
}

function isUnknownMetricDetail(detail: MetricDetail | undefined): boolean {
  if (!detail || detail.unknown) return true;
  if (typeof detail.denominator !== 'number' || detail.denominator <= 0) return true;
  return detail.rate === null || detail.rate === undefined;
}

function formatCoverageRateCell(detail: MetricDetail | undefined): string {
  if (!detail || isUnknownMetricDetail(detail) || detail.rate === null) return '未知';
  return `${(detail.rate * 100).toFixed(1)}%`;
}

function buildEightMetricSheetRows(details: Record<string, MetricDetail>): Array<Record<string, unknown>> {
  return EIGHT_METRIC_DEFS.map(({ key, label }) => {
    const d = details[key] ?? { numerator: 0, denominator: 0, rate: null, unknown: true };
    const unknown = isUnknownMetricDetail(d);
    return {
      section: '八维覆盖率',
      item_id: key,
      name: label,
      numerator: unknown ? 0 : d.numerator,
      denominator: unknown ? '未知' : d.denominator,
      rate_text: formatCoverageRateCell(d),
      case_id: '—',
      execution: '—',
      assertion: '—',
      replay: '—',
      note: unknown ? '分母为 0 或未知，严禁计为 100%' : `${d.numerator}/${d.denominator}`,
    };
  });
}

function buildStatusBucketSheetRows(cov: CoverageResult | null | undefined): Array<Record<string, unknown>> {
  const pr = cov?.pass_rate ?? { passed: 0, failed: 0, judged: 0, rate: null };
  const hasJudged = pr.judged > 0 && pr.rate !== null;
  const rows: Array<Record<string, unknown>> = [{
    section: '独立状态统计',
    item_id: 'pass_rate',
    name: '通过率（失败不计入通过）',
    numerator: pr.passed ?? 0,
    denominator: pr.judged > 0 ? pr.judged : '未知',
    rate_text: hasJudged && pr.rate !== null ? `${(pr.rate * 100).toFixed(1)}%` : '未知',
    case_id: '—',
    execution: '—',
    assertion: '—',
    replay: '—',
    note: `通过 ${pr.passed ?? 0} / 已判定 ${pr.judged ?? 0}（失败 ${pr.failed ?? 0}）`,
  }];
  const statusBuckets: Array<[string, string, number, string]> = [
    ['blocked', '受阻项 (Blocked)', cov?.blocked?.count ?? 0, '执行受阻单独披露'],
    ['unverified', '未验证项 (Unverified)', cov?.unverified?.count ?? 0, '缺少独立断言或版本过期单独披露'],
    ['unknown_scope', '未知范围/约束 (Unknown)', cov?.unknown_scope?.count ?? 0, '未知边界与未归属项单独披露'],
    ['out_of_scope', '范围外排除项 (Excluded)', cov?.excluded?.count ?? 0, '显式排除功能或用例单独披露'],
  ];
  for (const [id, name, count, note] of statusBuckets) {
    rows.push({
      section: '独立状态统计',
      item_id: id,
      name,
      numerator: count,
      denominator: '—',
      rate_text: `${count} 项`,
      case_id: '—',
      execution: '—',
      assertion: '—',
      replay: '—',
      note,
    });
  }
  return rows;
}

function formatTraceMatrixSheetRow(mRow: TraceMatrixRow): Record<string, unknown> {
  const itemName = [mRow.feature_name, mRow.scenario_name].filter(Boolean).join(' · ') || mRow.scenario_id || '—';
  const assertion = mRow.assertion || (mRow.assertion_verified ? 'passed' : 'unverified');
  const replay = mRow.replay || (mRow.cold_replay ? 'verified' : 'not_replayed');
  const note = mRow.out_of_scope ? (mRow.out_of_scope_reason || '范围外排除') : `方法：${mRow.method || 'functional'}`;
  return {
    section: '功能级覆盖明细',
    item_id: `${mRow.feature_id || '—'} / ${mRow.scenario_id || '—'}`,
    name: itemName,
    numerator: mRow.assertion_verified ? 1 : 0,
    denominator: mRow.out_of_scope ? 0 : 1,
    rate_text: mRow.out_of_scope ? '排除' : mRow.status,
    case_id: mRow.case_id || '未绑定',
    execution: mRow.execution || 'not_run',
    assertion,
    replay,
    note,
  };
}

function buildCoverageMatrixSheetRows(cov: CoverageResult | null | undefined): Array<Record<string, unknown>> {
  const details = cov?.metric_details ?? {};
  const traceList = Array.isArray(cov?.matrix) ? cov.matrix : [];
  return [
    ...buildEightMetricSheetRows(details),
    ...buildStatusBucketSheetRows(cov),
    ...traceList.map(formatTraceMatrixSheetRow),
  ];
}

function formatGapSheetRow(gap: GapItem): Record<string, unknown> {
  const cat = gap.category || 'gap';
  return {
    priority: gap.priority || 'P2',
    category_label: GAP_CATEGORY_LABELS[cat] ?? cat,
    category: cat,
    target_id: gap.id || gap.case_id || gap.scenario_id || gap.feature_id || '—',
    feature_id: gap.feature_id || '',
    scenario_id: gap.scenario_id || '',
    case_id: gap.case_id || '',
    label: gap.label || gap.title || '',
    reason: gap.reason || '',
    source: gap.source || 'coverage',
  };
}

function buildCoverageGapsSheetRows(cov: CoverageResult | null | undefined): Array<Record<string, unknown>> {
  const items = Array.isArray(cov?.gaps?.items) ? cov.gaps.items : [];
  return items.map(formatGapSheetRow);
}

function toEvidenceSheetRecord(ev: StructuredEvidence): Record<string, unknown> {
  return {
    case_id: ev.case_id,
    design_version: ev.design_version,
    execution: ev.execution,
    actions_total: ev.actions_total,
    actions_verified: ev.actions_verified,
    assertions_total: ev.assertions_total,
    assertions_passed: ev.assertions_passed,
    cold_replay: Boolean(ev.cold_replay),
    evidence_complete: Boolean(ev.evidence_complete),
  };
}

function fallbackEvidenceForWorkbookRow(row: WorkbookRowLike): StructuredEvidence {
  const def = row.group.definition;
  return {
    case_id: def.id,
    design_version: def.design_version ?? def.revision ?? 1,
    execution: 'not_run',
    actions_total: 0,
    actions_verified: 0,
    assertions_total: 0,
    assertions_passed: 0,
    cold_replay: false,
    evidence_complete: false,
  };
}

function buildExecutionEvidenceSheetRows(rows: WorkbookRowLike[], cov: CoverageResult | null | undefined): Array<Record<string, unknown>> {
  if (rows.length > 0) {
    return rows.map((row) => toEvidenceSheetRecord(row.structured_evidence ?? fallbackEvidenceForWorkbookRow(row)));
  }
  const list = Array.isArray(cov?.evidence?.structured) ? cov.evidence.structured : [];
  return list.map(toEvidenceSheetRecord);
}

function buildDeviationSheetRows(rows: WorkbookRowLike[], snapshot: SnapshotLike): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const dev = row.deviation;
    if (!dev || dev.flagged !== true) continue;
    out.push({
      case_id: row.group.definition.id,
      display_id: row.id,
      req_id: dev.req_id,
      deviation_flag: true,
      deviation_type: dev.type,
      requirement_expected: dev.requirement_expected,
      observed_actual: dev.observed_actual,
      evidence_ref: dev.evidence_ref,
      source: dev.source,
      resolution_status: 'open',
    });
  }
  const sources = isRecord(snapshot.sources) ? snapshot.sources : null;
  const reconcile = isRecord(snapshot.reconcile)
    ? snapshot.reconcile
    : (isRecord(sources?.reconcile) ? sources.reconcile : null);
  const conflicts = Array.isArray(reconcile?.conflicts) ? reconcile.conflicts : [];
  for (const rawConflict of conflicts) {
    if (!isRecord(rawConflict)) continue;
    const fieldId = String(rawConflict.field ?? rawConflict.id ?? '').trim();
    const property = String(rawConflict.property ?? '').trim();
    const valuesRec = isRecord(rawConflict.values) ? rawConflict.values : null;
    const reqValue = valuesRec && valuesRec.requirement !== undefined && valuesRec.requirement !== null
      ? String(valuesRec.requirement)
      : '';
    const observedParts = valuesRec
      ? Object.entries(valuesRec)
        .filter(([src, val]) => src !== 'requirement' && val !== undefined && val !== null)
        .map(([src, val]) => `${src}=${String(val)}`)
      : [];
    const sourcesList = Array.isArray(rawConflict.sources)
      ? rawConflict.sources.map((s) => String(s ?? '').trim()).filter(Boolean)
      : [];
    const message = String(rawConflict.message ?? '').trim();
    const reqExpected = reqValue
      ? `${property ? `${property}: ` : ''}${reqValue}`
      : message;
    const observedActual = observedParts.length > 0
      ? observedParts.join('; ')
      : message;
    const evidenceRef = String(rawConflict.id ?? '').trim()
      || (sourcesList.length > 0 ? `${fieldId} (${sourcesList.join(',')})` : fieldId);
    out.push({
      case_id: '',
      display_id: '',
      req_id: fieldId,
      deviation_flag: true,
      deviation_type: 'constraint_conflict',
      requirement_expected: reqExpected,
      observed_actual: observedActual,
      evidence_ref: evidenceRef,
      source: 'source_reconcile',
      resolution_status: 'open',
    });
  }
  const gaps = isRecord(reconcile?.gaps) ? reconcile.gaps : null;
  const unimplemented = Array.isArray(gaps?.unimplemented_requirements) ? gaps.unimplemented_requirements : [];
  for (const rawUnimpl of unimplemented) {
    if (!isRecord(rawUnimpl)) continue;
    const reqId = String(rawUnimpl.id ?? rawUnimpl.req_id ?? '');
    out.push({
      case_id: '',
      display_id: '',
      req_id: reqId,
      deviation_flag: true,
      deviation_type: 'unimplemented_requirement',
      requirement_expected: String(rawUnimpl.title ?? rawUnimpl.expected ?? reqId),
      observed_actual: String(rawUnimpl.reason ?? '未在 DOM 或运行证据中观察到对应实现'),
      evidence_ref: '',
      source: 'source_reconcile',
      resolution_status: 'open',
    });
  }
  return out;
}

function buildComponentSheetRows(
  rows: WorkbookRowLike[],
  snapshot: SnapshotLike,
  cov: CoverageResult | null = null,
): Array<Record<string, unknown>> {
  const sources = isRecord(snapshot.sources) ? snapshot.sources : null;
  const rawTable = Array.isArray(cov?.component_table)
    ? cov.component_table
    : (Array.isArray(snapshot.component_table)
      ? snapshot.component_table
      : (Array.isArray(sources?.component_table) ? sources.component_table : []));
  if (rawTable.length === 0) return [];
  const originalToDisplay = new Map<string, string>(
    rows.map((row) => [row.group.definition.id, row.id]),
  );
  const out: Array<Record<string, unknown>> = [];
  for (const rawEntry of rawTable) {
    if (!isRecord(rawEntry)) continue;
    const caseId = String(rawEntry.case_id ?? '');
    const displayId = String(rawEntry.display_id ?? '') || (caseId ? (originalToDisplay.get(caseId) ?? '') : '');
    out.push({
      component_id: String(rawEntry.component_id ?? ''),
      page_url: String(rawEntry.page_url ?? ''),
      component_label: String(rawEntry.component_label ?? ''),
      control_kind: String(rawEntry.control_kind ?? ''),
      dimension_type: String(rawEntry.dimension_type ?? ''),
      partition_or_bound_id: String(rawEntry.partition_or_bound_id ?? ''),
      expected_behavior: String(rawEntry.expected_behavior ?? ''),
      case_id: caseId,
      display_id: displayId,
      execution_status: String(rawEntry.execution_status ?? ''),
      evidence_complete: Boolean(rawEntry.evidence_complete),
    });
  }
  return out;
}

export function render(
  book: WorkbookLike,
  snapshot: SnapshotLike,
  appendCells: AppendCellsFn,
  table: TableFn,
  longText: LongTextRow[],
): WorkbookRowLike[] {
  const [rows, data] = taskWorkbookData.rows(snapshot) as unknown as [WorkbookRowLike[], DataFragmentItem[]];
  const sheet = book.create_sheet('功能测试用例', 0);
  appendCells(sheet, HEADERS, longText);
  styleRow(sheet, 1, { header: true });
  for (let i = 0; i < WIDTHS.length; i += 1) {
    const colDim = sheet.column_dimensions[sheet.cell(1, i + 1).column_letter];
    if (colDim) colDim.width = WIDTHS[i] ?? 20;
  }
  writeTree(sheet, buildTree(rows), 1, appendCells, longText);
  if (!rows.length) {
    const scope = snapshot.kind === 'project_export' ? '本次导出没有用例' : '本任务尚未形成用例';
    writeGroupRow(sheet, snapshot.project?.name || '业务系统', 1, appendCells, longText, {
      note: `${scope}；空范围不表示覆盖或测试通过。`,
    });
  }
  sheet.freeze_panes = 'D2';
  sheet.sheet_view.zoomScale = 80;
  sheet.sheet_properties.pageSetUpPr.fitToPage = true;
  sheet.page_setup.orientation = 'landscape';
  sheet.page_setup.paperSize = sheet.PAPERSIZE_A3;
  sheet.page_setup.fitToWidth = 1;
  sheet.page_setup.fitToHeight = 0;
  sheet.print_title_rows = '1:1';

  const cov = taskReportData.evaluateSnapshotCoverage(snapshot as unknown as Parameters<typeof taskReportData.evaluateSnapshotCoverage>[0]) as CoverageResult;
  table(book, '覆盖率矩阵', COVERAGE_MATRIX_COLUMNS, buildCoverageMatrixSheetRows(cov), longText);
  table(book, '未覆盖缺口', COVERAGE_GAPS_COLUMNS, buildCoverageGapsSheetRows(cov), longText);
  table(book, '执行证据', EVIDENCE_COLUMNS, buildExecutionEvidenceSheetRows(rows, cov), longText);
  table(book, '需求偏差', DEVIATION_COLUMNS, buildDeviationSheetRows(rows, snapshot), longText);
  table(book, '组件等价类边界', COMPONENT_COLUMNS, buildComponentSheetRows(rows, snapshot, cov), longText);

  const mapping: Array<Record<string, unknown>> = rows.map((row) => ({
    display: row.id,
    original: row.group.definition.id,
    version: row.group.definition_hash,
    path: row.group.business_path,
    original_path: row.group.original_business_path,
    folder_path: row.group.folder_path ?? [],
    task: snapshot.task_id,
    runs: row.group.run_ids,
    steps: {
      编号所在表: row.steps.includes('/完整步骤') ? '测试数据' : '功能测试用例',
      对应关系: row.step_mapping,
    },
    scope: 'FT 仅在本报告快照内编号；原始标识和定义版本不变，跨任务以原始标识＋定义哈希关联。',
  }));
  table(book, '编号映射', [
    ['display', '本报告 FT 标识', 30],
    ['original', '原始用例标识', 28],
    ['version', '冻结定义 SHA256', 68],
    ['path', '本报告业务路径', 60],
    ['original_path', '来源业务路径', 60],
    ['task', '任务标识', 30],
    ['runs', '关联运行', 60],
    ['steps', '原步骤号到展示步骤号', 40],
    ['scope', '编号范围', 65],
    ['folder_path', '本次导出的文件夹组织路径', 65],
  ], mapping, longText);

  if (data.length) {
    const fragments: Array<Record<string, unknown>> = [];
    for (const item of data) {
      const textParts = taskWorkbookData.textFragments(item.value);
      for (let idx = 0; idx < textParts.length; idx += 1) {
        fragments.push({ id: item.id, value: textParts[idx], part: idx + 1 });
      }
    }
    table(book, '测试数据', [
      ['id', '原文引用', 50],
      ['value', '原文片段（按片段顺序直接拼接）', 110],
      ['part', '片段顺序', 12],
    ], fragments, longText);
  }
  return rows;
}

function collectSheetCaseRecords(sheet: SheetLike, grouped: Set<number>): Map<string, unknown[]> {
  const actual = new Map<string, unknown[]>();
  let rowNum = 2;
  for (const row of sheet.iter_rows({ min_row: 2, values_only: true })) {
    const first = String(row[0] ?? '').trim();
    if (grouped.has(rowNum)) {
      if (first === '未分组' || first === taskWorkbookData.PENDING_FUNCTION) {
        throw new Error(`正式 Excel 质量门禁失败：分组行包含非法占位分组「${first}」`);
      }
    } else if (first) {
      actual.set(first, row);
    }
    rowNum += 1;
  }
  return actual;
}

function assertStepAndExpectedQuality(rowId: string, stepCell: string, expectedCell: string): void {
  const hasPlaceholder = !expectedCell.trim()
    || taskWorkbookData.PLACEHOLDER_QUALITY_RE.test(stepCell)
    || taskWorkbookData.PLACEHOLDER_QUALITY_RE.test(expectedCell);
  if (hasPlaceholder) {
    throw new Error(`正式 Excel 质量门禁失败：用例 ${rowId} 存在「待确认/TBD/TODO」步骤或缺失预期`);
  }
  for (const line of stepCell.split(/\r?\n/)) {
    if (taskWorkbookData.isRawAutomationStep(line)) {
      throw new Error(`正式 Excel 质量门禁失败：用例 ${rowId} 包含裸自动化指令（${line}）`);
    }
  }
}

function assertConclusionEvidenceGate(
  row: WorkbookRowLike,
  conclusionCell: string,
  evidenceByCaseId: Map<string, StructuredEvidence>,
): void {
  if (conclusionCell !== '通过') return;
  const ev = evidenceByCaseId.get(row.group.definition.id);
  const total = Number(ev?.assertions_total ?? 0);
  const passed = Number(ev?.assertions_passed ?? 0);
  if (ev?.execution !== 'passed' || total <= 0 || passed < total) {
    throw new Error(`正式 Excel 质量门禁失败：用例 ${row.id} 未执行或缺少独立断言证据，严禁标为「通过」`);
  }
}

function assertSavedRowQualityGates(
  row: WorkbookRowLike,
  record: unknown[] | undefined,
  evidenceByCaseId: Map<string, StructuredEvidence>,
): void {
  if (!record || record[9] !== row.conclusion || record[7] !== row.author) {
    throw new Error('保存后的用例身份或执行结论不匹配，未交付文件');
  }
  if (String(record[1] ?? '').includes('未分组') || String(record[2] ?? '') === '未分组') {
    throw new Error(`正式 Excel 质量门禁失败：用例 ${row.id} 存在「未分组」归属`);
  }
  assertStepAndExpectedQuality(row.id, String(record[5] ?? ''), String(record[6] ?? ''));
  assertConclusionEvidenceGate(row, String(record[9] ?? ''), evidenceByCaseId);
}

function verifyCaseQualityGates(
  sheet: SheetLike,
  grouped: Set<number>,
  rows: WorkbookRowLike[],
  evidenceByCaseId: Map<string, StructuredEvidence>,
): void {
  const actual = collectSheetCaseRecords(sheet, grouped);
  for (const row of rows) {
    assertSavedRowQualityGates(row, actual.get(row.id), evidenceByCaseId);
  }
}

function verifyCompanionHeaders(
  book: WorkbookLike,
  sheetName: string,
  columns: ReadonlyArray<readonly [string, string, number]>,
  errorMessage: string,
): SheetLike {
  const sheet = book.getSheet(sheetName);
  const expectedHeaders = columns.map(([, label]) => label);
  const actualHeaders = sheet.row(1).slice(0, expectedHeaders.length).map((cell) => cell.value);
  if (actualHeaders.length !== expectedHeaders.length || actualHeaders.some((v, i) => v !== expectedHeaders[i])) {
    throw new Error(errorMessage);
  }
  return sheet;
}

function verifyCompanionSheets(book: WorkbookLike, rows: WorkbookRowLike[]): Map<string, StructuredEvidence> {
  for (const requiredSheet of REQUIRED_COMPANION_SHEETS) {
    if (!book.has(requiredSheet)) {
      throw new Error(`测试用例工作簿缺少必需的独立工作表：${requiredSheet}`);
    }
  }
  const evSheet = verifyCompanionHeaders(book, '执行证据', EVIDENCE_COLUMNS, '执行证据工作表字段结构与 9 列证据模型不匹配');
  verifyCompanionHeaders(book, '需求偏差', DEVIATION_COLUMNS, '需求偏差工作表字段结构与 10 列模型不匹配');
  verifyCompanionHeaders(book, '组件等价类边界', COMPONENT_COLUMNS, '组件等价类边界工作表字段结构与 11 列模型不匹配');
  const evidenceByCaseId = new Map<string, StructuredEvidence>();
  for (const line of evSheet.iter_rows({ min_row: 2, values_only: true })) {
    if (!line[0]) continue;
    evidenceByCaseId.set(String(line[0]), {
      case_id: line[0],
      design_version: line[1],
      execution: line[2],
      actions_total: line[3],
      actions_verified: line[4],
      assertions_total: line[5],
      assertions_passed: line[6],
      cold_replay: line[7],
      evidence_complete: line[8],
    });
  }
  if (rows.length > 0 && evidenceByCaseId.size !== rows.length) {
    throw new Error('执行证据工作表行数与主表用例数不一致');
  }
  return evidenceByCaseId;
}

function collectGroupedRowNumbers(sheet: SheetLike): Set<number> {
  const grouped = new Set<number>();
  for (const merged of sheet.merged_cells.ranges) {
    for (let r = merged.min_row; r <= merged.max_row; r += 1) grouped.add(r);
  }
  return grouped;
}

function verifyIdMappingAndFonts(book: WorkbookLike, rows: WorkbookRowLike[]): void {
  const mapped = new Set<string>();
  for (const r of book.getSheet('编号映射').iter_rows({ min_row: 2, values_only: true })) {
    mapped.add(JSON.stringify([r[0], r[1], r[2]]));
  }
  const expected = new Set(rows.map((r) => JSON.stringify([r.id, r.group.definition.id, r.group.definition_hash])));
  if (mapped.size !== expected.size || [...mapped].some((v) => !expected.has(v))) {
    throw new Error('保存后的原始用例编号映射不匹配，未交付文件');
  }
  for (const worksheet of book.worksheets) {
    assertWorksheetSongtiFont(worksheet);
  }
}

function assertWorksheetSongtiFont(worksheet: SheetLike): void {
  for (const line of worksheet.iter_rows()) {
    for (const cell of line) {
      if (cell.value !== null && cell.value !== undefined && cell.font?.name !== '宋体') {
        throw new Error('保存后的工作簿字体不符合宋体规则，未交付文件');
      }
    }
  }
}

export function verify(book: WorkbookLike, rows: WorkbookRowLike[]) {
  const sheet = book.getSheet('功能测试用例');
  const names = book.sheetnames;
  if (names[0] !== '概览' || names[1] !== sheet.title || book.active?.title !== '概览' || sheet.max_column !== 14) {
    throw new Error('测试用例工作簿主表或 14 列结构不匹配');
  }
  workbookOverview.verify(book.active as unknown as Parameters<typeof workbookOverview.verify>[0], rows as unknown as Parameters<typeof workbookOverview.verify>[1]);
  const result = validateSheet(sheet, { expectedCases: rows.length });
  if (!result.ok) {
    throw new Error(`测试用例工作簿结构校验失败：${result.errors.slice(0, 5).join('；')}`);
  }
  const evidenceByCaseId = verifyCompanionSheets(book, rows);
  verifyCaseQualityGates(sheet, collectGroupedRowNumbers(sheet), rows, evidenceByCaseId);
  verifyIdMappingAndFonts(book, rows);

  const folder = join(SKILL, 'references/test-cases');
  const hashes: Record<string, string> = {};
  for (const name of ['SKILL.md', 'references/workbook-rules.md', 'scripts/validate-test-cases.mjs']) {
    hashes[name] = sha256File(join(folder, name));
  }
  return {
    structure: result,
    rule_files_sha256: hashes,
    case_rows: rows.length,
    case_ids_match: true,
    companion_sheets: [...REQUIRED_COMPANION_SHEETS],
    semantic_validation: '已通过正式 Excel 质量门禁：无未分组、无待确认/TBD/TODO、无裸自动化指令、无缺证据伪造通过。',
    numbering_scope: '报告快照内一对一映射；至少三位序号，1000 以上自然扩位。',
    visual_validation: 'not_performed_by_runtime',
  };
}
