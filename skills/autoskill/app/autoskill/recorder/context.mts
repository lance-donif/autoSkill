// Inspect the recorder's owned browser in explicit frame and open-shadow scopes.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { Browser, ElementHandle, Frame, Page } from 'playwright-core';
import { PlaywrightDriver, scrollTargetIntoView } from '../replay/playwright-driver.mts';
import { LOCATOR, StepError } from '../replay/ui.mts';
import * as agent from './agent.mts';
import { filterSnapshotLines } from './page-actions.mts';

type JsonRecord = Record<string, unknown>;

interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
  clientLeft?: number;
  clientTop?: number;
}

interface DomElementLike {
  nodeType: number;
  tagName?: string;
  id?: string;
  className?: string;
  textContent?: string | null;
  parentElement: DomElementLike | null;
  ownerDocument: DomDocumentLike;
  closest?: (selector: string) => DomElementLike | null;
  contains: (other: DomElementLike) => boolean;
  getBoundingClientRect: () => RectLike;
  getClientRects: () => { length: number };
  querySelectorAll: (selector: string) => Iterable<DomElementLike>;
  contentDocument?: DomDocumentLike | null;
}

interface DomWindowLike {
  innerWidth: number;
  innerHeight: number;
  getComputedStyle: (el: DomElementLike) => { position: string };
}

interface DomDocumentLike {
  defaultView?: DomWindowLike | null;
  body?: { textContent?: string | null } | null;
  elementFromPoint?: (x: number, y: number) => DomElementLike | null;
  querySelectorAll?: (selector: string) => Iterable<DomElementLike>;
}

interface FrameEntry {
  handle: ElementHandle;
  rect: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    clientLeft: number;
    clientTop: number;
  };
}

interface TargetSpec {
  ref?: {
    box?: {
      x: number;
      y: number;
      width?: number;
      height?: number;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface TargetContextItem {
  kind: string;
  locators: unknown[];
  frame_url?: string;
  [key: string]: unknown;
}

interface DeepTargetResult extends JsonRecord {
  tag?: string;
  context?: TargetContextItem[];
}

interface TabInfo {
  tabId?: string;
  targetId?: string;
  active?: boolean;
}

interface AgentModule {
  call: (session: unknown, args: string[]) => unknown;
  callAsync?: (session: unknown, args: string[]) => Promise<unknown>;
}

interface AttachedRec {
  active_tab?: string | null;
  context?: unknown[];
  [key: string]: unknown;
}

interface CdpCacheEntry {
  promise: Promise<Browser>;
  browser: Browser | null;
  refs: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

interface SnapshotOptions {
  interactive?: boolean;
  selector?: string | null;
  grep?: string | null;
  context?: number;
  offset?: number | null;
  limit?: number | null;
}

interface SnapshotRow {
  role?: string;
  tag?: string;
  name?: string;
  locators?: unknown[];
  frame?: boolean;
  shadow?: boolean;
  occluded?: boolean;
  occluded_by?: string;
}

interface SnapshotRef {
  role: string | undefined;
  name: string | undefined;
  locators: unknown[] | undefined;
  context: unknown[];
  occluded?: boolean;
  occluded_by?: string;
}

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DOM_JS = readFileSync(join(THIS_DIR, '..', 'replay', 'dom.js'), 'utf-8');
const DOM_TARGET_FN = new Function('root', 'spec', `return (${DOM_JS})(root).target(spec);`) as (
  root: unknown,
  spec: unknown,
) => DeepTargetResult | null;
const DOM_READ_FN = new Function('root', 'args', `return (${DOM_JS})(root).read(...args);`) as (
  root: unknown,
  args: unknown[],
) => unknown;
const DOM_XPATH_LOCATORS_FN = new Function('el', `return (${DOM_JS})(el.ownerDocument).xpathLocators(el);`) as (
  el: unknown,
) => unknown[];
const DOM_ELEMENT_FN = new Function(
  'root', '[loc, unique]',
  `const matches = (${DOM_JS})(root).find(loc); return unique && loc.nth === undefined && matches.length > 1 ? false : matches[loc.nth || 0] ?? null;`,
) as (root: unknown, arg: [unknown, boolean]) => unknown;
const FIXED_OVERLAY_SELECTOR = '.layui-table-fixed-r,.layui-table-fixed-l,.el-table__fixed-right,.el-table__fixed,.ant-table-cell-fix-right,.ant-table-cell-fix-left';

export const DOM_SNAPSHOT_FN = new Function(
  'root', '[interactive, selector]',
  `const dom = (${DOM_JS})(root);
  const doc = root.ownerDocument || root;
  const win = doc.defaultView;
  const FIXED_SEL = '${FIXED_OVERLAY_SELECTOR}';
  const describeHit = (el) => {
    if (!el || el.nodeType !== 1) return '';
    const tag = (el.tagName || '').toLowerCase();
    const id = el.id ? '#' + el.id : '';
    const cls = typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.')
      : '';
    return tag + id + cls;
  };
  const checkOcclusion = (el) => {
    if (!win || typeof doc.elementFromPoint !== 'function') return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    if (cx < 0 || cy < 0 || cx >= win.innerWidth || cy >= win.innerHeight) return null;
    const hit = (root.elementFromPoint ? root.elementFromPoint(cx, cy) : null) || doc.elementFromPoint(cx, cy);
    if (!hit || hit === el || el.contains(hit) || hit.contains(el)) return null;
    const fixedHost = hit.closest ? hit.closest(FIXED_SEL) : null;
    if (fixedHost && !fixedHost.contains(el)) return describeHit(fixedHost);
    let cur = hit;
    while (cur && cur.nodeType === 1) {
      if (cur.contains(el)) break;
      const pos = win.getComputedStyle(cur).position;
      if (pos === 'fixed' || pos === 'sticky') return describeHit(cur);
      cur = cur.parentElement;
    }
    return null;
  };
  const scope = selector ? (root.querySelector(selector) || null) : root;
  if (!scope) return [];
  const candidates = scope === root ? Array.from(root.querySelectorAll('*')) : [scope, ...Array.from(scope.querySelectorAll('*'))];
  return candidates.flatMap(el => {
    if (/^(HTML|HEAD|BODY|SCRIPT|STYLE|NOSCRIPT)$/.test(el.tagName) || !el.getClientRects().length) return [];
    const item = dom.describe(el);
    const frame = /^(IFRAME|FRAME)$/.test(el.tagName), shadow = !!el.shadowRoot;
    const active = item.editable || item.checkable || /^(button|link|combobox|slider)$/.test(item.role || '');
    if (interactive ? !(active || frame || shadow) : !(active || frame || shadow || (item.name && (!el.children.length || item.role)))) return [];
    if (!item.locators.length) return [];
    const occludedBy = (active && !frame && !shadow) ? checkOcclusion(el) : null;
    return [{...item, frame, shadow, ...(occludedBy ? { occluded: true, occluded_by: occludedBy } : {})}];
  });`,
) as (root: unknown, args: [boolean, string | null]) => SnapshotRow[];

export class ElementLookupError extends StepError {
  reason: string;

  constructor(reason: string, message: string) {
    super(LOCATOR, message);
    this.name = 'ElementLookupError';
    this.reason = reason;
  }
}

const CDP_IDLE_CLOSE_MS = 15_000;
const _cdpBrowserCache = new Map<string, CdpCacheEntry>();
let _cdpExitHookInstalled = false;

function evictCdpEntry(endpoint: string, entry: CdpCacheEntry | undefined, { closeBrowser = false } = {}): void {
  if (_cdpBrowserCache.get(endpoint) === entry) _cdpBrowserCache.delete(endpoint);
  if (entry?.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  if (closeBrowser && entry?.browser) {
    const browser = entry.browser;
    entry.browser = null;
    try { Promise.resolve(browser.close()).catch(() => { /* Ignore disconnect errors. */ }); } catch { /* Ignore disconnect errors. */ }
  }
}

export async function closeAllCachedCdpBrowsers(): Promise<void> {
  const entries = [..._cdpBrowserCache.entries()];
  _cdpBrowserCache.clear();
  await Promise.all(entries.map(async ([, entry]) => {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    try {
      const browser = entry.browser ?? await entry.promise.catch(() => null);
      entry.browser = null;
      if (browser) await browser.close();
    } catch { /* Ignore disconnect errors. */ }
  }));
}

function ensureCdpExitHook(): void {
  if (_cdpExitHookInstalled) return;
  _cdpExitHookInstalled = true;
  const cleanup = (): void => {
    for (const [endpoint, entry] of Array.from(_cdpBrowserCache.entries())) {
      evictCdpEntry(endpoint, entry, { closeBrowser: true });
    }
  };
  process.once('exit', cleanup);
  process.once('beforeExit', cleanup);
}

function acquireCdpEntry(endpoint: string): CdpCacheEntry {
  ensureCdpExitHook();
  const cached = _cdpBrowserCache.get(endpoint);
  if (cached && (!cached.browser || typeof cached.browser.isConnected !== 'function' || cached.browser.isConnected())) {
    if (cached.idleTimer) {
      clearTimeout(cached.idleTimer);
      cached.idleTimer = null;
    }
    cached.refs += 1;
    return cached;
  }
  if (cached) evictCdpEntry(endpoint, cached, { closeBrowser: false });
  const entry: CdpCacheEntry = { promise: Promise.resolve(null as unknown as Browser), browser: null, refs: 1, idleTimer: null };
  entry.promise = chromium.connectOverCDP(endpoint).then((browser) => {
    if (entry.refs === 0 && _cdpBrowserCache.get(endpoint) !== entry) {
      try { Promise.resolve(browser.close()).catch(() => { /* Ignore disconnect errors. */ }); } catch { /* Ignore disconnect errors. */ }
      return browser;
    }
    entry.browser = browser;
    // Register a passive 'dialog' listener on each context attached via secondary connectOverCDP
    // so Playwright's DialogManager does not auto-dismiss native dialogs owned by recorder/controller.mts.
    if (typeof browser.contexts === 'function') {
      for (const browserContext of browser.contexts()) {
        if (typeof browserContext?.on === 'function') {
          browserContext.on('dialog', () => { /* owned by recorder/controller.mts */ });
        }
      }
    }
    if (typeof browser.once === 'function') {
      browser.once('disconnected', () => evictCdpEntry(endpoint, entry, { closeBrowser: false }));
    }
    if (typeof browser.isConnected === 'function' && !browser.isConnected()) {
      evictCdpEntry(endpoint, entry, { closeBrowser: false });
    }
    return browser;
  }).catch((error: unknown) => {
    evictCdpEntry(endpoint, entry, { closeBrowser: false });
    throw error;
  });
  _cdpBrowserCache.set(endpoint, entry);
  return entry;
}

function releaseCdpEntry(endpoint: string | null, entry: CdpCacheEntry | null): void {
  if (!endpoint || !entry) return;
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs === 0 && _cdpBrowserCache.get(endpoint) === entry && !entry.idleTimer) {
    entry.idleTimer = setTimeout(() => {
      if (entry.refs === 0) evictCdpEntry(endpoint, entry, { closeBrowser: true });
    }, CDP_IDLE_CLOSE_MS);
    entry.idleTimer.unref?.();
  }
}

export class AttachedPage {
  session: unknown;
  rec: AttachedRec;
  agentMod: AgentModule;
  useAsync: boolean;
  browser: Browser | null;
  page: Page | null;
  _endpoint: string | null;
  _cacheEntry: CdpCacheEntry | null;

  constructor(
    session: unknown,
    rec: AttachedRec | null | undefined,
    { agentMod = agent as unknown as AgentModule, useAsync = false }: { agentMod?: AgentModule; useAsync?: boolean } = {},
  ) {
    this.session = session;
    this.rec = rec ?? {};
    this.agentMod = agentMod;
    this.useAsync = Boolean(useAsync);
    this.browser = null;
    this.page = null;
    this._endpoint = null;
    this._cacheEntry = null;
  }

  static async open<T>(
    session: unknown,
    rec: AttachedRec | null | undefined,
    callback: (attached: AttachedPage) => Promise<T> | T,
    options: { agentMod?: AgentModule; useAsync?: boolean } = {},
  ): Promise<T> {
    const attached = new AttachedPage(session, rec, options);
    await attached.connect();
    try { return await callback(attached); } finally { await attached.close(); }
  }

  static closeAll(): Promise<void> {
    return closeAllCachedCdpBrowsers();
  }

  _callAgent(args: string[]): unknown {
    return this.useAsync && typeof this.agentMod.callAsync === 'function'
      ? this.agentMod.callAsync(this.session, args)
      : this.agentMod.call(this.session, args);
  }

  async connect(): Promise<this> {
    const cdpReply = (await this._callAgent(['get', 'cdp-url'])) as { cdpUrl?: string } | null | undefined;
    const endpoint = cdpReply?.cdpUrl;
    if (!endpoint) throw new StepError(LOCATOR, '当前录制浏览器没有提供连接地址，未连接其他浏览器');
    this._endpoint = endpoint;
    this._cacheEntry = acquireCdpEntry(endpoint);
    try {
      this.browser = await this._cacheEntry.promise;
      if (typeof this.browser.isConnected === 'function' && !this.browser.isConnected()) {
        const stale = this._cacheEntry;
        releaseCdpEntry(endpoint, stale);
        evictCdpEntry(endpoint, stale, { closeBrowser: false });
        this._cacheEntry = acquireCdpEntry(endpoint);
        this.browser = await this._cacheEntry.promise;
      }
      const tabReply = (await this._callAgent(['tab', 'list'])) as { tabs?: TabInfo[] } | null | undefined;
      const tabs = tabReply?.tabs ?? [];
      const native = this.rec.active_tab || tabs.find((tab) => tab.active)?.tabId || null;
      const matchTab = tabs.find((tab) => tab.tabId === native);
      const targetId = matchTab ? (matchTab.targetId ?? matchTab.tabId) : null;
      for (const browserContext of this.browser.contexts()) {
        for (const page of browserContext.pages()) {
          const cdp = await browserContext.newCDPSession(page);
          let identity: string | undefined;
          try {
            const info = await cdp.send('Target.getTargetInfo') as { targetInfo: { targetId: string } };
            identity = info.targetInfo.targetId;
          } finally {
            await cdp.detach();
          }
          if (identity === targetId) {
            this.page = page;
            this.page.setDefaultTimeout(20000);
            return this;
          }
        }
      }
      throw new StepError(LOCATOR, '当前录制标签页已经关闭或无法识别，未改用其他标签页');
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    const endpoint = this._endpoint;
    const entry = this._cacheEntry;
    this._endpoint = null;
    this._cacheEntry = null;
    this.browser = null;
    this.page = null;
    if (endpoint && entry) {
      releaseCdpEntry(endpoint, entry);
    }
  }

  async root(context: unknown[] | null = null): Promise<ElementHandle> {
    const driver = new PlaywrightDriver({}, true);
    driver.page = this.page;
    const [, rootHandle] = await driver._root((context === null ? (this.rec.context ?? []) : context) as unknown as Parameters<typeof driver._root>[0]);
    return rootHandle as ElementHandle;
  }

  async evaluate<R = unknown>(expression: unknown, argument: unknown = undefined, context: unknown[] | null = null): Promise<R> {
    const fn = typeof expression === 'string' && /^(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(expression.trim())
      ? new Function(`return (${expression});`)() as (root: unknown, arg: unknown) => R
      : expression as (root: unknown, arg: unknown) => R;
    const rootHandle = await this.root(context);
    try { return await rootHandle.evaluate(fn as unknown as (arg: unknown) => R, argument) as R; } finally { await rootHandle.dispose(); }
  }

  target(spec: unknown): Promise<DeepTargetResult | null> { return this.evaluate<DeepTargetResult | null>(DOM_TARGET_FN, spec); }

  async _deepTargetInFrame(frame: Frame, spec: TargetSpec, depth: number): Promise<DeepTargetResult | null> {
    const frameEntries: FrameEntry[] = [];
    let hostEntry: FrameEntry | null = null;
    const handles = await frame.locator('iframe,frame').elementHandles().catch(() => [] as ElementHandle[]);
    try {
      for (const handle of handles) {
        const rect = await handle.evaluate((el) => {
          const domEl = el as unknown as DomElementLike;
          if (!domEl.getClientRects().length) return null;
          const r = domEl.getBoundingClientRect();
          return {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
            clientLeft: (el as unknown as { clientLeft?: number }).clientLeft || 0,
            clientTop: (el as unknown as { clientTop?: number }).clientTop || 0,
          };
        }).catch(() => null);
        if (!rect) {
          await handle.dispose().catch(() => null);
          continue;
        }
        frameEntries.push({ handle, rect });
      }

      const box = spec?.ref?.box;
      if (box && typeof box.x === 'number' && typeof box.y === 'number') {
        const cx = box.x + (box.width || 0) / 2;
        const cy = box.y + (box.height || 0) / 2;
        for (let i = frameEntries.length - 1; i >= 0; i -= 1) {
          const candidate = frameEntries[i];
          if (!candidate) continue;
          const { rect } = candidate;
          if (cx >= rect.left && cx <= rect.right && cy >= rect.top && cy <= rect.bottom) {
            hostEntry = candidate;
            break;
          }
        }
      }

      const shiftSpec = (entry: FrameEntry): TargetSpec => {
        const refBox = spec?.ref?.box;
        if (!refBox) return spec;
        return {
          ...spec,
          ref: {
            ...spec.ref,
            box: {
              ...refBox,
              x: refBox.x - entry.rect.left - entry.rect.clientLeft,
              y: refBox.y - entry.rect.top - entry.rect.clientTop,
            },
          },
        };
      };

      let item: DeepTargetResult | null = null;
      if (!hostEntry) {
        const docHandle = await frame.evaluateHandle(() => (globalThis as unknown as { document: unknown }).document).catch(() => null);
        if (docHandle) {
          try {
            item = await docHandle.evaluate(DOM_TARGET_FN as unknown as (arg: unknown) => DeepTargetResult | null, spec);
          } catch (error) {
            if (depth === 0) throw error;
          } finally {
            await docHandle.dispose().catch(() => null);
          }
        }
      }

      if (item && !/^i?frame$/i.test(item.tag || '')) return { context: [], ...item };

      if (depth < 5) {
        const candidates = hostEntry ? [hostEntry] : frameEntries;
        for (const entry of candidates) {
          const childFrame = await entry.handle.contentFrame().catch(() => null);
          if (!childFrame) continue;
          const inner = await this._deepTargetInFrame(childFrame, shiftSpec(entry), depth + 1);
          if (!inner) continue;
          const frameLocators = await entry.handle.evaluate(DOM_XPATH_LOCATORS_FN as unknown as (arg: unknown) => unknown[]).catch(() => [] as unknown[]);
          const frameUrl = childFrame.url();
          return {
            ...inner,
            context: [
              {
                kind: 'frame',
                locators: Array.isArray(frameLocators) ? frameLocators : [],
                ...(frameUrl ? { frame_url: frameUrl } : {}),
              },
              ...(inner.context || []),
            ],
          };
        }
      }
      return item ? { context: [], ...item } : null;
    } finally {
      for (const entry of frameEntries) {
        await entry.handle.dispose().catch(() => null);
      }
    }
  }

  async deepTarget(spec: TargetSpec): Promise<DeepTargetResult | null> {
    if (!this.page) throw new StepError(LOCATOR, '当前录制标签页未连接');
    return await this._deepTargetInFrame(this.page.mainFrame(), spec, 0);
  }

  async deepPageText(): Promise<string> {
    if (!this.page) return '';
    const parts: string[] = [];
    for (const frame of this.page.frames()) {
      try {
        const text = await frame.evaluate(() => (globalThis as unknown as { document: DomDocumentLike }).document.body?.textContent || '');
        if (text) parts.push(text);
      } catch { /* Ignore detached or inaccessible frames. */ }
    }
    return parts.join('\n');
  }

  read(locator: unknown, what: unknown, arg: unknown = null, context: unknown[] | null = null): Promise<unknown> {
    return this.evaluate(DOM_READ_FN, [locator, what, arg], context);
  }

  async element(locator: unknown, context: unknown[] | null = null, { unique = false } = {}): Promise<ElementHandle> {
    const rootHandle = await this.root(context);
    let handle;
    try {
      handle = await rootHandle.evaluateHandle(
        DOM_ELEMENT_FN as unknown as (arg: unknown) => unknown,
        [locator, unique],
      );
    } finally {
      await rootHandle.dispose();
    }
    const node = handle.asElement() as ElementHandle | null;
    if (node === null) {
      let ambiguous = false;
      try { ambiguous = (await handle.jsonValue()) === false; } finally { await handle.dispose(); }
      if (ambiguous) throw new ElementLookupError('target_ambiguous', '目标元素不唯一，请缩小选择范围');
      throw new ElementLookupError('target_not_found', '当前定位上下文中找不到目标元素');
    }
    return node;
  }

  async act(locator: unknown, op: string, value: unknown = null): Promise<JsonRecord | null> {
    const node = await this.element(locator);
    let occludedBy: string | null = null;
    let resolvedTwin = false;
    const isClickOp = op === 'click' || op === 'dblclick';
    const targetFrame = isClickOp ? await node.ownerFrame().catch(() => null) : null;
    const beforeUrl = isClickOp ? (this.page?.url?.() || '') : '';
    const beforeFrameUrl = isClickOp && targetFrame ? (targetFrame.url?.() || '') : '';
    const beforeFrames = isClickOp ? (this.page?.frames?.().length || 0) : 0;
    let resolvedLocators: unknown[] | null = null;
    const countVisibleModals = async (): Promise<number> => {
      if (!this.page) return 0;
      try {
        return await this.page.evaluate(() => {
          const sel = '[role="dialog"],[aria-modal="true"],dialog[open],.layui-layer,.el-dialog,.ant-modal,.modal.show';
          let count = 0;
          const scan = (doc: DomDocumentLike | null | undefined): void => {
            if (!doc?.querySelectorAll) return;
            for (const el of doc.querySelectorAll(sel)) {
              if (el.getClientRects().length > 0) count += 1;
            }
            for (const fr of doc.querySelectorAll('iframe,frame')) {
              try { if (fr.contentDocument) scan(fr.contentDocument); } catch { /* ignore */ }
            }
          };
          scan((globalThis as unknown as { document: DomDocumentLike }).document);
          return count;
        });
      } catch {
        return 0;
      }
    };
    const beforeModals = isClickOp ? await countVisibleModals() : 0;
    try {
      if (isClickOp) {
        const occ = await node.evaluate((el, fixedSel) => {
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
          const fixedHost = hit.closest ? hit.closest(fixedSel) : null;
          const desc = (n: DomElementLike | null | undefined): string => {
            if (n?.nodeType !== 1) return '';
            const cls = typeof n.className === 'string' && n.className.trim()
              ? '.' + n.className.trim().split(/\s+/).slice(0, 2).join('.')
              : '';
            return (n.tagName || '').toLowerCase() + (n.id ? '#' + n.id : '') + cls;
          };
          if (!fixedHost || fixedHost.contains(domEl)) {
            let cur: DomElementLike | null = hit;
            let overlay: DomElementLike | null = null;
            while (cur && cur.nodeType === 1) {
              if (cur.contains(domEl)) break;
              const pos = win.getComputedStyle(cur).position;
              if (pos === 'fixed' || pos === 'sticky') {
                overlay = cur;
                break;
              }
              cur = cur.parentElement;
            }
            return overlay ? { occluded_by: desc(overlay), has_twin: false, target_text: '' } : null;
          }
          const targetText = (domEl.textContent || '').replace(/\s+/g, ' ').trim();
          const maxDy = Math.max(8, r.height * 0.5);
          let hasTwin = false;
          if (targetText) {
            for (const cand of fixedHost.querySelectorAll('a,button,[role="button"],[lay-event]')) {
              if (!cand.getClientRects().length) continue;
              const ct = (cand.textContent || '').replace(/\s+/g, ' ').trim();
              if (ct !== targetText) continue;
              const cr = cand.getBoundingClientRect();
              const dy = Math.abs((cr.top + cr.height / 2) - (r.top + r.height / 2));
              if (dy <= maxDy) {
                hasTwin = true;
                break;
              }
            }
          }
          return { occluded_by: desc(fixedHost), has_twin: hasTwin, target_text: targetText };
        }, FIXED_OVERLAY_SELECTOR).catch(() => null);

        if (occ?.occluded_by) {
          occludedBy = occ.occluded_by;
          if (occ.has_twin && occ.target_text) {
            const twinHandle = await node.evaluateHandle((el, [fixedSel, targetText]: [string, string]) => {
              const domEl = el as unknown as DomElementLike;
              const doc = domEl.ownerDocument;
              const r = domEl.getBoundingClientRect();
              const hit = doc.elementFromPoint?.(r.left + r.width / 2, r.top + r.height / 2);
              const fixedHost = hit?.closest ? hit.closest(fixedSel) : null;
              if (!fixedHost || fixedHost.contains(domEl)) return null;
              const maxDy = Math.max(8, r.height * 0.5);
              let best: DomElementLike | null = null;
              let bestDy = Infinity;
              for (const cand of fixedHost.querySelectorAll('a,button,[role="button"],[lay-event]')) {
                if (!cand.getClientRects().length) continue;
                const ct = (cand.textContent || '').replace(/\s+/g, ' ').trim();
                if (ct !== targetText) continue;
                const cr = cand.getBoundingClientRect();
                const dy = Math.abs((cr.top + cr.height / 2) - (r.top + r.height / 2));
                if (dy <= maxDy && dy < bestDy) {
                  bestDy = dy;
                  best = cand;
                }
              }
              return best;
            }, [FIXED_OVERLAY_SELECTOR, occ.target_text] as [string, string]).catch(() => null);
            const twinEl = twinHandle?.asElement?.() as ElementHandle | null ?? null;
            if (twinEl) {
              try {
                const describeFn = new Function('el', `return (${DOM_JS})(el.ownerDocument).describe(el);`) as (el: unknown) => { locators?: unknown[] } | null;
                const twinDesc = await twinEl.evaluate(describeFn as unknown as (arg: unknown) => { locators?: unknown[] } | null).catch(() => null);
                if (Array.isArray(twinDesc?.locators) && twinDesc.locators.length > 0) {
                  resolvedLocators = twinDesc.locators;
                }
                if (op === 'dblclick') await twinEl.dblclick();
                else {
                  await twinEl.click();
                }
                resolvedTwin = true;
              } finally {
                await twinHandle?.dispose().catch(() => null);
              }
            } else if (twinHandle) {
              await twinHandle.dispose().catch(() => null);
            }
          }
        }
      }
      if (!resolvedTwin) {
        await scrollTargetIntoView(node);
        if (op === 'fill') await node.fill(String(value ?? ''));
        else if (op === 'press') await node.press(String(value ?? ''));
        else if (op === 'type') await (node as unknown as { pressSequentially: (text: string) => Promise<void> }).pressSequentially(String(value ?? ''));
        else if (op === 'select') await node.selectOption(value as Parameters<ElementHandle['selectOption']>[0]);
        else if (op === 'upload') await node.setInputFiles(value as Parameters<ElementHandle['setInputFiles']>[0]);
        else if (op === 'click') await node.click();
        else if (op === 'dblclick') await node.dblclick();
        else if (op === 'check') await node.check();
        else if (op === 'uncheck') await node.uncheck();
        else if (op === 'hover') await node.hover();
        else if (op === 'focus') await node.focus();
        else {
          await (node as unknown as Record<string, () => Promise<unknown>>)[op]?.();
        }
      }
      if (!isClickOp) return null;
      const afterUrl = this.page?.url?.() || '';
      const afterFrameUrl = targetFrame && !targetFrame.isDetached?.() ? (targetFrame.url?.() || '') : '';
      const afterFrames = this.page?.frames?.().length || 0;
      const afterModals = await countVisibleModals();
      return {
        url_changed: afterUrl !== beforeUrl || (Boolean(beforeFrameUrl) && Boolean(afterFrameUrl) && afterFrameUrl !== beforeFrameUrl),
        frame_count: afterFrames,
        frame_count_changed: afterFrames !== beforeFrames,
        dialog_opened: afterModals > beforeModals,
        modal_detected: afterModals > 0,
        ...(occludedBy ? { occluded_by: occludedBy, resolved_fixed_twin: resolvedTwin } : {}),
        ...(resolvedLocators ? { resolved_locators: resolvedLocators } : {}),
      };
    } catch (error: unknown) {
      if (occludedBy && error && typeof error === 'object') {
        (error as JsonRecord).occluded_by = occludedBy;
      }
      throw error;
    } finally { await node.dispose(); }
  }

  /** The centre of an element in the top viewport, through every frame above it; null when it has no box. */
  async point(locator: unknown): Promise<{ x: number; y: number } | null> {
    const node = await this.element(locator);
    try {
      await scrollTargetIntoView(node);
      const box = await node.boundingBox();
      return box && box.width > 0 && box.height > 0 ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null;
    } finally { await node.dispose(); }
  }

  async image(locator: unknown): Promise<Buffer> {
    const node = await this.element(locator);
    try { return await node.screenshot(); } finally { await node.dispose(); }
  }

  async snapshot(interactive: boolean | SnapshotOptions = true, filterOpts: SnapshotOptions | null = null): Promise<[string, Record<string, SnapshotRef>, JsonRecord]> {
    const opts: SnapshotOptions = typeof interactive === 'object' && interactive !== null
      ? interactive
      : { interactive: Boolean(interactive), ...(filterOpts && typeof filterOpts === 'object' ? filterOpts : {}) };
    const wantInteractive = opts.interactive ?? true;
    const selector = typeof opts.selector === 'string' && opts.selector.trim() ? opts.selector.trim() : null;
    const rows = await this.evaluate<SnapshotRow[]>(DOM_SNAPSHOT_FN, [wantInteractive, selector]);
    const refs: Record<string, SnapshotRef> = {};
    const lines = rows.map((row, idx) => {
      const key = `e${idx + 1}`;
      refs[key] = {
        role: row.role,
        name: row.name,
        locators: row.locators,
        context: structuredClone(this.rec.context ?? []),
        ...(row.occluded ? { occluded: true, occluded_by: row.occluded_by } : {}),
      };
      const kind = row.frame ? 'iframe' : row.shadow ? 'open shadow' : (row.role || row.tag);
      return `- ${kind} "${row.name ?? ''}" [ref=${key}]${row.occluded ? ` [occluded:${row.occluded_by || 'overlay'}]` : ''}`;
    });
    const fullText = lines.join('\n');
    const hasFilter = Boolean(opts.grep)
      || (opts.offset !== undefined && opts.offset !== null)
      || (opts.limit !== undefined && opts.limit !== null);
    if (!hasFilter) {
      const isFull = !selector;
      return [fullText, refs, { full: isFull, partial: !isFull, total_lines: lines.length }];
    }
    const filtered = filterSnapshotLines(fullText, {
      grep: opts.grep ?? null,
      context: opts.context ?? 0,
      offset: opts.offset ?? null,
      limit: opts.limit ?? null,
    }) as unknown as JsonRecord & { snapshot: string };
    const { snapshot: filteredText, ...meta } = filtered;
    return [filteredText, refs, meta];
  }
}
