// DOM inspection, actionability checks, frame helpers, and shared types for PlaywrightDriver.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ElementHandle, Frame, JSHandle, Page } from 'playwright-core';
import { sleepMs } from '../core/async.mts';
import { frameHostState } from './frame-helpers.mts';
import {
  LOCATOR,
  StepError,
  TARGET_AMBIGUOUS,
  TARGET_NOT_ACTIONABLE,
  TARGET_OCCLUDED,
} from './action-contract.mts';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DOM_JS: string = readFileSync(join(THIS_DIR, 'dom.js'), 'utf-8');

export const FIXED_OVERLAY_SELECTOR = '.layui-table-fixed-r,.layui-table-fixed-l,.el-table__fixed-right,.el-table__fixed,.ant-table-cell-fix-right,.ant-table-cell-fix-left';
export const INTERACTION_OCCLUDING_OVERLAY_SELECTOR = `${FIXED_OVERLAY_SELECTOR},.layui-layer-shade,.layui-layer:not(.layui-layer-msg):not(.layui-layer-tips),[role="dialog"],[aria-modal="true"],dialog[open],.el-overlay,.el-dialog__wrapper,.el-message-box__wrapper,.ant-modal-wrap,.ant-modal-mask,.modal-backdrop,.modal.show`;
export const FRAME_SETTLE_MS = 10000;
export const FRAME_SETTLE_RESERVE_MS = 3000;
export const ACTIONABILITY_BUDGET_MS = 3500;
export const MAX_AGGREGATED_TEXT_CHARS = 64_000;

export interface DomRectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly right: number;
  readonly bottom: number;
}

export interface DomStyleLike {
  readonly display: string;
  readonly visibility: string;
  readonly opacity: string;
  readonly position: string;
  readonly pointerEvents: string;
}

export interface DomShadowRootLike {
  readonly host?: DomElementLike | null;
  elementFromPoint?(x: number, y: number): DomElementLike | null;
}

export interface DomLabelLike extends DomElementLike {
  readonly control?: DomElementLike | null;
}

export interface DomDocumentLike {
  readonly defaultView?: DomWindowLike | null;
  readonly documentElement: DomElementLike & { readonly clientWidth: number; readonly clientHeight: number };
  readonly body?: (DomElementLike & { readonly innerText?: string }) | null;
  elementFromPoint(x: number, y: number): DomElementLike | null;
  querySelector(selector: string): DomElementLike | null;
}

export interface DomWindowLike {
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly location: { readonly origin: string };
  readonly sessionStorage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
  };
  readonly CSS?: { escape?: (ident: string) => string };
  getComputedStyle(el: DomElementLike): DomStyleLike;
}

export interface DomElementLike {
  readonly nodeType: number;
  readonly tagName: string;
  readonly id?: string;
  readonly type?: string;
  readonly checked?: boolean;
  readonly className?: string;
  readonly textContent: string | null;
  readonly ownerDocument: DomDocumentLike;
  readonly parentElement?: DomElementLike | null;
  readonly shadowRoot?: DomShadowRootLike | null;
  readonly host?: DomElementLike | null;
  getBoundingClientRect(): DomRectLike;
  getClientRects(): ArrayLike<DomRectLike>;
  getAttribute(name: string): string | null;
  getRootNode?(): DomShadowRootLike | null;
  contains(other: DomElementLike): boolean;
  matches?(selector: string): boolean;
  closest?(selector: string): DomElementLike | null;
  querySelectorAll(selector: string): ArrayLike<DomElementLike>;
  scrollIntoView(options?: { block?: string; inline?: string; behavior?: string }): void;
  click(): void;
}

export interface LocatorContextSegment {
  readonly kind: string;
  readonly locators: readonly LocatorSpec[];
  readonly frame_url?: string;
}

export interface LocatorSpec {
  readonly by?: string;
  readonly value?: string;
  readonly role?: string;
  readonly name?: string;
  readonly exact?: boolean;
  readonly nth?: number | null;
  readonly context?: readonly LocatorContextSegment[];
  readonly frame_url?: string;
  readonly [key: string]: unknown;
}

export interface StepLike {
  readonly locators?: readonly LocatorSpec[];
  readonly frame_url?: string;
  readonly tabs?: TabChangeSpec | null;
  readonly [key: string]: unknown;
}

export interface TabChangeSpec {
  readonly closed?: readonly string[];
  readonly active?: string;
  readonly opened?: readonly { readonly url?: string; [key: string]: unknown }[];
  readonly [key: string]: unknown;
}

export interface DriverExecutionRuntime {
  readonly browser?: string | null;
  readonly fallback_browser?: string | null;
}

export interface DriverConfig {
  readonly allowed_origins?: readonly string[];
  readonly timeout_seconds?: number;
  readonly page_load_seconds?: number;
  readonly base_url?: string;
  readonly screenshot_masks?: readonly string[];
  readonly _execution_runtime?: DriverExecutionRuntime | null;
  readonly [key: string]: unknown;
}

export interface NetworkEntry {
  readonly seq: number;
  readonly url: string;
  readonly method: string;
  readonly resourceType: string;
  readonly status: number;
  readonly ok: boolean;
  readonly contentType: string;
  readonly bodyText: string;
  readonly json: unknown;
  readonly timestamp_ms: number;
}

export interface MaskOwner {
  readonly title: string;
  readonly buttons: string[];
}

export interface OccludedStepError extends StepError {
  blocker: string;
  mask_owner: MaskOwner;
  details: Record<string, unknown>;
}

export interface PendingDialog {
  readonly response: string;
  readonly promptText: string | null;
}

export interface FrameWatch {
  readonly settled: WeakSet<Frame>;
  readonly busy: WeakSet<Frame>;
}

export type ActionabilityVerdict =
  | { readonly state: 'ok'; readonly hoverPoint?: { readonly x: number; readonly y: number } | null }
  | { readonly state: 'disabled'; readonly detail: string; readonly hoverPoint?: { readonly x: number; readonly y: number } | null }
  | { readonly state: 'hidden'; readonly detail: string; readonly hoverPoint?: { readonly x: number; readonly y: number } | null }
  | { readonly state: 'occluded'; readonly blocker: string; readonly hoverPoint?: { readonly x: number; readonly y: number } | null };

export interface PlaywrightTabManager {
  known: Record<string, Page>;
  current: Page | null;
  action(step: StepLike, timeout: number): Promise<Page>;
  sync(change: TabChangeSpec, timeout: number): Promise<Page>;
}

export interface StorageStateOrigin {
  readonly origin?: string;
  readonly [key: string]: unknown;
}

export interface StorageStateLike {
  readonly cookies?: unknown[];
  readonly origins?: readonly StorageStateOrigin[];
  _session_storage?: Record<string, Record<string, string>>;
  readonly [key: string]: unknown;
}

export interface ActiveHandleLike {
  ref?(): void;
  unref?(): void;
}

export interface DomGlobalScope {
  readonly document: DomDocumentLike;
  readonly window: DomWindowLike;
  readonly CSS?: { escape?: (ident: string) => string };
}

export const DOM_FIND_FN = new Function('root', 'locator', `return (${DOM_JS})(root).find(locator);`) as (
  root: unknown,
  locator: LocatorSpec,
) => unknown;

export const DOM_FOCUS_HINT_FN = new Function(`return (${DOM_JS})().focusHint();`) as () => unknown;

export const DOM_MASK_OWNER_FN = new Function(
  'el',
  `const doc = el?.ownerDocument || document; return (${DOM_JS})(doc).maskOwner();`,
) as (el?: DomElementLike | null) => unknown;

export async function isFrameHostVisible(frame: Frame | null | undefined): Promise<boolean> {
  let cur: Frame | null | undefined = frame;
  while (cur && typeof cur.parentFrame === 'function' && cur.parentFrame()) {
    const state = (await frameHostState(cur as unknown as Parameters<typeof frameHostState>[0])) as { shown?: boolean } | null;
    if (state && !state.shown) return false;
    cur = cur.parentFrame();
  }
  return true;
}

export const SCROLL_INTO_VIEW_FN = (el: DomElementLike): boolean => {
  const rect = el.getBoundingClientRect();
  if (!rect.width && !rect.height) return false;
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  const vw = win ? win.innerWidth : doc.documentElement.clientWidth;
  const vh = win ? win.innerHeight : doc.documentElement.clientHeight;
  const outside = rect.top < 0 || rect.bottom > vh || rect.left < 0 || rect.right > vw;
  let covered = false;
  if (!outside) {
    const cx = Math.min(Math.max(rect.left + rect.width / 2, 0), Math.max(vw - 1, 0));
    const cy = Math.min(Math.max(rect.top + rect.height / 2, 0), Math.max(vh - 1, 0));
    const root = el.getRootNode?.();
    const hit = (root && typeof root.elementFromPoint === 'function' ? root.elementFromPoint(cx, cy) : null)
      || doc.elementFromPoint(cx, cy);
    const related = (a: DomElementLike | null, b: DomElementLike | null): boolean => {
      if (!a || !b) return true;
      if (a === b || a.contains(b) || b.contains(a)) return true;
      let cur: DomElementLike | null = a;
      while (cur) {
        const r: DomShadowRootLike | null | undefined = cur.getRootNode?.();
        const host: DomElementLike | null = r?.host ?? null;
        if (!host) break;
        cur = host;
        if (cur === b || cur.contains(b) || b.contains(cur)) return true;
      }
      return false;
    };
    if (hit && !related(el, hit)) {
      let cur: DomElementLike | null = hit;
      while (cur && cur.nodeType === 1) {
        const pos = win ? win.getComputedStyle(cur).position : '';
        if (pos === 'fixed' || pos === 'sticky') {
          covered = true;
          break;
        }
        cur = cur.parentElement || cur.getRootNode?.()?.host || null;
      }
    }
  }
  if (outside || covered) {
    const align = rect.width > vw || rect.height > vh ? 'nearest' : 'center';
    el.scrollIntoView({ block: align, inline: align, behavior: 'instant' });
    return true;
  }
  return false;
};

export async function scrollTargetIntoView(node: ElementHandle): Promise<boolean> {
  try {
    return Boolean(await node.evaluate(SCROLL_INTO_VIEW_FN as unknown as (el: unknown) => boolean));
  } catch {
    return false;
  }
}

export const INSPECT_ACTIONABILITY_FN = (el: DomElementLike, actionOp: string): ActionabilityVerdict => {
  const g = globalThis as unknown as DomGlobalScope;
  const doc = el.ownerDocument || g.document;
  const win = doc.defaultView || g.window;
  if (el.matches?.(':disabled') || el.getAttribute('aria-disabled') === 'true' || el.closest?.('fieldset[disabled]')) {
    return { state: 'disabled', detail: '元素处于禁用状态' };
  }
  if (actionOp === 'upload') return { state: 'ok' };

  const isToggleInput = el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
  const isRoleToggle = ['checkbox', 'radio', 'switch'].includes(el.getAttribute('role') || '');
  const isToggle = isToggleInput || isRoleToggle;
  const labelEl = isToggle
    ? ((el.id && doc.querySelector(`label[for="${win.CSS?.escape ? win.CSS.escape(el.id) : el.id}"]`))
      || el.closest?.('label, .ant-checkbox-wrapper, .el-checkbox, .ant-radio-wrapper, .el-radio, [role="checkbox"], [role="switch"]'))
    : null;

  const elStyle = win.getComputedStyle(el);
  const elRect = el.getBoundingClientRect();
  const elHitTestable = (elRect.width > 0 && elRect.height > 0)
    && elStyle.display !== 'none'
    && elStyle.visibility !== 'hidden'
    && elStyle.pointerEvents !== 'none';
  const elDirectlyVisible = elHitTestable && Number(elStyle.opacity) > 0;
  // Visually hidden custom toggles (e.g. TodoMVC checkbox/toggle-all with opacity:0) remain directly clickable when their own box receives pointer events.
  const elOpacityZeroToggle = isToggle && elHitTestable && Number(elStyle.opacity) === 0;

  const hitHost = (!elDirectlyVisible && !elOpacityZeroToggle && labelEl && labelEl !== el) ? labelEl : el;
  const hostStyle = win.getComputedStyle(hitHost);
  const rect = hitHost.getBoundingClientRect();
  const clientRects = Array.from(hitHost.getClientRects?.() || []).filter((r) => r.width > 0 && r.height > 0);
  const sampleRect = (clientRects.length > 1 ? clientRects[0] : rect) ?? rect;
  const vw = win.innerWidth || doc.documentElement?.clientWidth || 0;
  const vh = win.innerHeight || doc.documentElement?.clientHeight || 0;
  // Oversized targets cannot fit after scrolling. Hit-test their visible portion.
  const midpoint = (start: number, size: number, limit: number): number => (limit > 0 && size > limit
    ? (Math.max(0, start) + Math.min(limit, start + size)) / 2
    : start + size / 2);
  const cx = midpoint(sampleRect.left, sampleRect.width, vw);
  const cy = midpoint(sampleRect.top, sampleRect.height, vh);
  const canHover = rect.width > 0 && rect.height > 0 && hostStyle.display !== 'none'
    && (vw <= 0 || vh <= 0 || (cx >= 0 && cy >= 0 && cx < vw && cy < vh));
  const opacityHidden = Number(hostStyle.opacity) === 0 && !(elOpacityZeroToggle && hitHost === el);
  if (
    rect.width <= 0
    || rect.height <= 0
    || hostStyle.display === 'none'
    || hostStyle.visibility === 'hidden'
    || opacityHidden
    || hostStyle.pointerEvents === 'none'
  ) {
    return {
      state: 'hidden',
      detail: '元素不可见或不可交互',
      hoverPoint: canHover ? { x: cx, y: cy } : null,
    };
  }
  if (vw > 0 && vh > 0 && (cx < 0 || cy < 0 || cx >= vw || cy >= vh)) {
    return { state: 'hidden', detail: '元素中心点在视口范围外' };
  }

  let hit = doc.elementFromPoint(cx, cy);
  while (hit?.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function') {
    const inner = hit.shadowRoot.elementFromPoint(cx, cy);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  const associatedLabel = hit?.closest?.('label') as DomLabelLike | null | undefined;
  const sameControl = Boolean(
    hit
    && (hit === hitHost
      || hit === el
      || hitHost.contains(hit)
      || el.contains(hit)
      || (associatedLabel && (associatedLabel.control === el || associatedLabel.contains(el)))),
  );
  if (!sameControl) {
    const tag = hit ? hit.tagName.toLowerCase() : 'none';
    const idPart = hit?.id ? `#${hit.id}` : '';
    const cls = typeof hit?.className === 'string' && hit.className.trim()
      ? `.${hit.className.trim().split(/\s+/)[0]}`
      : '';
    return { state: 'occluded', blocker: `${tag}${idPart}${cls}` };
  }
  return { state: 'ok' };
};

export async function isElementRenderedVisible(node: ElementHandle): Promise<boolean> {
  try {
    return await node.evaluate((el) => {
      const domEl = el as unknown as DomElementLike;
      const g = globalThis as unknown as DomGlobalScope;
      if (domEl.tagName === 'OPTION') return true;
      const style = (domEl.ownerDocument?.defaultView || g.window).getComputedStyle(domEl);
      return domEl.getClientRects().length > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    });
  } catch {
    return false;
  }
}

export async function queryElements(root: JSHandle, locator: LocatorSpec): Promise<ElementHandle[]> {
  try {
    const result = await root.evaluateHandle(
      DOM_FIND_FN as unknown as (arg: unknown, loc: LocatorSpec) => unknown,
      locator,
    );
    try {
      const props = await result.getProperties();
      const elements: ElementHandle[] = [];
      for (const handle of props.values()) {
        const el = handle.asElement();
        if (el) elements.push(el);
        else {
          await handle.dispose();
        }
      }
      return elements;
    } finally {
      await result.dispose();
    }
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    let message = rawMsg.split(/\r?\n/)[0] ?? rawMsg;
    if (message.includes('业务目标不唯一：')) {
      message = message.slice(message.indexOf('业务目标不唯一：'));
      throw new StepError(TARGET_AMBIGUOUS, message);
    }
    throw new StepError(LOCATOR, `定位读取失败：${message}`);
  }
}

export async function readAggregatedPageText(page: Page): Promise<{ text: string | null; truncated: boolean }> {
  const chunks: string[] = [];
  let totalChars = 0;
  let truncated = false;
  for (const frame of page.frames()) {
    try {
      const text = await frame.evaluate(() => {
        const g = globalThis as unknown as DomGlobalScope;
        return g.document.body?.innerText ?? g.document.documentElement?.textContent ?? '';
      });
      const str = text ? String(text) : '';
      if (str && str.trim()) {
        const separatorLen = chunks.length > 0 ? 1 : 0;
        const remaining = MAX_AGGREGATED_TEXT_CHARS - totalChars - separatorLen;
        if (remaining <= 0) {
          truncated = true;
          break;
        }
        if (str.length > remaining) {
          truncated = true;
          chunks.push(str.slice(0, remaining));
          totalChars += separatorLen + remaining;
          break;
        }
        chunks.push(str);
        totalChars += separatorLen + str.length;
      }
    } catch {
      // Ignore detached or cross-origin child frames when reading aggregate text.
    }
  }
  return { text: chunks.length ? chunks.join('\n') : null, truncated };
}

export async function readMaskOwner(page: Page | null, node: ElementHandle): Promise<MaskOwner> {
  const empty: MaskOwner = { title: '', buttons: [] };
  let owner: unknown = await node.evaluate(DOM_MASK_OWNER_FN as unknown as (el: unknown) => unknown).catch(() => null);
  const hasOwnerInfo = (val: unknown): val is { title?: unknown; buttons?: unknown } => {
    if (!val || typeof val !== 'object') return false;
    const rec = val as { title?: unknown; buttons?: unknown };
    return Boolean(rec.title) || (Array.isArray(rec.buttons) && rec.buttons.length > 0);
  };
  if (!hasOwnerInfo(owner) && page) {
    owner = await page.evaluate(DOM_MASK_OWNER_FN as unknown as (arg: null) => unknown, null).catch(() => null);
  }
  if (!owner || typeof owner !== 'object') return empty;
  const rec = owner as { title?: unknown; buttons?: unknown };
  return {
    title: String(rec.title || ''),
    buttons: Array.isArray(rec.buttons) ? rec.buttons.filter(Boolean).map(String) : [],
  };
}

export async function buildOccludedError(
  page: Page | null,
  node: ElementHandle,
  blocker: string,
  baseMessage: string,
): Promise<OccludedStepError> {
  const owner = await readMaskOwner(page, node);
  const hints: string[] = [];
  if (owner.title) hints.push(`弹窗标题：「${owner.title}」`);
  if (owner.buttons.length) hints.push(`可见按钮：${owner.buttons.map((b) => `「${b}」`).join('、')}`);
  const message = hints.length ? `${baseMessage}（${hints.join('；')}）` : baseMessage;
  const err = new StepError(TARGET_OCCLUDED, message) as OccludedStepError;
  err.blocker = blocker || '';
  err.mask_owner = owner;
  err.details = {
    blocker: blocker || '',
    ...(owner.title ? { modal_title: owner.title } : {}),
    ...(owner.buttons.length ? { modal_buttons: owner.buttons } : {}),
  };
  return err;
}

export async function resolveFixedColumnTwin(node: ElementHandle): Promise<ElementHandle | null> {
  await scrollTargetIntoView(node);
  const twinHandle = await node.evaluateHandle((el, fixedSel) => {
    const domEl = el as unknown as DomElementLike;
    const doc = domEl.ownerDocument;
    const win = doc?.defaultView;
    if (!win || typeof doc.elementFromPoint !== 'function') return null;
    const r = domEl.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    if (cx < 0 || cy < 0 || cx >= win.innerWidth || cy >= win.innerHeight) return null;
    const hit = doc.elementFromPoint(cx, cy);
    if (!hit || hit === domEl || domEl.contains(hit) || hit.contains(domEl)) return null;
    const fixedHost = hit.closest?.(fixedSel);
    if (!fixedHost || fixedHost.contains(domEl)) return null;
    const norm = (s: string | null | undefined): string => String(s || '').replace(/\s+/g, ' ').trim();
    const targetText = norm(domEl.textContent);
    const targetEvent = norm(domEl.getAttribute?.('lay-event'));
    const targetAria = norm(domEl.getAttribute?.('aria-label') || domEl.getAttribute?.('title'));
    if (!targetText && !targetEvent && !targetAria) return null;
    let best: DomElementLike | null = null;
    let bestDy = Infinity;
    const cands = fixedHost.querySelectorAll('a,button,[role="button"],[lay-event],input[type="checkbox"],input[type="radio"]');
    for (let i = 0; i < cands.length; i += 1) {
      const cand = cands[i];
      if (!cand || !cand.getClientRects().length) continue;
      const matchesText = Boolean(targetText) && norm(cand.textContent) === targetText;
      const matchesEvent = !targetText && Boolean(targetEvent) && norm(cand.getAttribute?.('lay-event')) === targetEvent;
      const matchesAria = !targetText && !targetEvent && Boolean(targetAria)
        && norm(cand.getAttribute?.('aria-label') || cand.getAttribute?.('title')) === targetAria;
      if (!matchesText && !matchesEvent && !matchesAria) continue;
      const cr = cand.getBoundingClientRect();
      const dy = Math.abs((cr.top + cr.height / 2) - (r.top + r.height / 2));
      if (dy < bestDy) {
        bestDy = dy;
        best = cand;
      }
    }
    return best;
  }, FIXED_OVERLAY_SELECTOR).catch(() => null);
  const twinEl = twinHandle?.asElement?.() ?? null;
  if (!twinEl && twinHandle) await twinHandle.dispose().catch(() => null);
  return twinEl;
}

export async function ensureNodeActionable(
  page: Page | null,
  node: ElementHandle,
  op: string,
  deadline: number,
): Promise<void> {
  const remainingMs = Math.max(80, Math.ceil(deadline - performance.now()));
  const checkDeadline = performance.now() + Math.min(remainingMs, ACTIONABILITY_BUDGET_MS);
  let lastVerdict: ActionabilityVerdict = { state: 'ok' };
  for (;;) {
    await scrollTargetIntoView(node);
    lastVerdict = await node.evaluate(
      INSPECT_ACTIONABILITY_FN as unknown as (el: unknown, actionOp: string) => ActionabilityVerdict,
      op,
    );
    if (lastVerdict.state === 'ok') return;
    if (lastVerdict.hoverPoint && page?.mouse) {
      await page.mouse.move(lastVerdict.hoverPoint.x, lastVerdict.hoverPoint.y).catch(() => null);
    }
    if (performance.now() >= checkDeadline) break;
    await sleepMs(60);
  }
  if (lastVerdict.state === 'occluded') {
    throw await buildOccludedError(
      page,
      node,
      lastVerdict.blocker,
      `目标被遮挡（target_occluded）：元素中心点被遮罩或弹窗（${lastVerdict.blocker}）拦截，拒绝绕过遮挡层假点击`,
    );
  }
  if (lastVerdict.state === 'disabled') {
    throw new StepError(TARGET_NOT_ACTIONABLE, `目标不可操作：${lastVerdict.detail}`);
  }
  throw new StepError(TARGET_NOT_ACTIONABLE, `目标不可操作：${lastVerdict.detail || '不可见'}`);
}

export async function tryToggleLabelClick(node: ElementHandle, op: string): Promise<boolean> {
  return node.evaluate((el, actionOp) => {
    const domEl = el as unknown as DomElementLike;
    const g = globalThis as unknown as DomGlobalScope;
    if (domEl.matches?.(':disabled') || domEl.getAttribute('aria-disabled') === 'true' || domEl.closest?.('fieldset[disabled]')) {
      return false;
    }
    const isToggleInput = domEl.tagName === 'INPUT' && (domEl.type === 'checkbox' || domEl.type === 'radio');
    const isRoleToggle = ['checkbox', 'radio', 'switch'].includes(domEl.getAttribute('role') || '');
    if (!isToggleInput && !isRoleToggle) return false;
    const doc = domEl.ownerDocument || g.document;
    const escapedId = domEl.id && g.CSS?.escape ? g.CSS.escape(domEl.id) : (domEl.id ?? '');
    const labelEl = (domEl.id && doc.querySelector(`label[for="${escapedId}"]`))
      || domEl.closest?.('label, .ant-checkbox-wrapper, .el-checkbox, .ant-radio-wrapper, .el-radio, [role="checkbox"], [role="switch"]');
    if (!labelEl || labelEl === domEl) return false;
    const rect = labelEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const hit = doc.elementFromPoint(cx, cy);
    if (!hit || (!labelEl.contains(hit) && !domEl.contains(hit))) return false;
    if (isToggleInput && actionOp === 'check' && domEl.checked) return true;
    if (isToggleInput && actionOp === 'uncheck' && !domEl.checked) return true;
    labelEl.click();
    return true;
  }, op).catch(() => false);
}
