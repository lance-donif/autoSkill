// Shopify-style action-expectation contract engine, 10 business assertions, and structured evidence builder.
import { readTurn, testReply, turnStates } from './ai-turn.mjs';
import * as ir from './ir.mjs';

export const LOCATOR = 'locator_not_found';
export const ASSERTION = 'assertion_failed';
export const TIMEOUT = 'timeout';
export const TARGET_AMBIGUOUS = 'target_ambiguous';
export const TARGET_OCCLUDED = 'target_occluded';
export const TARGET_NOT_ACTIONABLE = 'target_not_actionable';

export const ACTION_FAILURE_CATEGORIES = new Set([
  LOCATOR,
  TIMEOUT,
  ASSERTION,
  TARGET_AMBIGUOUS,
  TARGET_OCCLUDED,
  TARGET_NOT_ACTIONABLE,
  'environment',
]);

export class StepError extends Error {
  constructor(category, message) {
    super(message);
    this.name = 'StepError';
    this.category = category;
  }
}

const POLL_MS = 80;
const DEFAULT_REPLY_SELECTOR = '[data-role="assistant"],[data-message-role="assistant"],.assistant-message,.ai-reply,.reply';
const DEFAULT_JOB_SELECTOR = '[data-job-id]';
const JOB_SUCCESS_STATES = new Set(['succeeded', 'completed', 'done', 'success']);
const JOB_FAILURE_STATES = new Set(['failed', 'error', 'cancelled', 'canceled', 'aborted']);
const OK_BIZ_CODES = new Set(['0', '0000', '200', 'ok', 'success', '']);

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeSpace(value) {
  return String(value ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
}

export function resolveTimeoutMs(spec, fallbackSeconds = 20) {
  if (isRecord(spec)) {
    if (Number.isFinite(spec.timeout_ms) && spec.timeout_ms > 0) return Number(spec.timeout_ms);
    if (Number.isFinite(spec.timeout_seconds) && spec.timeout_seconds > 0) return Number(spec.timeout_seconds) * 1000;
  }
  return Math.max(200, Number(fallbackSeconds || 20) * 1000);
}

export function resolveStableMs(spec) {
  if (!isRecord(spec)) return 0;
  if (Number.isFinite(spec.stable_for_ms) && spec.stable_for_ms > 0) return Number(spec.stable_for_ms);
  if (Number.isFinite(spec.stable_for_seconds) && spec.stable_for_seconds > 0) return Number(spec.stable_for_seconds) * 1000;
  return 0;
}

function locatorCacheKey(locators, context = []) {
  return JSON.stringify([locators, context]);
}

function extractSpecLocators(spec, fallbackContext = []) {
  if (!isRecord(spec)) return [];
  const expanded = ir.expand(spec);
  const raw = ir.locators(expanded);
  const ctx = Array.isArray(expanded.context) && expanded.context.length ? expanded.context : fallbackContext;
  if (raw.length > 0) {
    return ctx.length ? raw.map((loc) => ({ ...loc, context: ctx })) : raw;
  }
  const textCandidate = typeof expanded.text === 'string' && expanded.text.trim()
    ? expanded.text
    : (['appears', 'disappears'].includes(expanded.kind || expanded.assertion) && typeof expanded.expected === 'string' && expanded.expected.trim()
      ? expanded.expected
      : null);
  if (textCandidate) {
    const loc = { by: 'text', value: textCandidate };
    return ctx.length ? [{ ...loc, context: ctx }] : [loc];
  }
  return [];
}

function stateSubSpecLocators(parentSpec, stateSpec, fallbackContext = []) {
  const fromParent = extractSpecLocators(parentSpec, fallbackContext);
  if (fromParent.length > 0) return fromParent;
  if (!isRecord(stateSpec)) return [];
  const fromState = ir.locators(ir.expand(stateSpec));
  if (fromState.length > 0) {
    return fallbackContext.length ? fromState.map((loc) => ({ ...loc, context: fallbackContext })) : fromState;
  }
  if (typeof stateSpec.text === 'string' && stateSpec.text.trim()) {
    const loc = { by: 'text', value: String(ir.expand(stateSpec.text)) };
    return fallbackContext.length ? [{ ...loc, context: fallbackContext }] : [loc];
  }
  return [];
}

async function readSingleLocatorState(driver, locator) {
  const count = await driver.count(locator);
  const nth = locator.nth ?? 0;
  if (count <= nth) {
    return { exists: false, count, visible: false, enabled: false, text: '', value: null, identity: '' };
  }
  const visible = Boolean(await driver.read(locator, 'visible').catch(() => false));
  const enabled = Boolean(await driver.read(locator, 'enabled').catch(() => false));
  const text = String((await driver.read(locator, 'text').catch(() => '')) ?? '').trim();
  const value = await driver.read(locator, 'value').catch(() => null);
  const msgId = await driver.read(locator, 'attribute', 'data-message-id').catch(() => null);
  const turnId = await driver.read(locator, 'attribute', 'data-turn-id').catch(() => null);
  const jobId = await driver.read(locator, 'attribute', 'data-job-id').catch(() => null);
  const version = await driver.read(locator, 'attribute', 'data-version').catch(() => null);
  const identity = [msgId, turnId, jobId, version].filter(Boolean).join(':');
  return {
    exists: true,
    count,
    visible,
    enabled,
    text,
    value: value === null || value === undefined ? null : String(value),
    comparable: value !== null && value !== undefined && value !== '' ? String(value) : text,
    identity,
  };
}

export async function sampleTargetState(driver, locators) {
  if (!Array.isArray(locators) || locators.length === 0) {
    return { exists: false, count: 0, visible: false, enabled: false, text: '', value: null, comparable: '', identity: '' };
  }
  let fallbackState = null;
  for (const locator of locators) {
    try {
      const state = await readSingleLocatorState(driver, locator);
      if (!fallbackState) fallbackState = state;
      if (state.exists) return { ...state, locator };
    } catch {
      // Try remaining candidate locators.
    }
  }
  return fallbackState ?? { exists: false, count: 0, visible: false, enabled: false, text: '', value: null, comparable: '', identity: '' };
}

function readJobsInDom(root, selector) {
  const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const nodes = [...root.querySelectorAll(selector)];
  return nodes.map((node) => {
    const id = node.getAttribute('data-job-id') || node.id || '';
    const status = (node.getAttribute('data-job-status') || node.getAttribute('data-status') || '').trim().toLowerCase();
    const progressRaw = node.getAttribute('data-job-progress') || node.getAttribute('data-progress') || '';
    const artifactEl = node.querySelector('[data-testid="job-artifact-link"],a[download],[data-artifact-url]');
    const artifactHref = artifactEl?.getAttribute('href') || artifactEl?.getAttribute('data-artifact-url') || '';
    return {
      id,
      status,
      progress: progressRaw !== '' ? Number(progressRaw) : null,
      visible: visible(node),
      // biome-ignore lint/performance/useDomNodeTextContent: rendered visible text required
      text: (node.innerText ?? node.textContent ?? '').trim(),
      artifactHref,
    };
  }).filter((item) => Boolean(item.id));
}

async function sampleJobsState(driver, selector = DEFAULT_JOB_SELECTOR, context = []) {
  if (typeof driver._root !== 'function') return [];
  let root = null;
  try {
    [, root] = await driver._root(context);
    return await root.evaluate(readJobsInDom, selector);
  } catch {
    return [];
  } finally {
    if (root) await root.dispose().catch(() => { /* ignore */ });
  }
}

async function sampleReplyState(driver, spec = {}) {
  const replySelector = spec.reply_selector || DEFAULT_REPLY_SELECTOR;
  const turnSpec = {
    reply_selector: replySelector,
    busy_selector: spec.busy_selector,
    done_selector: spec.done_selector,
    error_selector: spec.error_selector,
  };
  if (typeof driver._root !== 'function') {
    return { count: 0, id: '', turnId: '', messageIds: [], turnIds: [], items: [], text: '', busy: false, done: false, failed: false };
  }
  let root = null;
  try {
    [, root] = await driver._root(spec.context ?? []);
    return await root.evaluate(readTurn, turnSpec);
  } catch {
    return { count: 0, id: '', turnId: '', messageIds: [], turnIds: [], items: [], text: '', busy: false, done: false, failed: false };
  } finally {
    if (root) await root.dispose().catch(() => { /* ignore */ });
  }
}

function collectDownstreamAssertionSpecs(automation) {
  const specs = [];
  for (const step of [...(automation?.actions ?? []), ...(automation?.assertions ?? [])]) {
    if (isRecord(step) && typeof step.assertion === 'string') specs.push(step);
  }
  return specs;
}

export function createContractTracker(driver, automation) {
  driver.ensureNetworkTracker?.();
  return {
    mutationCount: 0,
    downstreamSpecs: collectDownstreamAssertionSpecs(automation),
    lastMutation: {
      networkSeq: driver.networkCursor?.() ?? 0,
      jobIds: new Set(),
      turnBaseline: null,
      snapshots: new Map(),
    },
  };
}

function evaluateStateCondition(actual, stateSpec, explicitTargetProvided) {
  if (!isRecord(stateSpec)) return { passed: true, detail: actual.comparable || String(actual.visible) };
  const checks = [];
  if (Object.hasOwn(stateSpec, 'visible')) {
    const wantVis = Boolean(stateSpec.visible);
    if (!wantVis && explicitTargetProvided && typeof stateSpec.text === 'string') {
      const expectedText = String(ir.expand(stateSpec.text));
      const textCurrentlyShown = actual.visible && actual.text.includes(expectedText);
      checks.push([!textCurrentlyShown, `visible=${actual.visible}, text="${actual.text}"`]);
    } else {
      checks.push([actual.visible === wantVis, `visible=${actual.visible}`]);
    }
  }
  if (typeof stateSpec.text === 'string' && stateSpec.visible !== false) {
    const wanted = normalizeSpace(ir.expand(stateSpec.text));
    const normActual = normalizeSpace(actual.text);
    const textOk = stateSpec.exact === true ? normActual === wanted : normActual.includes(wanted);
    checks.push([actual.visible && textOk, `text="${actual.text}"`]);
  }
  if (Object.hasOwn(stateSpec, 'value')) {
    const wantedVal = String(ir.expand(stateSpec.value));
    checks.push([String(actual.value ?? '') === wantedVal, `value="${actual.value ?? ''}"`]);
  }
  if (Object.hasOwn(stateSpec, 'count')) {
    checks.push([actual.count === Number(stateSpec.count), `count=${actual.count}`]);
  }
  const passed = checks.every(([ok]) => ok);
  return { passed, detail: checks.map(([, d]) => d).join(', ') || `visible=${actual.visible}` };
}

async function validatePreActionExpect(driver, expectSpec, context) {
  const kind = expectSpec.kind || expectSpec.assertion;
  if (kind === 'transition' && isRecord(expectSpec.before)) {
    const beforeLocs = stateSubSpecLocators(expectSpec, expectSpec.before, context);
    const explicitTarget = extractSpecLocators(expectSpec, context).length > 0;
    const beforeActual = await sampleTargetState(driver, beforeLocs);
    const verdict = evaluateStateCondition(beforeActual, expectSpec.before, explicitTarget);
    if (!verdict.passed) {
      throw new StepError(
        ASSERTION,
        `transition 操作前状态不满足 before 契约（实际：${verdict.detail}），拒绝假通过`,
      );
    }
    return { beforeState: beforeActual, beforeVerified: true };
  }
  const expLocs = extractSpecLocators(expectSpec, context);
  const beforeState = await sampleTargetState(driver, expLocs);
  if (kind === 'appears' && beforeState.visible && expectSpec.allow_existing !== true) {
    throw new StepError(
      ASSERTION,
      `appears 操作前校验失败：目标元素在操作前已可见（text="${beforeState.text}"），拒绝历史残留假通过`,
    );
  }
  return { beforeState, beforeVerified: true };
}

export async function captureBeforeAction(driver, step, tracker) {
  const context = Array.isArray(step.context) ? ir.expand(step.context) : [];
  const networkSeq = driver.networkCursor?.() ?? 0;
  const targetLocs = ir.locators(ir.expand(step)).map((loc) => (context.length ? { ...loc, context } : loc));
  const targetBefore = await sampleTargetState(driver, targetLocs);

  const expectSpec = isRecord(step.expect) ? step.expect : null;
  const jobSelector = expectSpec?.job_selector || DEFAULT_JOB_SELECTOR;
  const jobsBefore = await sampleJobsState(driver, jobSelector, context);
  const jobIds = new Set(jobsBefore.map((j) => j.id));

  const turnKey = driver.page ?? driver.wd ?? driver;
  const prevTurn = turnStates.get(turnKey);
  if (prevTurn?.reply) {
    turnStates.delete(turnKey);
  }
  const armedTurn = turnStates.get(turnKey);
  const sampledTurn = await sampleReplyState(driver, {
    reply_selector: expectSpec?.reply_selector || armedTurn?.spec?.reply_selector || DEFAULT_REPLY_SELECTOR,
    context,
  });
  const turnBaseline = armedTurn?.baseline ?? {
    count: sampledTurn.count,
    id: sampledTurn.id,
    turnId: sampledTurn.turnId,
    messageIds: sampledTurn.messageIds,
    turnIds: sampledTurn.turnIds,
  };

  let expectPre = { beforeState: null, beforeVerified: false };
  if (expectSpec) {
    expectPre = await validatePreActionExpect(driver, expectSpec, context);
  }

  const snapshots = new Map();
  for (const ds of tracker?.downstreamSpecs ?? []) {
    const dsCtx = Array.isArray(ds.context) ? ir.expand(ds.context) : context;
    const dsLocs = extractSpecLocators(ds, dsCtx);
    if (dsLocs.length > 0) {
      const key = locatorCacheKey(dsLocs, dsCtx);
      if (!snapshots.has(key)) snapshots.set(key, await sampleTargetState(driver, dsLocs));
    }
    if (ds.assertion === 'transition' && isRecord(ds.before)) {
      const bLocs = stateSubSpecLocators(ds, ds.before, dsCtx);
      const explicitTarget = extractSpecLocators(ds, dsCtx).length > 0;
      const bState = await sampleTargetState(driver, bLocs);
      const bVerdict = evaluateStateCondition(bState, ds.before, explicitTarget);
      snapshots.set(`transition:${JSON.stringify(ds)}`, { state: bState, verdict: bVerdict });
    }
  }

  const snapshot = {
    networkSeq,
    url: await Promise.resolve(driver.url()).catch(() => ''),
    target: targetBefore,
    expectBefore: expectPre.beforeState,
    jobIds,
    turnBaseline,
    snapshots,
  };
  if (tracker) {
    tracker.lastMutation = { networkSeq, jobIds, turnBaseline, snapshots };
  }
  return snapshot;
}

async function pollCondition(evaluateFn, { timeoutMs, stableMs = 0, checkCancel = null }) {
  const started = performance.now();
  const budget = Math.max(timeoutMs, stableMs);
  let stableSince = null;
  let lastResult = { passed: false, actual: null, fatalError: null };
  for (;;) {
    checkCancel?.();
    lastResult = await evaluateFn();
    checkCancel?.();
    if (lastResult.fatalError) {
      return { ...lastResult, passed: false, elapsedMs: Math.round(performance.now() - started) };
    }
    const now = performance.now();
    if (lastResult.passed) {
      if (stableSince === null) stableSince = now;
      if (now - stableSince >= stableMs) {
        return { ...lastResult, passed: true, elapsedMs: Math.round(now - started) };
      }
    } else {
      stableSince = null;
    }
    const elapsed = now - started;
    if (elapsed >= budget) {
      return { ...lastResult, passed: false, elapsedMs: Math.round(elapsed) };
    }
    await sleepMs(Math.min(POLL_MS, Math.max(15, budget - elapsed)));
  }
}

function matchCountSpec(actualCount, expectedSpec) {
  if (Number.isInteger(expectedSpec)) return actualCount === expectedSpec;
  if (!isRecord(expectedSpec)) return false;
  if (Number.isInteger(expectedSpec.eq) && actualCount !== expectedSpec.eq) return false;
  if (Number.isInteger(expectedSpec.min) && actualCount < expectedSpec.min) return false;
  if (Number.isInteger(expectedSpec.max) && actualCount > expectedSpec.max) return false;
  return true;
}

function evalAppears(driver, spec, beforeState, hasMutationBefore, timeoutMs, stableMs, checkCancel) {
  if (hasMutationBefore && beforeState?.visible && spec.allow_existing !== true) {
    return Promise.resolve({
      passed: false,
      actual: `操作前已可见（"${beforeState.text}"），未发生 appears 状态跃迁`,
      elapsedMs: 0,
    });
  }
  const locs = extractSpecLocators(spec, spec.context ?? []);
  const wantedText = typeof spec.text === 'string'
    ? String(ir.expand(spec.text))
    : (typeof spec.expected === 'string' ? String(ir.expand(spec.expected)) : '');
  return pollCondition(async () => {
    const cur = await sampleTargetState(driver, locs);
    const textOk = !wantedText || normalizeSpace(cur.text).includes(normalizeSpace(wantedText));
    return {
      passed: cur.visible && textOk,
      actual: cur.visible ? (cur.text || '可见') : '不可见',
      afterState: cur,
    };
  }, { timeoutMs, stableMs, checkCancel });
}

function evalDisappears(driver, spec, beforeState, hasMutationBefore, timeoutMs, stableMs, checkCancel) {
  const locs = extractSpecLocators(spec, spec.context ?? []);
  let sawVisible = Boolean(beforeState?.visible) || !hasMutationBefore || spec.allow_absent_before === true;
  return pollCondition(async () => {
    const cur = await sampleTargetState(driver, locs);
    if (cur.visible) sawVisible = true;
    const vanished = !cur.visible && sawVisible;
    const reason = cur.visible
      ? `元素仍存在且可见（count=${cur.count}, text="${cur.text}"）`
      : (!sawVisible ? '操作前及等待期间元素从未出现' : '已消失');
    return { passed: vanished, actual: reason, afterState: cur };
  }, { timeoutMs, stableMs, checkCancel });
}

function evalChanged(driver, spec, beforeState, timeoutMs, stableMs, checkCancel) {
  const locs = extractSpecLocators(spec, spec.context ?? []);
  const prop = spec.property || spec.field || null;
  const readComparable = (state) => {
    if (prop === 'value') return String(state.value ?? '');
    if (prop === 'text') return state.text;
    return state.comparable;
  };
  const fromVal = Object.hasOwn(spec, 'from') ? String(ir.expand(spec.from)) : readComparable(beforeState ?? { comparable: '', text: '', value: '' });
  const hasExpectedTo = Object.hasOwn(spec, 'to') || (Object.hasOwn(spec, 'expected') && spec.expected !== true && spec.expected !== null && spec.expected !== undefined);
  const wantedTo = hasExpectedTo ? String(ir.expand(spec.to ?? spec.expected)) : null;
  return pollCondition(async () => {
    const cur = await sampleTargetState(driver, locs);
    if (!cur.exists) return { passed: false, actual: '未找到目标元素', afterState: cur };
    const curVal = readComparable(cur);
    const diff = normalizeSpace(curVal) !== normalizeSpace(fromVal);
    const matchesTo = wantedTo === null || normalizeSpace(curVal) === normalizeSpace(wantedTo);
    return {
      passed: diff && matchesTo,
      actual: `之前="${fromVal}"，当前="${curVal}"`,
      afterState: cur,
    };
  }, { timeoutMs, stableMs, checkCancel });
}

function evalTransition(driver, spec, preTransitionEntry, timeoutMs, stableMs, checkCancel) {
  const ctx = Array.isArray(spec.context) ? ir.expand(spec.context) : [];
  if (preTransitionEntry && !preTransitionEntry.verdict.passed) {
    return Promise.resolve({
      passed: false,
      actual: `transition 操作前状态不满足 before 预期（${preTransitionEntry.verdict.detail}）`,
      elapsedMs: 0,
    });
  }
  const afterSpec = isRecord(spec.after) ? spec.after : { visible: true };
  const afterLocs = stateSubSpecLocators(spec, afterSpec, ctx);
  const explicitTarget = extractSpecLocators(spec, ctx).length > 0;
  return pollCondition(async () => {
    const cur = await sampleTargetState(driver, afterLocs);
    const verdict = evaluateStateCondition(cur, afterSpec, explicitTarget);
    return { passed: verdict.passed, actual: verdict.detail, afterState: cur };
  }, { timeoutMs, stableMs, checkCancel });
}

function buildPersistedTargetSpec(spec, beforeState) {
  if (isRecord(spec.after)) return spec.after;
  const out = {};
  if (Object.hasOwn(spec, 'visible')) out.visible = Boolean(spec.visible);
  if (Object.hasOwn(spec, 'count')) out.count = Number(spec.count);
  if (Object.hasOwn(spec, 'expected_value')) out.value = spec.expected_value;
  else if (Object.hasOwn(spec, 'value') && !Object.hasOwn(spec, 'by')) out.value = spec.value;
  if (typeof spec.text === 'string') out.text = spec.text;
  else if (typeof spec.expected === 'string') out.text = spec.expected;
  else if (typeof spec.expected === 'boolean') out.visible = spec.expected;
  else if (typeof spec.expected === 'number') out.text = String(spec.expected);
  if (Object.keys(out).length === 0 && beforeState) {
    out.changedFrom = beforeState.comparable;
  }
  return out;
}

function checkPersistedMatch(curState, targetSpec) {
  if (Object.hasOwn(targetSpec, 'changedFrom')) {
    const ok = curState.exists && normalizeSpace(curState.comparable) !== normalizeSpace(targetSpec.changedFrom);
    return { passed: ok, detail: `value="${curState.comparable}"` };
  }
  if (Object.hasOwn(targetSpec, 'value')) {
    const wanted = String(ir.expand(targetSpec.value));
    const actualVal = curState.value !== null ? curState.value : curState.text;
    return { passed: normalizeSpace(actualVal) === normalizeSpace(wanted), detail: `"${actualVal}"` };
  }
  return evaluateStateCondition(curState, targetSpec, true);
}

async function waitInFlightQuiet(driver, maxWaitMs = 1500) {
  if (typeof driver.inFlightCount !== 'function') return;
  const deadline = performance.now() + maxWaitMs;
  while (driver.inFlightCount() > 0 && performance.now() < deadline) {
    await sleepMs(40);
  }
}

async function evalPersisted(driver, spec, beforeState, timeoutMs, stableMs, checkCancel) {
  const started = performance.now();
  const ctx = Array.isArray(spec.context) ? ir.expand(spec.context) : [];
  const targetSpec = buildPersistedTargetSpec(spec, beforeState);
  const locs = stateSubSpecLocators(spec, targetSpec, ctx);
  const preBudget = Math.max(1000, Math.floor(timeoutMs * 0.5));

  const preReload = await pollCondition(async () => {
    const cur = await sampleTargetState(driver, locs);
    const verdict = checkPersistedMatch(cur, targetSpec);
    return { passed: verdict.passed, actual: verdict.detail, afterState: cur };
  }, { timeoutMs: preBudget, stableMs: 0, checkCancel });

  if (!preReload.passed) {
    return {
      passed: false,
      actual: `刷新前目标状态即未达成（${preReload.actual}）`,
      elapsedMs: Math.round(performance.now() - started),
    };
  }

  await waitInFlightQuiet(driver, 1500);
  await driver.reload();

  const remainingMs = Math.max(2500, timeoutMs - Math.round(performance.now() - started));
  const postReload = await pollCondition(async () => {
    const cur = await sampleTargetState(driver, locs);
    const verdict = checkPersistedMatch(cur, targetSpec);
    return { passed: verdict.passed, actual: verdict.detail, afterState: cur };
  }, { timeoutMs: remainingMs, stableMs, checkCancel });

  if (!postReload.passed) {
    return {
      passed: false,
      actual: `persisted 刷新后状态丢失（刷新前：${preReload.actual}，刷新后：${postReload.actual}）`,
      elapsedMs: Math.round(performance.now() - started),
    };
  }
  return {
    passed: true,
    actual: `刷新后仍保持（${postReload.actual}）`,
    afterState: postReload.afterState,
    elapsedMs: Math.round(performance.now() - started),
  };
}

function evalCount(driver, spec, timeoutMs, stableMs, checkCancel) {
  const locs = extractSpecLocators(spec, spec.context ?? []);
  const rawExpected = Object.hasOwn(spec, 'expected')
    ? ir.expand(spec.expected)
    : (Object.hasOwn(spec, 'count') ? spec.count : { eq: spec.eq, min: spec.min, max: spec.max });
  const expectedSpec = typeof rawExpected === 'string' && /^\d+$/.test(rawExpected)
    ? Number.parseInt(rawExpected, 10)
    : rawExpected;
  return pollCondition(async () => {
    const count = locs.length ? await driver.count(locs[0]) : 0;
    return { passed: matchCountSpec(count, expectedSpec), actual: count };
  }, { timeoutMs, stableMs, checkCancel });
}

function evalDelta(driver, spec, beforeState, timeoutMs, stableMs, checkCancel) {
  const locs = extractSpecLocators(spec, spec.context ?? []);
  const beforeCount = Number(beforeState?.count ?? 0);
  const wantedDelta = Number(Object.hasOwn(spec, 'delta') ? spec.delta : spec.expected);
  return pollCondition(async () => {
    const afterCount = locs.length ? await driver.count(locs[0]) : 0;
    const actualDelta = afterCount - beforeCount;
    return {
      passed: actualDelta === wantedDelta,
      actual: `操作前=${beforeCount}，操作后=${afterCount}，实际变化=${actualDelta}（预期变化=${wantedDelta}）`,
    };
  }, { timeoutMs, stableMs, checkCancel });
}

function matchesResponseFilter(entry, spec) {
  const url = String(entry.url || '');
  const method = String(entry.method || '').toUpperCase();
  if (spec.method && method !== String(spec.method).toUpperCase()) return false;
  if (spec.url && url !== String(ir.expand(spec.url)) && !url.includes(String(ir.expand(spec.url)))) return false;
  const fragment = spec.url_contains || spec.path_contains || spec.path;
  if (fragment && !url.includes(String(ir.expand(fragment)))) return false;
  if (!spec.url && !fragment && !spec.method) {
    return ['xhr', 'fetch'].includes(entry.resourceType) || url.includes('/api/');
  }
  return true;
}

function inspectBusinessJsonBody(json, spec) {
  if (!isRecord(json)) return { ok: true, reason: '' };
  if (spec.expect_business_error === true) return { ok: true, reason: '' };
  const explicitJson = isRecord(spec.json_equals) ? spec.json_equals : (isRecord(spec.json) ? spec.json : null);
  const expectsFalseOk = explicitJson && (explicitJson.ok === false || explicitJson.success === false);
  if (!expectsFalseOk) {
    if (json.ok === false) return { ok: false, reason: `业务响应 ok=false（${json.message || json.code || '业务失败'}）` };
    if (json.success === false) return { ok: false, reason: `业务响应 success=false（${json.message || json.code || '业务失败'}）` };
    if (json.error !== undefined && json.error !== null && json.error !== '' && json.error !== false) {
      return { ok: false, reason: `业务响应包含 error：${typeof json.error === 'string' ? json.error : JSON.stringify(json.error)}` };
    }
    const statusField = String(json.status ?? '').trim().toLowerCase();
    if (['error', 'fail', 'failed'].includes(statusField)) {
      return { ok: false, reason: `业务响应 status="${json.status}"` };
    }
  }
  if (Object.hasOwn(spec, 'code') && spec.code !== undefined) {
    if (String(json.code ?? '') !== String(spec.code)) {
      return { ok: false, reason: `业务响应 code="${json.code}" 与预期 "${spec.code}" 不一致` };
    }
  } else if (Object.hasOwn(json, 'code') && json.code !== null && json.code !== undefined && !expectsFalseOk) {
    if (typeof json.code === 'number' && json.code !== 0 && json.code !== 200) {
      return { ok: false, reason: `业务响应异常码 code=${json.code}` };
    }
    if (typeof json.code === 'string' && !OK_BIZ_CODES.has(json.code.trim().toLowerCase())) {
      return { ok: false, reason: `业务响应异常码 code="${json.code}"（${json.message || ''}）` };
    }
  }
  if (explicitJson) {
    for (const [k, v] of Object.entries(explicitJson)) {
      if (JSON.stringify(json[k]) !== JSON.stringify(ir.expand(v))) {
        return { ok: false, reason: `响应字段 ${k}=${JSON.stringify(json[k])} 不等于预期 ${JSON.stringify(v)}` };
      }
    }
  }
  return { ok: true, reason: '' };
}

function verifySingleResponse(entry, spec) {
  const wantedStatus = Number.isInteger(spec.status) ? spec.status : (Number.isInteger(spec.expected_status) ? spec.expected_status : null);
  const statusOk = wantedStatus !== null ? entry.status === wantedStatus : (entry.status >= 200 && entry.status < 300);
  if (!statusOk) {
    return { passed: false, reason: `HTTP ${entry.status}（预期 ${wantedStatus ?? '2xx'}）` };
  }
  if (spec.body_contains && !String(entry.bodyText ?? '').includes(String(ir.expand(spec.body_contains)))) {
    return { passed: false, reason: `响应体未包含 "${spec.body_contains}"` };
  }
  const biz = inspectBusinessJsonBody(entry.json, spec);
  if (!biz.ok) return { passed: false, reason: `HTTP ${entry.status} 但${biz.reason}` };
  return { passed: true, reason: `HTTP ${entry.status} 业务校验通过` };
}

function evalResponse(driver, spec, networkSeq, timeoutMs, checkCancel) {
  return pollCondition(() => {
    const entries = (driver.responsesSince?.(networkSeq) ?? []).filter((e) => matchesResponseFilter(e, spec));
    if (!entries.length) {
      return { passed: false, actual: '尚未捕获到本次动作触发的匹配 HTTP 响应' };
    }
    const latest = entries.at(-1);
    const verdict = verifySingleResponse(latest, spec);
    if (!verdict.passed) {
      return {
        passed: false,
        fatalError: verdict.reason,
        actual: verdict.reason,
        receipt: latest,
      };
    }
    return { passed: true, actual: verdict.reason, receipt: latest };
  }, { timeoutMs, stableMs: 0, checkCancel });
}

function discoverNewJobIdFromResponses(driver, networkSeq, beforeJobIds) {
  const entries = driver.responsesSince?.(networkSeq) ?? [];
  for (const entry of entries) {
    const candidate = entry.json?.job_id ?? entry.json?.data?.job_id ?? null;
    if (typeof candidate === 'string' && candidate && !beforeJobIds.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

function evalTaskCompleted(driver, spec, beforeJobIds, networkSeq, timeoutMs, checkCancel) {
  const ctx = Array.isArray(spec.context) ? ir.expand(spec.context) : [];
  const selector = spec.job_selector || DEFAULT_JOB_SELECTOR;
  const knownOldIds = beforeJobIds instanceof Set ? beforeJobIds : new Set();
  const explicitJobId = typeof spec.job_id === 'string' && spec.job_id.trim() ? String(ir.expand(spec.job_id)) : null;
  let lockedJobId = explicitJobId;

  return pollCondition(async () => {
    const jobs = await sampleJobsState(driver, selector, ctx);
    if (!lockedJobId) {
      const freshDomIds = jobs.map((j) => j.id).filter((id) => !knownOldIds.has(id));
      if (freshDomIds.length > 1) {
        return {
          passed: false,
          fatalError: `提交后出现多个新任务 ID（${freshDomIds.join(', ')}），无法唯一锁定`,
          actual: `多个新任务：${freshDomIds.join(', ')}`,
        };
      }
      lockedJobId = freshDomIds[0] || discoverNewJobIdFromResponses(driver, networkSeq, knownOldIds);
    }
    if (!lockedJobId) {
      const oldSummary = jobs.length ? `仅存在历史旧任务（${jobs.map((j) => `${j.id}:${j.status}`).join(', ')}）` : '尚未产生新 job_id';
      return { passed: false, actual: oldSummary };
    }
    const targetJob = jobs.find((j) => j.id === lockedJobId);
    if (!targetJob) {
      return { passed: false, actual: `已锁定新任务 ${lockedJobId}，等待任务卡片渲染` };
    }
    if (JOB_FAILURE_STATES.has(targetJob.status)) {
      return {
        passed: false,
        fatalError: `新任务 ${lockedJobId} 进入失败/取消终态（status=${targetJob.status}）`,
        actual: `${lockedJobId}: ${targetJob.status}`,
      };
    }
    if (!JOB_SUCCESS_STATES.has(targetJob.status)) {
      const prog = targetJob.progress !== null ? ` ${targetJob.progress}%` : '';
      return { passed: false, actual: `新任务 ${lockedJobId} 仍在执行中（status=${targetJob.status || 'running'}${prog}）` };
    }
    const wantedText = spec.result_contains ?? (typeof spec.expected === 'string' ? spec.expected : null);
    if (wantedText && !targetJob.text.includes(String(ir.expand(wantedText)))) {
      return { passed: false, actual: `任务 ${lockedJobId} 已完成，但结果未包含 "${wantedText}"（实际："${targetJob.text}"）` };
    }
    if (spec.has_artifact && !targetJob.artifactHref) {
      return { passed: false, actual: `任务 ${lockedJobId} 已完成，但缺少产物下载链接` };
    }
    return {
      passed: true,
      actual: `新任务 ${lockedJobId} 已完成（${targetJob.status}）`,
      job: targetJob,
    };
  }, { timeoutMs, stableMs: 0, checkCancel });
}

function extractFreshTurnMessages(sampled, baseline) {
  const oldMsgIds = new Set(baseline?.messageIds ?? (baseline?.id ? [baseline.id] : []));
  const oldTurnIds = new Set(baseline?.turnIds ?? (baseline?.turnId ? [baseline.turnId] : []));
  const oldCount = Number(baseline?.count ?? 0);
  const fresh = (sampled.items ?? []).filter((item, idx) => {
    if (!item.visible) return false;
    if (item.turnId) return !oldTurnIds.has(item.turnId);
    if (item.id) return !oldMsgIds.has(item.id);
    return idx >= oldCount;
  });
  return fresh;
}

function checkReplyExpectations(replyText, spec) {
  const containsSpec = spec.contains ?? (typeof spec.expected === 'string' ? spec.expected : null);
  if (typeof containsSpec === 'string' && containsSpec.trim()) {
    const wanted = String(ir.expand(containsSpec));
    if (!replyText.includes(wanted)) {
      return [false, `本轮新回复未包含 "${wanted}"（本轮实际回复："${replyText}"）`];
    }
  } else if (Array.isArray(containsSpec)) {
    for (const kw of containsSpec) {
      const wanted = String(ir.expand(kw));
      if (!replyText.includes(wanted)) {
        return [false, `本轮新回复未包含 "${wanted}"（本轮实际回复："${replyText}"）`];
      }
    }
  }
  if (typeof spec.equals === 'string') {
    const wanted = String(ir.expand(spec.equals));
    if (normalizeSpace(replyText) !== normalizeSpace(wanted)) {
      return [false, `本轮新回复不等于 "${wanted}"（实际："${replyText}"）`];
    }
  }
  if (typeof spec.not_contains === 'string' && spec.not_contains) {
    const forbidden = String(ir.expand(spec.not_contains));
    if (replyText.includes(forbidden)) {
      return [false, `本轮新回复不应包含 "${forbidden}"`];
    }
  }
  if (spec.json !== undefined && spec.json !== null) {
    const jsonStr = typeof spec.json === 'string' ? String(ir.expand(spec.json)) : JSON.stringify(ir.expand(spec.json));
    if (!testReply('reply_json', replyText, jsonStr)) {
      return [false, `本轮新回复 JSON 不满足预期 ${jsonStr}（实际："${replyText}"）`];
    }
  }
  return [true, replyText];
}

async function evalReplyCompleted(driver, spec, turnBaseline, timeoutMs, checkCancel) {
  const started = performance.now();
  const target = driver.page ?? driver.wd ?? driver;
  const existingState = turnStates.get(target);
  if (existingState?.reply && !existingState.consumed) {
    existingState.consumed = true;
    const [ok, detail] = checkReplyExpectations(existingState.reply, spec);
    return { passed: ok, actual: detail, elapsedMs: 0 };
  }
  const baseline = existingState?.baseline ?? turnBaseline ?? { count: 0, id: '', turnId: '', messageIds: [], turnIds: [] };
  const replySpec = {
    reply_selector: spec.reply_selector || existingState?.spec?.reply_selector || DEFAULT_REPLY_SELECTOR,
    busy_selector: spec.busy_selector || existingState?.spec?.busy_selector,
    done_selector: spec.done_selector || existingState?.spec?.done_selector,
    error_selector: spec.error_selector || existingState?.spec?.error_selector,
    context: Array.isArray(spec.context) ? ir.expand(spec.context) : (existingState?.spec?.context ?? []),
  };
  const configuredQuiet = Number.isFinite(spec.quiet_ms) ? Number(spec.quiet_ms) : null;
  let lastText = '';
  let stableSince = null;
  let sawActivity = false;

  for (;;) {
    checkCancel?.();
    const sampled = await sampleReplyState(driver, replySpec);
    checkCancel?.();
    const now = performance.now();
    const elapsedMs = Math.round(now - started);
    const freshItems = extractFreshTurnMessages(sampled, baseline);
    if (sampled.busy || freshItems.length > 0) sawActivity = true;

    const distinctNewTurns = new Set(freshItems.map((m) => m.turnId).filter(Boolean));
    if (distinctNewTurns.size > 1) {
      return { passed: false, actual: `等待期间出现多个不同 turn_id（${[...distinctNewTurns].join(', ')}）`, elapsedMs };
    }
    if (freshItems.some((m) => m.status === 'failed') || (freshItems.length > 0 && sampled.failed)) {
      return { passed: false, actual: '本轮 AI 回复返回失败终态', elapsedMs };
    }

    const joinedFreshText = freshItems.map((m) => m.text).filter(Boolean).join('\n').trim();
    const allCompletedAttr = freshItems.length > 0 && freshItems.every((m) => m.status === 'completed');
    const explicitDone = replySpec.done_selector ? sampled.done : allCompletedAttr;
    const quietMs = configuredQuiet ?? (explicitDone ? 200 : 800);
    const finishedStreaming = freshItems.length > 0
      && Boolean(joinedFreshText)
      && !sampled.busy
      && !sampled.paused
      && (explicitDone || sawActivity);

    if (!finishedStreaming) {
      stableSince = null;
    } else if (joinedFreshText !== lastText || stableSince === null) {
      stableSince = now;
    } else if (now - stableSince >= quietMs) {
      turnStates.set(target, {
        reply: joinedFreshText,
        turnId: freshItems.at(-1)?.turnId || '',
        messageId: freshItems.at(-1)?.id || '',
      });
      const [ok, detail] = checkReplyExpectations(joinedFreshText, spec);
      return { passed: ok, actual: detail, reply: joinedFreshText, elapsedMs };
    }

    lastText = joinedFreshText;
    if (elapsedMs >= timeoutMs) {
      const reason = freshItems.length === 0
        ? '未检测到本轮新产生的 turn_id / message_id 回复'
        : `本轮回复未在限定时间内完成流式输出（当前文本："${joinedFreshText}"）`;
      return { passed: false, actual: reason, elapsedMs };
    }
    await sleepMs(Math.min(120, Math.max(20, timeoutMs - elapsedMs)));
  }
}

export function evaluateContractKind(driver, kind, spec, contextData, defaultTimeoutSec, checkCancel) {
  const timeoutMs = resolveTimeoutMs(spec, defaultTimeoutSec);
  const stableMs = resolveStableMs(spec);
  const {
    beforeState = null,
    hasMutationBefore = false,
    networkSeq = 0,
    jobIds = new Set(),
    turnBaseline = null,
    preTransitionEntry = null,
  } = contextData ?? {};

  switch (kind) {
    case 'appears':
      return evalAppears(driver, spec, beforeState, hasMutationBefore, timeoutMs, stableMs, checkCancel);
    case 'disappears':
      return evalDisappears(driver, spec, beforeState, hasMutationBefore, timeoutMs, stableMs, checkCancel);
    case 'changed':
      return evalChanged(driver, spec, beforeState, timeoutMs, stableMs, checkCancel);
    case 'transition':
      return evalTransition(driver, spec, preTransitionEntry, timeoutMs, stableMs, checkCancel);
    case 'persisted':
      return evalPersisted(driver, spec, beforeState, timeoutMs, stableMs, checkCancel);
    case 'count':
      return evalCount(driver, spec, timeoutMs, stableMs, checkCancel);
    case 'delta':
      return evalDelta(driver, spec, beforeState, timeoutMs, stableMs, checkCancel);
    case 'response':
      return evalResponse(driver, spec, networkSeq, timeoutMs, checkCancel);
    case 'task_completed':
      return evalTaskCompleted(driver, spec, jobIds, networkSeq, timeoutMs, checkCancel);
    case 'reply_completed':
      return evalReplyCompleted(driver, spec, turnBaseline, timeoutMs, checkCancel);
    default:
      return Promise.resolve(null);
  }
}

function summarizeReceipts(entries) {
  return entries.slice(-10).map((item) => ({
    method: item.method,
    url: item.url,
    status: item.status,
    ok: item.ok,
    ...(item.json !== null && item.json !== undefined ? { json: item.json } : {}),
  }));
}

export async function verifyPostActionAndBuildEvidence(driver, step, actionIdx, beforeSnap, tracker, defaultTimeoutSec, checkCancel, startedClock) {
  const context = Array.isArray(step.context) ? ir.expand(step.context) : [];
  const expectSpec = isRecord(step.expect) ? { ...step.expect, context: step.expect.context ?? context } : null;
  let expectResult = null;

  if (expectSpec) {
    const kind = expectSpec.kind || expectSpec.assertion;
    expectResult = await evaluateContractKind(
      driver,
      kind,
      expectSpec,
      {
        beforeState: beforeSnap.expectBefore,
        hasMutationBefore: true,
        networkSeq: beforeSnap.networkSeq,
        jobIds: beforeSnap.jobIds,
        turnBaseline: beforeSnap.turnBaseline,
      },
      defaultTimeoutSec,
      checkCancel,
    );
    if (expectResult && !expectResult.passed) {
      throw new StepError(ASSERTION, `动作契约断言（${kind}）未通过：${expectResult.actual}`);
    }
  }

  if (tracker) tracker.mutationCount += 1;

  const targetLocs = ir.locators(ir.expand(step)).map((loc) => (context.length ? { ...loc, context } : loc));
  const targetAfter = await sampleTargetState(driver, targetLocs);
  const rawReceipts = driver.responsesSince?.(beforeSnap.networkSeq) ?? [];
  const receipts = summarizeReceipts(rawReceipts);
  const durationMs = Math.round(performance.now() - startedClock);

  return {
    action_index: actionIdx,
    action: step.action,
    description: ir.describe(step),
    execution_count: 1,
    before: {
      url: beforeSnap.url,
      target: beforeSnap.target,
      ...(beforeSnap.expectBefore ? { expect_target: beforeSnap.expectBefore } : {}),
    },
    after: {
      url: await Promise.resolve(driver.url()).catch(() => ''),
      target: targetAfter,
      ...(expectResult?.afterState ? { expect_target: expectResult.afterState } : {}),
    },
    verified: expectSpec ? Boolean(expectResult?.passed) : true,
    expect_kind: expectSpec ? (expectSpec.kind || expectSpec.assertion) : null,
    ...(expectResult ? { expect_result: { passed: expectResult.passed, actual: expectResult.actual, elapsed_ms: expectResult.elapsedMs } } : {}),
    duration_ms: durationMs,
    network_receipt: receipts,
  };
}

export async function evaluateStandaloneContractAssertion(driver, step, tracker, defaultTimeoutSec, checkCancel) {
  const kind = step.assertion;
  const ctx = Array.isArray(step.context) ? ir.expand(step.context) : [];
  const locs = extractSpecLocators(step, ctx);
  const key = locs.length > 0 ? locatorCacheKey(locs, ctx) : '';
  const lastMut = tracker?.lastMutation;
  const hasMutationBefore = Boolean(tracker && tracker.mutationCount > 0);
  const beforeState = (key && lastMut?.snapshots?.get(key)) || null;
  const preTransitionEntry = kind === 'transition' && isRecord(step.before)
    ? (lastMut?.snapshots?.get(`transition:${JSON.stringify(step)}`)
      ?? await (async () => {
        const bLocs = stateSubSpecLocators(step, step.before, ctx);
        const explicitTarget = extractSpecLocators(step, ctx).length > 0;
        const bState = await sampleTargetState(driver, bLocs);
        return { state: bState, verdict: evaluateStateCondition(bState, step.before, explicitTarget) };
      })())
    : null;

  const outcome = await evaluateContractKind(
    driver,
    kind,
    step,
    {
      beforeState,
      hasMutationBefore,
      networkSeq: lastMut?.networkSeq ?? 0,
      jobIds: lastMut?.jobIds ?? new Set(),
      turnBaseline: lastMut?.turnBaseline ?? null,
      preTransitionEntry,
    },
    defaultTimeoutSec,
    checkCancel,
  );
  if (!outcome) return null;

  return {
    name: step.name || ir.describe(step),
    passed: Boolean(outcome.passed),
    expected: step.expected ?? step.delta ?? step.after ?? step.contains ?? true,
    actual: outcome.actual,
    phase: outcome.passed ? 'complete' : 'postcondition',
    elapsed_ms: outcome.elapsedMs ?? 0,
    timeout_seconds: resolveTimeoutMs(step, defaultTimeoutSec) / 1000,
    stable_for_seconds: resolveStableMs(step) / 1000,
    continuous_ms: 0,
    oracle: step.oracle ?? { source: 'explicit' },
  };
}

export function summarizeFlowEvidence(automation, actionEvidenceList, assertions, status) {
  const definedActions = (automation?.actions ?? []).filter((s) => isRecord(s) && !Object.hasOwn(s, 'assertion'));
  const expectAssertionsTotal = definedActions.filter((s) => isRecord(s.expect)).length;
  const expectAssertionsPassed = (actionEvidenceList ?? []).filter((e) => e.expect_kind && e.verified).length;
  const explicitAssertions = (assertions ?? []).filter((a) => !a?._from_action_expect);
  const explicitPassed = explicitAssertions.filter((a) => a.passed === true).length;

  const actions_total = definedActions.length;
  const actions_verified = (actionEvidenceList ?? []).filter((e) => e.verified === true).length;
  const assertions_total = explicitAssertions.length + expectAssertionsTotal;
  const assertions_passed = explicitPassed + expectAssertionsPassed;
  const evidence_complete = status === 'Pass'
    && actions_verified === actions_total
    && assertions_total > 0
    && assertions_passed === assertions_total;

  return {
    actions_total,
    actions_verified,
    assertions_total,
    assertions_passed,
    evidence_complete,
  };
}
