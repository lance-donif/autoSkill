// Native Excel charts and their visible source tables for a frozen report scope.
import {
  Alignment,
  BarChart,
  DoughnutChart,
  Font,
  ILLEGAL_CHARACTERS_RE,
  PatternFill,
  Reference,
  getColumnLetter,
  type Cell,
  type CellValue,
  type ChartRichText,
  type ChartSeries,
  type Workbook,
  type Worksheet,
} from './xlsx.mts';

export type OverviewStatus = 'NotRun' | 'Pass' | 'Fail' | 'Blocked' | 'Unverified';

export interface OverviewCounts {
  NotRun: number;
  Pass: number;
  Fail: number;
  Blocked: number;
  Unverified: number;
}

export type ModuleEntry = [name: string, counts: OverviewCounts];

export interface OverviewRowGroup {
  status: OverviewStatus;
  conclusion_status?: OverviewStatus;
  original_business_path: string[];
  definition: {
    module?: string | null;
  };
}

export interface OverviewRow {
  group: OverviewRowGroup;
}

export interface OverviewSnapshot {
  kind?: string;
  title?: string;
  project?: {
    name?: string | null;
    base_url?: string | null;
  };
  environment?: readonly string[];
  metadata?: Record<string, unknown>;
}

interface WriteCellOptions {
  end?: number | null;
  background?: string | null;
  foreground?: string;
  size?: number;
  bold?: boolean;
  center?: boolean;
}

export const STATUSES: readonly OverviewStatus[] = Object.freeze(['NotRun', 'Pass', 'Fail', 'Blocked', 'Unverified']);
export const LABELS: readonly string[] = Object.freeze(['未执行', '通过', '失败', '受阻', '未验证']);
export const COLORS: readonly string[] = Object.freeze(['95A6B5', '238678', 'C8504D', 'D99A2B', '7E6BA6']);
export const NAVY = '18334A';
export const INK = '243F50';
export const MUTED = '516B7B';
export const PALE = 'EDF3F5';
export const WHITE = 'FFFFFF';
export const FIRST = 25;
export const CHART_MODULES = 8;

const STATUS_SET = new Set<string>(STATUSES);

function emptyCounts(): OverviewCounts {
  return { NotRun: 0, Pass: 0, Fail: 0, Blocked: 0, Unverified: 0 };
}

function sumCounts(counts: OverviewCounts): number {
  return counts.NotRun + counts.Pass + counts.Fail + counts.Blocked + counts.Unverified;
}

const ILLEGAL_CHARACTERS_GLOBAL_RE = new RegExp(ILLEGAL_CHARACTERS_RE.source, 'g');

function excelText(value: unknown): string {
  return String(value ?? '').replace(ILLEGAL_CHARACTERS_GLOBAL_RE, '').slice(0, 32767);
}

function writeCell(
  sheet: Worksheet,
  row: number,
  column: number,
  value: CellValue,
  {
    end = null,
    background = null,
    foreground = INK,
    size = 11,
    bold = false,
    center = false,
  }: WriteCellOptions = {},
): Cell {
  if (end && end !== column) {
    sheet.merge_cells({ start_row: row, end_row: row, start_column: column, end_column: end });
  }
  const cell = sheet.cell(row, column, typeof value === 'string' ? excelText(value) : value);
  if (typeof value === 'string') {
    cell.data_type = 's';
    cell.literalString = true;
  }
  cell.font = new Font({ name: '宋体', size, bold, color: foreground });
  cell.alignment = new Alignment({
    horizontal: center ? 'center' : 'left',
    vertical: 'center',
    indent: center ? 0 : 1,
    shrink_to_fit: true,
  });
  if (background) cell.fill = new PatternFill('solid', background);
  return cell;
}

function makeChartText(size = 10): ChartRichText {
  return { size, font: '宋体', lang: 'zh-CN', color: INK };
}

function buildCategories(ref: Reference, values: readonly string[]): {
  strRef: { f: string; strCache: { ptCount: number; pt: Array<{ idx: number; v: string }> } };
} {
  return {
    strRef: {
      f: ref.toString(),
      strCache: {
        ptCount: values.length,
        pt: values.map((v, idx) => ({ idx, v })),
      },
    },
  };
}

function setCacheValues(series: ChartSeries, values: number[]): void {
  if (!series.val?.numRef) return;
  series.val.numRef.numCache = {
    formatCode: '0',
    ptCount: values.length,
    pt: values.map((v, idx) => ({ idx, v })),
  };
}

function addCharts(sheet: Worksheet, totals: OverviewCounts, modules: ModuleEntry[]): void {
  const ring = new DoughnutChart();
  ring.width = 12.1;
  ring.height = 7;
  ring.holeSize = 66;
  ring.firstSliceAng = 270;
  const statusLastRow = FIRST + STATUSES.length - 1;
  ring.add_data(new Reference(sheet, { min_col: 2, min_row: FIRST, max_row: statusLastRow }));
  const ringSeries = ring.series[0];
  if (ringSeries) {
    ringSeries.cat = buildCategories(new Reference(sheet, { min_col: 1, min_row: FIRST, max_row: statusLastRow }), LABELS);
    setCacheValues(ringSeries, STATUSES.map((s) => totals[s]));
    ringSeries.data_points ??= [];
    COLORS.forEach((color, idx) => {
      ringSeries.data_points?.push({
        idx,
        graphicalProperties: { solidFill: color, line: { solidFill: WHITE } },
      });
    });
  }
  ring.legend.position = 'b';
  ring.legend.txPr = makeChartText();
  ring.dLbls = {
    showVal: true,
    showLegendKey: false,
    showCatName: false,
    showSerName: false,
    showPercent: false,
    numFmt: '0;-0;;',
    txPr: makeChartText(11),
  };
  sheet.add_chart(ring, 'A11');

  const bars = new BarChart();
  bars.type = 'bar';
  bars.grouping = 'stacked';
  bars.overlap = 100;
  bars.gapWidth = 55;
  bars.width = 17.2;
  bars.height = 7;
  bars.legend.position = 'b';
  bars.legend.txPr = makeChartText();
  bars.x_axis.txPr = makeChartText(10);
  bars.y_axis.txPr = makeChartText(9);
  bars.x_axis.scaling = { ...bars.x_axis.scaling, orientation: 'maxMin' };
  bars.y_axis.crosses = 'max';
  bars.y_axis.scaling = { ...bars.y_axis.scaling, min: 0 };
  bars.y_axis.numFmt = '0';
  const maxSum = Math.max(0, ...modules.map(([, c]) => sumCounts(c)));
  if (maxSum <= 5) bars.y_axis.majorUnit = 1;
  const end = FIRST + modules.length - 1;
  bars.add_data(new Reference(sheet, { min_col: 7, max_col: 11, min_row: FIRST - 1, max_row: end }), { titles_from_data: true });
  const names = modules.map(([name]) => name);
  for (let i = 0; i < bars.series.length; i += 1) {
    const series = bars.series[i];
    const status = STATUSES[i];
    const label = LABELS[i];
    const color = COLORS[i];
    if (!series || !status || !label || !color) continue;
    series.cat = buildCategories(new Reference(sheet, { min_col: 5, min_row: FIRST, max_row: end }), names);
    if (series.tx?.strRef) {
      series.tx.strRef.strCache = { ptCount: 1, pt: [{ idx: 0, v: label }] };
    }
    setCacheValues(series, modules.map(([, c]) => c[status]));
    series.graphicalProperties = { solidFill: color, line: { noFill: true } };
  }
  sheet.add_chart(bars, 'F11');
}

function writeMetrics(sheet: Worksheet, totals: OverviewCounts): void {
  const totalCount = sumCounts(totals);
  const judged = totals.Pass + totals.Fail;
  const rate: number | string = judged ? totals.Pass / judged : '—';
  const cards: Array<[string, number | string, string]> = [
    ['用例总数', totalCount, INK],
    ['通过', totals.Pass, COLORS[1] ?? INK],
    ['失败', totals.Fail, COLORS[2] ?? INK],
    ['通过率', rate, INK],
  ];
  cards.forEach(([label, value, color], i) => {
    const column = 1 + i * 3;
    writeCell(sheet, 7, column, label, { end: column + 2, background: PALE, foreground: MUTED, bold: true, center: true });
    const cell = writeCell(sheet, 8, column, value, { end: column + 2, background: PALE, foreground: color, size: 21, bold: true, center: true });
    if (label === '通过率' && judged) cell.number_format = '0.0%';
  });
}

function writeTables(sheet: Worksheet, totals: OverviewCounts, modules: ModuleEntry[]): void {
  const headers: Array<[number, number, string]> = [
    [1, 1, '执行结果'],
    [2, 2, '数量'],
    [5, 6, '业务模块'],
    [7, 7, '未执行'],
    [8, 8, '通过'],
    [9, 9, '失败'],
    [10, 10, '受阻'],
    [11, 11, '未验证'],
    [12, 12, '合计'],
  ];
  for (const [col, end, label] of headers) {
    writeCell(sheet, 24, col, label, { end, background: NAVY, foreground: WHITE, bold: true, center: true });
  }
  STATUSES.forEach((status, i) => {
    writeCell(sheet, FIRST + i, 1, LABELS[i], { background: PALE, bold: true });
    writeCell(sheet, FIRST + i, 2, totals[status], { foreground: COLORS[i] ?? INK, bold: true, center: true });
  });
  modules.forEach(([name, counts], idx) => {
    const row = FIRST + idx;
    const fill = idx % 2 === 0 ? PALE : WHITE;
    writeCell(sheet, row, 5, name, { end: 6, background: fill });
    STATUSES.forEach((status, j) => {
      writeCell(sheet, row, 7 + j, counts[status], { background: fill, center: true });
    });
    const sum = sumCounts(counts);
    writeCell(sheet, row, 12, sum, { background: fill, bold: true, center: true });
  });
}

function groupedCounts(rows: OverviewRow[]): [OverviewCounts, ModuleEntry[]] {
  const totals: OverviewCounts = emptyCounts();
  const perModule = new Map<string, OverviewCounts>();
  for (const row of rows) {
    const group = row.group;
    const rawStatus = group.conclusion_status && STATUS_SET.has(group.conclusion_status)
      ? group.conclusion_status
      : (STATUS_SET.has(group.status) ? group.status : 'NotRun');
    const status: OverviewStatus = rawStatus;
    totals[status] = (totals[status] ?? 0) + 1;
    const path = group.original_business_path;
    let moduleName = group.definition.module ?? '';
    if (!moduleName || moduleName === '未分组') {
      moduleName = path.length > 1 && path[1] !== '【待确认：功能项】' ? (path[1] ?? '未分组') : '未分组';
    }
    moduleName = excelText(moduleName) || '未分组';
    let entry = perModule.get(moduleName);
    if (!entry) {
      entry = emptyCounts();
      perModule.set(moduleName, entry);
    }
    entry[status] = (entry[status] ?? 0) + 1;
  }
  const modules: ModuleEntry[] = [...perModule.entries()].sort((a, b) => {
    const totA = sumCounts(a[1]);
    const totB = sumCounts(b[1]);
    return totB - totA || a[0].localeCompare(b[0]);
  });
  return [totals, modules];
}

export function render(book: Workbook, snapshot: OverviewSnapshot, rows: OverviewRow[]): void {
  const project = snapshot.project || {};
  const [totals, modules] = groupedCounts(rows);
  const sheet = book.create_sheet('概览', 0);
  book.active = sheet;
  sheet.sheet_view.showGridLines = false;
  sheet.sheet_view.zoomScale = 85;
  sheet.sheet_properties.tabColor = COLORS[1] ?? null;
  for (let col = 1; col <= 12; col += 1) {
    const colDim = sheet.column_dimensions[getColumnLetter(col)];
    if (colDim) colDim.width = 13;
  }
  const maxRow = Math.max(FIRST + STATUSES.length + 1, FIRST + modules.length);
  for (let i = 1; i < maxRow; i += 1) {
    const rowDim = sheet.row_dimensions[i];
    if (rowDim) rowDim.height = 19;
  }
  const r1 = sheet.row_dimensions[1];
  if (r1) r1.height = 36;
  const r8 = sheet.row_dimensions[8];
  if (r8) r8.height = 37;
  const r6 = sheet.row_dimensions[6];
  if (r6) r6.height = 7;
  const r9 = sheet.row_dimensions[9];
  if (r9) r9.height = 9;

  const heading = snapshot.kind === 'design' ? '测试用例设计概览' : '测试报告概览';
  writeCell(sheet, 1, 1, heading, { end: 12, background: NAVY, foreground: WHITE, size: 21, bold: true });
  const metadata = snapshot.metadata || {};
  const rawTimestamp = ['finished_at', 'updated_at', 'generated_at', 'started_at', 'created_at']
    .map((k) => metadata[k])
    .find((v) => Boolean(v)) ?? null;
  const timestamp = rawTimestamp == null ? null : String(rawTimestamp);
  const envTargetUrl = Array.isArray(snapshot.environment)
    ? snapshot.environment
      .find((line) => typeof line === 'string' && line.startsWith('被测地址：'))
      ?.slice('被测地址：'.length)
      .trim()
    : '';
  const metaRows: Array<[string, string | null | undefined]> = [
    ['项目', project.name],
    ['测试范围', snapshot.title],
    ['被测地址', envTargetUrl || project.base_url],
    ['记录时间', timestamp],
  ];
  metaRows.forEach(([label, value], idx) => {
    const r = 2 + idx;
    writeCell(sheet, r, 1, label, { end: 3, foreground: MUTED, bold: true, background: PALE });
    writeCell(sheet, r, 4, value || '—', { end: 12 });
  });

  writeMetrics(sheet, totals);
  writeCell(sheet, 10, 1, '执行结果分布', { end: 5, background: NAVY, foreground: WHITE, bold: true });
  writeCell(sheet, 10, 6, '业务模块结果' + (modules.length > CHART_MODULES ? '（按用例数取前 8 个）' : ''), {
    end: 12,
    background: NAVY,
    foreground: WHITE,
    bold: true,
  });
  writeCell(sheet, 23, 1, '通过率 = 通过 ÷（通过 + 失败）；受阻/未验证/未执行单独统计', { end: 5, foreground: MUTED });
  writeTables(sheet, totals, modules);

  if (rows.length) {
    addCharts(sheet, totals, modules.slice(0, CHART_MODULES));
  } else {
    writeCell(sheet, 14, 1, '暂无测试用例', { end: 12, foreground: MUTED, size: 14, center: true });
  }
  sheet.sheet_properties.pageSetUpPr.fitToPage = true;
  sheet.page_setup.orientation = 'landscape';
  sheet.page_setup.paperSize = sheet.PAPERSIZE_A3;
  sheet.page_setup.fitToWidth = 1;
  sheet.page_setup.fitToHeight = 0;
  sheet.print_area = `A1:L${sheet.max_row}`;
}

export function verify(sheet: Worksheet, rows: OverviewRow[]): void {
  const [totals, modules] = groupedCounts(rows);
  const number = Math.min(modules.length, CHART_MODULES);
  const counts = STATUSES.map((s) => totals[s]);
  const totalCount = sumCounts(totals);
  for (let i = 0; i < STATUSES.length; i += 1) {
    if (sheet.cell(FIRST + i, 1).value !== LABELS[i] || sheet.cell(FIRST + i, 2).value !== counts[i]) {
      throw new Error('概览的用例计数与主表不一致');
    }
  }
  if (sheet.getCell('A8').value !== totalCount) {
    throw new Error('概览的用例计数与主表不一致');
  }
  modules.forEach(([moduleName, counter], idx) => {
    const r = FIRST + idx;
    const actual = [5, 7, 8, 9, 10, 11, 12].map((col) => sheet.cell(r, col).value);
    const modTotal = sumCounts(counter);
    const expected = [moduleName, ...STATUSES.map((s) => counter[s]), modTotal];
    if (actual.some((v, i) => v !== expected[i])) {
      throw new Error('概览的模块统计与主表不一致');
    }
  });
  if (!number) {
    if (sheet._charts.length) throw new Error('空报告含有无数据的图表');
    return;
  }
  const [ring, bars] = sheet._charts;
  if (
    sheet._charts.length !== 2
    || !(ring instanceof DoughnutChart)
    || !(bars instanceof BarChart)
  ) {
    throw new Error('概览缺少原生结果分布图或模块统计图');
  }
  if (ring.series.length !== 1 || bars.series.length !== STATUSES.length || bars.grouping !== 'stacked' || bars.type !== 'bar') {
    throw new Error('概览图表系列不完整');
  }
  const ringSeries = ring.series[0];
  if (!ringSeries) {
    throw new Error('概览图表系列不完整');
  }
  const refs: Array<[ChartSeries, number, number, number]> = [[ringSeries, 1, 2, STATUSES.length]];
  bars.series.forEach((series, idx) => { refs.push([series, 5, 7 + idx, number]); });
  for (const [series, labelCol, valueCol, count] of refs) {
    const end = FIRST + count - 1;
    const labelRef = new Reference(sheet, { min_col: labelCol, min_row: FIRST, max_row: end }).toString();
    const valueRef = new Reference(sheet, { min_col: valueCol, min_row: FIRST, max_row: end }).toString();
    const labels: CellValue[] = [];
    const values: CellValue[] = [];
    for (let r = FIRST; r <= end; r += 1) {
      labels.push(sheet.cell(r, labelCol).value);
      values.push(sheet.cell(r, valueCol).value);
    }
    const catPts = (series.cat?.strRef?.strCache?.pt || []).map((p) => p.v);
    const valPts = (series.val?.numRef?.numCache?.pt || []).map((p) => p.v);
    if (
      series.cat?.strRef?.f !== labelRef
      || series.val?.numRef?.f !== valueRef
      || catPts.length !== labels.length
      || catPts.some((v, i) => v !== labels[i])
      || valPts.length !== values.length
      || valPts.some((v, i) => v !== values[i])
    ) {
      throw new Error('概览图表引用或缓存值与统计表不一致');
    }
  }
}
