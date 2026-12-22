// Render the standalone project workbook and Markdown report.
import { textOrEmpty } from './text.mts';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Alignment, Font, loadWorkbook, PatternFill, Workbook } from '../xlsx.mts';
import {
  API_COLS, cellText, COMMON, coverage, merged, now, read, requireValid, RESULT_COLS, STATES, summary, VERSION, write,
} from './store.mts';

export interface ExportManifest {
  schema_version: string;
  mapping_version: string;
  generated_at: string;
  source_sha256: Record<string, string>;
  artifacts: string[];
  columns: Record<string, Record<string, string>>;
  limitations: string[];
}

interface CellStyleLike {
  data_type: string;
  font: unknown;
  fill: unknown;
  alignment: unknown;
  value: unknown;
  column_letter: string;
}

interface WorksheetStyledLike {
  max_row: number;
  dimensions: string | null;
  freeze_panes: string | null;
  auto_filter: { ref: string | null };
  column_dimensions: Record<string, { width: number | null }>;
  append: (values: unknown[]) => void;
  row: (index: number) => CellStyleLike[];
  cell: (row: number, col: number) => CellStyleLike;
}

type WorksheetLike = ReturnType<Workbook['create_sheet']>;

const makeFont = (opts: { color?: string; bold?: boolean }): unknown =>
  new (Font as unknown as new (o: { color?: string; bold?: boolean }) => unknown)(opts);

const makeFill = (fillType: string, fgColor: string): unknown =>
  new (PatternFill as unknown as new (t: string, c: string) => unknown)(fillType, fgColor);

const makeAlignment = (opts: { vertical?: string; wrap_text?: boolean }): unknown =>
  new (Alignment as unknown as new (o: { vertical?: string; wrap_text?: boolean }) => unknown)(opts);

const STATUS_COLORS: Readonly<Record<string, string>> = {
  Pass: 'E2F0D9',
  Fail: 'FCE4D6',
  Blocked: 'FFF2CC',
  'Not Run': 'E7E6E6',
};

function appendSheet(
  wb: Workbook,
  name: string,
  cols: ReadonlyArray<readonly [string, string]>,
  data: ReadonlyArray<Record<string, unknown>>,
): WorksheetLike {
  const rawWs = (wb as unknown as { create_sheet: (sheetName: string) => WorksheetLike }).create_sheet(name);
  const ws = rawWs as unknown as WorksheetStyledLike;
  ws.append(cols.map(([, label]) => label));
  ws.freeze_panes = 'A2';
  for (const obj of data) {
    ws.append(cols.map(([key]) => cellText(obj[key] ?? '')));
    for (const cell of ws.row(ws.max_row)) {
      cell.data_type = 's';
    }
  }
  ws.auto_filter.ref = ws.dimensions;
  cols.forEach(([key], idx) => {
    const colIdx = idx + 1;
    const width = ['steps', 'expected', 'actual', 'extensions', 'json', 'assertions'].includes(key) ? 46 : 24;
    const colDim = ws.column_dimensions[ws.cell(1, colIdx).column_letter];
    if (colDim) colDim.width = width;
    const hdr = ws.cell(1, colIdx);
    hdr.font = makeFont({ color: 'FFFFFF', bold: true });
    hdr.fill = makeFill('solid', '214A66');
  });
  const statusIdx = cols.findIndex(([key]) => key === 'status');
  for (let r = 2; r <= ws.max_row; r += 1) {
    const rowCells = ws.row(r);
    for (const cell of rowCells) {
      cell.alignment = makeAlignment({ vertical: 'top', wrap_text: true });
    }
    if (statusIdx !== -1) {
      const targetCell = rowCells[statusIdx];
      if (targetCell) {
        const val = textOrEmpty(targetCell.value);
        targetCell.fill = makeFill('solid', STATUS_COLORS[val] ?? 'FFFFFF');
      }
    }
  }
  return rawWs;
}

export function exportProject(projectDir: string | URL): ExportManifest {
  const p = String(projectDir);
  requireValid(p);
  const cov = coverage(p);
  const rows = merged(p);
  const artifacts: string[] = [];
  const mappings: Record<string, Record<string, string>> = {};

  for (const [kind, title] of [['ui', '功能测试用例'], ['api', '接口测试用例']] as const) {
    const selected = rows.filter((r) => r.kind === kind);
    const wb = new Workbook();
    wb.remove(wb.active);
    const cols: Array<readonly [string, string]> = [...COMMON, ...(kind === 'api' ? API_COLS : []), ...RESULT_COLS];
    appendSheet(wb, '测试用例', cols, selected);
    appendSheet(
      wb,
      '需求覆盖',
      [
        ['requirement_id', '需求编号'],
        ['module', '模块'],
        ['title', '需求'],
        ['case_ids', '关联用例'],
        ['covered', '已关联用例'],
      ],
      cov.rows as unknown as Array<Record<string, unknown>>,
    );
    appendSheet(
      wb,
      '执行统计',
      [['status', '状态'], ['count', '数量']],
      Object.entries(summary(selected)).map(([status, count]) => ({ status, count })),
    );
    const file = join(p, 'output', `${title}.xlsx`);
    wb.save(file);
    const check = loadWorkbook(file);
    try {
      if (check.getSheet('测试用例').max_row !== selected.length + 1) {
        throw new Error('导出用例数量不一致');
      }
    } finally {
      check.close();
    }
    artifacts.push(`output/${title}.xlsx`);
    mappings[kind] = Object.fromEntries(cols);
  }

  const wb = new Workbook();
  wb.remove(wb.active);
  appendSheet(
    wb,
    '需求追踪矩阵',
    [
      ['requirement_id', '需求编号'],
      ['module', '模块'],
      ['title', '需求'],
      ['case_ids', '关联用例'],
      ['covered', '已关联用例'],
    ],
    cov.rows as unknown as Array<Record<string, unknown>>,
  );
  wb.save(join(p, 'analysis/traceability-matrix.xlsx'));
  artifacts.push('analysis/traceability-matrix.xlsx');

  const sources = [
    'project.json',
    'analysis/requirements.json',
    'testcases/functional-cases.json',
    'testcases/api-cases.json',
    'execution/ui-results.json',
    'execution/api-results.json',
  ];
  const sourceSha256: Record<string, string> = {};
  for (const rel of sources) {
    sourceSha256[rel] = createHash('sha256').update(readFileSync(join(p, rel))).digest('hex');
  }
  const manifest: ExportManifest = {
    schema_version: VERSION,
    mapping_version: VERSION,
    generated_at: now(),
    source_sha256: sourceSha256,
    artifacts,
    columns: mappings,
    limitations: [
      'Excel 单元格长度受限，JSON 为权威源',
      '敏感凭据不得写入源 JSON；导出前由操作者核查',
    ],
  };
  write(join(p, 'output/export-manifest.json'), manifest);
  return manifest;
}

export function reportProject(projectDir: string | URL): string {
  const p = String(projectDir);
  requireValid(p);
  const cov = coverage(p);
  const rows = merged(p);
  const stats = summary(rows);
  const md = (s: unknown): string => textOrEmpty(s).replaceAll('|', '\\|').replaceAll('\n', ' ');

  const text = [
    '# 测试执行报告',
    '',
    `生成时间：${now()}`,
    '',
    `用例格式版本：${VERSION}`,
    '',
    '需求关联覆盖：' + (cov.requirements ? `${cov.covered}/${cov.requirements}` : '无需求，无法计算；不是 100%'),
    '需求关联不代表场景充分或测试通过。',
    '',
    '| 状态 | 数量 |',
    '| --- | --- |',
    ...STATES.map((s) => `| ${s} | ${stats[s]} |`),
    '',
    '| 用例 | 修订 | 状态 | 实际结果/原因 | 证据 |',
    '| --- | --- | --- | --- | --- |',
    ...rows.filter((r) => r.lifecycle === 'active').map((r) => (
      '| ' + [
        r.id,
        r.revision,
        r.status ?? 'Not Run',
        r.reason || r.actual || '尚未执行',
        (Array.isArray(r.evidence) ? r.evidence : []).join(', '),
      ].map(md).join(' | ') + ' |'
    )),
    '',
    '## 未覆盖需求',
    ...cov.rows.filter((r) => !r.covered).map((r) => `- ${r.requirement_id}：${r.title}`),
  ];
  if (cov.rows.every((r) => r.covered)) {
    text.push('无已登记的未关联需求。文档遗漏与场景充分性仍需分析核对。');
  }
  const qaConfig = read(join(p, 'qa-config.json')) as Record<string, unknown>;
  text.push(
    '',
    '## 缺陷与限制',
    '逐项失败见上表；没有实际执行证据的用例不得视为通过。',
    '本引擎不自动实施项目数据初始化与清理；业务场景需项目适配。',
    '',
    '## 测试数据清理',
    String(qaConfig.cleanup_status ?? '未提供清理状态'),
  );
  const reportText = text.join('\n') + '\n';
  writeFileSync(join(p, 'output/测试执行报告.md'), reportText, 'utf8');
  return reportText;
}
