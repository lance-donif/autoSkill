// Assertion evaluation, polling, navigation wrapper, and focus settling for UI replay.
import { textOrEmpty } from '../core/text.mts';
import { sleepMs } from '../core/async.mts';
import * as inPageAsserter from '../in-page-asserter.mts';
import * as secrets from '../secrets.mts';
import {
  evaluateStandaloneContractAssertion,
  StepError,
  TIMEOUT,
} from './action-contract.mts';
import { testReply, turnStates } from './ai-turn.mts';
import * as ir from './ir.mts';
import {
  _require_resolved,
  _same,
  checkCancel,
  chooseLocator,
  isLocatorVisible,
  parseTargetLocator,
  POLL,
  PRIMARY_GRACE,
  stepErrorCategory,
  stripRuntimeLocatorFields,
} from './ui-locator.mts';
import type {
  UiAssertionRow,
  UiDriver,
  UiLocator,
  UiStep,
} from './ui-locator.mts';

export async function readNumericText(driver: UiDriver, locator: UiLocator): Promise<unknown> {
  const text = await driver.read(locator, 'text');
  if (textOrEmpty(text).trim()) return text;
  try {
    const val = await driver.read(locator, 'value');
    if (val !== null && val !== undefined && String(val).trim()) return String(val);
  } catch {
    // Non-input elements do not support inputValue(); keep empty text.
  }
  return text;
}

export function sameFocusHint(actual: unknown, expected: unknown): boolean {
  if (actual === expected) return true;
  if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) return false;
  return actual.every((item, idx) => item === expected[idx]);
}

async function evaluateTableSum(
  driver: UiDriver,
  step: UiStep,
  locator: UiLocator,
  count: number,
  stepContext: unknown[] | null,
): Promise<[boolean, unknown, string | null]> {
  const rowValues: unknown[] = [];
  for (let idx = 0; idx < count; idx += 1) {
    rowValues.push(await readNumericText(driver, { ...locator, nth: idx }));
  }
  const summaryLocator = parseTargetLocator(ir.expand(step.summary_target as Parameters<typeof ir.expand>[0]), stepContext);
  if ((await driver.count(summaryLocator)) <= (summaryLocator.nth ?? 0)) {
    return [false, `未找到汇总元素：${ir.describe_locator(summaryLocator)}`, null];
  }
  const summaryValue = await readNumericText(driver, summaryLocator);
  const rawPagination = (step.pagination && typeof step.pagination === 'object'
    ? ir.expand(step.pagination as Parameters<typeof ir.expand>[0])
    : {}) as Record<string, unknown>;
  let has_next_page = Boolean(rawPagination.has_next_page);
  if (rawPagination.next_page_target) {
    const nextLoc = parseTargetLocator(rawPagination.next_page_target, stepContext);
    if ((await driver.count(nextLoc)) > (nextLoc.nth ?? 0)) {
      const vis = await driver.read(nextLoc, 'visible');
      const en = await driver.read(nextLoc, 'enabled');
      const ariaDis = await driver.read(nextLoc, 'attribute', 'aria-disabled');
      const cls = await driver.read(nextLoc, 'attribute', 'class');
      has_next_page = vis !== false
        && en !== false
        && textOrEmpty(ariaDis).toLowerCase() !== 'true'
        && !(typeof cls === 'string' && /\bdisabled\b/i.test(cls));
    }
  }
  let declared_total = Number(rawPagination.declared_total || 0);
  if (rawPagination.total_count_target) {
    const totalLoc = parseTargetLocator(rawPagination.total_count_target, stepContext);
    if ((await driver.count(totalLoc)) > (totalLoc.nth ?? 0)) {
      const parsedTotal = inPageAsserter.parseDeclaredTotal(await driver.read(totalLoc, 'text')) as number | null;
      if (parsedTotal !== null) declared_total = parsedTotal;
    }
  }
  const res = inPageAsserter.evaluateTableSumEquals({
    rowValues,
    summaryValue,
    separators: await inPageAsserter.pageNumberSeparators(driver as unknown as Parameters<typeof inPageAsserter.pageNumberSeparators>[0], parseTargetLocator('css=html', stepContext)),
    valueKind: step.value_kind || 'currency',
    tolerance: step.tolerance ?? null,
    pagination: {
      ...rawPagination,
      has_next_page,
      declared_total,
      current_row_count: count,
    },
  } as unknown as Parameters<typeof inPageAsserter.evaluateTableSumEquals>[0]) as {
    passed: boolean;
    actual: unknown;
    skipped?: boolean;
    skipped_reason?: string | null;
  };
  return [res.passed, res.actual, res.skipped ? (res.skipped_reason ?? null) : null];
}

async function evaluateFormula(
  driver: UiDriver,
  step: UiStep,
  locator: UiLocator,
  stepContext: unknown[] | null,
): Promise<[boolean, unknown, null]> {
  const actualValue = await readNumericText(driver, locator);
  const resolvedVars: Record<string, unknown> = {};
  const rawVars = (ir.expand((step.variables ?? {}) as Parameters<typeof ir.expand>[0]) ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(rawVars)) {
    resolvedVars[k] = v;
  }
  const rawTargets = (ir.expand((step.variables_targets ?? {}) as Parameters<typeof ir.expand>[0]) ?? {}) as Record<string, unknown>;
  for (const [varName, targetSpec] of Object.entries(rawTargets)) {
    const varLoc = parseTargetLocator(targetSpec, stepContext);
    if ((await driver.count(varLoc)) <= (varLoc.nth ?? 0)) {
      return [false, `未找到公式变量 ${varName} 元素：${ir.describe_locator(varLoc)}`, null];
    }
    resolvedVars[varName] = await readNumericText(driver, varLoc);
  }
  try {
    const res = inPageAsserter.evaluatePrdFormula({
      expression: String(ir.expand(step.expression as Parameters<typeof ir.expand>[0])),
      variables: resolvedVars,
      actualValue,
      separators: await inPageAsserter.pageNumberSeparators(driver as unknown as Parameters<typeof inPageAsserter.pageNumberSeparators>[0], parseTargetLocator('css=html', stepContext)),
      valueKind: step.value_kind || 'currency',
      tolerance: step.tolerance ?? null,
    } as unknown as Parameters<typeof inPageAsserter.evaluatePrdFormula>[0]) as { passed: boolean; actual: unknown };
    return [res.passed, res.actual, null];
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Error';
    return [false, `公式计算失败：${msg}`, null];
  }
}

export async function evaluate(
  driver: UiDriver,
  step: UiStep,
  locator: UiLocator | null,
): Promise<[boolean, unknown] | [boolean, unknown, string | null]> {
  const op = step.assertion;
  const expected = ir.expand(step.expected as Parameters<typeof ir.expand>[0]) as unknown;
  if (op === 'reply_contains' || op === 'reply_equals' || op === 'reply_json') {
    const turnKey = (driver.page ?? driver.wd ?? driver) as object;
    const state = turnStates.get(turnKey) as { reply?: unknown } | undefined;
    const reply = state?.reply;
    return [Boolean(testReply(op, reply, expected)), reply ?? '没有本轮回复'];
  }
  if (op === 'url') {
    const u = await driver.url();
    const cfg = driver?.config ?? null;
    const effectiveExpected = cfg
      ? ir.rebase_expected_url(
        String(expected),
        cfg.base_url,
        ir.rebase_origins(cfg) as unknown as Parameters<typeof ir.rebase_expected_url>[2],
      )
      : expected;
    return [u === effectiveExpected, u];
  }
  if (op === 'url_contains') {
    const u = await driver.url();
    const cfg = driver?.config ?? null;
    const effectiveExpected = cfg
      ? ir.rebase_expected_url(
        String(expected),
        cfg.base_url,
        ir.rebase_origins(cfg) as unknown as Parameters<typeof ir.rebase_expected_url>[2],
      )
      : expected;
    return [String(u).includes(String(effectiveExpected)), u];
  }
  if (op === 'title') {
    const t = await driver.title();
    return [_same(expected, t), t];
  }
  const count = await driver.count(locator);
  if (op === 'count') {
    if (expected && typeof expected === 'object') {
      const exp = expected as { eq?: number; min?: number; max?: number };
      const eqOk = !Number.isInteger(exp.eq) || count === exp.eq;
      const minOk = !Number.isInteger(exp.min) || count >= (exp.min as number);
      const maxOk = !Number.isInteger(exp.max) || count <= (exp.max as number);
      return [eqOk && minOk && maxOk, count];
    }
    return [count === expected, count];
  }
  if (op === 'min_count') return [count >= Number(expected), count];
  const stepContext = (locator?.context ?? (step.context ? ir.expand(step.context as Parameters<typeof ir.expand>[0]) : null)) as unknown[] | null;
  if (op === 'table_sum_equals') return evaluateTableSum(driver, step, locator ?? {}, count, stepContext);
  if (op === 'hidden') {
    const visible = await isLocatorVisible(driver, locator);
    return [!visible, visible ? '可见' : '不可见'];
  }
  if (count <= (locator?.nth ?? 0)) return [false, '未找到元素'];
  if (op === 'formula_equals') return evaluateFormula(driver, step, locator ?? {}, stepContext);
  if (op === 'visible') {
    const visible = Boolean(await driver.read(locator, 'visible'));
    return [visible, visible ? '可见' : '不可见'];
  }
  if (op === 'enabled' || op === 'disabled') {
    const enabled = Boolean(await driver.read(locator, 'enabled'));
    const passed = op === 'enabled' ? enabled : !enabled;
    return [passed, enabled ? '可用' : '禁用'];
  }
  if (op === 'checked') {
    const actual = await driver.read(locator, 'checked');
    return [actual === Boolean(step.expected ?? true), actual];
  }
  if (op === 'attribute') {
    const actual = await driver.read(locator, 'attribute', step.attribute ?? null);
    const wanted = String(expected);
    if (step.attribute === 'class' && actual !== null && actual !== undefined) {
      return [String(actual).split(/\s+/).includes(wanted), actual];
    }
    return [actual !== null && actual !== undefined && String(actual) === wanted, actual];
  }
  const actual = await driver.read(locator, op === 'value' ? 'value' : 'text');
  const readRedacted = (driver as UiDriver & { lastReadRedacted?: boolean }).lastReadRedacted === true;
  if (readRedacted) {
    return [
      false,
      'sensitive_input_redacted: 密码/OTP/支付类输入框的值出于安全策略已脱敏为 ""，回放阶段无法直接读取或断言明文值（也不会泄露值长度）。请改用非敏感字段或可见性/可编辑性/提交结果断言。',
    ];
  }
  if (op === 'contains') return [String(actual).includes(String(expected)), actual];
  if (op === 'not_contains') {
    if (driver.lastReadTruncated && !String(actual).includes(String(expected))) {
      return [false, '读取文本超过 64,000 字符上限被截断，无法可靠验证 not_contains'];
    }
    return [!String(actual).includes(String(expected)), actual];
  }
  return [_same(expected, actual), actual];
}

export function _prepare_assertion(step: UiStep): UiStep {
  const isDualTrack = step.assertion === 'table_sum_equals' || step.assertion === 'formula_equals';
  const prepared: UiStep = { ...step };
  if (isDualTrack) {
    if (step.expected !== undefined && step.expected !== null) {
      prepared.expected = secrets.resolve(_require_resolved(ir.expand(step.expected as Parameters<typeof ir.expand>[0])));
    }
    if (Object.hasOwn(step, 'summary_target')) {
      prepared.summary_target = secrets.resolve(_require_resolved(ir.expand(step.summary_target as Parameters<typeof ir.expand>[0])));
    }
    if (Object.hasOwn(step, 'expression')) {
      prepared.expression = secrets.resolve(_require_resolved(ir.expand(step.expression as Parameters<typeof ir.expand>[0])));
    }
    if (Object.hasOwn(step, 'variables_targets')) {
      prepared.variables_targets = _require_resolved(ir.expand(step.variables_targets as Parameters<typeof ir.expand>[0])) as Record<string, unknown>;
    }
    if (Object.hasOwn(step, 'variables')) {
      prepared.variables = _require_resolved(ir.expand(step.variables as Parameters<typeof ir.expand>[0])) as Record<string, unknown>;
    }
    if (Object.hasOwn(step, 'pagination')) {
      prepared.pagination = _require_resolved(ir.expand(step.pagination as Parameters<typeof ir.expand>[0])) as Record<string, unknown>;
    }
  } else {
    prepared.expected = secrets.resolve(_require_resolved(ir.expand((step.expected ?? true) as Parameters<typeof ir.expand>[0])));
  }
  if ((prepared.assertion === 'count' || prepared.assertion === 'min_count') && typeof prepared.expected === 'string') {
    if (!/^\d+$/.test(prepared.expected)) {
      throw new Error('count 断言的动态期望必须是非负整数');
    }
    prepared.expected = Number.parseInt(prepared.expected, 10);
  }
  if (Object.hasOwn(prepared, 'transition_from') && prepared.transition_from) {
    prepared.transition_from = _prepare_assertion({
      locators: ir.locators(prepared) as UiLocator[],
      context: prepared.context ?? [],
      ...prepared.transition_from,
    });
  }
  return prepared;
}

async function readAssertion(
  driver: UiDriver,
  step: UiStep,
): Promise<[boolean, unknown, number, string | null, UiLocator | null]> {
  try {
    const [locator, selected] = await chooseLocator(driver, step, 0, false);
    const evaluated = await evaluate(driver, step, locator);
    const passed = evaluated[0];
    const actual = evaluated[1];
    const skipped = evaluated.length >= 3 ? (evaluated[2] ?? null) : null;
    return [passed, actual, selected, skipped, locator];
  } catch (error) {
    if (error instanceof StepError && stepErrorCategory(error) === 'cancelled') throw error;
    const detail = error instanceof StepError
      ? error.message
      : (error instanceof Error ? error.name : 'Error');
    return [false, `读取失败：${detail}`, 0, null, null];
  }
}

export function stepStableSeconds(step: UiStep): number {
  if (Number.isFinite(step.stable_for_ms) && (step.stable_for_ms as number) > 0) {
    return Number(step.stable_for_ms) / 1000;
  }
  return Number(step.stable_for_seconds ?? 0);
}

export function stepTimeoutSeconds(step: UiStep, fallback: number): number {
  if (Number.isFinite(step.timeout_ms) && (step.timeout_ms as number) > 0) {
    return Number(step.timeout_ms) / 1000;
  }
  return Number(step.timeout_seconds ?? fallback);
}

async function pollAssertion(driver: UiDriver, step: UiStep, timeout: number): Promise<UiAssertionRow> {
  const started = performance.now();
  const stable = stepStableSeconds(step);
  const budget = Math.max(stepTimeoutSeconds(step, timeout), stable);
  const source = step.transition_from;
  let phase = source ? 'transition_from' : 'postcondition';
  let since: number | null = null;
  let fallback = 0;
  let sourceActual: unknown = null;
  let skipped: string | null = null;
  let passed = false;
  let actual: unknown = null;
  let winningLocator: UiLocator | null = null;
  let winningIndex = 0;
  let now = started;

  while (true) {
    checkCancel(driver);
    const activeStep = phase === 'transition_from' && source ? source : step;
    const [ok, val, selected, skipReason, matchedLoc] = await readAssertion(driver, activeStep);
    passed = ok;
    actual = val;
    checkCancel(driver);
    fallback = Math.max(fallback, selected);
    if (phase === 'postcondition' && ok && selected > 0 && matchedLoc) {
      winningLocator = stripRuntimeLocatorFields(matchedLoc);
      winningIndex = selected;
    }
    now = performance.now();
    if (skipReason) {
      skipped = skipReason;
      phase = 'skipped';
      break;
    }
    const elapsedSec = (now - started) / 1000;
    if (phase === 'transition_from') {
      sourceActual = actual;
      if (passed) {
        phase = 'postcondition';
        continue;
      }
    } else {
      since = passed ? (since === null ? now : since) : null;
      if (passed && since !== null && (now - since) / 1000 >= stable) {
        phase = 'complete';
        break;
      }
      if (!passed && step.mode === 'always') break;
    }
    if (elapsedSec >= budget) {
      passed = false;
      break;
    }
    await sleepMs(Math.min(POLL, Math.max(0, budget - elapsedSec)) * 1000);
  }

  const defaultExpected = step.assertion === 'table_sum_equals'
    ? step.summary_target
    : (step.assertion === 'formula_equals' ? step.expression : true);
  const row: UiAssertionRow = {
    passed: skipped ? null : Boolean(passed),
    ...(skipped ? { skipped: true, skipped_reason: skipped } : {}),
    expected: step.expected ?? defaultExpected,
    actual,
    phase,
    elapsed_ms: Math.round(now - started),
    timeout_seconds: budget,
    stable_for_seconds: stable,
    continuous_ms: since !== null ? Math.round(now - since) : 0,
  };
  if (source) {
    row.source_observation = {
      expected: source.expected ?? true,
      actual: sourceActual,
      observed: phase !== 'transition_from',
    };
  }
  if (fallback) {
    row.fallback = true;
    if (passed && winningLocator && winningIndex > 0) {
      row.healed_locator = winningLocator;
      row.selected_locator_index = winningIndex;
    }
  }
  return row;
}

export async function check(
  driver: UiDriver,
  step: UiStep,
  timeout: number,
  tracker: unknown = null,
): Promise<UiAssertionRow> {
  if (step.assertion && Object.hasOwn(ir.CONTRACT_ASSERTIONS, step.assertion)) {
    return (await evaluateStandaloneContractAssertion(
      driver as unknown as Parameters<typeof evaluateStandaloneContractAssertion>[0],
      step as unknown as Parameters<typeof evaluateStandaloneContractAssertion>[1],
      tracker as unknown as Parameters<typeof evaluateStandaloneContractAssertion>[2],
      timeout,
      () => checkCancel(driver),
    )) as UiAssertionRow;
  }
  const name = step.name || String(ir.describe(step));
  const result = await pollAssertion(driver, _prepare_assertion(step), timeout);
  return { name, ...result, oracle: step.oracle ?? { source: 'explicit' } };
}

export async function navigate<TArgs extends unknown[], TResult>(
  action: (...args: TArgs) => Promise<TResult>,
  ...args: TArgs
): Promise<TResult> {
  try {
    return await action(...args);
  } catch (error) {
    const err = error as { name?: unknown; message?: unknown } | null | undefined;
    if (textOrEmpty(err?.name).includes('Timeout') || textOrEmpty(err?.message).includes('Timeout')) {
      throw new StepError(TIMEOUT, '页面没有在限定时间内加载完成；页面本身很慢时可以调大：autoskill project update <项目> --page-load <秒>');
    }
    throw error;
  }
}

export async function settleFocus(driver: UiDriver, hint: unknown, timeout: number): Promise<void> {
  const deadline = performance.now() + Math.min(timeout, PRIMARY_GRACE) * 1000;
  while (true) {
    checkCancel(driver);
    if (sameFocusHint(await driver.focusHint(), hint)) return;
    const remaining = (deadline - performance.now()) / 1000;
    if (remaining <= 0) return;
    await sleepMs(Math.min(POLL, remaining) * 1000);
  }
}
