#!/usr/bin/env node
// Read-only validation of layered functional test-case workbooks and JSON designs.
import { readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadWorkbook } from '../../../app/autoskill/xlsx.mts';
import { BadZipError } from '../../../app/autoskill/zip.mts';

export const HEADERS = [
  '用例标识', '用例名称', '功能需求追踪', '测试说明', '前置条件',
  '测试步骤', '预期结果', '用例编制人', '实际结果', '测试结论',
  '测试执行人', '验证环境', '备注', '截图',
];
export const LEVEL_COLORS = Object.freeze({ FFD966: 1, A9D18E: 2, F4B183: 3, BFBFBF: 4 });
export const ID_PATTERN = /^(FT-[A-Z0-9]+)-(\d{3,})$/;
export const NUMBERED = /^(\d+)\. (\S.*)$/;
export const GROUP_LEVEL_MARKER = 'autoskill:business-level=';

export function rgb(cell) {
  const color = cell?.fill?.fgColor;
  return color?.type === 'rgb' && color.rgb ? String(color.rgb).slice(-6).toUpperCase() : '';
}

export function stripChapter(name) {
  return String(name ?? '').replace(/^\s*(?:第[一二三四五六七八九十百\d]+[章节]\s*|\d+(?:\.\d+)*(?:[、.)）]\s*|\s+))/, '').trim();
}

export function excludedRows(spec) {
  const rows = new Set();
  if (!spec) return rows;
  for (const part of String(spec).split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const limits = trimmed.split(':').map((v) => {
      if (!/^-?\d+$/.test(v.trim())) throw new Error('排除行须为正整数或起止范围，如 2:6,10');
      return Number.parseInt(v.trim(), 10);
    });
    if (limits.length > 2 || Math.min(...limits) < 1 || limits[limits.length - 1] < limits[0]) {
      throw new Error('排除行须为正整数或起止范围，如 2:6,10');
    }
    for (let r = limits[0]; r <= limits[limits.length - 1]; r += 1) {
      rows.add(r);
    }
  }
  return rows;
}

export function numberedLines(value, label, caseId, errors) {
  const numbers = [];
  for (const line of String(value ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = NUMBERED.exec(line);
    if (!match) {
      errors.push(`${caseId} ${label}编号或分行不规范: ${line.slice(0, 65)}`);
    } else {
      numbers.push(Number.parseInt(match[1], 10));
    }
  }
  if (!numbers.length) errors.push(`${caseId} ${label}缺少编号内容`);
  if (numbers.length !== new Set(numbers).size) errors.push(`${caseId} ${label}编号重复`);
  return numbers;
}

function checkSteps(values, caseId, errors, warnings) {
  const steps = numberedLines(values[5], '步骤', caseId, errors);
  const expected = numberedLines(values[6], '预期', caseId, errors);
  const sequential = steps.length > 0 && steps.every((n, i) => n === i + 1);
  if (!sequential && steps.length > 0) errors.push(`${caseId} 步骤必须从 1 连续编号`);
  else if (steps.length === 0) errors.push(`${caseId} 步骤必须从 1 连续编号`);
  const stepSet = new Set(steps);
  if (expected.some((n) => !stepSet.has(n))) {
    errors.push(`${caseId} 预期编号在步骤中不存在: [${expected.join(', ')}]`);
  }
  const sortedExpected = [...expected].sort((a, b) => a - b);
  if (expected.some((n, i) => n !== sortedExpected[i])) {
    errors.push(`${caseId} 预期编号顺序错误`);
  }
  if (/^\d+\.\s*等待/m.test(String(values[5] ?? ''))) {
    warnings.push(`${caseId} 含单列被动等待，请核对必要时点并改成检查动作`);
  }
  if (steps.length >= 3 && expected.length === 1) {
    warnings.push(`${caseId} 包含 ${steps.length} 个步骤但仅写 1 条预期结果，建议为关键中间步骤与最终持久化步骤分别编号写明预期`);
  }
  if (/点击(?:搜索|新增|提交)(?:按钮)?(?=$|[，。；、\s])/.test(String(values[5] ?? ''))) {
    errors.push(`${caseId} 已知按钮名称须使用【界面原文】`);
  }
}

function levelMarkers(cell) {
  const text = cell?.comment ? cell.comment.text : '';
  return String(text).split(/\r?\n/).filter((line) => line.startsWith(GROUP_LEVEL_MARKER));
}

function fullGroupMerge(row, rowMerges) {
  return rowMerges.some((m) => m.min_row === row && m.max_row === row && m.min_col === 1 && m.max_col === 12);
}

function groupLevel(cell, row, errors) {
  const markers = levelMarkers(cell);
  if (!markers.length) {
    return [LEVEL_COLORS[rgb(cell)] ?? null, false];
  }
  const raw = markers[0].slice(GROUP_LEVEL_MARKER.length);
  if (markers.length !== 1 || !/^[1-9]\d*$/.test(raw)) {
    errors.push(`第 ${row} 行的业务层级注记无效或重复`);
    return [null, true];
  }
  const level = Number.parseInt(raw, 10);
  const targetDepth = Math.min(level, 4);
  const expectedColor = Object.entries(LEVEL_COLORS).find(([, depth]) => depth === targetDepth)?.[0];
  if (rgb(cell) !== expectedColor) {
    errors.push(`第 ${row} 行的业务层级注记与分组颜色不一致`);
    return [null, true];
  }
  return [level, true];
}

class SheetValidation {
  constructor(sheet, font, exclude) {
    this.sheet = sheet;
    this.font = font;
    this.exclude = exclude;
    this.errors = [];
    this.warnings = [];
    this.fontErrors = [];
    this.merges = [...(sheet.merged_cells?.ranges ?? [])];
    this.stack = [];
    this.ids = [];
    this.roots = [];
    this.groups = new Map();
    this.items = new Map();
    this.itemPrefixes = new Map();
    this.prefixPaths = new Map();
    this.sequences = new Map();
    this.depths = new Map();
  }

  checkHeader() {
    const headers = [];
    for (let col = 1; col <= 14; col += 1) {
      headers.push(this.sheet.cell(1, col).value);
    }
    if (headers.length !== HEADERS.length || headers.some((h, i) => h !== HEADERS[i])) {
      this.errors.push(`表头应为 14 列标准字段，实际: ${JSON.stringify(headers)}`);
    }
    if (rgb(this.sheet.cell(1, 1)) !== 'BFBFBF') {
      this.errors.push('表头填充色应为 #BFBFBF');
    }
    if (this.merges.some((m) => m.min_row <= 1 && m.max_row >= 1)) {
      this.errors.push('表头不允许合并');
    }
  }

  checkRow(row) {
    if (this.exclude.has(row)) return;
    const maxCol = Math.max(14, this.sheet.max_column || 14);
    const cells = [];
    for (let col = 1; col <= maxCol; col += 1) {
      cells.push(this.sheet.cell(row, col));
    }
    for (const cell of cells) {
      if (!cell.isMerged && cell.value !== null && cell.value !== undefined && cell.value !== '' && cell.font?.name !== this.font) {
        this.fontErrors.push(cell.coordinate);
      }
    }
    if (row === 1) return;
    const values = cells.map((c) => c.value);
    const first = String(values[0] ?? '').trim();
    if (!first) {
      if (values.some((v) => v !== null && v !== undefined && v !== '')) {
        this.errors.push(`第 ${row} 行有内容但缺少用例标识或分组名称`);
      }
      return;
    }
    const rowMerges = this.merges.filter((m) => m.min_row <= row && m.max_row >= row);
    const markedGroup = levelMarkers(cells[0]).length > 0 && fullGroupMerge(row, rowMerges);
    if (first.startsWith('FT-') && !markedGroup) {
      this.checkCase(first, cells, values, rowMerges);
    } else {
      this.checkGroup(row, first, cells, rowMerges);
    }
  }

  checkCase(caseId, cells, values, rowMerges) {
    this.ids.push(caseId);
    if (rowMerges.length) this.errors.push(`用例行被合并: ${caseId}`);
    const missing = [];
    for (let i = 0; i < 8; i += 1) {
      const value = values[i];
      if (value === null || value === undefined || !String(value).trim()) {
        missing.push(String.fromCharCode(65 + i));
      }
    }
    if (missing.length) this.errors.push(`${caseId} 必填列为空: ${missing.join(',')}`);
    for (let i = 0; i < 8; i += 1) {
      const cell = cells[i];
      const color = rgb(cell);
      if (cell.fill?.fill_type === 'solid' && color !== 'FFFFFF' && color !== '000000') {
        this.errors.push(`${caseId} 内容区非白底: ${cell.coordinate}`);
      }
    }
    const match = ID_PATTERN.exec(caseId);
    this.checkCasePath(caseId, values, match);
    if (!match) {
      this.errors.push(`用例标识格式错误: ${caseId}`);
    } else {
      const prefix = match[1];
      if (!this.sequences.has(prefix)) this.sequences.set(prefix, []);
      this.sequences.get(prefix).push(Number.parseInt(match[2], 10));
    }
    checkSteps(values, caseId, this.errors, this.warnings);
  }

  checkCasePath(caseId, values, match) {
    if (!this.stack.length) {
      this.errors.push(`${caseId} 不在业务分组下面`);
      return;
    }
    const path = this.stack.map(([, name]) => name);
    const pathKey = JSON.stringify(path);
    this.items.set(pathKey, { path, count: (this.items.get(pathKey)?.count ?? 0) + 1 });
    this.groups.get(pathKey).caseCount += 1;
    const depth = path.length;
    this.depths.set(depth, (this.depths.get(depth) ?? 0) + 1);
    const expectedName = path.map((name) => stripChapter(name)).join('-');
    if (values[1] !== expectedName) this.errors.push(`${caseId} 用例名称应为 ${expectedName}`);
    if (values[2] !== path[path.length - 1]) this.errors.push(`${caseId} 功能需求追踪应为 ${path[path.length - 1]}`);
    if (match) {
      if (!this.itemPrefixes.has(pathKey)) this.itemPrefixes.set(pathKey, new Set());
      this.itemPrefixes.get(pathKey).add(match[1]);
      if (!this.prefixPaths.has(match[1])) this.prefixPaths.set(match[1], new Set());
      this.prefixPaths.get(match[1]).add(pathKey);
    }
  }

  checkGroup(row, first, cells, rowMerges) {
    const [level, marked] = groupLevel(cells[0], row, this.errors);
    const fullMerge = fullGroupMerge(row, rowMerges);
    if (!level || !fullMerge) {
      this.errors.push(`无法识别的分组行 ${row}: ${first}；核对配色与 A:L 合并范围`);
      return;
    }
    while (this.stack.length && this.stack[this.stack.length - 1][0] >= level) {
      this.stack.pop();
    }
    const expectedMarkedLevel = this.stack.length ? this.stack[this.stack.length - 1][0] + 1 : 1;
    if (marked && level !== expectedMarkedLevel) {
      this.errors.push(`第 ${row} 行的业务层级注记缺少上级分组`);
    }
    if (level === 1) this.roots.push(first);
    else if (!this.stack.length) this.errors.push(`分组缺少一级归属: ${first}`);
    this.stack.push([level, first]);
    const path = this.stack.map(([, name]) => name);
    const pathKey = JSON.stringify(path);
    if (this.groups.has(pathKey)) {
      this.errors.push(`分组路径重复: ${path.join('-')}`);
    }
    this.groups.set(pathKey, { path, row, level, caseCount: 0 });
  }

  checkGroups(expectedCases) {
    if (this.roots.length !== 1) {
      this.errors.push(`一级分组数量应为 1，实际 ${this.roots.length}`);
    }
    const emptyScope = expectedCases === 0 && !this.ids.length && this.roots.length === 1 && this.groups.size === 1;
    if (emptyScope) {
      this.warnings.push('本任务尚未形成用例；空范围报告不表示测试覆盖完成或业务通过。');
    }
    const allGroups = [...this.groups.values()];
    for (const info of allGroups) {
      const path = info.path;
      const children = allGroups.some(
        (other) => other.path.length > path.length && path.every((part, idx) => other.path[idx] === part),
      );
      if (!children && info.caseCount === 0 && !emptyScope) {
        this.errors.push(`末级功能项没有用例: ${path.join('-')}`);
      }
      if (children && info.caseCount > 0) {
        this.errors.push(`父分组直接混入用例明细: ${path.join('-')}`);
      }
    }
  }

  checkIdentities() {
    const counts = new Map();
    for (const id of this.ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    const duplicates = [...counts.entries()].filter(([, c]) => c > 1).map(([id]) => id);
    if (duplicates.length) this.errors.push(`用例标识重复: ${JSON.stringify(duplicates)}`);
    for (const [prefix, numbers] of this.sequences.entries()) {
      const sequential = numbers.every((n, i) => n === i + 1);
      if (!sequential) this.errors.push(`编号不连续或未从 001 开始: ${prefix}`);
    }
    for (const [pathKey, prefixes] of this.itemPrefixes.entries()) {
      if (prefixes.size !== 1) {
        this.errors.push(`同一功能项存在多个前缀: ${JSON.parse(pathKey).join('-')}`);
      }
    }
    for (const [prefix, itemPaths] of this.prefixPaths.entries()) {
      if (itemPaths.size > 1) this.errors.push(`不同功能项共用前缀: ${prefix}`);
    }
  }

  finish(expectedItems, expectedCases) {
    this.checkGroups(expectedCases);
    this.checkIdentities();
    if (expectedItems !== null && expectedItems !== undefined && this.items.size !== expectedItems) {
      this.errors.push(`功能项数量: 实际 ${this.items.size}，预期 ${expectedItems}`);
    }
    if (expectedCases !== null && expectedCases !== undefined && this.ids.length !== expectedCases) {
      this.errors.push(`用例数量: 实际 ${this.ids.length}，预期 ${expectedCases}`);
    }
    if (this.fontErrors.length) {
      this.errors.push(`字体应为 ${this.font}，不匹配 ${this.fontErrors.length} 格，示例: ${JSON.stringify(this.fontErrors.slice(0, 12))}`);
    }
    const depthsObj = {};
    for (const [k, v] of this.depths.entries()) depthsObj[String(k)] = v;
    return {
      ok: !this.errors.length,
      sheet: this.sheet.title,
      rootCount: this.roots.length,
      businessGroupCount: this.groups.size,
      caseGroupDepths: depthsObj,
      functionItemCount: this.items.size,
      functionItems: [...this.items.values()].map(({ path, count }) => ({ path, name: path[path.length - 1], caseCount: count })),
      caseCount: this.ids.length,
      uniqueIdCount: new Set(this.ids).size,
      excludedRows: [...this.exclude].sort((a, b) => a - b),
      errors: this.errors,
      warnings: this.warnings,
    };
  }
}

export function validateSheet(sheet, options = {}) {
  const expectedItems = options.expectedItems ?? options.expected_items ?? null;
  const expectedCases = options.expectedCases ?? options.expected_cases ?? null;
  const font = options.font ?? '宋体';
  const exclude = options.exclude ?? new Set();
  const validation = new SheetValidation(sheet, font, exclude);
  validation.checkHeader();
  for (let row = 1; row <= sheet.max_row; row += 1) {
    validation.checkRow(row);
  }
  return validation.finish(expectedItems, expectedCases);
}

export function validateJsonCases(items, options = {}) {
  const expectedCases = options.expectedCases ?? options.expected_cases ?? null;
  const errors = [];
  const warnings = [];
  if (!Array.isArray(items)) {
    return { ok: false, caseCount: 0, uniqueIdCount: 0, errors: ['JSON 用例文件必须是数组'], warnings };
  }
  const seen = new Set();
  const ids = [];
  items.forEach((item, index) => {
    const rowNum = index + 1;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`第 ${rowNum} 项必须是对象`);
      return;
    }
    const title = String(item.title ?? '').trim();
    if (!title) errors.push(`第 ${rowNum} 行缺少用例标题 title`);
    const id = String(item.id ?? `TC-${String(rowNum).padStart(3, '0')}`).trim();
    if (!id) {
      errors.push(`第 ${rowNum} 行用例编号不能为空`);
    } else if (seen.has(id)) {
      errors.push(`用例编号重复: ${id}`);
    } else {
      seen.add(id);
      ids.push(id);
    }
  });
  if (expectedCases !== null && expectedCases !== undefined && items.length !== expectedCases) {
    errors.push(`用例数量: 实际 ${items.length}，预期 ${expectedCases}`);
  }
  return {
    ok: !errors.length,
    caseCount: items.length,
    uniqueIdCount: seen.size,
    errors,
    warnings,
  };
}

function parseIntOpt(value, flag) {
  if (value === undefined) return null;
  if (!/^-?\d+$/.test(String(value))) throw new Error(`${flag} 需要整数`);
  return Number.parseInt(String(value), 10);
}

export function main(argv = process.argv.slice(2)) {
  let report;
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        sheet: { type: 'string', default: '功能测试用例' },
        'expected-items': { type: 'string' },
        'expected-cases': { type: 'string' },
        font: { type: 'string', default: '宋体' },
        'exclude-rows': { type: 'string', default: '' },
      },
    });
    const target = parsed.positionals[0];
    if (!target) throw new Error('请提供要校验的工作簿或 JSON 文件路径');
    const resolvedPath = resolve(target);
    const expectedItems = parseIntOpt(parsed.values['expected-items'], '--expected-items');
    const expectedCases = parseIntOpt(parsed.values['expected-cases'], '--expected-cases');
    if (extname(resolvedPath).toLowerCase() === '.json') {
      const items = JSON.parse(readFileSync(resolvedPath, 'utf8').replace(/^\uFEFF/, ''));
      report = validateJsonCases(items, { expectedCases });
      report.file = resolvedPath;
    } else {
      const workbook = loadWorkbook(resolvedPath);
      try {
        const ws = workbook.getSheet(parsed.values.sheet);
        report = validateSheet(ws, {
          expectedItems,
          expectedCases,
          font: parsed.values.font,
          exclude: excludedRows(parsed.values['exclude-rows']),
        });
      } finally {
        workbook.close();
      }
      report.workbook = resolvedPath;
    }
  } catch (error) {
    const message = error instanceof BadZipError || error?.message ? error.message : String(error);
    report = { ok: false, errors: [message] };
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.ok ? 0 : 1;
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  process.exitCode = main();
}

export const strip_chapter = stripChapter;
export const excluded_rows = excludedRows;
export const validate_sheet = validateSheet;
