// Dual-track in-page calculation and consistency asserter for report pages and summary cards.

export interface NumberSeparators {
  group: string;
  decimal: string;
}

interface PageDriver {
  count: (locator: unknown) => Promise<number>;
  read: (locator: unknown, mode: string, attribute?: string) => Promise<string | null | undefined>;
}

interface PaginationOptions {
  mode?: string;
  collect_all_pages?: boolean;
  has_next_page?: boolean;
  declared_total?: number | string | null;
  current_row_count?: number | string | null;
}

type ArithmeticToken =
  | { type: 'op'; value: string }
  | { type: 'num'; value: number }
  | { type: 'var'; value: string };

export function selectReportTrack(
  { prdPath = null, prdContent = null }: { prdPath?: string | null; prdContent?: string | null } = {},
): { track: string; label: string; prd_path: string | null } {
  const hasPrd = Boolean((prdPath && String(prdPath).trim()) || (prdContent && String(prdContent).trim()));
  return {
    track: hasPrd ? 'prd_formula' : 'in_page_consistency',
    label: hasPrd ? 'Track-A（PRD 公式校验）' : 'Track-B（无 PRD 页内自洽）',
    prd_path: prdPath ? String(prdPath).trim() : null,
  };
}

export async function pageNumberSeparators(driver: PageDriver, htmlLocator: unknown): Promise<NumberSeparators | null> {
  try {
    if (await driver.count(htmlLocator)) {
      const lang = await driver.read(htmlLocator, 'attribute', 'lang');
      if (lang) {
        const parts = new Intl.NumberFormat(lang).formatToParts(12345.6);
        return {
          group: parts.find((part) => part.type === 'group')?.value ?? '',
          decimal: parts.find((part) => part.type === 'decimal')?.value ?? '.',
        };
      }
    }
  } catch {
    // An absent or invalid document locale keeps the existing default.
  }
  return null;
}

export function parseNumericValue(
  raw: unknown,
  valueKind = 'currency',
  separators: NumberSeparators | null = null,
): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  const text = String(raw ?? '').trim();
  if (!text) return null;
  let cleaned = text
    .replace(/^(?:CNY|RMB|USD|EUR|GBP)\s*/i, '')
    .replace(/[¥￥$€£\s]/g, '')
    .replace(/(?:%|元|人民币|CNY|RMB|USD|EUR|GBP|件|笔|个|条|单|份|项|张|台|套|人|次)$/i, '');
  const group = separators?.group ?? ',';
  const decimal = separators?.decimal ?? '.';
  if (group) cleaned = cleaned.replaceAll(group, '');
  if (decimal !== '.') cleaned = cleaned.replaceAll(decimal, '.');
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const parsed = Number.parseFloat(cleaned);
  if (!Number.isFinite(parsed)) return null;
  if (valueKind === 'integer') {
    return Math.round(parsed);
  }
  return parsed;
}

export function parseDeclaredTotal(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : null;
  }
  const direct = parseNumericValue(raw, 'integer');
  if (direct !== null && direct >= 0) return direct;
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const match = /(?:共|总计|总数|total)[:\s]*([\d,]+)/i.exec(text) || /([\d,]+)\s*(?:条|项|笔|行|记录)/.exec(text);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1].replace(/,/g, ''), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function getTolerance(
  valueKind = 'currency',
  rowCount = 1,
  customTolerance: number | null = null,
): number {
  if (typeof customTolerance === 'number' && Number.isFinite(customTolerance) && customTolerance >= 0) {
    return customTolerance;
  }
  if (valueKind === 'integer') return 0;
  if (valueKind === 'percentage') return 0.05;
  if (valueKind === 'percentage_sum') return Math.min(0.5, Number((0.01 * Math.max(1, rowCount)).toFixed(4)));
  return 0.01;
}

export function evaluateTableSumEquals({
  rowValues = [],
  summaryValue,
  valueKind = 'currency',
  tolerance = null,
  pagination = {},
  separators = null,
}: {
  rowValues?: unknown[];
  summaryValue?: unknown;
  valueKind?: string;
  tolerance?: number | null;
  pagination?: PaginationOptions;
  separators?: NumberSeparators | null;
} = {}): Record<string, unknown> {
  const mode = pagination.mode || 'auto_detect';
  const collectAllPages = Boolean(pagination.collect_all_pages);
  const hasNextPage = Boolean(pagination.has_next_page);
  const declaredTotal = Number(pagination.declared_total || 0);
  const currentRowCount = Number(pagination.current_row_count ?? rowValues.length);

  const isTruncated = !collectAllPages && (hasNextPage || (declaredTotal > 0 && currentRowCount < declaredTotal));
  if (isTruncated) {
    if (mode === 'require_single_page') {
      return {
        passed: false,
        skipped: false,
        reason: 'pagination_truncated',
        actual: `当前页 ${currentRowCount} 条少于总计 ${declaredTotal || '未知'} 条，未加载全量数据`,
      };
    }
    return {
      passed: true,
      skipped: true,
      skipped_reason: 'pagination_truncated',
      actual: `当前页 ${currentRowCount} 条 < 总计 ${declaredTotal || '多页'} 条，跳过全表累加防误报`,
    };
  }

  const parsedSummary = parseNumericValue(summaryValue, valueKind, separators);
  if (parsedSummary === null) {
    return { passed: false, skipped: false, reason: 'invalid_summary_value', actual: String(summaryValue ?? '') };
  }

  let sum = 0;
  for (const cell of rowValues) {
    const val = parseNumericValue(cell, valueKind, separators);
    if (val === null) {
      return { passed: false, skipped: false, reason: 'invalid_row_value', actual: String(cell ?? '') };
    }
    sum += val;
  }

  const tol = getTolerance(valueKind, rowValues.length, tolerance);
  const diff = Math.abs(sum - parsedSummary);
  const passed = valueKind === 'integer' ? Math.round(sum) === parsedSummary : diff <= tol + 1e-9;

  return {
    passed,
    skipped: false,
    expected: Number(sum.toFixed(4)),
    actual: parsedSummary,
    diff: Number(diff.toFixed(4)),
    tolerance: tol,
  };
}

function tokenizeArithmetic(expr: string): ArithmeticToken[] {
  const tokens: ArithmeticToken[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr.charAt(i);
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if ('+-*/()'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i += 1;
      continue;
    }
    if (/\d|\./.test(ch)) {
      let num = ch;
      i += 1;
      while (i < expr.length && /[\d.]/.test(expr.charAt(i))) {
        num += expr.charAt(i);
        i += 1;
      }
      const val = Number(num);
      if (!Number.isFinite(val)) throw new Error(`Invalid number in formula: ${num}`);
      tokens.push({ type: 'num', value: val });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let ident = ch;
      i += 1;
      while (i < expr.length && /[A-Za-z0-9_]/.test(expr.charAt(i))) {
        ident += expr.charAt(i);
        i += 1;
      }
      tokens.push({ type: 'var', value: ident });
      continue;
    }
    throw new Error(`Unsupported token in formula: ${ch}`);
  }
  return tokens;
}

export function evaluateArithmeticExpression(
  expression: unknown,
  variables: Record<string, unknown> = {},
  separators: NumberSeparators | null = null,
): number {
  const tokens = tokenizeArithmetic(String(expression || ''));
  let pos = 0;
  const peek = (): ArithmeticToken | null => tokens[pos] || null;
  const consume = (): ArithmeticToken | undefined => {
    const tok = tokens[pos];
    pos += 1;
    return tok;
  };

  function parsePrimary(): number {
    const tok = peek();
    if (!tok) throw new Error('Unexpected end of formula');
    if (tok.type === 'op' && (tok.value === '+' || tok.value === '-')) {
      consume();
      const val = parsePrimary();
      return tok.value === '-' ? -val : val;
    }
    if (tok.type === 'op' && tok.value === '(') {
      consume();
      const val = parseAddSub();
      const close = consume();
      if (close?.value !== ')') throw new Error('Unmatched parenthesis in formula');
      return val;
    }
    if (tok.type === 'num') {
      consume();
      return tok.value;
    }
    if (tok.type === 'var') {
      consume();
      if (!Object.hasOwn(variables, tok.value)) {
        throw new Error(`Missing formula variable: ${tok.value}`);
      }
      const parsed = parseNumericValue(variables[tok.value], 'currency', separators);
      if (parsed === null) throw new Error(`Non-numeric formula variable ${tok.value}: ${String(variables[tok.value])}`);
      return parsed;
    }
    throw new Error(`Unexpected token: ${String(tok.value)}`);
  }

  function parseMulDiv(): number {
    let left = parsePrimary();
    while (true) {
      const next = peek();
      if (!next || next.type !== 'op' || (next.value !== '*' && next.value !== '/')) break;
      const op = consume()?.value;
      const right = parsePrimary();
      if (op === '/') {
        if (right === 0) throw new Error('Division by zero in formula');
        left /= right;
      } else {
        left *= right;
      }
    }
    return left;
  }

  function parseAddSub(): number {
    let left = parseMulDiv();
    while (true) {
      const next = peek();
      if (!next || next.type !== 'op' || (next.value !== '+' && next.value !== '-')) break;
      const op = consume()?.value;
      const right = parseMulDiv();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  const result = parseAddSub();
  const trailing = tokens[pos];
  if (trailing) throw new Error(`Unexpected trailing token: ${String(trailing.value)}`);
  return result;
}

export function evaluatePrdFormula({
  expression = '',
  variables = {},
  actualValue,
  separators = null,
  valueKind = 'currency',
  tolerance = null,
}: {
  expression?: unknown;
  variables?: Record<string, unknown>;
  actualValue?: unknown;
  separators?: NumberSeparators | null;
  valueKind?: string;
  tolerance?: number | null;
} = {}): Record<string, unknown> {
  const expected = evaluateArithmeticExpression(expression, variables, separators);
  const actual = parseNumericValue(actualValue, valueKind, separators);
  if (actual === null) {
    return { passed: false, reason: 'invalid_actual_value', expected: Number(expected.toFixed(4)), actual: String(actualValue ?? '') };
  }
  const tol = getTolerance(valueKind, 1, tolerance);
  const diff = Math.abs(expected - actual);
  const passed = valueKind === 'integer' ? Math.round(expected) === actual : diff <= tol + 1e-9;
  return {
    passed,
    expected: Number(expected.toFixed(4)),
    actual,
    diff: Number(diff.toFixed(4)),
    tolerance: tol,
  };
}
