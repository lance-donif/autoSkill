// Render and read back the dual-sheet deliverable workbook: 概览 and 14-column 功能测试用例.
import { textOrEmpty } from './core/text.mts';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { SKILL } from './paths.mts';
import { sha256File } from './files.mts';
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
  comment?: Comment | null;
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

type AppendCellsFn = (sheet: SheetLike, values: unknown[]) => void;

interface TreeNode {
  children: Map<string, TreeNode>;
  rows: WorkbookRowLike[];
}

interface SnapshotLike {
  kind?: string;
  task_id?: string;
  project?: { name?: string };
  [key: string]: unknown;
}

export const TEMPLATE_ID = 'test-cases-14-column-v1';
export const EXPECTED_SHEET_NAMES = Object.freeze(['概览', '功能测试用例'] as const);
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
  { note = '' } = {},
) {
  appendCells(sheet, [name, ...Array.from({ length: 11 }, () => ''), note, '']);
  const number = sheet.max_row;
  styleRow(sheet, number, { group: true });
  const fill = new PatternFill('solid', COLORS[Math.min(depth, 4) - 1] ?? 'BFBFBF');
  for (let col = 1; col <= 12; col += 1) {
    sheet.cell(number, col).fill = fill;
  }
  sheet.merge_cells({ start_row: number, end_row: number, start_column: 1, end_column: 12 });
  sheet.cell(number, 1).comment = new Comment(`autoskill:business-level=${depth}`, 'autoSkill');
}

function writeCaseRow(sheet: SheetLike, row: WorkbookRowLike, appendCells: AppendCellsFn) {
  const values: unknown[] = FIELDS.map((key) => (key === 'screenshots' ? row.screenshots.join('\n') : row[key]));
  appendCells(sheet, values);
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

function writeTree(sheet: SheetLike, tree: TreeNode, depth: number, appendCells: AppendCellsFn) {
  for (const [name, node] of tree.children.entries()) {
    writeGroupRow(sheet, name, depth, appendCells);
    for (const row of node.rows) {
      writeCaseRow(sheet, row, appendCells);
    }
    writeTree(sheet, node, depth + 1, appendCells);
  }
}

export function render(
  book: WorkbookLike,
  snapshot: SnapshotLike,
  appendCells: AppendCellsFn,
): WorkbookRowLike[] {
  const [rows] = taskWorkbookData.rows(snapshot) as unknown as [WorkbookRowLike[], unknown[]];
  const sheet = book.create_sheet('功能测试用例', 0);
  appendCells(sheet, HEADERS);
  styleRow(sheet, 1, { header: true });
  for (let i = 0; i < WIDTHS.length; i += 1) {
    const colDim = sheet.column_dimensions[sheet.cell(1, i + 1).column_letter];
    if (colDim) colDim.width = WIDTHS[i] ?? 20;
  }
  writeTree(sheet, buildTree(rows), 1, appendCells);
  if (!rows.length) {
    const scope = snapshot.kind === 'project_export' ? '本次导出没有用例' : '本任务尚未形成用例';
    writeGroupRow(sheet, snapshot.project?.name || '业务系统', 1, appendCells, {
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
  return rows;
}

function collectSheetCaseRecords(sheet: SheetLike, grouped: Set<number>): Map<string, unknown[]> {
  const actual = new Map<string, unknown[]>();
  let rowNum = 2;
  for (const row of sheet.iter_rows({ min_row: 2, values_only: true })) {
    const first = textOrEmpty(row[0]).trim();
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

function assertConclusionEvidenceGate(row: WorkbookRowLike, conclusionCell: string): void {
  if (conclusionCell !== '通过') return;
  const ev = row.structured_evidence;
  const total = Number(ev?.assertions_total ?? 0);
  const passed = Number(ev?.assertions_passed ?? 0);
  if (ev?.execution !== 'passed' || total <= 0 || passed < total) {
    throw new Error(`正式 Excel 质量门禁失败：用例 ${row.id} 未执行或缺少独立断言证据，严禁标为「通过」`);
  }
}

function assertSavedRowQualityGates(row: WorkbookRowLike, record: unknown[] | undefined): void {
  if (!record || record[9] !== row.conclusion || record[7] !== row.author) {
    throw new Error('保存后的用例身份或执行结论不匹配，未交付文件');
  }
  if (textOrEmpty(record[1]).includes('未分组') || textOrEmpty(record[2]) === '未分组') {
    throw new Error(`正式 Excel 质量门禁失败：用例 ${row.id} 存在「未分组」归属`);
  }
  assertStepAndExpectedQuality(row.id, textOrEmpty(record[5]), textOrEmpty(record[6]));
  assertConclusionEvidenceGate(row, String(record[9] ?? ''));
}

function verifyCaseQualityGates(sheet: SheetLike, grouped: Set<number>, rows: WorkbookRowLike[]): void {
  const actual = collectSheetCaseRecords(sheet, grouped);
  for (const row of rows) {
    assertSavedRowQualityGates(row, actual.get(row.id));
  }
}

function collectGroupedRowNumbers(sheet: SheetLike): Set<number> {
  const grouped = new Set<number>();
  for (const merged of sheet.merged_cells.ranges) {
    for (let r = merged.min_row; r <= merged.max_row; r += 1) {
      grouped.add(r);
    }
  }
  return grouped;
}

function parseIdentityComment(commentText: string): { originalId: string; definitionHash: string } {
  const idMatch = commentText.match(/原始用例标识：([^\r\n]+)/);
  const hashMatch = commentText.match(/定义哈希：([^\r\n]+)/);
  return {
    originalId: idMatch?.[1]?.trim() ?? '',
    definitionHash: hashMatch?.[1]?.trim() ?? '',
  };
}

function verifyIdCommentsAndFonts(
  book: WorkbookLike,
  sheet: SheetLike,
  grouped: Set<number>,
  rows: WorkbookRowLike[],
): void {
  const mapped = new Set<string>();
  let rowNum = 2;
  for (const cells of sheet.iter_rows({ min_row: 2 })) {
    const idCell = cells[0];
    const displayId = textOrEmpty(idCell?.value).trim();
    if (!grouped.has(rowNum) && displayId) {
      const commentText = typeof idCell?.comment?.text === 'string' ? idCell.comment.text : '';
      const { originalId, definitionHash } = parseIdentityComment(commentText);
      mapped.add(JSON.stringify([displayId, originalId, definitionHash]));
    }
    rowNum += 1;
  }
  const expected = new Set(rows.map((r) => JSON.stringify([r.id, r.group.definition.id, r.group.definition_hash])));
  if (mapped.size !== expected.size || [...mapped].some((v) => !expected.has(v))) {
    throw new Error('保存后的原始用例批注标识不匹配，未交付文件');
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
  const names = book.sheetnames;
  if (
    names.length !== EXPECTED_SHEET_NAMES.length
    || names[0] !== EXPECTED_SHEET_NAMES[0]
    || names[1] !== EXPECTED_SHEET_NAMES[1]
    || book.active?.title !== '概览'
  ) {
    throw new Error(`测试用例工作簿必须仅包含「${EXPECTED_SHEET_NAMES.join('」、「')}」，实际为：${names.join('、')}`);
  }
  const sheet = book.getSheet('功能测试用例');
  if (sheet.max_column !== HEADERS.length) {
    throw new Error('测试用例工作簿主表 14 列结构不匹配');
  }
  workbookOverview.verify(book.active as unknown as Parameters<typeof workbookOverview.verify>[0], rows as unknown as Parameters<typeof workbookOverview.verify>[1]);
  const result = validateSheet(sheet, { expectedCases: rows.length });
  if (!result.ok) {
    throw new Error(`测试用例工作簿结构校验失败：${result.errors.slice(0, 5).join('；')}`);
  }
  const grouped = collectGroupedRowNumbers(sheet);
  verifyCaseQualityGates(sheet, grouped, rows);
  verifyIdCommentsAndFonts(book, sheet, grouped, rows);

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
    semantic_validation: '已通过正式 Excel 质量门禁：无未分组、无待确认/TBD/TODO、无裸自动化指令、无缺证据伪造通过。',
    numbering_scope: '报告快照内一对一映射；至少三位序号，1000 以上自然扩位。',
    visual_validation: 'not_performed_by_runtime',
  };
}
