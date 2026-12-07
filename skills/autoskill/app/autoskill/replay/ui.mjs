// Engine-independent UI replay: one step loop, async drivers.
import { existsSync, mkdirSync } from 'node:fs';
import { basename, join, parse as parsePath, resolve } from 'node:path';
import { headed } from '../browser-config.mjs';
import * as executionInputs from '../execution-inputs.mjs';
import { scrubText } from '../runtime-log.mjs';
import * as secrets from '../secrets.mjs';
import * as ir from './ir.mjs';

export const LOCATOR = 'locator_not_found';
export const ASSERTION = 'assertion_failed';
export const TIMEOUT = 'timeout';
export const BLOCKED_ORIGIN = 'unauthorized_origin';
export const ENVIRONMENT = 'environment';
export const SECRET = 'missing_secret';
export const MISSING_VARIABLE = 'missing_variable';
export const ENTRY_NOT_FOUND = 'entry_not_found';

export const POLL = 0.1;
export const PRIMARY_GRACE = 1.5;
export const WATCH_PAUSE = 0.3;

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class StepError extends Error {
  constructor(category, message) {
    super(message);
    this.name = 'StepError';
    this.category = category;
  }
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

export async function chooseLocator(driver, step, timeout, need = true) {
  let candidates = _require_resolved(ir.expand(ir.locators(step)));
  if (Object.hasOwn(step, 'context')) {
    const expandedContext = _require_resolved(ir.expand(step.context));
    candidates = candidates.map((candidate) => ({ ...candidate, context: expandedContext }));
  }
  if (!candidates.length) return [null, 0];
  let field = _recorded_field(candidates);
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
    for (let index = 0; index < pool.length; index += 1) {
      const locator = pool[index];
      try {
        if ((await driver.count(locator)) > (locator.nth ?? 0)) {
          return [locator, index];
        }
      } catch (error) {
        if (!need || !(error instanceof StepError)) throw error;
        lastError = error;
      }
    }
    if (!need || elapsed >= timeout) {
      if (need) {
        if (lastError) throw lastError;
        throw new StepError(LOCATOR, `页面上找不到：${candidates.map((c) => ir.describe_locator(c)).join(' / ')}`);
      }
      return [candidates[0], 0];
    }
    await sleepMs(POLL * 1000);
  }
}

export function _same(expected, actual) {
  const norm = (val) => String(val ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
  return norm(expected) === norm(actual);
}

export async function evaluate(driver, step, locator) {
  const op = step.assertion;
  const expected = ir.expand(step.expected);
  if (op === 'url') {
    const u = await driver.url();
    return [u === expected, u];
  }
  if (op === 'url_contains') {
    const u = await driver.url();
    return [String(u).includes(String(expected)), u];
  }
  if (op === 'title') {
    const t = await driver.title();
    return [_same(expected, t), t];
  }
  const count = await driver.count(locator);
  if (op === 'count') return [count === expected, count];
  if (op === 'min_count') return [count >= expected, count];
  if (op === 'hidden') {
    const visible = count > (locator.nth ?? 0) && Boolean(await driver.read(locator, 'visible'));
    return [!visible, visible ? '可见' : '不可见'];
  }
  if (count <= (locator.nth ?? 0)) return [false, '未找到元素'];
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
  const prepared = {
    ...step,
    expected: secrets.resolve(_require_resolved(ir.expand(step.expected ?? true))),
  };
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
    const [passed, actual] = await evaluate(driver, step, locator);
    return [passed, actual, selected];
  } catch (error) {
    if (error instanceof StepError && error.category === 'cancelled') throw error;
    const detail = error instanceof StepError ? error.message : (error?.name || 'Error');
    return [false, `读取失败：${detail}`, 0];
  }
}

async function pollAssertion(driver, step, timeout) {
  const started = performance.now();
  const stable = Number(step.stable_for_seconds ?? 0);
  const budget = Math.max(Number(step.timeout_seconds ?? timeout), stable);
  const source = step.transition_from;
  let phase = source ? 'transition_from' : 'postcondition';
  let since = null;
  let fallback = 0;
  let sourceActual = null;
  let passed = false;
  let actual = null;
  let now = started;

  while (true) {
    checkCancel(driver);
    const [ok, val, selected] = await readAssertion(driver, phase === 'transition_from' ? source : step);
    passed = ok;
    actual = val;
    checkCancel(driver);
    fallback = Math.max(fallback, selected);
    now = performance.now();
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

  const row = {
    passed: Boolean(passed),
    expected: step.expected ?? true,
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
  if (fallback) row.fallback = true;
  return row;
}

export async function check(driver, step, timeout) {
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
    if ((await driver.focusHint()) === hint) return;
    const remaining = (deadline - performance.now()) / 1000;
    if (remaining <= 0) return;
    await sleepMs(Math.min(POLL, remaining) * 1000);
  }
}

export async function perform(driver, step, baseUrl, allowed, timeout, rebase = null) {
  checkCancel(driver);
  const op = step.action;
  const stepTimeout = Number(step.timeout_seconds ?? timeout);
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
  const need = op !== 'wait_hidden';
  let [locator, fallback] = await chooseLocator(driver, step, stepTimeout, need);
  if (op === 'press') {
    if (locator === null && step.key_target === 'active' && step.focus_hint) {
      await settleFocus(driver, step.focus_hint, stepTimeout);
    }
    await driver.press(locator, step.key);
  } else if (op === 'fill' || op === 'type' || op === 'select') {
    await driver.act(locator, op, secrets.resolve(_require_resolved(ir.expand(step.value))));
  } else if (op === 'upload') {
    const rawFiles = Array.isArray(step.files) ? step.files : [step.files];
    const resolvedFiles = rawFiles.map((item) => {
      const expanded = String(ir.expand(item));
      if (!ir.is_safe_upload_path(expanded)) {
        throw new StepError(ENVIRONMENT, `禁止上传敏感路径：${expanded}`);
      }
      const abs = resolve(expanded);
      if (!existsSync(abs)) {
        throw new StepError(ENVIRONMENT, `上传文件不存在：${abs}`);
      }
      return abs;
    });
    await driver.act(locator, 'upload', resolvedFiles);
  } else if (op === 'captcha') {
    const captcha = await import('../captcha.mjs');
    const [picture] = await chooseLocator(
      driver,
      { locators: step.image, context: step.image_context ?? step.context ?? [] },
      stepTimeout,
    );
    const imgBytes = await driver.image(picture);
    const code = await captcha.solve(imgBytes);
    await driver.act(locator, 'fill', code);
  } else if (op === 'wait_visible' || op === 'wait_hidden') {
    const wanted = op === 'wait_visible';
    const deadline = performance.now() + stepTimeout * 1000;
    while (true) {
      checkCancel(driver);
      const [cand, selected] = await chooseLocator(driver, step, 0, false);
      locator = cand;
      fallback = Math.max(fallback, selected);
      const visible = (await driver.count(locator)) > (locator.nth ?? 0) && Boolean(await driver.read(locator, 'visible'));
      if (visible === wanted) break;
      if (performance.now() >= deadline) {
        throw new StepError(TIMEOUT, `等待超时：${ir.describe(step)}`);
      }
      await sleepMs(POLL * 1000);
    }
  } else {
    await driver.act(locator, op, null);
  }
  return Boolean(fallback);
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

export async function runSetup(driver, stages, config, evidenceDir, screenshotName) {
  const receipts = [];
  const stem = parsePath(basename(String(screenshotName))).name;
  for (let index = 0; index < stages.length; index += 1) {
    const stage = stages[index];
    const name = `${stem}-setup-${index + 1}.png`;
    const result = await _runFlow(driver, stage.automation, config, evidenceDir, name, {
      keepPage: index > 0,
      stopOnFailedCheck: true,
    });
    const receipt = {
      case_id: stage.case_id,
      revision: stage.revision,
      content_hash: stage.content_hash,
      status: result.status,
      reason: result.reason,
      assertions: result.assertions,
      screenshots: result.screenshots,
      duration_ms: result.duration_ms,
    };
    if (result.screenshot_warnings) receipt.screenshot_warnings = result.screenshot_warnings;
    receipts.push(receipt);
    if (receipt.status !== 'Pass') break;
  }
  return receipts;
}

function entryActive(entry) {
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

async function verifyEntryTarget(driver, entry, timeout) {
  const expectedFragment = String(entry.verify_url_contains || '').trim();
  if (expectedFragment) {
    const fragment = String(_require_resolved(ir.expand(expectedFragment)));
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
  const rebase = config._environment?.recorded_base_url || null;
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
        [locator] = await chooseLocator(driver, { locators: candidates }, entryTimeout, true);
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

function sameUrl(left, right) {
  return left.replace(/\/+$/, '') === right.replace(/\/+$/, '');
}

async function prepareEntryAndEnter(driver, startUrl, config, steps, timeout, { keepPage, stopOnFailedCheck, entry }) {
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
} = {}) {
  const timeout = Number(config.timeout_seconds ?? 20);
  const allowed = [...(config.allowed_origins ?? [])];
  const baseUrl = config.base_url ?? '';
  const rebase = config._environment?.recorded_base_url || null;
  const steps = [];
  const assertions = [];
  const outcome = { status: 'Blocked', actual: '', reason: '', category: '', fallbacks: 0, screenshots: [] };
  const started = performance.now();
  let acted = false;
  let captureShot = false;

  try {
    checkCancel(driver);
    ir.validate(automation);
    const startUrl = ir.absolute_url(_require_resolved(ir.expand(automation.start_url)), baseUrl, rebase);
    captureShot = Boolean(!stopOnFailedCheck && entryActive(entry));
    await prepareEntryAndEnter(driver, startUrl, config, steps, timeout, {
      keepPage,
      stopOnFailedCheck,
      entry,
    });
    acted = true;

    const actionList = automation.actions ?? [];
    for (let actionIdx = 0; actionIdx < actionList.length; actionIdx += 1) {
      const step = actionList[actionIdx];
      checkCancel(driver);
      const row = { index: steps.length, action_index: actionIdx, text: ir.describe(step), status: 'running', ms: 0 };
      steps.push(row);
      const clock = performance.now();
      try {
        if (Object.hasOwn(step, 'assertion')) {
          const result = await check(driver, step, timeout);
          assertions.push(result);
          await failureEvidence(driver, result, evidenceDir, screenshotName, assertions.length, outcome);
          outcome.fallbacks += result.fallback ? 1 : 0;
          row.status = result.passed ? 'done' : 'failed';
          row.check = true;
          if (stopOnFailedCheck && !result.passed) {
            throw new StepError(ASSERTION, `前置用例断言未通过：${result.name}`);
          }
          continue;
        }
        const scope = typeof driver.actionScope === 'function' ? driver.actionScope(step) : null;
        try {
          if (await perform(driver, step, baseUrl, allowed, timeout, rebase)) {
            row.fallback = true;
            outcome.fallbacks += 1;
          }
        } catch (err) {
          if (!scope?.canSwallow?.(err)) throw err;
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
        row.status = 'done';
      } finally {
        row.ms = Math.round(performance.now() - clock);
        if (headed()) {
          await sleepMs(WATCH_PAUSE * 1000);
        }
      }
    }

    for (const step of automation.assertions ?? []) {
      const result = await check(driver, step, timeout);
      outcome.fallbacks += result.fallback ? 1 : 0;
      assertions.push(result);
      await failureEvidence(driver, result, evidenceDir, screenshotName, assertions.length, outcome);
    }

    const failed = assertions.filter((a) => !a.passed);
    if (failed.length) {
      outcome.status = 'Fail';
      outcome.category = ASSERTION;
      outcome.actual = '页面结果与预期不一致';
      outcome.reason = failed.map((a) => `${a.name}（实际：${a.actual}）`).join('；').slice(0, 500);
    } else {
      const done = steps.filter((r) => !r.check).length;
      outcome.status = 'Pass';
      outcome.actual = assertions.length
        ? `${done} 个步骤完成，${assertions.length} 条断言通过`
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
    } else if (acted && (category === LOCATOR || category === TIMEOUT || category === ENVIRONMENT)) {
      assertions.push({ name: '全部动作可以完成', passed: false, expected: true, actual: message });
      outcome.status = 'Fail';
      outcome.actual = '动作未能完成';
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
  const declared = (definition.actions ?? []).some((s) => s && typeof s === 'object' && Object.hasOwn(s, 'assertion'))
    || Boolean((definition.assertions ?? []).length);
  const independent = assertions.some((a) => Object.hasOwn(a, 'oracle') && a.oracle?.source !== 'observation');
  const verified = (declared && independent) || (!declared && Boolean(steps.length) && steps.every((s) => s.status === 'done'));
  outcome.verification = verified ? 'verified' : 'unverified';
  outcome.business_status = verified && (outcome.status === 'Pass' || outcome.status === 'Fail')
    ? outcome.status
    : 'Unverified';
  outcome.target_started = steps.some((step) => !step.entry);
  outcome.steps = steps;
  outcome.assertions = assertions;
  outcome.duration_ms = Math.round(performance.now() - started);
  return outcome;
}

export async function runCase(driver, caseObj, config, evidenceDir, screenshotName, { entry = null } = {}) {
  const automation = caseObj.extensions?.automation;
  const setup = automation && typeof automation === 'object' ? automation.setup_cases : null;
  if (!setup) {
    return _runFlow(driver, automation, config, evidenceDir, screenshotName, { entry });
  }
  try {
    ir.validate(automation);
  } catch (err) {
    if (err?.name !== 'ValueError') throw err;
    return _runFlow(driver, automation, config, evidenceDir, screenshotName, { entry });
  }
  const receipts = await runSetup(driver, setup, config, evidenceDir, screenshotName);
  const last = receipts.at(-1);
  let outcome;
  if (last.status === 'Pass') {
    outcome = await _runFlow(driver, automation, config, evidenceDir, screenshotName, { keepPage: true, entry });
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
  return {
    ...outcome,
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
