// Locator resolution, semantic fallback derivation, and shared strict types for UI replay.
import { textOrEmpty } from '../core/text.mts';
import { sleepMs } from '../core/async.mts';
import {
  ASSERTION,
  LOCATOR,
  StepError,
  TARGET_AMBIGUOUS,
  TARGET_NOT_ACTIONABLE,
  TARGET_OCCLUDED,
  TIMEOUT,
} from './action-contract.mts';
import type { PageGuardApplied } from '../page-guards.mts';
import * as ir from './ir.mts';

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

export interface UiLocator {
  by?: string;
  value?: unknown;
  role?: string;
  name?: string;
  exact?: boolean;
  nth?: number | null;
  unique?: boolean;
  fragile?: boolean;
  anchor?: UiLocator;
  conflict_role?: string;
  context?: unknown[];
  frame_url?: string;
  [key: string]: unknown;
}

export interface UiStep {
  action?: string;
  assertion?: string;
  name?: string;
  url?: unknown;
  value?: unknown;
  expected?: unknown;
  attribute?: string;
  locators?: UiLocator[];
  context?: unknown[];
  frame_url?: string;
  key?: string;
  key_target?: string;
  focus_hint?: unknown;
  destination?: UiLocator[];
  files?: unknown;
  image?: UiLocator[];
  image_context?: unknown[];
  response?: string;
  prompt_text?: unknown;
  to?: string;
  mode?: string;
  oracle?: { source?: string; [key: string]: unknown };
  summary_target?: unknown;
  expression?: unknown;
  variables?: Record<string, unknown>;
  variables_targets?: Record<string, unknown>;
  pagination?: Record<string, unknown>;
  value_kind?: string;
  tolerance?: number | null;
  stable_for_ms?: number;
  stable_for_seconds?: number;
  timeout_ms?: number;
  timeout_seconds?: number;
  transition_from?: UiStep;
  tabs?: { opened?: Array<{ url?: unknown; [key: string]: unknown }>; [key: string]: unknown };
  expect?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface UiConfig {
  base_url?: string;
  allowed_origins?: readonly string[];
  timeout_seconds?: number;
  page_load_seconds?: number;
  project_id?: string;
  _project_id?: string;
  [key: string]: unknown;
}

export interface UiActionScope {
  canSwallow?: (error: unknown) => boolean;
}

export interface UiPageLike {
  evaluate?: (fn: unknown, arg?: unknown) => Promise<unknown>;
  [key: string]: unknown;
}

export interface UiDriver {
  config?: UiConfig | null;
  projectId?: string;
  page?: UiPageLike | null;
  wd?: unknown;
  cancel_requested?: (() => boolean) | null;
  lastReadTruncated?: boolean;
  lastWait?: { elapsed_ms: number; first_ms: number | null; saw_busy: boolean };
  count(locator: UiLocator | null): Promise<number>;
  visibleCount?(locator: UiLocator | null): Promise<number>;
  read(locator: UiLocator | null, what: string, arg?: string | null): Promise<unknown>;
  act(locator: UiLocator | null, op: string, value: unknown, deadline?: number): Promise<void>;
  press(locator: UiLocator | null, key: string | undefined): Promise<void>;
  image(locator: UiLocator | null): Promise<unknown>;
  goto(url: string): Promise<void>;
  reload(): Promise<void>;
  url(): string | Promise<string>;
  title(): string | Promise<string>;
  screenshot(filePath: string): Promise<void>;
  tabAction(step: UiStep, timeout: number): Promise<void>;
  syncTabs(change: Record<string, unknown>, timeout: number): Promise<void>;
  handleDialog(response: string | undefined, promptText: unknown): void | Promise<void>;
  enterFrame(locator: UiLocator | null, timeoutMs: number, step: UiStep): Promise<void>;
  exitFrame?(to: string): void | Promise<void>;
  focusHint(): Promise<unknown>;
  actionScope?(step: UiStep): UiActionScope | null;
  [key: string]: unknown;
}

export interface UiHealRecord {
  kind: string;
  scope?: string;
  step_index?: number;
  selected_index?: number;
  failed_primary?: UiLocator | null;
  promoted_locator?: UiLocator | null;
  setup_case_id?: unknown;
  before?: unknown;
  after?: unknown;
  min_stock?: number;
  actions_count?: number;
  description: string;
}

export interface UiKbApplied {
  kind: string;
  key: string;
  action: string;
}

export interface UiKbRule {
  key?: string;
  title?: string;
  overlay_selector?: string;
  dismiss_selector?: string;
  dismiss_text?: string;
  route?: string;
  frame_url_pattern?: string;
  frame_selector?: string;
}

export interface UiKbRules {
  modal_dismissals?: UiKbRule[];
  frame_maps?: UiKbRule[];
}

export interface UiKbContext {
  projectId?: string | null;
  lookupRuntimeRules?: ((projectId: string, ctx: { url: string; route: string; overlaySelector: string }) => unknown) | null;
  applied?: UiKbApplied[];
  clearWaitMs?: number;
  config?: UiConfig | null;
  guardsApplied?: PageGuardApplied[] | null;
}

export interface UiAssertionRow {
  name?: string;
  passed: boolean | null;
  skipped?: boolean;
  skipped_reason?: string;
  expected?: unknown;
  actual?: unknown;
  phase?: string;
  elapsed_ms?: number;
  timeout_seconds?: number;
  stable_for_seconds?: number;
  continuous_ms?: number;
  source_observation?: {
    expected: unknown;
    actual: unknown;
    observed: boolean;
  };
  fallback?: boolean;
  healed_locator?: UiLocator;
  selected_locator_index?: number;
  screenshot?: string;
  oracle?: { source?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface UiStepRow {
  index: number;
  action_index?: number;
  text: string;
  status: string;
  ms: number;
  entry?: boolean;
  check?: boolean;
  prefix_reused?: boolean;
  fallback?: boolean;
  error?: string;
  wait?: unknown;
  kb_applied?: UiKbApplied | UiKbApplied[];
  before?: unknown;
  after?: unknown;
  verified?: unknown;
  duration_ms?: number;
  network_receipt?: unknown;
  expect_result?: unknown;
}

export interface UiScreenshotWarning {
  path: string;
  operation: string;
  error: string;
}

export interface UiOutcome {
  status: string;
  actual: string;
  reason: string;
  category: string;
  fallbacks: number;
  screenshots: string[];
  screenshot_warnings?: UiScreenshotWarning[];
  execution_blocker?: { category: string; reason: string };
  healing_actions?: UiHealRecord[];
  verification?: string;
  business_status?: string;
  target_started?: boolean;
  steps?: UiStepRow[];
  kb_applied?: UiKbApplied[];
  guards_applied?: PageGuardApplied[];
  assertions?: UiAssertionRow[];
  action_evidence?: Array<Record<string, unknown>>;
  actions_total?: number;
  actions_verified?: number;
  assertions_total?: number;
  assertions_passed?: number;
  cold_replay?: boolean;
  evidence_complete?: boolean;
  summary?: Record<string, unknown>;
  duration_ms?: number;
  setup_cases?: UiSetupReceipt[];
  failed_node_id?: string;
  failed_node_label?: string;
  impacted_case_count?: number;
}

export interface UiSetupStage {
  case_id: string;
  revision: number | string;
  content_hash: string;
  automation: UiAutomation;
  node_id?: string;
  node_label?: string;
}

export interface UiSetupReceipt {
  case_id: string;
  revision: number | string;
  content_hash: string;
  status: string;
  reason: string;
  steps: UiStepRow[];
  assertions: UiAssertionRow[];
  screenshots: string[];
  duration_ms: number;
  screenshot_warnings?: UiScreenshotWarning[];
  healing_actions?: UiHealRecord[];
  node_id?: string;
  node_label?: string;
}

export interface UiEntry {
  mode?: string;
  login_url?: string;
  target_url?: string;
  nav_label?: string;
  nav_locators?: UiLocator[];
  verify_url_contains?: string;
  verify_locators?: UiLocator[];
}

export interface UiEnsureReady {
  enabled?: boolean;
  status_target?: unknown;
  target_status?: unknown[];
  publish_actions?: UiStep[];
  stock_target?: unknown;
  min_stock?: number | null;
  restock_actions?: UiStep[];
}

export interface UiAutomation {
  start_url?: unknown;
  actions?: UiStep[];
  assertions?: UiStep[];
  ensure_ready?: UiEnsureReady;
  setup_cases?: UiSetupStage[];
  [key: string]: unknown;
}

export interface UiCase {
  extensions?: {
    automation?: UiAutomation;
    anchor_node_id?: string;
    case_key?: string;
  };
  [key: string]: unknown;
}

export interface FlowOptions {
  keepPage?: boolean;
  stopOnFailedCheck?: boolean;
  entry?: UiEntry | null;
  postEnterActions?: UiStep[] | null;
  projectId?: string | null;
  root?: string;
  lookupRuntimeRules?: UiKbContext['lookupRuntimeRules'];
  skipPrefixCount?: number;
  autoDismissLoginModal?: boolean;
  skipModalFlow?: UiAutomation | { actions?: UiStep[] } | null;
}

export function stepErrorCategory(error: unknown): string {
  return textOrEmpty((error as { category?: unknown } | null | undefined)?.category);
}

export function _require_resolved<T>(value: T): T {
  const missing = ir.unresolved_variables(value as unknown as Parameters<typeof ir.unresolved_variables>[0]) as string[];
  if (missing.length) {
    throw new StepError(MISSING_VARIABLE, `缺少变量 {{${missing[0]}}}：请核对当前环境变量、运行参数及前置用例的提取结果`);
  }
  return value;
}

export function checkCancel(driver: UiDriver | null | undefined): void {
  const requested = driver?.cancel_requested;
  if (typeof requested === 'function' && requested()) {
    throw new StepError('cancelled', '运行已取消');
  }
}

export function _recorded_field(candidates: readonly UiLocator[]): [UiLocator, UiLocator] | null {
  const first = candidates[0];
  const xpath = candidates.at(-1);
  if (candidates.length < 3 || !first || !xpath || first.by !== 'label' || xpath.by !== 'xpath') {
    return null;
  }
  const xpathVal = textOrEmpty(xpath.value);
  if (!(xpathVal.startsWith('.//*[@id=') || xpathVal.startsWith('.//*[@data-testid=')
    || (xpath.fragile && xpathVal.includes('local-name()')))) {
    return null;
  }
  const role = candidates.find((loc) => loc.by === 'role' && loc.name === first.value);
  const css = candidates.find((loc) => loc.by === 'css');
  if (!role || !css) return null;
  const guarded: UiLocator = { ...role, unique: true };
  Reflect.deleteProperty(guarded, 'nth');
  const cssVal = textOrEmpty(css.value);
  if (!css.nth && cssVal.startsWith('#') && !cssVal.includes(' > ')) {
    guarded.anchor = { by: 'css', value: cssVal };
  }
  return [{ ...first, conflict_role: role.role }, guarded];
}

interface CandidateScanResult {
  matched: [UiLocator, number] | null;
  ambiguousMatch: [UiLocator, number] | null;
  lastError: StepError | null;
}

async function matchCandidatePool(
  driver: UiDriver,
  pool: readonly UiLocator[],
  candidates: readonly UiLocator[],
  forAction: boolean,
): Promise<CandidateScanResult> {
  let ambiguousMatch: [UiLocator, number] | null = null;
  let lastError: StepError | null = null;
  for (let index = 0; index < pool.length; index += 1) {
    const locator = pool[index];
    if (!locator) continue;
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
      if (stepErrorCategory(error) === TARGET_AMBIGUOUS && candidates.length === 1) throw error;
      lastError = error;
    }
  }
  return { matched: null, ambiguousMatch, lastError };
}

export function stripRuntimeLocatorFields(loc: unknown): UiLocator | null {
  if (!loc || typeof loc !== 'object') return null;
  const rec = loc as Record<string, unknown>;
  const clean: UiLocator = {};
  for (const key of ['by', 'value', 'role', 'name', 'exact', 'nth']) {
    if (Object.hasOwn(rec, key) && rec[key] !== undefined) clean[key] = rec[key];
  }
  return clean.by ? clean : null;
}

function extractSemanticLocatorsFromXpath(xpathVal: string, ctx: unknown[] | undefined): UiLocator[] {
  const out: UiLocator[] = [];
  const withCtx = (loc: UiLocator): UiLocator => (ctx ? { ...loc, context: ctx } : loc);
  const attrRe = /@(data-testid|placeholder|aria-label|name|alt|title)\s*=\s*(['"])([^'"]+)\2/gi;
  const tagMatch = xpathVal.match(/\/\/(input|textarea|select|button|a|img)\b/i);
  const tag = tagMatch?.[1] ? tagMatch[1].toLowerCase() : '';
  for (let m = attrRe.exec(xpathVal); m !== null; m = attrRe.exec(xpathVal)) {
    const attr = (m[1] ?? '').toLowerCase();
    const val = (m[3] ?? '').trim();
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
  const textVal = textMatch?.[2] ? textMatch[2].trim() : '';
  if (textVal && textVal.length <= 80) {
    const roleAttr = xpathVal.match(/@role\s*=\s*(['"])(button|link|tab|menuitem|checkbox|switch|radio|combobox|textbox)\1/i);
    if (tag === 'button') out.push(withCtx({ by: 'role', role: 'button', name: textVal }));
    else if (tag === 'a') out.push(withCtx({ by: 'role', role: 'link', name: textVal }));
    else if (roleAttr?.[2]) out.push(withCtx({ by: 'role', role: roleAttr[2].toLowerCase(), name: textVal }));
    if (textVal.length >= 2) out.push(withCtx({ by: 'text', value: textVal }));
  }
  return out;
}

function deriveSemanticFallbackCandidates(candidates: readonly UiLocator[]): UiLocator[] {
  const existingSigs = new Set(candidates.map((c) => JSON.stringify(stripRuntimeLocatorFields(c))));
  const derived: UiLocator[] = [];
  const pushUnique = (loc: UiLocator): void => {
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
      for (const item of extractSemanticLocatorsFromXpath(cand.value, ctx)) {
        pushUnique(item);
      }
    } else if (cand.by === 'css' && typeof cand.value === 'string') {
      const ph = cand.value.match(/\[placeholder\s*=\s*(['"])([^'"]+)\1\]/i);
      if (ph?.[2]) pushUnique(ctx ? { by: 'placeholder', value: ph[2], context: ctx } : { by: 'placeholder', value: ph[2] });
      const aria = cand.value.match(/\[aria-label\s*=\s*(['"])([^'"]+)\1\]/i);
      if (aria?.[2]) pushUnique(ctx ? { by: 'label', value: aria[2], context: ctx } : { by: 'label', value: aria[2] });
      const tid = cand.value.match(/\[data-testid\s*=\s*(['"])([^'"]+)\1\]/i);
      if (tid?.[2]) pushUnique(ctx ? { by: 'testid', value: tid[2], context: ctx } : { by: 'testid', value: tid[2] });
    }
  }
  return derived;
}

export async function chooseLocator(
  driver: UiDriver,
  step: UiStep,
  timeout: number,
  need = true,
  { forAction = false }: { forAction?: boolean } = {},
): Promise<[UiLocator | null, number]> {
  let candidates = _require_resolved(ir.expand(ir.locators(step) as unknown as Parameters<typeof ir.expand>[0])) as UiLocator[];
  if (Object.hasOwn(step, 'context')) {
    const expandedContext = _require_resolved(ir.expand(step.context as unknown as Parameters<typeof ir.expand>[0])) as unknown[];
    candidates = candidates.map((candidate) => ({ ...candidate, context: expandedContext }));
  }
  if (!candidates.length) return [null, 0];
  let field = _recorded_field(candidates);
  let semanticPool: UiLocator[] | null = null;
  const start = performance.now();
  let lastError: StepError | null = null;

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
      return [candidates[0] ?? null, 0];
    }
    await sleepMs(POLL * 1000);
  }
}

const SHORTHAND_ROLES = new Set([
  'heading', 'button', 'link', 'textbox', 'tab', 'dialog', 'checkbox', 'combobox', 'radio', 'menuitem', 'option', 'switch', 'img',
]);

export function parseTargetLocator(spec: unknown, context: unknown[] | null = null): UiLocator {
  if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
    const loc = ir.parse_target_locator(spec as unknown as Parameters<typeof ir.parse_target_locator>[0]) as UiLocator;
    if (Array.isArray(context) && context.length && !loc.context) loc.context = context;
    return loc;
  }
  const specStr = textOrEmpty(spec);
  const raw = specStr.trim();
  const withCtx = (loc: UiLocator): UiLocator => (Array.isArray(context) && context.length ? { ...loc, context } : loc);
  const eqIdx = raw.indexOf('=');
  if (eqIdx > 0) {
    const kind = raw.slice(0, eqIdx).trim();
    const rawVal = specStr.slice(specStr.indexOf('=') + 1);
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
        const role = bracketMatch[1] ?? '';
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

export function toTargetLocators(target: unknown, context: unknown[] | null = null): UiLocator[] {
  if (Array.isArray(target)) return target.map((item) => parseTargetLocator(item, context));
  return [parseTargetLocator(target, context)];
}

export function _same(expected: unknown, actual: unknown): boolean {
  const norm = (val: unknown): string => textOrEmpty(val).trim().split(/\s+/).filter(Boolean).join(' ');
  return norm(expected) === norm(actual);
}

export async function isLocatorVisible(driver: UiDriver, locator: UiLocator | null): Promise<boolean> {
  if (!locator) return false;
  if ((await driver.count(locator)) <= (locator.nth ?? 0)) return false;
  try {
    return Boolean(await driver.read(locator, 'visible'));
  } catch (error) {
    if (error instanceof StepError && stepErrorCategory(error) === LOCATOR) return false;
    throw error;
  }
}
