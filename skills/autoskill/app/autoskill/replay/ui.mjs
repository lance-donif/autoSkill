// Engine-independent UI replay: one step loop, async drivers, and Shopify action-expectation contract.
import { existsSync, mkdirSync } from 'node:fs';
import { basename, join, parse as parsePath, resolve } from 'node:path';
import { headed } from '../browser-config.mjs';
import * as executionInputs from '../execution-inputs.mjs';
import * as inPageAsserter from '../in-page-asserter.mjs';
import * as knowledgeSync from '../knowledge-sync.mjs';
import { scrubText } from '../runtime-log.mjs';
import * as secrets from '../secrets.mjs';
import {
  ACTION_FAILURE_CATEGORIES,
  ASSERTION,
  captureBeforeAction,
  createContractTracker,
  evaluateStandaloneContractAssertion,
  LOCATOR,
  StepError,
  summarizeFlowEvidence,
  TARGET_AMBIGUOUS,
  TARGET_NOT_ACTIONABLE,
  TARGET_OCCLUDED,
  TIMEOUT,
  verifyPostActionAndBuildEvidence,
} from './action-contract.mjs';
import { replayTurn, testReply, turnStates } from './ai-turn.mjs';
import * as ir from './ir.mjs';

export {
  ASSERTION,
  LOCATOR,
  StepError,
  TARGET_AMBIGUOUS,
  TARGET_NOT_ACTIONABLE,
  TARGET_OCCLUDED,
  TIMEOUT,
};
export const BLOCKED_ORIGIN = 'unauthorized_origin';
export const ENVIRONMENT = 'environment';
export const SECRET = 'missing_secret';
export const MISSING_VARIABLE = 'missing_variable';
export const ENTRY_NOT_FOUND = 'entry_not_found';

export const POLL = 0.1;
export const PRIMARY_GRACE = 1.5;
export const WATCH_PAUSE = 0.3;

function sleepMs(ms) {
  return new Promise((resolveFn) => setTimeout(resolveFn, ms));
}

export function _require_resolved(value) {
  const missing = ir.unresolved_variables(value);
  if (missing.length) {
    throw new StepError(MISSING_VARIABLE, `缺少变量 {{${missing[0]}}}：请核对当前环境变量、运行参数及前置用例的提取结果`);
  }
  return value;
}

export function checkCancel(driver) {
  const requested = driver?.cancel_requested;
  if (typeof requested === 'function' && requested()) {
    throw new StepError('cancelled', '运行已取消');
  }
}

export function _recorded_field(candidates) {
  if (candidates.length < 3 || candidates[0].by !== 'label' || candidates.at(-1).by !== 'xpath') {
    return null;
  }
  const xpath = candidates.at(-1);
  if (!(xpath.value.startsWith('.//*[@id=') || xpath.value.startsWith('.//*[@data-testid=')
    || (xpath.fragile && xpath.value.includes('local-name()')))) {
    return null;
  }
  const label = candidates[0];
  const role = candidates.find((loc) => loc.by === 'role' && loc.name === label.value);
  const css = candidates.find((loc) => loc.by === 'css');
  if (!role || !css) return null;
  const guarded = { ...role, unique: true };
  Reflect.deleteProperty(guarded, 'nth');
  if (!css.nth && css.value.startsWith('#') && !css.value.includes(' > ')) {
    guarded.anchor = { by: 'css', value: css.value };
  }
  return [{ ...label, conflict_role: role.role }, guarded];
}

async function matchCandidatePool(driver, pool, candidates, forAction) {
  let ambiguousMatch = null;
  let lastError = null;
  for (let index = 0; index < pool.length; index += 1) {
    const locator = pool[index];
    try {
      const count = await driver.count(locator);
      if (count > (locator.nth ?? 0)) {
        const hasNth = Object.hasOwn(locator, 'nth') && locator.nth !== undefined && locator.nth !== null;
        if (forAction && candidates.length > 1 && !hasNth && count > 1 && typeof driver.visibleCount === 'function') {
          if ((await driver.visibleCount(locator)) >= 2) {
            if (!ambiguousMatch) ambiguousMatch = [locator, index];
            continue;
          }
        }
        return { matched: [locator, index], ambiguousMatch: null, lastError: null };
      }
    } catch (error) {
      if (!(error instanceof StepError)) throw error;
      if (error.category === TARGET_AMBIGUOUS && candidates.length === 1) throw error;
      lastError = error;
    }
  }
  return { matched: null, ambiguousMatch, lastError };
}

function stripRuntimeLocatorFields(loc) {
  if (!loc || typeof loc !== 'object') return null;
  const clean = {};
  for (const key of ['by', 'value', 'role', 'name', 'exact', 'nth']) {
    if (Object.hasOwn(loc, key) && loc[key] !== undefined) clean[key] = loc[key];
  }
  return clean.by ? clean : null;
}

function extractSemanticLocatorsFromXpath(xpathVal, ctx) {
  const out = [];
  const withCtx = (loc) => (ctx ? { ...loc, context: ctx } : loc);
  const attrRe = /@(data-testid|placeholder|aria-label|name|alt|title)\s*=\s*(['"])([^'"]+)\2/gi;
  const tagMatch = xpathVal.match(/\/\/(input|textarea|select|button|a|img)\b/i);
  const tag = tagMatch ? tagMatch[1].toLowerCase() : '';
  for (let m = attrRe.exec(xpathVal); m !== null; m = attrRe.exec(xpathVal)) {
    const attr = m[1].toLowerCase();
    const val = m[3].trim();
    if (!val) continue;
    if (attr === 'data-testid') out.push(withCtx({ by: 'testid', value: val }));
    else if (attr === 'placeholder') out.push(withCtx({ by: 'placeholder', value: val }));
    else if (attr === 'aria-label') {
      out.push(withCtx({ by: 'label', value: val }));
      out.push(withCtx({ by: 'css', value: `[aria-label=${JSON.stringify(val)}]` }));
    } else if (attr === 'name' && ['input', 'textarea', 'select'].includes(tag)) {
      out.push(withCtx({ by: 'css', value: `${tag}[name=${JSON.stringify(val)}]` }));
    } else if (attr === 'alt' && tag === 'img') {
      out.push(withCtx({ by: 'css', value: `img[alt=${JSON.stringify(val)}]` }));
    } else if (attr === 'title') {
      out.push(withCtx({ by: 'css', value: `${tag || '*'}[title=${JSON.stringify(val)}]` }));
    }
  }
  const textMatch = xpathVal.match(/(?:normalize-space\(\s*\.?\s*\)|text\(\s*\))\s*=\s*(['"])([^'"]+)\1/i);
  const textVal = textMatch ? textMatch[2].trim() : '';
  if (textVal && textVal.length <= 80) {
    const roleAttr = xpathVal.match(/@role\s*=\s*(['"])(button|link|tab|menuitem|checkbox|switch|radio|combobox|textbox)\1/i);
    if (tag === 'button') out.push(withCtx({ by: 'role', role: 'button', name: textVal }));
    else if (tag === 'a') out.push(withCtx({ by: 'role', role: 'link', name: textVal }));
    else if (roleAttr) out.push(withCtx({ by: 'role', role: roleAttr[2].toLowerCase(), name: textVal }));
    if (textVal.length >= 2) out.push(withCtx({ by: 'text', value: textVal }));
  }
  return out;
}

function deriveSemanticFallbackCandidates(candidates) {
  const existingSigs = new Set(candidates.map((c) => JSON.stringify(stripRuntimeLocatorFields(c))));
  const derived = [];
  const pushUnique = (loc) => {
    const clean = stripRuntimeLocatorFields(loc);
    if (!clean) return;
    const sig = JSON.stringify(clean);
    if (existingSigs.has(sig)) return;
    existingSigs.add(sig);
    derived.push(loc);
  };
  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object') continue;
    const ctx = cand.context;
    if (cand.by === 'xpath' && typeof cand.value === 'string') {
      for (const item of extractSemanticLocatorsFromXpath(cand.value, ctx)) pushUnique(item);
    } else if (cand.by === 'css' && typeof cand.value === 'string' && cand.value.includes('#')) {
      const ph = cand.value.match(/\[placeholder\s*=\s*(['"])([^'"]+)\1\]/i);
      if (ph?.[2]) pushUnique(ctx ? { by: 'placeholder', value: ph[2], context: ctx } : { by: 'placeholder', value: ph[2] });
      const tid = cand.value.match(/\[data-testid\s*=\s*(['"])([^'"]+)\1\]/i);
      if (tid?.[2]) pushUnique(ctx ? { by: 'testid', value: tid[2], context: ctx } : { by: 'testid', value: tid[2] });
    }
  }
  return derived;
}

export async function chooseLocator(driver, step, timeout, need = true, { forAction = false } = {}) {
  let candidates = _require_resolved(ir.expand(ir.locators(step)));
  if (Object.hasOwn(step, 'context')) {
    const expandedContext = _require_resolved(ir.expand(step.context));
    candidates = candidates.map((candidate) => ({ ...candidate, context: expandedContext }));
  }
  if (!candidates.length) return [null, 0];
  let field = _recorded_field(candidates);
  let semanticPool = null;
  const start = performance.now();
  let lastError = null;

  while (true) {
    checkCancel(driver);
    const elapsed = (performance.now() - start) / 1000;
    if (field) {
      try {
        if (await driver.count(field[0])) {
          candidates = [field[1]];
          field = null;
        }
      } catch (error) {
        if (!(error instanceof StepError) || !need || elapsed >= timeout) throw error;
        await sleepMs(POLL * 1000);
        continue;
      }
    }
    const pool = need && elapsed < PRIMARY_GRACE ? candidates.slice(0, 1) : candidates;
    const scan = await matchCandidatePool(driver, pool, candidates, forAction);
    if (scan.matched) {
      // Prevent WAN redirect false locator_healed churn: when a fallback k > 0 matches,
      // immediately re-check candidates[0] once and only emit fallback if primary still fails.
      if (scan.matched[1] > 0 && candidates.length > 1) {
        const primaryRecheck = await matchCandidatePool(driver, candidates.slice(0, 1), candidates, forAction);
        if (primaryRecheck.matched) return primaryRecheck.matched;
      }
      return scan.matched;
    }
    if (pool.length === candidates.length && !scan.ambiguousMatch) {
      semanticPool ??= deriveSemanticFallbackCandidates(candidates);
      if (semanticPool.length > 0) {
        const semScan = await matchCandidatePool(driver, semanticPool, [...candidates, ...semanticPool], true);
        if (semScan.matched) {
          const primaryRecheck = await matchCandidatePool(driver, candidates.slice(0, 1), candidates, forAction);
          if (primaryRecheck.matched) return primaryRecheck.matched;
          return [semScan.matched[0], candidates.length + semScan.matched[1]];
        }
      }
    }
    if (scan.ambiguousMatch && pool.length === candidates.length) {
      if (forAction && need) {
        throw new StepError(TARGET_AMBIGUOUS, `页面上存在多个匹配目标：${ir.describe_locator(scan.ambiguousMatch[0])}`);
      }
      return scan.ambiguousMatch;
    }
    if (scan.lastError) {
      if (!need) throw scan.lastError;
      lastError = scan.lastError;
    }
    if (!need || elapsed >= timeout) {
      if (scan.ambiguousMatch) {
        if (forAction && need) {
          throw new StepError(TARGET_AMBIGUOUS, `页面上存在多个匹配目标：${ir.describe_locator(scan.ambiguousMatch[0])}`);
        }
        return scan.ambiguousMatch;
      }
      if (need) {
        if (lastError) throw lastError;
        throw new StepError(LOCATOR, `页面上找不到：${candidates.map((c) => ir.describe_locator(c)).join(' / ')}`);
      }
      return [candidates[0], 0];
    }
    await sleepMs(POLL * 1000);
  }
}

const SHORTHAND_ROLES = new Set([
  'heading', 'button', 'link', 'textbox', 'tab', 'dialog', 'checkbox', 'combobox', 'radio', 'menuitem', 'option', 'switch', 'img',
]);

export function parseTargetLocator(spec, context = null) {
  if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
    const loc = ir.parse_target_locator(spec);
    if (Array.isArray(context) && context.length && !loc.context) loc.context = context;
    return loc;
  }
  const raw = String(spec ?? '').trim();
  const withCtx = (loc) => (Array.isArray(context) && context.length ? { ...loc, context } : loc);
  const eqIdx = raw.indexOf('=');
  if (eqIdx > 0) {
    const kind = raw.slice(0, eqIdx).trim();
    const rawVal = String(spec ?? '').slice(String(spec ?? '').indexOf('=') + 1);
    const value = kind === 'text' ? rawVal : rawVal.trim();
    if (['testid', 'text', 'label', 'placeholder', 'xpath', 'css'].includes(kind) && value) {
      return withCtx({ by: kind, value });
    }
    if (SHORTHAND_ROLES.has(kind) && value) {
      return withCtx({ by: 'role', role: kind, name: value });
    }
    if (kind === 'role' && value) {
      const bracketMatch = /^([a-z0-9_-]+)\[\s*name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*))\s*\]$/i.exec(value);
      if (bracketMatch) {
        const role = bracketMatch[1];
        const name = bracketMatch[2] ?? bracketMatch[3] ?? bracketMatch[4]?.trim() ?? null;
        return withCtx(name ? { by: 'role', role, name } : { by: 'role', role });
      }
      const colonIdx = value.indexOf(':');
      const role = colonIdx === -1 ? value : value.slice(0, colonIdx);
      const name = colonIdx === -1 ? null : (value.slice(colonIdx + 1) || null);
      return withCtx(name !== null ? { by: 'role', role, name } : { by: 'role', role });
    }
  }
  if (raw.startsWith('//') || raw.startsWith('.//')) {
    return withCtx({ by: 'xpath', value: raw });
  }
  return withCtx({ by: 'css', value: raw });
}

function toTargetLocators(target, context = null) {
  if (Array.isArray(target)) return target.map((item) => parseTargetLocator(item, context));
  return [parseTargetLocator(target, context)];
}

export function _same(expected, actual) {
  const norm = (val) => String(val ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
  return norm(expected) === norm(actual);
}

async function readNumericText(driver, locator) {
  const text = await driver.read(locator, 'text');
  if (String(text ?? '').trim()) return text;
  try {
    const val = await driver.read(locator, 'value');
    if (val !== null && val !== undefined && String(val).trim()) return String(val);
  } catch {
    // Non-input elements do not support inputValue(); keep empty text.
  }
  return text;
}

async function isLocatorVisible(driver, locator) {
  if ((await driver.count(locator)) <= (locator.nth ?? 0)) return false;
  try {
    return Boolean(await driver.read(locator, 'visible'));
  } catch (error) {
    if (error instanceof StepError && error.category === LOCATOR) return false;
    throw error;
  }
}

function sameFocusHint(actual, expected) {
  if (actual === expected) return true;
  if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) return false;
  return actual.every((item, idx) => item === expected[idx]);
}

async function evaluateTableSum(driver, step, locator, count, stepContext) {
  const rowValues = [];
  for (let idx = 0; idx < count; idx += 1) {
    rowValues.push(await readNumericText(driver, { ...locator, nth: idx }));
  }
  const summaryLocator = parseTargetLocator(ir.expand(step.summary_target), stepContext);
  if ((await driver.count(summaryLocator)) <= (summaryLocator.nth ?? 0)) {
    return [false, `未找到汇总元素：${ir.describe_locator(summaryLocator)}`];
  }
  const summaryValue = await readNumericText(driver, summaryLocator);
  const rawPagination = step.pagination && typeof step.pagination === 'object' ? ir.expand(step.pagination) : {};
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
        && String(ariaDis ?? '').toLowerCase() !== 'true'
        && !(typeof cls === 'string' && /\bdisabled\b/i.test(cls));
    }
  }
  let declared_total = Number(rawPagination.declared_total || 0);
  if (rawPagination.total_count_target) {
    const totalLoc = parseTargetLocator(rawPagination.total_count_target, stepContext);
    if ((await driver.count(totalLoc)) > (totalLoc.nth ?? 0)) {
      const parsedTotal = inPageAsserter.parseDeclaredTotal(await driver.read(totalLoc, 'text'));
      if (parsedTotal !== null) declared_total = parsedTotal;
    }
  }
  const res = inPageAsserter.evaluateTableSumEquals({
    rowValues,
    summaryValue,
    separators: await inPageAsserter.pageNumberSeparators(driver, parseTargetLocator('css=html', stepContext)),
    valueKind: step.value_kind || 'currency',
    tolerance: step.tolerance ?? null,
    pagination: {
      ...rawPagination,
      has_next_page,
      declared_total,
      current_row_count: count,
    },
  });
  return [res.passed, res.actual, res.skipped ? res.skipped_reason : null];
}

async function evaluateFormula(driver, step, locator, stepContext) {
  const actualValue = await readNumericText(driver, locator);
  const resolvedVars = {};
  for (const [k, v] of Object.entries(ir.expand(step.variables ?? {}))) {
    resolvedVars[k] = v;
  }
  for (const [varName, targetSpec] of Object.entries(ir.expand(step.variables_targets ?? {}))) {
    const varLoc = parseTargetLocator(targetSpec, stepContext);
    if ((await driver.count(varLoc)) <= (varLoc.nth ?? 0)) {
      return [false, `未找到公式变量 ${varName} 元素：${ir.describe_locator(varLoc)}`];
    }
    resolvedVars[varName] = await readNumericText(driver, varLoc);
  }
  try {
    const res = inPageAsserter.evaluatePrdFormula({
      expression: String(ir.expand(step.expression)),
      variables: resolvedVars,
      actualValue,
      separators: await inPageAsserter.pageNumberSeparators(driver, parseTargetLocator('css=html', stepContext)),
      valueKind: step.value_kind || 'currency',
      tolerance: step.tolerance ?? null,
    });
    return [res.passed, res.actual];
  } catch (err) {
    return [false, `公式计算失败：${err?.message || 'Error'}`];
  }
}

export async function evaluate(driver, step, locator) {
  const op = step.assertion;
  const expected = ir.expand(step.expected);
  if (op === 'reply_contains' || op === 'reply_equals' || op === 'reply_json') {
    const reply = turnStates.get(driver.page ?? driver.wd ?? driver)?.reply;
    return [testReply(op, reply, expected), reply ?? '没有本轮回复'];
  }
  if (op === 'url') {
    const u = await driver.url();
    const cfg = driver?.config ?? null;
    const effectiveExpected = cfg
      ? ir.rebase_expected_url(String(expected), cfg.base_url, ir.rebase_origins(cfg))
      : expected;
    return [u === effectiveExpected, u];
  }
  if (op === 'url_contains') {
    const u = await driver.url();
    const cfg = driver?.config ?? null;
    const effectiveExpected = cfg
      ? ir.rebase_expected_url(String(expected), cfg.base_url, ir.rebase_origins(cfg))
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
      const eqOk = !Number.isInteger(expected.eq) || count === expected.eq;
      const minOk = !Number.isInteger(expected.min) || count >= expected.min;
      const maxOk = !Number.isInteger(expected.max) || count <= expected.max;
      return [eqOk && minOk && maxOk, count];
    }
    return [count === expected, count];
  }
  if (op === 'min_count') return [count >= expected, count];
  const stepContext = locator?.context ?? (step.context ? ir.expand(step.context) : null);
  if (op === 'table_sum_equals') return evaluateTableSum(driver, step, locator, count, stepContext);
  if (op === 'hidden') {
    const visible = await isLocatorVisible(driver, locator);
    return [!visible, visible ? '可见' : '不可见'];
  }
  if (count <= (locator.nth ?? 0)) return [false, '未找到元素'];
  if (op === 'formula_equals') return evaluateFormula(driver, step, locator, stepContext);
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
    const actual = await driver.read(locator, 'attribute', step.attribute);
    const wanted = String(expected);
    if (step.attribute === 'class' && actual !== null && actual !== undefined) {
      return [String(actual).split(/\s+/).includes(wanted), actual];
    }
    return [actual !== null && actual !== undefined && String(actual) === wanted, actual];
  }
  const actual = await driver.read(locator, op === 'value' ? 'value' : 'text');
  if (op === 'contains') return [String(actual).includes(String(expected)), actual];
  if (op === 'not_contains') return [!String(actual).includes(String(expected)), actual];
  return [_same(expected, actual), actual];
}

export function _prepare_assertion(step) {
  const isDualTrack = step.assertion === 'table_sum_equals' || step.assertion === 'formula_equals';
  const prepared = { ...step };
  if (isDualTrack) {
    if (step.expected !== undefined && step.expected !== null) {
      prepared.expected = secrets.resolve(_require_resolved(ir.expand(step.expected)));
    }
    if (Object.hasOwn(step, 'summary_target')) {
      prepared.summary_target = secrets.resolve(_require_resolved(ir.expand(step.summary_target)));
    }
    if (Object.hasOwn(step, 'expression')) {
      prepared.expression = secrets.resolve(_require_resolved(ir.expand(step.expression)));
    }
    if (Object.hasOwn(step, 'variables_targets')) {
      prepared.variables_targets = _require_resolved(ir.expand(step.variables_targets));
    }
    if (Object.hasOwn(step, 'variables')) {
      prepared.variables = _require_resolved(ir.expand(step.variables));
    }
    if (Object.hasOwn(step, 'pagination')) {
      prepared.pagination = _require_resolved(ir.expand(step.pagination));
    }
  } else {
    prepared.expected = secrets.resolve(_require_resolved(ir.expand(step.expected ?? true)));
  }
  if ((prepared.assertion === 'count' || prepared.assertion === 'min_count') && typeof prepared.expected === 'string') {
    if (!/^\d+$/.test(prepared.expected)) {
      throw new Error('count 断言的动态期望必须是非负整数');
    }
    prepared.expected = Number.parseInt(prepared.expected, 10);
  }
  if (Object.hasOwn(prepared, 'transition_from')) {
    prepared.transition_from = _prepare_assertion({
      locators: ir.locators(prepared),
      context: prepared.context ?? [],
      ...prepared.transition_from,
    });
  }
  return prepared;
}

async function readAssertion(driver, step) {
  try {
    const [locator, selected] = await chooseLocator(driver, step, 0, false);
    const [passed, actual, skipped] = await evaluate(driver, step, locator);
    return [passed, actual, selected, skipped, locator];
  } catch (error) {
    if (error instanceof StepError && error.category === 'cancelled') throw error;
    const detail = error instanceof StepError ? error.message : (error?.name || 'Error');
    return [false, `读取失败：${detail}`, 0, null, null];
  }
}

function stepStableSeconds(step) {
  if (Number.isFinite(step.stable_for_ms) && step.stable_for_ms > 0) return Number(step.stable_for_ms) / 1000;
  return Number(step.stable_for_seconds ?? 0);
}

function stepTimeoutSeconds(step, fallback) {
  if (Number.isFinite(step.timeout_ms) && step.timeout_ms > 0) return Number(step.timeout_ms) / 1000;
  return Number(step.timeout_seconds ?? fallback);
}

async function pollAssertion(driver, step, timeout) {
  const started = performance.now();
  const stable = stepStableSeconds(step);
  const budget = Math.max(stepTimeoutSeconds(step, timeout), stable);
  const source = step.transition_from;
  let phase = source ? 'transition_from' : 'postcondition';
  let since = null;
  let fallback = 0;
  let sourceActual = null;
  let skipped = null;
  let passed = false;
  let actual = null;
  let winningLocator = null;
  let winningIndex = 0;
  let now = started;

  while (true) {
    checkCancel(driver);
    const [ok, val, selected, skipReason, matchedLoc] = await readAssertion(driver, phase === 'transition_from' ? source : step);
    passed = ok;
    actual = val;
    checkCancel(driver);
    fallback = Math.max(fallback, selected);
    if (phase === 'postcondition' && ok && selected > 0 && matchedLoc) {
      winningLocator = stripRuntimeLocatorFields(matchedLoc);
      winningIndex = selected;
    }
    now = performance.now();
    if (skipReason) { skipped = skipReason; phase = 'skipped'; break; }
    const elapsedSec = (now - started) / 1000;
    if (phase === 'transition_from') {
      sourceActual = actual;
      if (passed) {
        phase = 'postcondition';
        continue;
      }
    } else {
      since = passed ? (since === null ? now : since) : null;
      if (passed && (now - since) / 1000 >= stable) {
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
  const row = {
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

export async function check(driver, step, timeout, tracker = null) {
  if (Object.hasOwn(ir.CONTRACT_ASSERTIONS, step.assertion)) {
    return evaluateStandaloneContractAssertion(driver, step, tracker, timeout, () => checkCancel(driver));
  }
  const name = step.name || ir.describe(step);
  const result = await pollAssertion(driver, _prepare_assertion(step), timeout);
  return { name, ...result, oracle: step.oracle ?? { source: 'explicit' } };
}

export async function navigate(action, ...args) {
  try {
    return await action(...args);
  } catch (error) {
    if (String(error?.name ?? '').includes('Timeout') || String(error?.message ?? '').includes('Timeout')) {
      throw new StepError(TIMEOUT, '页面没有在限定时间内加载完成；页面本身很慢时可以调大：autoskill project update <项目> --page-load <秒>');
    }
    throw error;
  }
}

async function settleFocus(driver, hint, timeout) {
  const deadline = performance.now() + Math.min(timeout, PRIMARY_GRACE) * 1000;
  while (true) {
    checkCancel(driver);
    if (sameFocusHint(await driver.focusHint(), hint)) return;
    const remaining = (deadline - performance.now()) / 1000;
    if (remaining <= 0) return;
    await sleepMs(Math.min(POLL, remaining) * 1000);
  }
}

function recordStepLocatorHeal(healCollector, scope, rawList, selectedIndex, winningLocator) {
  if (!Array.isArray(healCollector) || selectedIndex <= 0 || !winningLocator) return;
  const promoted = stripRuntimeLocatorFields(winningLocator);
  if (!promoted) return;
  const primary = Array.isArray(rawList) && rawList.length ? stripRuntimeLocatorFields(rawList[0]) : null;
  healCollector.push({
    kind: 'locator_healed',
    scope,
    selected_index: selectedIndex,
    ...(primary ? { failed_primary: primary } : {}),
    promoted_locator: promoted,
    description: `定位器自愈：主定位器未命中，已切换至 ${ir.describe_locator(promoted)}`,
  });
}

function extractOverlaySelector(error) {
  const fromDetails = String(error?.details?.occluded_by || error?.occluded_by || '').trim();
  if (fromDetails) return fromDetails;
  const msg = String(error?.message || '');
  const paren = /[（(]([^）)]+)[）)]/.exec(msg);
  if (paren?.[1]) return paren[1].trim();
  return '';
}

function routePathOf(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text) return '';
  try {
    return new URL(text).pathname || '/';
  } catch {
    return text.split(/[?#]/)[0] || '';
  }
}

function overlayMatchesRule(rule, overlaySelector) {
  const ruleSel = String(rule?.overlay_selector || '').trim();
  if (!ruleSel || !overlaySelector) return true;
  if (overlaySelector.includes(ruleSel) || ruleSel.includes(overlaySelector)) return true;
  const classTokens = ruleSel.split(/[\s,>+~]+/).filter((t) => t.startsWith('.') || t.startsWith('#'));
  return classTokens.some((tok) => overlaySelector.includes(tok));
}

function buildRuleDismissLocators(rule) {
  const locs = [];
  const sel = String(rule?.dismiss_selector || '').trim();
  const txt = String(rule?.dismiss_text || '').trim();
  if (sel) locs.push({ by: 'css', value: sel });
  if (txt) {
    locs.push({ by: 'role', role: 'button', name: txt });
    locs.push({ by: 'text', value: txt });
  }
  return locs;
}

async function waitOverlayCleared(driver, selector, maxWaitMs = 1500) {
  if (!selector) return;
  const loc = { by: 'css', value: selector };
  const deadline = performance.now() + maxWaitMs;
  while (performance.now() < deadline) {
    checkCancel(driver);
    try {
      const count = await driver.count(loc);
      if (count <= 0) return;
      const visible = await driver.read(loc, 'visible');
      if (!visible) return;
    } catch {
      return;
    }
    await sleepMs(POLL * 1000);
  }
}

async function tryKbModalDismiss(driver, error, kbContext) {
  if (!(error instanceof StepError) || error.category !== TARGET_OCCLUDED) return null;
  const lookupFn = kbContext?.lookupRuntimeRules
    ?? (typeof knowledgeSync.lookupRuntimeRules === 'function' ? knowledgeSync.lookupRuntimeRules : null);
  const projectId = String(kbContext?.projectId || '').trim();
  if (!lookupFn || !projectId) return null;
  const url = String((await Promise.resolve().then(() => driver.url?.()).catch(() => '')) || '');
  const route = routePathOf(url);
  const overlaySelector = extractOverlaySelector(error);
  let rules = null;
  try {
    rules = await Promise.resolve(lookupFn(projectId, { url, route, overlaySelector }));
  } catch {
    return null;
  }
  const dismissals = Array.isArray(rules?.modal_dismissals) ? rules.modal_dismissals : [];
  for (const rule of dismissals) {
    if (!rule || typeof rule !== 'object') continue;
    let overlayPresent = overlayMatchesRule(rule, overlaySelector);
    if (!overlayPresent && rule.overlay_selector) {
      try {
        overlayPresent = (await driver.count({ by: 'css', value: rule.overlay_selector })) > 0;
      } catch {
        overlayPresent = false;
      }
    }
    if (!overlayPresent) continue;
    // Safety boundary: only auto-dismiss overlays whose visible text matches the registered title.
    // A product regression that reuses the same overlay selector for an error dialog must surface as a
    // normal TARGET_OCCLUDED diagnostic, not be silently closed. Unreadable text falls back to allowing.
    const registeredTitle = String(rule.title || '').trim();
    if (registeredTitle && rule.overlay_selector) {
      let observedText = '';
      try {
        observedText = String((await driver.read({ by: 'css', value: rule.overlay_selector }, 'text')) || '');
      } catch {
        observedText = '';
      }
      const normText = (s) => String(s || '').replace(/\s+/g, '');
      const observedNorm = normText(observedText);
      if (observedNorm && !observedNorm.includes(normText(registeredTitle))) continue;
    }
    const dismissLocs = buildRuleDismissLocators(rule);
    for (const loc of dismissLocs) {
      try {
        if ((await driver.count(loc)) <= (loc.nth ?? 0)) continue;
        if (!(await driver.read(loc, 'visible'))) continue;
        await driver.act(loc, 'click', null);
        await waitOverlayCleared(driver, rule.overlay_selector || overlaySelector, kbContext?.clearWaitMs ?? 1500);
        return {
          kind: 'modal_dismiss',
          key: String(rule.key || rule.title || rule.overlay_selector || 'modal_dismiss'),
          action: String(rule.dismiss_selector || rule.dismiss_text || ir.describe_locator(loc)),
        };
      } catch {
        // Try next candidate dismiss locator.
      }
    }
  }
  return null;
}

async function tryKbPreferredFrameLocator(driver, step, kbContext) {
  const lookupFn = kbContext?.lookupRuntimeRules
    ?? (typeof knowledgeSync.lookupRuntimeRules === 'function' ? knowledgeSync.lookupRuntimeRules : null);
  const projectId = String(kbContext?.projectId || '').trim();
  if (!lookupFn || !projectId) return null;
  const url = String((await Promise.resolve().then(() => driver.url?.()).catch(() => '')) || '');
  const route = routePathOf(url);
  let rules = null;
  try {
    rules = await Promise.resolve(lookupFn(projectId, { url, route, overlaySelector: '' }));
  } catch {
    return null;
  }
  const frameMaps = Array.isArray(rules?.frame_maps) ? rules.frame_maps : [];
  if (!frameMaps.length) return null;
  const stepFrameUrl = String(step?.frame_url || '').trim();
  const stepLocText = JSON.stringify(ir.locators(step) || []);
  for (const fm of frameMaps) {
    if (!fm || typeof fm !== 'object') continue;
    const pattern = String(fm.frame_url_pattern || '').trim();
    const selector = String(fm.frame_selector || '').trim();
    const routeMatch = !fm.route || route.includes(String(fm.route)) || stepFrameUrl?.includes(String(fm.route));
    const patternMatch = !pattern || stepFrameUrl?.includes(pattern) || stepLocText.includes(pattern);
    if (!routeMatch || !patternMatch) continue;
    const candidates = [];
    if (selector) candidates.push({ by: 'css', value: selector });
    if (pattern) candidates.push({ by: 'css', value: `iframe[src*=${JSON.stringify(pattern)}]` });
    for (const loc of candidates) {
      try {
        if ((await driver.count(loc)) > 0 && (await driver.read(loc, 'visible'))) {
          return {
            locator: loc,
            kbApplied: {
              kind: 'frame_map',
              key: String(fm.key || selector || pattern || 'frame_map'),
              action: selector || `iframe[src*=${JSON.stringify(pattern)}]`,
            },
          };
        }
      } catch {
        // Ignore non-matching frame locator.
      }
    }
  }
  return null;
}

export async function perform(driver, step, baseUrl, allowed, timeout, rebase = null, healCollector = null, kbContext = null) {
  checkCancel(driver);
  const op = step.action;
  const stepTimeout = stepTimeoutSeconds(step, timeout);
  if (op.startsWith('tab_')) {
    const tabStep = { ...step };
    if (op === 'tab_new') {
      tabStep.url = ir.absolute_url(_require_resolved(ir.expand(step.url)), baseUrl, rebase);
      ir.check_origin(tabStep.url, allowed);
    }
    await driver.tabAction(tabStep, stepTimeout);
    return false;
  }
  if (op === 'goto') {
    const url = ir.absolute_url(_require_resolved(ir.expand(step.url)), baseUrl, rebase);
    ir.check_origin(url, allowed);
    await navigate((u) => driver.goto(u), url);
    return false;
  }
  if (op === 'reload') {
    await navigate(() => driver.reload());
    return false;
  }
  if (op === 'dialog') {
    const promptText = step.prompt_text !== undefined && step.prompt_text !== null
      ? secrets.resolve(_require_resolved(ir.expand(step.prompt_text)))
      : null;
    await driver.handleDialog(step.response, promptText);
    return false;
  }
  if (op === 'frame_enter') {
    const kbFrame = await tryKbPreferredFrameLocator(driver, step, kbContext);
    if (kbFrame?.locator) {
      await driver.enterFrame(kbFrame.locator, stepTimeout * 1000, step);
      if (Array.isArray(kbContext?.applied)) kbContext.applied.push(kbFrame.kbApplied);
      return false;
    }
    const [locator, fallback] = await chooseLocator(driver, step, stepTimeout, false);
    await driver.enterFrame(locator, stepTimeout * 1000, step);
    recordStepLocatorHeal(healCollector, 'action', ir.locators(step), fallback, locator);
    return Boolean(fallback);
  }
  if (op === 'frame_exit') {
    await driver.exitFrame(step.to ?? 'top');
    return false;
  }
  if (op === 'ai_begin' || op === 'wait_ai_idle') {
    const result = await replayTurn(driver, step, () => checkCancel(driver));
    if (result) driver.lastWait = { elapsed_ms: result.elapsedMs, first_ms: result.firstMs, saw_busy: result.sawBusy };
    if (result?.timedOut) throw new StepError(TIMEOUT, '未确认本轮回复完成，等待超时');
    return false;
  }
  const runTargetedAction = async () => {
    const actionDeadline = performance.now() + stepTimeout * 1000;
    const isWaitOp = op === 'wait_visible' || op === 'wait_hidden';
    const need = op !== 'wait_hidden';
    let [locator, fallback] = await chooseLocator(driver, step, stepTimeout, need, { forAction: !isWaitOp });
    if (op === 'press') {
      if (locator === null && step.key_target === 'active' && step.focus_hint) {
        await settleFocus(driver, step.focus_hint, stepTimeout);
      }
      await driver.press(locator, step.key);
    } else if (op === 'drag') {
      const [destination, alt] = await chooseLocator(driver, { locators: step.destination, context: step.context ?? [] }, stepTimeout, true, { forAction: true });
      recordStepLocatorHeal(healCollector, 'destination', step.destination, alt, destination);
      await driver.act(locator, op, destination, actionDeadline);
      recordStepLocatorHeal(healCollector, 'action', ir.locators(step), fallback, locator);
      return Boolean(fallback || alt);
    } else if (op === 'fill' || op === 'type' || op === 'select') {
      await driver.act(locator, op, secrets.resolve(_require_resolved(ir.expand(step.value))), actionDeadline);
    } else if (op === 'upload') {
      const rawFiles = Array.isArray(step.files) ? step.files : [step.files];
      const resolvedFiles = rawFiles.map((item) => {
        const expanded = String(_require_resolved(ir.expand(item)));
        if (!ir.is_safe_upload_path(expanded)) {
          throw new StepError(ENVIRONMENT, `禁止上传敏感路径：${expanded}`);
        }
        const abs = resolve(expanded);
        if (!existsSync(abs)) {
          throw new StepError(ENVIRONMENT, `上传文件不存在：${abs}`);
        }
        return abs;
      });
      await driver.act(locator, 'upload', resolvedFiles, actionDeadline);
    } else if (op === 'captcha') {
      const captcha = await import('../captcha.mjs');
      const [picture] = await chooseLocator(
        driver,
        { locators: step.image, context: step.image_context ?? step.context ?? [] },
        stepTimeout,
      );
      const imgBytes = await driver.image(picture);
      const code = await captcha.solve(imgBytes);
      await driver.act(locator, 'fill', code, actionDeadline);
    } else if (isWaitOp) {
      const wanted = op === 'wait_visible';
      const deadline = performance.now() + stepTimeout * 1000;
      while (true) {
        checkCancel(driver);
        const [cand, selected] = await chooseLocator(driver, step, 0, false);
        locator = cand;
        fallback = Math.max(fallback, selected);
        const visible = await isLocatorVisible(driver, locator);
        if (visible === wanted) break;
        if (performance.now() >= deadline) {
          throw new StepError(TIMEOUT, `等待超时：${ir.describe(step)}`);
        }
        await sleepMs(POLL * 1000);
      }
    } else {
      await driver.act(locator, op, null, actionDeadline);
    }
    recordStepLocatorHeal(healCollector, 'action', ir.locators(step), fallback, locator);
    return Boolean(fallback);
  };

  try {
    return await runTargetedAction();
  } catch (error) {
    const kbApplied = await tryKbModalDismiss(driver, error, kbContext);
    if (!kbApplied) throw error;
    if (Array.isArray(kbContext?.applied)) kbContext.applied.push(kbApplied);
    return await runTargetedAction();
  }
}

function scrubErrorDetail(error) {
  const firstLine = String(error?.message ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) || '';
  if (!firstLine) return '';
  const cleaned = firstLine
    .replace(/\b(https?:\/\/)[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/(\bhttps?:\/\/[^\s?#]+)\?[^\s)'"]+/gi, '$1?...')
    .replace(/[A-Za-z]:[\\/][^\s'"`()]+/g, '<path>')
    .replace(/\/(?:Users|home|tmp|var|opt|usr|etc)\/[^\s'"`()]+/g, '<path>');
  return scrubText(cleaned, 160);
}

export function classify(error, driver = null) {
  try {
    checkCancel(driver);
  } catch (cancelled) {
    return [cancelled.category, cancelled.message];
  }
  if (error instanceof StepError) return [error.category, error.message];
  if (error?.name === 'PermissionError') return [BLOCKED_ORIGIN, error.message];
  if (error?.name === 'ValueError') {
    return [error.message.includes('缺少凭据') ? SECRET : ENVIRONMENT, error.message];
  }
  const name = error?.name || 'Error';
  if (name.includes('Timeout') || String(error?.message ?? '').includes('Timeout')) {
    if (String(error?.message ?? '').includes('标签页')) return [TIMEOUT, error.message];
    return [TIMEOUT, '操作超时：元素没有在限定时间内变为可操作'];
  }
  const detail = scrubErrorDetail(error);
  return [ENVIRONMENT, detail ? `浏览器执行出错：${name}（${detail}）` : `浏览器执行出错：${name}`];
}

async function takeScreenshot(driver, folder, file, outcome) {
  try {
    mkdirSync(String(folder), { recursive: true });
    await driver.screenshot(join(String(folder), file));
  } catch (error) {
    if (!outcome.screenshot_warnings) outcome.screenshot_warnings = [];
    outcome.screenshot_warnings.push({ path: file, operation: 'capture', error: error?.name || 'Error' });
    return false;
  }
  outcome.screenshots.push(file);
  return true;
}

async function failureEvidence(driver, result, folder, name, index, outcome) {
  if (result.passed) return;
  const stem = parsePath(basename(String(name))).name;
  const file = `${stem}-check-${index}.png`;
  if (await takeScreenshot(driver, folder, file, outcome)) {
    result.screenshot = file;
  }
}

export async function runSetup(driver, stages, config, evidenceDir, screenshotName, { keepFirst = false, postEnterActions = null } = {}) {
  const receipts = [];
  const stem = parsePath(basename(String(screenshotName))).name;
  for (let index = 0; index < stages.length; index += 1) {
    const stage = stages[index];
    const name = `${stem}-setup-${index + 1}.png`;
    const result = await _runFlow(driver, stage.automation, config, evidenceDir, name, {
      keepPage: index > 0 || keepFirst,
      stopOnFailedCheck: true,
      ...(index === 0 && postEnterActions?.length ? { postEnterActions } : {}),
    });
    const receipt = {
      case_id: stage.case_id,
      revision: stage.revision,
      content_hash: stage.content_hash,
      status: result.status,
      reason: result.reason,
      steps: result.steps,
      assertions: result.assertions,
      screenshots: result.screenshots,
      duration_ms: result.duration_ms,
    };
    if (result.screenshot_warnings) receipt.screenshot_warnings = result.screenshot_warnings;
    if (result.healing_actions?.length) {
      receipt.healing_actions = result.healing_actions.map((h) => ({ ...h, setup_case_id: stage.case_id }));
    }
    receipts.push(receipt);
    if (receipt.status !== 'Pass') break;
  }
  return receipts;
}

export function entryActive(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const mode = String(entry.mode || 'direct').trim();
  if (mode === 'redirect' || mode === 'nav') return true;
  return Boolean(entry.target_url || entry.verify_url_contains || entry.verify_locators);
}

function entryNavLocators(entry) {
  if (entry.nav_locators) return _require_resolved(ir.expand(entry.nav_locators));
  const navLabel = String(entry.nav_label || '').trim();
  if (!navLabel) return [];
  const label = String(_require_resolved(ir.expand(navLabel)));
  return [
    { by: 'role', role: 'link', name: label },
    { by: 'role', role: 'button', name: label },
    { by: 'text', value: label },
  ];
}

async function verifyEntryTarget(driver, entry, timeout, config = null) {
  const expectedFragment = String(entry.verify_url_contains || '').trim();
  if (expectedFragment) {
    const rawFragment = String(_require_resolved(ir.expand(expectedFragment)));
    const cfg = config ?? driver?.config ?? null;
    const fragment = cfg
      ? ir.rebase_expected_url(rawFragment, cfg.base_url, ir.rebase_origins(cfg))
      : rawFragment;
    const deadline = performance.now() + timeout * 1000;
    while (true) {
      checkCancel(driver);
      const current = String((await driver.url()) || '');
      if (current.includes(fragment)) break;
      if (performance.now() >= deadline) {
        throw new StepError(ENTRY_NOT_FOUND, `找不到项目入口：当前页面地址「${current}」未包含预期标识「${fragment}」`);
      }
      await sleepMs(POLL * 1000);
    }
  }
  const verifyLocators = entry.verify_locators ?? [];
  if (verifyLocators.length) {
    const candidates = _require_resolved(ir.expand(verifyLocators));
    try {
      await chooseLocator(driver, { locators: candidates }, timeout, true);
    } catch (error) {
      if (error instanceof StepError && error.category === 'cancelled') throw error;
      const names = candidates.map((c) => ir.describe_locator(c)).join(' / ');
      throw new StepError(ENTRY_NOT_FOUND, `找不到项目入口：目标页面未找到核对元素（${names}）`);
    }
  }
}

async function enterProjectEntry(driver, entry, config, steps, timeout) {
  const mode = String(entry.mode || 'direct').trim();
  const baseUrl = config.base_url ?? '';
  const allowed = [...(config.allowed_origins ?? [])];
  const rebase = ir.rebase_origins(config);
  const entryTimeout = Math.min(timeout, 5.0);
  let navigated = false;
  if (mode === 'nav') {
    const home = String(entry.login_url || '').trim() || baseUrl;
    if (home) {
      const homeUrl = ir.absolute_url(_require_resolved(ir.expand(home)), baseUrl, rebase);
      ir.check_origin(homeUrl, allowed);
      await navigate((u) => driver.goto(u), homeUrl);
      navigated = true;
    }
    const candidates = entryNavLocators(entry);
    if (candidates.length) {
      const label = String(entry.nav_label || '').trim() || ir.describe_locator(candidates[0]);
      const clock = performance.now();
      const row = { index: steps.length, text: `进入项目入口「${label}」`, status: 'running', ms: 0, entry: true };
      steps.push(row);
      let locator;
      try {
        [locator] = await chooseLocator(driver, { locators: candidates }, entryTimeout, true, { forAction: true });
      } catch (error) {
        row.status = 'failed';
        row.ms = Math.round(performance.now() - clock);
        if (error instanceof StepError && error.category === 'cancelled') throw error;
        throw new StepError(ENTRY_NOT_FOUND, `找不到项目入口：未在平台导航中找到「${label}」`);
      }
      await driver.act(locator, 'click', null);
      row.status = 'done';
      row.ms = Math.round(performance.now() - clock);
      navigated = true;
    }
  } else if (entry.target_url) {
    const dest = ir.absolute_url(_require_resolved(ir.expand(entry.target_url)), baseUrl, rebase);
    ir.check_origin(dest, allowed);
    const clock = performance.now();
    const row = { index: steps.length, text: `进入项目入口 ${dest}`, status: 'running', ms: 0, entry: true };
    steps.push(row);
    await navigate((u) => driver.goto(u), dest);
    row.status = 'done';
    row.ms = Math.round(performance.now() - clock);
    navigated = true;
  }
  await verifyEntryTarget(driver, entry, entryTimeout);
  return navigated;
}

async function enterPage(driver, startUrl, allowed, steps, { keepPage, setupStage }) {
  const url = keepPage ? await driver.url() : startUrl;
  ir.check_origin(url, allowed);
  const row = { index: steps.length, text: `${keepPage ? '接续 ' : '打开 '}${url}`, status: 'running', ms: 0 };
  steps.push(row);
  if (!setupStage) executionInputs.markTargetStarted();
  const clock = performance.now();
  if (!keepPage) {
    await navigate((u) => driver.goto(u), url);
    if (setupStage) ir.check_origin(await driver.url(), allowed);
  }
  checkCancel(driver);
  row.status = 'done';
  row.ms = Math.round(performance.now() - clock);
}

const DEFAULT_READY_STATUSES = ['已上架', '在售', '启用', 'active'];

function matchesTargetStatus(actualText, targetList) {
  const norm = String(actualText ?? '').trim().toLowerCase();
  if (!norm) return false;
  return targetList.some((item) => {
    const wanted = String(item ?? '').trim().toLowerCase();
    if (!wanted) return false;
    if (norm === wanted) return true;
    if (wanted === 'active' && norm.includes('inactive')) return false;
    if (!wanted.startsWith('未') && norm.includes(`未${wanted}`)) return false;
    return norm.includes(wanted);
  });
}

async function readStockNumber(driver, candidates, timeout) {
  const [stockLoc, fb] = await chooseLocator(driver, { locators: candidates }, timeout, true);
  const rawText = String((await driver.read(stockLoc, 'text')) ?? '').trim();
  let parsed = inPageAsserter.parseNumericValue(rawText, 'integer');
  if (parsed === null && !rawText) {
    parsed = inPageAsserter.parseNumericValue(await driver.read(stockLoc, 'value'), 'integer');
  }
  if (parsed === null && rawText) {
    parsed = inPageAsserter.parseDeclaredTotal(rawText);
  }
  return [parsed, rawText, fb];
}

async function applyEnsureReady(driver, ensureReady, { baseUrl, allowed, timeout, rebase, outcome }) {
  const healing = [];
  if (ensureReady.status_target) {
    const statusCandidates = toTargetLocators(_require_resolved(ir.expand(ensureReady.status_target)));
    const targetStatuses = Array.isArray(ensureReady.target_status) && ensureReady.target_status.length
      ? ensureReady.target_status.map((s) => String(ir.expand(s)))
      : DEFAULT_READY_STATUSES;
    const [statusLoc, statusFb] = await chooseLocator(driver, { locators: statusCandidates }, timeout, true);
    outcome.fallbacks += statusFb ? 1 : 0;
    const currentStatus = String((await driver.read(statusLoc, 'text')) ?? '').trim();
    const publishActions = Array.isArray(ensureReady.publish_actions) ? ensureReady.publish_actions : [];
    if (!matchesTargetStatus(currentStatus, targetStatuses) && publishActions.length) {
      for (const actStep of publishActions) {
        checkCancel(driver);
        if (await perform(driver, actStep, baseUrl, allowed, timeout, rebase)) {
          outcome.fallbacks += 1;
        }
        ir.check_origin(await driver.url(), allowed);
      }
      let updatedStatus = currentStatus;
      let statusOk = false;
      const deadline = performance.now() + Math.min(timeout, 3.0) * 1000;
      while (true) {
        checkCancel(driver);
        const [reLoc] = await chooseLocator(driver, { locators: statusCandidates }, timeout, true);
        updatedStatus = String((await driver.read(reLoc, 'text')) ?? '').trim();
        if (matchesTargetStatus(updatedStatus, targetStatuses)) {
          statusOk = true;
          break;
        }
        if (performance.now() >= deadline) break;
        await sleepMs(POLL * 1000);
      }
      if (!statusOk) {
        throw new StepError(ASSERTION, `自动上架兜底后状态仍未就绪：当前为「${updatedStatus}」，期望 ${targetStatuses.join('/')}`);
      }
      healing.push({
        kind: 'publish',
        before: currentStatus,
        after: updatedStatus,
        actions_count: publishActions.length,
        description: `检测到商品状态为「${currentStatus || '空'}」，已自动执行上架兜底并变更为「${updatedStatus}」`,
      });
    }
  }
  if (ensureReady.stock_target) {
    const stockCandidates = toTargetLocators(_require_resolved(ir.expand(ensureReady.stock_target)));
    const minStock = ensureReady.min_stock !== undefined && ensureReady.min_stock !== null
      ? Number(ensureReady.min_stock)
      : 1;
    const [parsedStock, rawStock, stockFb] = await readStockNumber(driver, stockCandidates, timeout);
    outcome.fallbacks += stockFb ? 1 : 0;
    const currentStock = parsedStock ?? 0;
    const restockActions = Array.isArray(ensureReady.restock_actions) ? ensureReady.restock_actions : [];
    if (currentStock < minStock && restockActions.length) {
      for (const actStep of restockActions) {
        checkCancel(driver);
        if (await perform(driver, actStep, baseUrl, allowed, timeout, rebase)) {
          outcome.fallbacks += 1;
        }
        ir.check_origin(await driver.url(), allowed);
      }
      let updatedStock = currentStock;
      const deadline = performance.now() + Math.min(timeout, 3.0) * 1000;
      while (true) {
        checkCancel(driver);
        const [reParsed] = await readStockNumber(driver, stockCandidates, timeout);
        if (reParsed !== null) updatedStock = reParsed;
        if (updatedStock >= minStock || performance.now() >= deadline) break;
        await sleepMs(POLL * 1000);
      }
      if (updatedStock < minStock) {
        throw new StepError(ASSERTION, `自动补库存兜底后库存仍不足：当前为 ${updatedStock}，要求至少 ${minStock}`);
      }
      healing.push({
        kind: 'restock',
        before: parsedStock ?? rawStock,
        after: updatedStock,
        min_stock: minStock,
        actions_count: restockActions.length,
        description: `检测到商品库存 ${parsedStock ?? (rawStock || 0)} 低于阈值 ${minStock}，已自动执行补库存兜底至 ${updatedStock}`,
      });
    }
  }
  return healing;
}

const POST_ENTER_MODAL_SETTLE_MS = 2500;

function sameUrl(left, right) {
  const a = String(left || '').trim().replace(/\/+$/, '');
  const b = String(right || '').trim().replace(/\/+$/, '');
  if (!a || !b) return false;
  if (a === b) return true;
  try {
    const uA = new URL(a);
    const uB = new URL(b);
    const schemeUpgrade = (uA.protocol === 'https:' && uB.protocol === 'http:' && !uA.port && !uB.port)
      || (uA.protocol === 'http:' && uB.protocol === 'https:' && !uA.port && !uB.port);
    return schemeUpgrade
      && uA.hostname === uB.hostname
      && uA.pathname.replace(/\/+$/, '') === uB.pathname.replace(/\/+$/, '')
      && uA.search === uB.search
      && uA.hash === uB.hash;
  } catch {
    return false;
  }
}

export const DISMISS_POST_LOGIN_NOTICE_FN = (skipHints = []) => {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const skipSet = new Set((Array.isArray(skipHints) ? skipHints : []).map((s) => norm(s).toLowerCase()).filter(Boolean));
  const isVis = (el) => {
    if (el?.nodeType !== 1 || !el.getClientRects().length) return false;
    const st = window.getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && Number.parseFloat(st.opacity || '1') > 0;
  };
  const modalSel = '.layui-layer-dialog:not(.layui-layer-msg),.layui-layer-page,.el-message-box,.el-dialog,.ant-modal,[role="dialog"],[aria-modal="true"],dialog[open]';
  const destructiveRe = /删除|移除|注销|清空|撤销|卸载|作废|解绑|停用|禁用账号|确认支付|确认下单|delete|remove|destroy|uninstall|revoke/i;
  const ackRe = /^(知道了|我知道了|确定|确认|好的|好|关闭|明白|已阅|了解|跳过|不再提示|got\s*it|ok|okay|close|dismiss|i\s*understand|acknowledge)$/i;
  const cancelRe = /^(取消|拒绝|暂不|稍后|cancel|no|reject|later)$/i;
  const noticeTitleRe = /^(提示|温馨提示|系统提示|公告|系统公告|通知|声明|欢迎|说明|notice|announcement|welcome|tip|info)$/i;
  const modals = Array.from(document.querySelectorAll(modalSel)).filter(isVis);
  let dismissed = 0;
  for (const modal of modals) {
    if (modal.querySelector('input:not([type="hidden"]):not([type="button"]):not([type="submit"]),textarea,select,[contenteditable="true"]')) continue;
    const fullText = norm(modal.textContent);
    if (destructiveRe.test(fullText)) continue;
    if (modal.id && skipSet.has('#' + modal.id.toLowerCase())) continue;
    const btns = Array.from(
      modal.querySelectorAll('.layui-layer-btn a,.el-message-box__btns button,.el-dialog__footer button,.ant-modal-footer button,button,[role="button"]'),
    ).filter(isVis);
    if (btns.some((b) => skipSet.has(norm(b.textContent).toLowerCase()) || (b.id && skipSet.has('#' + b.id.toLowerCase())))) {
      continue;
    }
    const labels = btns.map((b) => norm(b.textContent));
    const hasCancel = labels.some((l) => cancelRe.test(l));
    const titleEl = modal.querySelector('.layui-layer-title,.el-message-box__title,.el-dialog__title,.ant-modal-title,[role="heading"],h1,h2,h3,h4');
    const titleText = norm(titleEl?.textContent || modal.getAttribute('aria-label') || '');
    let chosen = null;
    if (btns.length === 1 && ackRe.test(labels[0])) {
      chosen = btns[0];
    } else if (!hasCancel && btns.length >= 1 && (noticeTitleRe.test(titleText) || labels.every((l) => ackRe.test(l)))) {
      chosen = btns.find((b) => /^(知道了|我知道了|确定|确认|好的|ok|got\s*it)$/i.test(norm(b.textContent))) || btns[0];
    } else if (btns.length === 0 && noticeTitleRe.test(titleText)) {
      chosen = Array.from(
        modal.querySelectorAll('.layui-layer-close,.el-message-box__headerbtn,.el-dialog__headerbtn,.ant-modal-close,[aria-label="Close"],[aria-label="关闭"]'),
      ).find(isVis) || null;
    }
    if (chosen) {
      chosen.click();
      dismissed += 1;
    }
  }
  return dismissed;
};

export function extractFlowModalSkipHints(flow) {
  const first = flow?.actions?.[0];
  if (first?.action !== 'click') return [];
  const hints = [];
  for (const loc of ir.locators(first)) {
    if (loc.by === 'text' && loc.value) hints.push(String(loc.value));
    else if (loc.by === 'role' && loc.name) hints.push(String(loc.name));
    else if (loc.by === 'css' && loc.value) hints.push(String(loc.value));
  }
  return hints;
}

export async function dismissPostLoginModals(driver, { skipFlow = null } = {}) {
  const page = driver?.page;
  if (!page || typeof page.evaluate !== 'function') return 0;
  const skipHints = extractFlowModalSkipHints(skipFlow);
  let total = 0;
  for (let pass = 0; pass < 2; pass += 1) {
    let clicked = 0;
    try {
      clicked = Number(await page.evaluate(DISMISS_POST_LOGIN_NOTICE_FN, skipHints)) || 0;
    } catch {
      break;
    }
    if (!clicked) break;
    total += clicked;
    await sleepMs(80);
  }
  return total;
}

export async function dismissPostEnterActions(driver, postEnterActions, { settleMs = POST_ENTER_MODAL_SETTLE_MS, pollMs = POLL * 1000 } = {}) {
  if (!Array.isArray(postEnterActions) || !postEnterActions.length) return 0;
  let dismissed = 0;
  const deadline = performance.now() + Math.max(0, Number(settleMs) || 0);
  for (const step of postEnterActions) {
    const rawLocs = ir.locators(step);
    if (!rawLocs.length) continue;
    let candidates;
    try {
      candidates = _require_resolved(ir.expand(rawLocs)).map((loc) => (
        Object.hasOwn(step, 'context') ? { ...loc, context: _require_resolved(ir.expand(step.context)) } : loc
      ));
    } catch {
      continue;
    }
    let clicked = false;
    while (true) {
      checkCancel(driver);
      for (const loc of candidates) {
        try {
          const nth = loc.nth ?? 0;
          if ((await driver.count(loc)) <= nth) continue;
          if (!(await driver.read(loc, 'visible'))) continue;
          await driver.act(loc, 'click', null);
          clicked = true;
          dismissed += 1;
          break;
        } catch {
          // Best-effort dismissal of an optional post-login landing modal.
        }
      }
      if (clicked || performance.now() >= deadline) break;
      await sleepMs(Math.min(pollMs, Math.max(10, deadline - performance.now())));
    }
  }
  return dismissed;
}

async function prepareEntryAndEnter(driver, startUrl, config, steps, timeout, {
  keepPage, stopOnFailedCheck, entry, postEnterActions = null, autoDismissLoginModal = false, skipModalFlow = null,
}) {
  const allowed = [...(config.allowed_origins ?? [])];
  const activeEntry = !stopOnFailedCheck && entryActive(entry) ? entry : null;
  const entryMode = activeEntry ? String(activeEntry.mode || 'direct').trim() : 'direct';
  let captureShot = false;
  let effectiveKeepPage = keepPage;
  if (activeEntry && (entryMode === 'nav' || entryMode === 'redirect' || activeEntry.target_url)) {
    captureShot = true;
    const navigated = await enterProjectEntry(driver, activeEntry, config, steps, timeout);
    if (navigated && sameUrl(String((await driver.url()) || ''), startUrl)) {
      effectiveKeepPage = true;
    }
  }
  await enterPage(driver, startUrl, allowed, steps, { keepPage: effectiveKeepPage, setupStage: stopOnFailedCheck });
  if (!effectiveKeepPage && postEnterActions?.length) {
    await dismissPostEnterActions(driver, postEnterActions);
  }
  if (!effectiveKeepPage && autoDismissLoginModal) {
    await dismissPostLoginModals(driver, { skipFlow: skipModalFlow });
  }
  if (activeEntry && entryMode === 'direct' && !activeEntry.target_url) {
    captureShot = true;
    await verifyEntryTarget(driver, activeEntry, Math.min(timeout, 5.0));
  }
  return captureShot;
}

export async function _runFlow(driver, automation, config, evidenceDir, screenshotName, {
  keepPage = false,
  stopOnFailedCheck = false,
  entry = null,
  postEnterActions = null,
  projectId = null,
  lookupRuntimeRules = null,
  skipPrefixCount = 0,
  autoDismissLoginModal = false,
  skipModalFlow = null,
} = {}) {
  const timeout = Number(config.timeout_seconds ?? 20);
  const allowed = [...(config.allowed_origins ?? [])];
  const baseUrl = config.base_url ?? '';
  const rebase = ir.rebase_origins(config);
  const effectiveProjectId = String(projectId || config?.project_id || config?._project_id || driver?.projectId || '').trim();
  const steps = [];
  const assertions = [];
  const actionEvidenceList = [];
  const locatorHeals = [];
  const kbAppliedAll = [];
  const outcome = { status: 'Blocked', actual: '', reason: '', category: '', fallbacks: 0, screenshots: [] };
  const started = performance.now();
  let acted = false;
  let captureShot = false;

  try {
    checkCancel(driver);
    ir.validate(automation);
    if (keepPage && skipPrefixCount <= 0 && typeof driver.exitFrame === 'function') await driver.exitFrame('top');
    const startUrl = ir.absolute_url(_require_resolved(ir.expand(automation.start_url)), baseUrl, rebase);
    captureShot = Boolean(!stopOnFailedCheck && entryActive(entry));
    await prepareEntryAndEnter(driver, startUrl, config, steps, timeout, {
      keepPage,
      stopOnFailedCheck,
      entry,
      postEnterActions,
      autoDismissLoginModal,
      skipModalFlow: skipModalFlow ?? automation,
    });
    acted = true;

    turnStates.delete(driver.page ?? driver);
    const tracker = createContractTracker(driver, automation);
    const actionList = automation.actions ?? [];
    const startActionIdx = keepPage && Number.isInteger(skipPrefixCount) && skipPrefixCount > 0
      ? Math.min(skipPrefixCount, actionList.length)
      : 0;
    for (let pIdx = 0; pIdx < startActionIdx; pIdx += 1) {
      const pStep = actionList[pIdx];
      steps.push({
        index: steps.length,
        action_index: pIdx,
        text: `复用前缀：${ir.describe(pStep)}`,
        status: 'done',
        ms: 0,
        prefix_reused: true,
      });
      if (!Object.hasOwn(pStep ?? {}, 'assertion')) {
        actionEvidenceList.push({
          action_index: pIdx,
          action: pStep?.action || '',
          verified: true,
          prefix_reused: true,
          duration_ms: 0,
        });
      }
    }
    for (let actionIdx = startActionIdx; actionIdx < actionList.length; actionIdx += 1) {
      const step = actionList[actionIdx];
      checkCancel(driver);
      const row = { index: steps.length, action_index: actionIdx, text: ir.describe(step), status: 'running', ms: 0 };
      steps.push(row);
      const clock = performance.now();
      try {
        if (Object.hasOwn(step, 'assertion')) {
          const result = await check(driver, step, timeout, tracker);
          assertions.push(result);
          if (result.passed && result.healed_locator) {
            locatorHeals.push({
              kind: 'locator_healed',
              scope: 'action',
              step_index: actionIdx,
              selected_index: result.selected_locator_index ?? 1,
              ...(ir.locators(step)[0] ? { failed_primary: stripRuntimeLocatorFields(ir.locators(step)[0]) } : {}),
              promoted_locator: result.healed_locator,
              description: `断言定位器自愈：已切换至 ${ir.describe_locator(result.healed_locator)}`,
            });
          }
          await failureEvidence(driver, result, evidenceDir, screenshotName, assertions.length, outcome);
          outcome.fallbacks += result.fallback ? 1 : 0;
          row.status = result.skipped ? 'skipped' : (result.passed ? 'done' : 'failed');
          row.check = true;
          if (stopOnFailedCheck && result.skipped) throw new StepError('verification_incomplete', String(result.actual));
          if (stopOnFailedCheck && !result.passed) {
            throw new StepError(ASSERTION, `前置用例断言未通过：${result.name}`);
          }
          continue;
        }
        const beforeSnap = await captureBeforeAction(driver, step, tracker);
        const scope = typeof driver.actionScope === 'function' ? driver.actionScope(step) : null;

        const stepHeals = [];
        const stepKbApplied = [];
        const kbContext = effectiveProjectId || lookupRuntimeRules
          ? { projectId: effectiveProjectId, lookupRuntimeRules, applied: stepKbApplied }
          : null;
        try {
          let didFallback = false;
          try {
            didFallback = await perform(driver, step, baseUrl, allowed, timeout, rebase, stepHeals, kbContext);
          } catch (firstErr) {
            if (actionIdx === 0 && autoDismissLoginModal && firstErr instanceof StepError && firstErr.category === TARGET_OCCLUDED) {
              const dismissed = await dismissPostLoginModals(driver, { skipFlow: { actions: [step] } });
              if (dismissed > 0) {
                stepHeals.length = 0;
                didFallback = await perform(driver, step, baseUrl, allowed, timeout, rebase, stepHeals, kbContext);
              } else {
                throw firstErr;
              }
            } else {
              throw firstErr;
            }
          }
          if (didFallback) {
            row.fallback = true;
            outcome.fallbacks += 1;
            for (const heal of stepHeals) {
              locatorHeals.push({ ...heal, step_index: actionIdx });
            }
          }
        } catch (err) {
          if (!scope?.canSwallow?.(err)) throw err;
        } finally {
          if (stepKbApplied.length) {
            row.kb_applied = stepKbApplied.length === 1 ? stepKbApplied[0] : stepKbApplied;
            kbAppliedAll.push(...stepKbApplied);
          }
        }
        checkCancel(driver);
        if (step.tabs) {
          const change = {
            ...step.tabs,
            opened: (step.tabs.opened ?? []).map((item) => (
              item.url
                ? { ...item, url: ir.absolute_url(_require_resolved(ir.expand(item.url)), baseUrl, rebase) }
                : item
            )),
          };
          await driver.syncTabs(change, Number(config.page_load_seconds ?? 90));
        }
        ir.check_origin(await driver.url(), allowed);
        const evidence = await verifyPostActionAndBuildEvidence(
          driver,
          step,
          actionIdx,
          beforeSnap,
          tracker,
          timeout,
          () => checkCancel(driver),
          clock,
        );
        row.before = evidence.before;
        row.after = evidence.after;
        row.verified = evidence.verified;
        row.duration_ms = evidence.duration_ms;
        row.network_receipt = evidence.network_receipt;
        if (evidence.expect_result) row.expect_result = evidence.expect_result;
        actionEvidenceList.push(evidence);
        row.status = 'done';
      } finally {
        if (step.action === 'wait_ai_idle' && driver.lastWait) row.wait = driver.lastWait;
        row.ms = Math.round(performance.now() - clock);
        if (headed()) {
          await sleepMs(WATCH_PAUSE * 1000);
        }
      }
    }

    const topAssertions = automation.assertions ?? [];
    for (let assertIdx = 0; assertIdx < topAssertions.length; assertIdx += 1) {
      const step = topAssertions[assertIdx];
      const result = await check(driver, step, timeout, tracker);
      outcome.fallbacks += result.fallback ? 1 : 0;
      if (result.passed && result.healed_locator) {
        locatorHeals.push({
          kind: 'locator_healed',
          scope: 'assertion',
          step_index: assertIdx,
          selected_index: result.selected_locator_index ?? 1,
          ...(ir.locators(step)[0] ? { failed_primary: stripRuntimeLocatorFields(ir.locators(step)[0]) } : {}),
          promoted_locator: result.healed_locator,
          description: `断言定位器自愈：已切换至 ${ir.describe_locator(result.healed_locator)}`,
        });
      }
      assertions.push(result);
      await failureEvidence(driver, result, evidenceDir, screenshotName, assertions.length, outcome);
    }

    const failed = assertions.filter((a) => !a.skipped && !a.passed);
    const skipped = assertions.filter((a) => a.skipped);
    if (failed.length) {
      outcome.status = 'Fail';
      outcome.category = ASSERTION;
      outcome.actual = '页面结果与预期不一致';
      outcome.reason = failed.map((a) => `${a.name}（实际：${a.actual}）`).join('；').slice(0, 500);
    } else if (skipped.length) {
      outcome.status = 'Blocked';
      outcome.category = 'verification_incomplete';
      outcome.actual = '有业务断言未验证';
      outcome.reason = skipped.map((a) => `${a.name}（${a.actual}）`).join('；').slice(0, 500);
    } else {
      const combinedHeals = [...locatorHeals];
      if (automation.ensure_ready && typeof automation.ensure_ready === 'object' && automation.ensure_ready.enabled) {
        const healed = await applyEnsureReady(driver, automation.ensure_ready, {
          baseUrl,
          allowed,
          timeout,
          rebase,
          outcome,
        });
        if (healed.length) combinedHeals.push(...healed);
      }
      if (combinedHeals.length) outcome.healing_actions = combinedHeals;
      const done = steps.filter((r) => !r.check).length;
      const totalChecked = assertions.length + actionEvidenceList.filter((e) => e.expect_kind).length;
      outcome.status = 'Pass';
      outcome.actual = totalChecked
        ? `${done} 个步骤完成，${totalChecked} 条断言通过`
        : `${done} 个步骤完成`;
    }
  } catch (error) {
    const [category, message] = classify(error, driver);
    if (steps.length && steps.at(-1).status === 'running') {
      steps.at(-1).status = category === 'cancelled' ? 'cancelled' : 'failed';
      steps.at(-1).error = message;
    }
    if (assertions.some((item) => !item.passed)) {
      outcome.status = 'Fail';
      outcome.actual = '页面结果与预期不一致，后续执行中断';
      outcome.category = ASSERTION;
      outcome.reason = assertions.filter((a) => !a.passed).map((a) => `${a.name}（实际：${a.actual}）`).join('；').slice(0, 500);
      outcome.execution_blocker = { category, reason: message };
    } else if (category === 'cancelled') {
      outcome.status = 'Cancelled';
      outcome.reason = message;
      outcome.category = category;
    } else if (acted && ACTION_FAILURE_CATEGORIES.has(category)) {
      assertions.push({
        name: category === ASSERTION ? '动作预期契约验证' : '全部动作可以完成',
        passed: false,
        expected: true,
        actual: message,
        oracle: { source: 'explicit' },
      });
      outcome.status = 'Fail';
      outcome.actual = category === ASSERTION ? '动作预期契约未通过' : '动作未能完成';
      outcome.reason = message;
      outcome.category = category;
    } else {
      outcome.status = 'Blocked';
      outcome.reason = message;
      outcome.category = category;
    }
  }

  if (acted || captureShot) {
    await takeScreenshot(driver, evidenceDir, screenshotName, outcome);
  }
  const definition = automation && typeof automation === 'object' ? automation : {};
  const hasInlineExpect = (definition.actions ?? []).some((s) => s && typeof s === 'object' && s.expect && typeof s.expect === 'object');
  const declared = (definition.actions ?? []).some((s) => s && typeof s === 'object' && Object.hasOwn(s, 'assertion'))
    || Boolean((definition.assertions ?? []).length)
    || hasInlineExpect;
  const independent = assertions.some((a) => !a.skipped && Object.hasOwn(a, 'oracle') && a.oracle?.source !== 'observation')
    || (hasInlineExpect && actionEvidenceList.some((e) => e.expect_kind));
  const verified = (declared && independent) || (!declared && Boolean(steps.length) && steps.every((s) => s.status === 'done'));
  outcome.verification = verified ? 'verified' : 'unverified';
  outcome.business_status = verified && (outcome.status === 'Pass' || outcome.status === 'Fail')
    ? outcome.status
    : 'Unverified';
  outcome.target_started = steps.some((step) => !step.entry);
  outcome.steps = steps;
  if (kbAppliedAll.length) outcome.kb_applied = kbAppliedAll;
  outcome.assertions = assertions;
  outcome.action_evidence = actionEvidenceList;
  const evidenceSummary = summarizeFlowEvidence(definition, actionEvidenceList, assertions, outcome.status);
  outcome.actions_total = evidenceSummary.actions_total;
  outcome.actions_verified = evidenceSummary.actions_verified;
  outcome.assertions_total = evidenceSummary.assertions_total;
  outcome.assertions_passed = evidenceSummary.assertions_passed;
  outcome.cold_replay = !keepPage;
  outcome.evidence_complete = evidenceSummary.evidence_complete;
  outcome.summary = evidenceSummary;
  outcome.duration_ms = Math.round(performance.now() - started);
  return outcome;
}

export async function runCase(driver, caseObj, config, evidenceDir, screenshotName, {
  entry = null, keepPage = false, postEnterActions = null, projectId = null, lookupRuntimeRules = null, skipPrefixCount = 0, autoDismissLoginModal = false, skipModalFlow = null,
} = {}) {
  const automation = caseObj.extensions?.automation;
  const setup = automation && typeof automation === 'object' ? automation.setup_cases : null;
  if (!setup) {
    return _runFlow(driver, automation, config, evidenceDir, screenshotName, {
      entry, keepPage, postEnterActions, projectId, lookupRuntimeRules, skipPrefixCount, autoDismissLoginModal, skipModalFlow,
    });
  }
  try {
    ir.validate(automation);
  } catch (err) {
    if (err?.name !== 'ValueError') throw err;
    return _runFlow(driver, automation, config, evidenceDir, screenshotName, {
      entry, keepPage, postEnterActions, projectId, lookupRuntimeRules, skipPrefixCount, autoDismissLoginModal, skipModalFlow,
    });
  }
  const receipts = await runSetup(driver, setup, config, evidenceDir, screenshotName, { keepFirst: keepPage, postEnterActions });
  const last = receipts.at(-1);
  let outcome;
  if (last.status === 'Pass') {
    outcome = await _runFlow(driver, automation, config, evidenceDir, screenshotName, {
      keepPage: true, entry, projectId, lookupRuntimeRules, autoDismissLoginModal,
    });
  } else {
    const cancelled = last.status === 'Cancelled';
    outcome = {
      status: cancelled ? 'Cancelled' : 'Blocked',
      actual: '',
      category: cancelled ? 'cancelled' : 'prerequisite_failed',
      reason: `前置用例 ${last.case_id} 未通过：${last.reason || last.status}`,
      verification: 'unverified',
      business_status: 'Unverified',
      steps: [],
      assertions: [],
      action_evidence: [],
      actions_total: 0,
      actions_verified: 0,
      assertions_total: 0,
      assertions_passed: 0,
      cold_replay: !keepPage,
      evidence_complete: false,
      screenshots: [],
      fallbacks: 0,
      duration_ms: 0,
      target_started: false,
    };
  }
  const setupSteps = receipts.map((item, index) => ({
    index,
    text: `前置用例 ${item.case_id} · v${item.revision}`,
    status: item.status === 'Pass' ? 'done' : item.status === 'Cancelled' ? 'cancelled' : 'failed',
    ms: item.duration_ms,
  }));
  const mergedHealing = [
    ...receipts.flatMap((item) => item.healing_actions ?? []),
    ...(outcome.healing_actions ?? []),
  ];
  return {
    ...outcome,
    cold_replay: !keepPage,
    ...(mergedHealing.length ? { healing_actions: mergedHealing } : {}),
    setup_cases: receipts,
    steps: [...setupSteps, ...outcome.steps.map((item) => ({ ...item, index: item.index + setupSteps.length }))],
    screenshots: [...receipts.flatMap((item) => item.screenshots), ...outcome.screenshots],
    duration_ms: outcome.duration_ms + receipts.reduce((sum, item) => sum + item.duration_ms, 0),
  };
}

export const check_cancel = checkCancel;
export const choose_locator = chooseLocator;
export const run_setup = runSetup;
export const run_case = runCase;
