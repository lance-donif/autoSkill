// Action execution, KB modal/frame healing, error classification, and entry/readiness helpers for UI replay.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { sleepMs } from '../core/async.mts';
import * as executionInputs from '../execution-inputs.mts';
import * as inPageAsserter from '../in-page-asserter.mts';
import * as knowledgeSync from '../knowledge-sync.mts';
import {
  APPLY_PAGE_GUARD_DISMISS_FN,
  isForbiddenAutoDismissText,
  resolveEffectivePageGuards,
  type PageGuardApplied,
} from '../page-guards.mts';
import { scrubText } from '../runtime-log.mts';
import * as secrets from '../secrets.mts';
import {
  ASSERTION,
  StepError,
  TARGET_OCCLUDED,
  TIMEOUT,
} from './action-contract.mts';
import { replayTurn } from './ai-turn.mts';
import * as ir from './ir.mts';
import {
  navigate,
  settleFocus,
  stepTimeoutSeconds,
} from './ui-assertions.mts';
import {
  _require_resolved,
  BLOCKED_ORIGIN,
  checkCancel,
  chooseLocator,
  ENTRY_NOT_FOUND,
  ENVIRONMENT,
  isLocatorVisible,
  POLL,
  SECRET,
  stepErrorCategory,
  stripRuntimeLocatorFields,
  toTargetLocators,
} from './ui-locator.mts';
import type {
  UiAutomation,
  UiConfig,
  UiDriver,
  UiEnsureReady,
  UiEntry,
  UiHealRecord,
  UiKbApplied,
  UiKbContext,
  UiKbRule,
  UiKbRules,
  UiLocator,
  UiOutcome,
  UiStep,
  UiStepRow,
} from './ui-locator.mts';

interface DomNoticeElementLike {
  nodeType: number;
  id?: string;
  textContent: string | null;
  getClientRects(): ArrayLike<unknown>;
  getAttribute(name: string): string | null;
  querySelector(selector: string): DomNoticeElementLike | null;
  querySelectorAll(selector: string): ArrayLike<DomNoticeElementLike>;
  click(): void;
}

interface DomNoticeGlobalScope {
  document: { querySelectorAll(selector: string): ArrayLike<DomNoticeElementLike> };
  window: { getComputedStyle(el: DomNoticeElementLike): { display: string; visibility: string; opacity: string } };
}

function recordStepLocatorHeal(
  healCollector: UiHealRecord[] | null,
  scope: string,
  rawList: readonly UiLocator[] | undefined,
  selectedIndex: number,
  winningLocator: UiLocator | null,
): void {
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

function extractOverlaySelector(error: unknown): string {
  const err = error as { details?: { occluded_by?: unknown }; occluded_by?: unknown; message?: unknown } | null | undefined;
  const fromDetails = String(err?.details?.occluded_by || err?.occluded_by || '').trim();
  if (fromDetails) return fromDetails;
  const msg = String(err?.message || '');
  const paren = /[（(]([^）)]+)[）)]/.exec(msg);
  if (paren?.[1]) return paren[1].trim();
  return '';
}

function routePathOf(rawUrl: unknown): string {
  const text = String(rawUrl || '').trim();
  if (!text) return '';
  try {
    return new URL(text).pathname || '/';
  } catch {
    return text.split(/[?#]/)[0] || '';
  }
}

function overlayMatchesRule(rule: UiKbRule | null | undefined, overlaySelector: string): boolean {
  const ruleSel = String(rule?.overlay_selector || '').trim();
  if (!ruleSel || !overlaySelector) return true;
  if (overlaySelector.includes(ruleSel) || ruleSel.includes(overlaySelector)) return true;
  const classTokens = ruleSel.split(/[\s,>+~]+/).filter((t) => t.startsWith('.') || t.startsWith('#'));
  return classTokens.some((tok) => overlaySelector.includes(tok));
}

function buildRuleDismissLocators(rule: UiKbRule | null | undefined): UiLocator[] {
  const locs: UiLocator[] = [];
  const sel = String(rule?.dismiss_selector || '').trim();
  const txt = String(rule?.dismiss_text || '').trim();
  if (sel) locs.push({ by: 'css', value: sel });
  if (txt) {
    locs.push({ by: 'role', role: 'button', name: txt });
    locs.push({ by: 'text', value: txt });
  }
  return locs;
}

async function waitOverlayCleared(driver: UiDriver, selector: string, maxWaitMs = 1500): Promise<void> {
  if (!selector) return;
  const loc: UiLocator = { by: 'css', value: selector };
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

function isPageGuardApplied(value: unknown): value is PageGuardApplied {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  const kind = rec.kind;
  const phase = rec.phase;
  return (kind === 'page_guard_dismiss' || kind === 'page_guard_notice' || kind === 'page_guard_relogin')
    && typeof rec.guard_id === 'string' && rec.guard_id.length > 0
    && typeof rec.label === 'string'
    && typeof rec.action === 'string'
    && (phase === 'on_open' || phase === 'on_occluded' || phase === 'session_check')
    && typeof rec.url === 'string'
    && (rec.matched_text === undefined || typeof rec.matched_text === 'string');
}

export async function applyPageGuards(
  driver: UiDriver,
  config: UiConfig | null | undefined,
  {
    skipFlow = null,
    includeGenericNotice = false,
    phase = 'on_open',
  }: {
    skipFlow?: UiAutomation | { actions?: UiStep[] } | null;
    includeGenericNotice?: boolean;
    phase?: 'on_open' | 'on_occluded';
  } = {},
): Promise<PageGuardApplied[]> {
  const rules = resolveEffectivePageGuards(config).filter(
    (rule) => rule.kind === 'dismiss_modal' && (rule.trigger === 'both' || rule.trigger === phase),
  );
  if (!rules.length && !includeGenericNotice) return [];
  const page = driver?.page;
  if (!page || typeof page.evaluate !== 'function') return [];
  const skipHints = extractFlowModalSkipHints(skipFlow);
  const applied: PageGuardApplied[] = [];
  for (let pass = 0; pass < 2; pass += 1) {
    const url = String((await Promise.resolve().then(() => driver.url?.()).catch(() => '')) || '');
    let raw: unknown;
    try {
      raw = await page.evaluate(APPLY_PAGE_GUARD_DISMISS_FN, {
        rules,
        skipHints,
        includeGenericNotice,
        phase,
        url,
      });
    } catch {
      break;
    }
    const round = Array.isArray(raw) ? raw.filter(isPageGuardApplied) : [];
    if (!round.length) break;
    applied.push(...round);
    if (pass < 1) await sleepMs(80);
  }
  return applied;
}

async function applyNavigationOpenGuards(driver: UiDriver, kbContext: UiKbContext | null): Promise<void> {
  const hasOpenRule = resolveEffectivePageGuards(kbContext?.config).some(
    (rule) => rule.kind === 'dismiss_modal' && (rule.trigger === 'both' || rule.trigger === 'on_open'),
  );
  if (!hasOpenRule) return;
  const applied = await applyPageGuards(driver, kbContext?.config, {
    includeGenericNotice: false,
    phase: 'on_open',
  });
  if (!applied.length) return;
  if (Array.isArray(kbContext?.guardsApplied)) kbContext.guardsApplied.push(...applied);
  if (Array.isArray(kbContext?.applied)) {
    for (const item of applied) {
      kbContext.applied.push({ kind: item.kind, key: item.guard_id, action: item.action });
    }
  }
}

async function tryKbModalDismiss(driver: UiDriver, error: unknown, kbContext: UiKbContext | null): Promise<UiKbApplied | null> {
  if (!(error instanceof StepError) || stepErrorCategory(error) !== TARGET_OCCLUDED) return null;
  const hasOccludedRule = resolveEffectivePageGuards(kbContext?.config).some(
    (rule) => rule.kind === 'dismiss_modal' && (rule.trigger === 'both' || rule.trigger === 'on_occluded'),
  );
  if (hasOccludedRule) {
    const guardApplied = await applyPageGuards(driver, kbContext?.config, {
      includeGenericNotice: false,
      phase: 'on_occluded',
    });
    const first = guardApplied[0];
    if (first) {
      if (Array.isArray(kbContext?.guardsApplied)) kbContext.guardsApplied.push(...guardApplied);
      return {
        kind: first.kind,
        key: first.guard_id,
        action: first.action,
      };
    }
  }
  const lookupFn = kbContext?.lookupRuntimeRules
    ?? (typeof knowledgeSync.lookupRuntimeRules === 'function' ? knowledgeSync.lookupRuntimeRules : null);
  const projectId = String(kbContext?.projectId || '').trim();
  if (!lookupFn || !projectId) return null;
  const url = String((await Promise.resolve().then(() => driver.url?.()).catch(() => '')) || '');
  const route = routePathOf(url);
  const overlaySelector = extractOverlaySelector(error);
  let rules: UiKbRules | null = null;
  try {
    rules = (await Promise.resolve(lookupFn(projectId, { url, route, overlaySelector }))) as UiKbRules | null;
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
    let observedText = '';
    if (rule.overlay_selector) {
      try {
        observedText = String((await driver.read({ by: 'css', value: rule.overlay_selector }, 'text')) || '');
      } catch {
        observedText = '';
      }
    }
    const registeredTitle = String(rule.title || '').trim();
    if (registeredTitle && rule.overlay_selector) {
      const normText = (s: string): string => String(s || '').replace(/\s+/g, '');
      const observedNorm = normText(observedText);
      if (observedNorm && !observedNorm.includes(normText(registeredTitle))) continue;
    }
    if (observedText && isForbiddenAutoDismissText(observedText)) continue;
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

async function tryKbPreferredFrameLocator(
  driver: UiDriver,
  step: UiStep,
  kbContext: UiKbContext | null,
): Promise<{ locator: UiLocator; kbApplied: UiKbApplied } | null> {
  const lookupFn = kbContext?.lookupRuntimeRules
    ?? (typeof knowledgeSync.lookupRuntimeRules === 'function' ? knowledgeSync.lookupRuntimeRules : null);
  const projectId = String(kbContext?.projectId || '').trim();
  if (!lookupFn || !projectId) return null;
  const url = String((await Promise.resolve().then(() => driver.url?.()).catch(() => '')) || '');
  const route = routePathOf(url);
  let rules: UiKbRules | null = null;
  try {
    rules = (await Promise.resolve(lookupFn(projectId, { url, route, overlaySelector: '' }))) as UiKbRules | null;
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
    const routeMatch = !fm.route || route.includes(String(fm.route)) || stepFrameUrl.includes(String(fm.route));
    const patternMatch = !pattern || stepFrameUrl.includes(pattern) || stepLocText.includes(pattern);
    if (!routeMatch || !patternMatch) continue;
    const candidates: UiLocator[] = [];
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

export async function perform(
  driver: UiDriver,
  step: UiStep,
  baseUrl: string,
  allowed: readonly string[],
  timeout: number,
  rebase: unknown = null,
  healCollector: UiHealRecord[] | null = null,
  kbContext: UiKbContext | null = null,
): Promise<boolean> {
  checkCancel(driver);
  const op = String(step.action ?? '');
  const stepTimeout = stepTimeoutSeconds(step, timeout);
  if (op.startsWith('tab_')) {
    const tabStep: UiStep = { ...step };
    if (op === 'tab_new') {
      const resolvedUrl = String(ir.absolute_url(
        String(_require_resolved(ir.expand(step.url as Parameters<typeof ir.expand>[0]))),
        baseUrl,
        rebase as Parameters<typeof ir.absolute_url>[2],
      ));
      tabStep.url = resolvedUrl;
      ir.check_origin(resolvedUrl, allowed);
    }
    await driver.tabAction(tabStep, stepTimeout);
    return false;
  }
  if (op === 'goto') {
    const url = String(ir.absolute_url(
      String(_require_resolved(ir.expand(step.url as Parameters<typeof ir.expand>[0]))),
      baseUrl,
      rebase as Parameters<typeof ir.absolute_url>[2],
    ));
    ir.check_origin(url, allowed);
    await navigate((u: string) => driver.goto(u), url);
    await applyNavigationOpenGuards(driver, kbContext);
    return false;
  }
  if (op === 'reload') {
    await navigate(() => driver.reload());
    await applyNavigationOpenGuards(driver, kbContext);
    return false;
  }
  if (op === 'dialog') {
    const promptText = step.prompt_text !== undefined && step.prompt_text !== null
      ? secrets.resolve(_require_resolved(ir.expand(step.prompt_text as Parameters<typeof ir.expand>[0])))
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
    recordStepLocatorHeal(healCollector, 'action', ir.locators(step) as UiLocator[], fallback, locator);
    return Boolean(fallback);
  }
  if (op === 'frame_exit') {
    await driver.exitFrame?.(step.to ?? 'top');
    return false;
  }
  if (op === 'ai_begin' || op === 'wait_ai_idle') {
    const result = (await replayTurn(
      driver as unknown as Parameters<typeof replayTurn>[0],
      step as unknown as Parameters<typeof replayTurn>[1],
      () => checkCancel(driver),
    )) as { elapsedMs: number; firstMs: number | null; sawBusy: boolean; timedOut?: boolean } | null;
    if (result) driver.lastWait = { elapsed_ms: result.elapsedMs, first_ms: result.firstMs, saw_busy: result.sawBusy };
    if (result?.timedOut) throw new StepError(TIMEOUT, '未确认本轮回复完成，等待超时');
    return false;
  }
  const runTargetedAction = async (): Promise<boolean> => {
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
      const [destination, alt] = await chooseLocator(
        driver,
        { locators: step.destination, context: step.context ?? [] },
        stepTimeout,
        true,
        { forAction: true },
      );
      recordStepLocatorHeal(healCollector, 'destination', step.destination, alt, destination);
      await driver.act(locator, op, destination, actionDeadline);
      recordStepLocatorHeal(healCollector, 'action', ir.locators(step) as UiLocator[], fallback, locator);
      return Boolean(fallback || alt);
    } else if (op === 'fill' || op === 'type' || op === 'select') {
      await driver.act(
        locator,
        op,
        secrets.resolve(_require_resolved(ir.expand(step.value as Parameters<typeof ir.expand>[0]))),
        actionDeadline,
      );
    } else if (op === 'upload') {
      const rawFiles = Array.isArray(step.files) ? step.files : [step.files];
      const resolvedFiles = rawFiles.map((item) => {
        const expanded = String(_require_resolved(ir.expand(item as Parameters<typeof ir.expand>[0])));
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
      const captcha = await import('../captcha.mts');
      const [picture] = await chooseLocator(
        driver,
        { locators: step.image, context: step.image_context ?? step.context ?? [] },
        stepTimeout,
      );
      const imgBytes = await driver.image(picture);
      const code = await captcha.solve(imgBytes as Parameters<typeof captcha.solve>[0]);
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
    recordStepLocatorHeal(healCollector, 'action', ir.locators(step) as UiLocator[], fallback, locator);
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

function scrubErrorDetail(error: unknown): string {
  const err = error as { message?: unknown } | null | undefined;
  const firstLine = String(err?.message ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) || '';
  if (!firstLine) return '';
  const cleaned = firstLine
    .replace(/\b(https?:\/\/)[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/(\bhttps?:\/\/[^\s?#]+)\?[^\s)'"]+/gi, '$1?...')
    .replace(/[A-Za-z]:[\\/][^\s'"`()]+/g, '<path>')
    .replace(/\/(?:Users|home|tmp|var|opt|usr|etc)\/[^\s'"`()]+/g, '<path>');
  return String(scrubText(cleaned, 160 as unknown as Parameters<typeof scrubText>[1]));
}

export type BrowserFailureKind = 'browser_crashed' | 'page_crashed' | 'page_timeout';

const BROWSER_CRASHED_RE = /Browser closed|browser has been closed|Connection closed|ECONNRESET|Target page, context or browser has been closed/i;
const PAGE_CRASHED_RE = /Target crashed|Page crashed|page crashed/i;
const PAGE_TIMEOUT_RE = /Timeout|ERR_TIMED_OUT|ETIMEDOUT/i;

export function classifyBrowserFailure(error: unknown): BrowserFailureKind | null {
  if (error === null || error === undefined) return null;
  const err = error as { name?: unknown; message?: unknown; code?: unknown } | null | undefined;
  const text = typeof error === 'string'
    ? error
    : `${String(err?.name ?? '')}\n${String(err?.code ?? '')}\n${String(err?.message ?? '')}`;
  if (BROWSER_CRASHED_RE.test(text)) return 'browser_crashed';
  if (PAGE_CRASHED_RE.test(text)) return 'page_crashed';
  if (PAGE_TIMEOUT_RE.test(text)) return 'page_timeout';
  return null;
}

export function classify(error: unknown, driver: UiDriver | null = null): [string, string] {
  try {
    checkCancel(driver);
  } catch (cancelled) {
    return [stepErrorCategory(cancelled), cancelled instanceof Error ? cancelled.message : String(cancelled)];
  }
  if (error instanceof StepError) return [stepErrorCategory(error), error.message];
  const err = error as { name?: unknown; message?: unknown } | null | undefined;
  const errName = String(err?.name ?? '');
  const errMsg = String(err?.message ?? '');
  if (errName === 'PermissionError') return [BLOCKED_ORIGIN, errMsg];
  if (errName === 'ValueError') {
    return [errMsg.includes('缺少凭据') ? SECRET : ENVIRONMENT, errMsg];
  }
  const name = errName || 'Error';
  if (name.includes('Timeout') || errMsg.includes('Timeout')) {
    if (errMsg.includes('标签页')) return [TIMEOUT, errMsg];
    return [TIMEOUT, '操作超时：元素没有在限定时间内变为可操作'];
  }
  const browserFailure = classifyBrowserFailure(error);
  const detail = scrubErrorDetail(error);
  if (browserFailure) {
    const label = browserFailure === 'browser_crashed'
      ? '浏览器已崩溃或断连'
      : (browserFailure === 'page_crashed' ? '页面标签页已崩溃' : '页面请求或操作超时');
    return [browserFailure, detail ? `${label}：${name}（${detail}）` : `${label}：${name}`];
  }
  return [ENVIRONMENT, detail ? `浏览器执行出错：${name}（${detail}）` : `浏览器执行出错：${name}`];
}

export function entryActive(entry: UiEntry | null | undefined): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const mode = String(entry.mode || 'direct').trim();
  if (mode === 'redirect' || mode === 'nav') return true;
  return Boolean(entry.target_url || entry.verify_url_contains || entry.verify_locators);
}

function entryNavLocators(entry: UiEntry): UiLocator[] {
  if (entry.nav_locators) {
    return _require_resolved(ir.expand(entry.nav_locators as Parameters<typeof ir.expand>[0])) as UiLocator[];
  }
  const navLabel = String(entry.nav_label || '').trim();
  if (!navLabel) return [];
  const label = String(_require_resolved(ir.expand(navLabel)));
  return [
    { by: 'role', role: 'link', name: label },
    { by: 'role', role: 'button', name: label },
    { by: 'text', value: label },
  ];
}

async function verifyEntryTarget(
  driver: UiDriver,
  entry: UiEntry,
  timeout: number,
  config: UiConfig | null = null,
): Promise<void> {
  const expectedFragment = String(entry.verify_url_contains || '').trim();
  if (expectedFragment) {
    const rawFragment = String(_require_resolved(ir.expand(expectedFragment)));
    const cfg = config ?? driver?.config ?? null;
    const fragment = cfg
      ? String(ir.rebase_expected_url(
        rawFragment,
        cfg.base_url,
        ir.rebase_origins(cfg) as unknown as Parameters<typeof ir.rebase_expected_url>[2],
      ))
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
    const candidates = _require_resolved(ir.expand(verifyLocators as Parameters<typeof ir.expand>[0])) as UiLocator[];
    try {
      await chooseLocator(driver, { locators: candidates }, timeout, true);
    } catch (error) {
      if (error instanceof StepError && stepErrorCategory(error) === 'cancelled') throw error;
      const names = candidates.map((c) => ir.describe_locator(c)).join(' / ');
      throw new StepError(ENTRY_NOT_FOUND, `找不到项目入口：目标页面未找到核对元素（${names}）`);
    }
  }
}

async function enterProjectEntry(
  driver: UiDriver,
  entry: UiEntry,
  config: UiConfig,
  steps: UiStepRow[],
  timeout: number,
): Promise<boolean> {
  const mode = String(entry.mode || 'direct').trim();
  const baseUrl = config.base_url ?? '';
  const allowed = [...(config.allowed_origins ?? [])];
  const rebase = ir.rebase_origins(config) as unknown as Parameters<typeof ir.absolute_url>[2];
  const entryTimeout = Math.min(timeout, 5.0);
  let navigated = false;
  if (mode === 'nav') {
    const home = String(entry.login_url || '').trim() || baseUrl;
    if (home) {
      const homeUrl = String(ir.absolute_url(String(_require_resolved(ir.expand(home))), baseUrl, rebase));
      ir.check_origin(homeUrl, allowed);
      await navigate((u: string) => driver.goto(u), homeUrl);
      navigated = true;
    }
    const candidates = entryNavLocators(entry);
    if (candidates.length) {
      const firstCand = candidates[0];
      const label = String(entry.nav_label || '').trim() || (firstCand ? String(ir.describe_locator(firstCand)) : '');
      const clock = performance.now();
      const row: UiStepRow = { index: steps.length, text: `进入项目入口「${label}」`, status: 'running', ms: 0, entry: true };
      steps.push(row);
      let locator: UiLocator | null;
      try {
        [locator] = await chooseLocator(driver, { locators: candidates }, entryTimeout, true, { forAction: true });
      } catch (error) {
        row.status = 'failed';
        row.ms = Math.round(performance.now() - clock);
        if (error instanceof StepError && stepErrorCategory(error) === 'cancelled') throw error;
        throw new StepError(ENTRY_NOT_FOUND, `找不到项目入口：未在平台导航中找到「${label}」`);
      }
      await driver.act(locator, 'click', null);
      row.status = 'done';
      row.ms = Math.round(performance.now() - clock);
      navigated = true;
    }
  } else if (entry.target_url) {
    const dest = String(ir.absolute_url(String(_require_resolved(ir.expand(entry.target_url))), baseUrl, rebase));
    ir.check_origin(dest, allowed);
    const clock = performance.now();
    const row: UiStepRow = { index: steps.length, text: `进入项目入口 ${dest}`, status: 'running', ms: 0, entry: true };
    steps.push(row);
    await navigate((u: string) => driver.goto(u), dest);
    row.status = 'done';
    row.ms = Math.round(performance.now() - clock);
    navigated = true;
  }
  await verifyEntryTarget(driver, entry, entryTimeout, config);
  return navigated;
}

async function enterPage(
  driver: UiDriver,
  startUrl: string,
  allowed: readonly string[],
  steps: UiStepRow[],
  { keepPage, setupStage }: { keepPage: boolean; setupStage: boolean },
): Promise<void> {
  const url = keepPage ? String(await driver.url()) : startUrl;
  ir.check_origin(url, allowed);
  const row: UiStepRow = { index: steps.length, text: `${keepPage ? '接续 ' : '打开 '}${url}`, status: 'running', ms: 0 };
  steps.push(row);
  if (!setupStage) executionInputs.markTargetStarted();
  const clock = performance.now();
  if (!keepPage) {
    await navigate((u: string) => driver.goto(u), url);
    if (setupStage) ir.check_origin(await driver.url(), allowed);
  }
  checkCancel(driver);
  row.status = 'done';
  row.ms = Math.round(performance.now() - clock);
}

const DEFAULT_READY_STATUSES = ['已上架', '在售', '启用', 'active'];

function matchesTargetStatus(actualText: unknown, targetList: readonly unknown[]): boolean {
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

async function readStockNumber(
  driver: UiDriver,
  candidates: readonly UiLocator[],
  timeout: number,
): Promise<[number | null, string, number]> {
  const [stockLoc, fb] = await chooseLocator(driver, { locators: [...candidates] }, timeout, true);
  const rawText = String((await driver.read(stockLoc, 'text')) ?? '').trim();
  let parsed = inPageAsserter.parseNumericValue(rawText, 'integer') as number | null;
  if (parsed === null && !rawText) {
    parsed = inPageAsserter.parseNumericValue(await driver.read(stockLoc, 'value'), 'integer') as number | null;
  }
  if (parsed === null && rawText) {
    parsed = inPageAsserter.parseDeclaredTotal(rawText) as number | null;
  }
  return [parsed, rawText, fb];
}

export async function applyEnsureReady(
  driver: UiDriver,
  ensureReady: UiEnsureReady,
  { baseUrl, allowed, timeout, rebase, outcome }: {
    baseUrl: string;
    allowed: readonly string[];
    timeout: number;
    rebase: unknown;
    outcome: UiOutcome;
  },
): Promise<UiHealRecord[]> {
  const healing: UiHealRecord[] = [];
  if (ensureReady.status_target) {
    const statusCandidates = toTargetLocators(_require_resolved(ir.expand(ensureReady.status_target as Parameters<typeof ir.expand>[0])));
    const targetStatuses = Array.isArray(ensureReady.target_status) && ensureReady.target_status.length
      ? ensureReady.target_status.map((s) => String(ir.expand(s as Parameters<typeof ir.expand>[0])))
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
    const stockCandidates = toTargetLocators(_require_resolved(ir.expand(ensureReady.stock_target as Parameters<typeof ir.expand>[0])));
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

function sameUrl(left: unknown, right: unknown): boolean {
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

export const DISMISS_POST_LOGIN_NOTICE_FN = (skipHints: readonly string[] = []): number => {
  const g = globalThis as unknown as DomNoticeGlobalScope;
  const norm = (s: unknown): string => String(s || '').replace(/\s+/g, ' ').trim();
  const skipSet = new Set((Array.isArray(skipHints) ? skipHints : []).map((s) => norm(s).toLowerCase()).filter(Boolean));
  const isVis = (el: DomNoticeElementLike | null | undefined): el is DomNoticeElementLike => {
    if (!el || el.nodeType !== 1 || !el.getClientRects().length) return false;
    const st = g.window.getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && Number.parseFloat(st.opacity || '1') > 0;
  };
  const modalSel = '.layui-layer-dialog:not(.layui-layer-msg),.layui-layer-page,.el-message-box,.el-dialog,.ant-modal,[role="dialog"],[aria-modal="true"],dialog[open]';
  const destructiveRe = /删除|移除|注销|清空|撤销|卸载|作废|解绑|停用|禁用账号|确认支付|确认下单|delete|remove|destroy|uninstall|revoke|操作失败|保存失败|提交失败|请求失败|系统异常|服务器错误|权限不足|无权访问|余额不足|校验不通过|不能为空|请填写|请输入|operation failed|permission denied|access denied|forbidden|validation failed/i;
  const ackRe = /^(知道了|我知道了|确定|确认|好的|好|关闭|明白|已阅|了解|跳过|不再提示|got\s*it|ok|okay|close|dismiss|i\s*understand|acknowledge)$/i;
  const cancelRe = /^(取消|拒绝|暂不|稍后|cancel|no|reject|later)$/i;
  const noticeTitleRe = /^(提示|温馨提示|系统提示|公告|系统公告|通知|声明|欢迎|说明|notice|announcement|welcome|tip|info)$/i;
  const modals = Array.from(g.document.querySelectorAll(modalSel)).filter(isVis);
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
    let chosen: DomNoticeElementLike | null = null;
    if (btns.length === 1 && ackRe.test(labels[0] ?? '')) {
      chosen = btns[0] ?? null;
    } else if (!hasCancel && btns.length >= 1 && (noticeTitleRe.test(titleText) || labels.every((l) => ackRe.test(l)))) {
      chosen = btns.find((b) => /^(知道了|我知道了|确定|确认|好的|ok|got\s*it)$/i.test(norm(b.textContent))) ?? btns[0] ?? null;
    } else if (btns.length === 0 && noticeTitleRe.test(titleText)) {
      chosen = Array.from(
        modal.querySelectorAll('.layui-layer-close,.el-message-box__headerbtn,.el-dialog__headerbtn,.ant-modal-close,[aria-label="Close"],[aria-label="关闭"]'),
      ).find(isVis) ?? null;
    }
    if (chosen) {
      chosen.click();
      dismissed += 1;
    }
  }
  return dismissed;
};

export function extractFlowModalSkipHints(flow: UiAutomation | { actions?: UiStep[] } | null | undefined): string[] {
  const first = flow?.actions?.[0];
  if (first?.action !== 'click') return [];
  const hints: string[] = [];
  for (const loc of ir.locators(first) as UiLocator[]) {
    if (loc.by === 'text' && loc.value) hints.push(String(loc.value));
    else if (loc.by === 'role' && loc.name) hints.push(String(loc.name));
    else if (loc.by === 'css' && loc.value) hints.push(String(loc.value));
  }
  return hints;
}

export async function dismissPostLoginModals(
  driver: UiDriver,
  { skipFlow = null }: { skipFlow?: UiAutomation | { actions?: UiStep[] } | null } = {},
): Promise<number> {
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

export async function dismissPostEnterActions(
  driver: UiDriver,
  postEnterActions: readonly UiStep[] | null | undefined,
  { settleMs = POST_ENTER_MODAL_SETTLE_MS, pollMs = POLL * 1000 }: { settleMs?: number; pollMs?: number } = {},
): Promise<number> {
  if (!Array.isArray(postEnterActions) || !postEnterActions.length) return 0;
  let dismissed = 0;
  const deadline = performance.now() + Math.max(0, Number(settleMs) || 0);
  for (const step of postEnterActions) {
    const rawLocs = ir.locators(step) as UiLocator[];
    if (!rawLocs.length) continue;
    let candidates: UiLocator[];
    try {
      const expanded = _require_resolved(ir.expand(rawLocs as Parameters<typeof ir.expand>[0])) as UiLocator[];
      candidates = expanded.map((loc) => (
        Object.hasOwn(step, 'context')
          ? { ...loc, context: _require_resolved(ir.expand(step.context as Parameters<typeof ir.expand>[0])) as unknown[] }
          : loc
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

export async function prepareEntryAndEnter(
  driver: UiDriver,
  startUrl: string,
  config: UiConfig,
  steps: UiStepRow[],
  timeout: number,
  {
    keepPage,
    stopOnFailedCheck,
    entry,
    postEnterActions = null,
    autoDismissLoginModal = false,
    skipModalFlow = null,
    guardsApplied = null,
  }: {
    keepPage: boolean;
    stopOnFailedCheck: boolean;
    entry: UiEntry | null;
    postEnterActions?: UiStep[] | null;
    autoDismissLoginModal?: boolean;
    skipModalFlow?: UiAutomation | { actions?: UiStep[] } | null;
    guardsApplied?: PageGuardApplied[] | null;
  },
): Promise<boolean> {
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
  if (!effectiveKeepPage) {
    const applied = await applyPageGuards(driver, config, {
      skipFlow: skipModalFlow,
      includeGenericNotice: autoDismissLoginModal,
      phase: 'on_open',
    });
    if (applied.length && Array.isArray(guardsApplied)) {
      guardsApplied.push(...applied);
    }
  }
  if (activeEntry && entryMode === 'direct' && !activeEntry.target_url) {
    captureShot = true;
    await verifyEntryTarget(driver, activeEntry, Math.min(timeout, 5.0), config);
  }
  return captureShot;
}
