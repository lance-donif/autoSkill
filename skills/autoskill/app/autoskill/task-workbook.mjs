// Render and read back the user-supplied functional-case workbook contract.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateSheet } from '../../references/test-cases/scripts/validate-test-cases.mjs';
import { SKILL } from './paths.mjs';
import * as taskWorkbookData from './task-workbook-data.mjs';
import * as workbookOverview from './workbook-overview.mjs';
import { Alignment, Border, Comment, Font, PatternFill, Side } from './xlsx.mjs';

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
];
export const WIDTHS = [26, 34, 24, 36, 30, 52, 52, 20, 46, 22, 18, 30, 48, 36];
export const COLORS = ['FFD966', 'A9D18E', 'F4B183', 'BFBFBF'];
export const FILLS = Object.freeze({ Pass: 'E2F0D9', Fail: 'FCE4D6', NotRun: 'EDEDED' });

function makeFont({ bold = false } = {}) {
  return new Font({ name: '宋体', size: 11, bold });
}

function styleRow(sheet, number, { header = false, group = false } = {}) {
  let height = 1;
  const cells = sheet.row(number);
  const thin = new Side({ style: 'thin', color: 'D9D9D9' });
  const border = new Border({ left: thin, right: thin, top: thin, bottom: thin });
  const alignment = new Alignment({ vertical: header || group ? 'center' : 'top', wrap_text: true });
  const font = makeFont({ bold: header || group });
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i];
    cell.font = font;
    cell.alignment = alignment;
    cell.border = border;
    if (header) cell.fill = new PatternFill('solid', 'BFBFBF');
    if (cell.value !== null && cell.value !== undefined && !group) {
      height = Math.max(height, taskWorkbookData.displayLines(String(cell.value), WIDTHS[i]));
    }
  }
  sheet.row_dimensions[number].height = header || group ? 28 : Math.min(409, Math.max(48, height * 16 + 8));
}

function writeGroupRow(sheet, name, depth, appendCells, longText, { note = '' } = {}) {
  appendCells(sheet, [name, ...Array(11).fill(''), note, ''], longText);
  const number = sheet.max_row;
  styleRow(sheet, number, { group: true });
  const fill = new PatternFill('solid', COLORS[Math.min(depth, 4) - 1]);
  for (let col = 1; col <= 12; col += 1) {
    sheet.cell(number, col).fill = fill;
  }
  sheet.merge_cells({ start_row: number, end_row: number, start_column: 1, end_column: 12 });
  sheet.cell(number, 1).comment = new Comment(`autoskill:business-level=${depth}`, 'autoSkill');
}

function truncateDisplay(value, sheet, column, longText) {
  if (typeof value !== 'string' || taskWorkbookData.displayLines(value, WIDTHS[column - 1]) <= 20) {
    return value;
  }
  const reference = `${sheet.title}!R${sheet.max_row + 1}C${column}`;
  taskWorkbookData.textFragments(value).forEach((fragment, idx) => {
    longText.push([reference, idx + 1, fragment]);
  });
  return `${value.slice(0, 180)}\n全文见「长文本」：${reference}`;
}

function writeCaseRow(sheet, row, appendCells, longText) {
  const values = FIELDS.map((key) => (key === 'screenshots' ? row[key].join('\n') : row[key]));
  for (const index of [4, 5, 9, 12, 13, 14]) {
    values[index - 1] = truncateDisplay(values[index - 1], sheet, index, longText);
  }
  appendCells(sheet, values, longText);
  const number = sheet.max_row;
  styleRow(sheet, number);
  sheet.cell(number, 10).fill = new PatternFill('solid', FILLS[row.group.status]);
  sheet.cell(number, 1).comment = new Comment(
    `原始用例标识：${row.group.definition.id}\n定义哈希：${row.group.definition_hash}`,
    'autoSkill',
  );
}

function buildTree(rows) {
  const root = { children: new Map(), rows: [] };
  for (const row of rows) {
    let node = root;
    for (const part of row.group.business_path) {
      if (!node.children.has(part)) node.children.set(part, { children: new Map(), rows: [] });
      node = node.children.get(part);
    }
    node.rows.push(row);
  }
  return root;
}

function writeTree(sheet, tree, depth, appendCells, longText) {
  for (const [name, node] of tree.children.entries()) {
    writeGroupRow(sheet, name, depth, appendCells, longText);
    for (const row of node.rows) {
      writeCaseRow(sheet, row, appendCells, longText);
    }
    writeTree(sheet, node, depth + 1, appendCells, longText);
  }
}

export function render(book, snapshot, appendCells, table, longText) {
  const [rows, data] = taskWorkbookData.rows(snapshot);
  const sheet = book.create_sheet('功能测试用例', 0);
  appendCells(sheet, HEADERS, longText);
  styleRow(sheet, 1, { header: true });
  for (let i = 0; i < WIDTHS.length; i += 1) {
    sheet.column_dimensions[sheet.cell(1, i + 1).column_letter].width = WIDTHS[i];
  }
  writeTree(sheet, buildTree(rows), 1, appendCells, longText);
  if (!rows.length) {
    const scope = snapshot.kind === 'project_export' ? '本次导出没有用例' : '本任务尚未形成用例';
    writeGroupRow(sheet, snapshot.project?.name || '【待确认：业务系统】', 1, appendCells, longText, {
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

  const mapping = rows.map((row) => ({
    display: row.id,
    original: row.group.definition.id,
    version: row.group.definition_hash,
    path: row.group.business_path,
    original_path: row.group.original_business_path,
    folder_path: row.group.folder_path || [],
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
    const fragments = [];
    for (const item of data) {
      taskWorkbookData.textFragments(item.value).forEach((fragment, idx) => {
        fragments.push({ id: item.id, value: fragment, part: idx + 1 });
      });
    }
    table(book, '测试数据', [
      ['id', '原文引用', 50],
      ['value', '原文片段（按片段顺序直接拼接）', 110],
      ['part', '片段顺序', 12],
    ], fragments, longText);
  }
  return rows;
}

export function verify(book, rows) {
  const sheet = book.getSheet('功能测试用例');
  const names = book.sheetnames;
  if (names[0] !== '概览' || names[1] !== sheet.title || book.active?.title !== '概览' || sheet.max_column !== 14) {
    throw new Error('测试用例工作簿主表或 14 列结构不匹配');
  }
  workbookOverview.verify(book.active, rows);
  const result = validateSheet(sheet, { expectedCases: rows.length });
  if (!result.ok) {
    throw new Error(`测试用例工作簿结构校验失败：${result.errors.slice(0, 5).join('；')}`);
  }
  const grouped = new Set();
  for (const merged of sheet.merged_cells.ranges) {
    for (let r = merged.min_row; r <= merged.max_row; r += 1) grouped.add(r);
  }
  const actual = new Map();
  let rowNum = 2;
  for (const row of sheet.iter_rows({ min_row: 2, values_only: true })) {
    if (!grouped.has(rowNum) && row[0]) actual.set(row[0], row);
    rowNum += 1;
  }
  for (const row of rows) {
    const record = actual.get(row.id);
    if (!record || record[9] !== row.conclusion || record[7] !== row.author) {
      throw new Error('保存后的用例身份或执行结论不匹配，未交付文件');
    }
  }
  const mapped = new Set();
  for (const r of book.getSheet('编号映射').iter_rows({ min_row: 2, values_only: true })) {
    mapped.add(JSON.stringify([r[0], r[1], r[2]]));
  }
  const expected = new Set(rows.map((r) => JSON.stringify([r.id, r.group.definition.id, r.group.definition_hash])));
  if (mapped.size !== expected.size || [...mapped].some((v) => !expected.has(v))) {
    throw new Error('保存后的原始用例编号映射不匹配，未交付文件');
  }
  for (const worksheet of book.worksheets) {
    for (const line of worksheet.iter_rows()) {
      for (const cell of line) {
        if (cell.value !== null && cell.value !== undefined && cell.font?.name !== '宋体') {
          throw new Error('保存后的工作簿字体不符合宋体规则，未交付文件');
        }
      }
    }
  }
  const folder = join(SKILL, 'references/test-cases');
  const hashes = {};
  for (const name of ['SKILL.md', 'references/workbook-rules.md', 'scripts/validate-test-cases.mjs']) {
    hashes[name] = createHash('sha256').update(readFileSync(join(folder, name))).digest('hex');
  }
  return {
    structure: result,
    rule_files_sha256: hashes,
    case_rows: rows.length,
    case_ids_match: true,
    semantic_validation: '结构检查不证明业务事实、独立预期或覆盖完整性；待确认项保留在用例中。',
    numbering_scope: '报告快照内一对一映射；至少三位序号，1000 以上自然扩位。',
    visual_validation: 'not_performed_by_runtime',
  };
}
