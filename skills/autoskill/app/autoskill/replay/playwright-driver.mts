// Playwright driver for the shared UI replay loop.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { chromium } from 'playwright-core';
import type { Browser, BrowserContext, ElementHandle, Frame, JSHandle, LaunchOptions, Page, Request } from 'playwright-core';
import {
  chrome,
  displayProblem,
  fromBrowserLoopbackUrl,
  fromBrowserStorageState,
  headed,
  missingChromeMessage,
  QUIET_CHROME_ARGS,
  toBrowserLoopbackUrl,
  toBrowserStorageState,
} from '../browser-config.mts';
import * as browserTemp from '../browser-temp.mts';
import { sleepMs } from '../core/async.mts';
import {
  isSensitiveInputSpec,
  READ_FORM_CONTROL_VALUE_FN,
  READ_SAFE_INPUT_VALUE_FN,
  splitSelectorChain,
  stripOuterQuotes,
  translateChainTestIdSegment as translateTestIdSegment,
} from '../core/target-semantics.mts';
import * as sessions from '../sessions.mts';
import {
  LOCATOR,
  StepError,
  TARGET_AMBIGUOUS,
} from './action-contract.mts';
import { dragBetween } from './drag.mts';
import {
  extractFrameIdentity,
  normalizeFramePath as normalizePathname,
  settleFrame,
  within,
} from './frame-helpers.mts';
import * as ir from './ir.mts';
import {
  buildOccludedError,
  DOM_FOCUS_HINT_FN,
  DOM_JS,
  ensureNodeActionable,
  FRAME_SETTLE_MS,
  FRAME_SETTLE_RESERVE_MS,
  INTERACTION_OCCLUDING_OVERLAY_SELECTOR,
  isElementRenderedVisible,
  isFrameHostVisible,
  MAX_AGGREGATED_TEXT_CHARS,
  queryElements,
  readAggregatedPageText,
  resolveFixedColumnTwin,
  scrollTargetIntoView,
  tryToggleLabelClick,
} from './playwright-driver-dom.mts';
import type {
  DomDocumentLike,
  DomElementLike,
  DomGlobalScope,
  DriverConfig,
  FrameWatch,
  LocatorContextSegment,
  LocatorSpec,
  NetworkEntry,
  PendingDialog,
  PlaywrightTabManager,
  StepLike,
  StorageStateLike,
  TabChangeSpec,
} from './playwright-driver-dom.mts';
import {
  acquireWarmBrowserSlot,
  closeWarmBrowserPool,
  getActiveHandles,
  isWarmPoolEnabled,
  returnWarmBrowserSlot,
  setWarmBrowserPoolEnabled,
  tryStoreWarmBrowserSlot,
} from './playwright-driver-pool.mts';
import type { WarmBrowserSlot } from './playwright-driver-pool.mts';
import { playwrightTabs } from './tabs.mts';

export { closeWarmBrowserPool, DOM_JS, scrollTargetIntoView, setWarmBrowserPoolEnabled };

type NodeActionMethod = (options?: { timeout?: number }) => Promise<void>;

const MAX_DIALOG_HISTORY = 50;

export interface ObservedDialogEvent {
  readonly type: string;
  readonly message: string;
  readonly action: 'accept' | 'dismiss';
  readonly promptText: string | null;
  readonly matched: boolean;
  readonly ts: number;
}

function hasChainedSelector(locator: LocatorSpec): boolean {
  return locator.by === 'css' && typeof locator.value === 'string' && splitSelectorChain(locator.value).length > 1;
}

function toStringSelectorList(raw: unknown): string[] {
  if (typeof raw === 'string') {
    return splitSelectorChain(raw);
  }
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    for (const part of splitSelectorChain(entry)) {
      out.push(part);
    }
  }
  return out;
}

function toScopeHopLocator(rawHop: string): LocatorSpec {
  const trimmed = rawHop.trim();
  if (/^testid=/i.test(trimmed)) {
    return { by: 'testid', value: stripOuterQuotes(trimmed.slice(7)) };
  }
  return { by: 'css', value: trimmed.replace(/^css=/i, '').trim() };
}

function normalizeContextFromScopeFields(locator: LocatorSpec): LocatorContextSegment[] {
  if (Array.isArray(locator.context) && locator.context.length > 0) {
    return [...locator.context];
  }
  const derived: LocatorContextSegment[] = [];
  for (const frameSel of toStringSelectorList(locator.frame_path)) {
    derived.push({ kind: 'frame', locators: [toScopeHopLocator(frameSel)] });
  }
  if (!hasChainedSelector(locator)) {
    for (const shadowSel of toStringSelectorList(locator.shadow_path)) {
      derived.push({ kind: 'shadow', locators: [toScopeHopLocator(shadowSel)] });
    }
  }
  return derived;
}

async function queryChainedInRoot(root: JSHandle, rawSelector: string): Promise<ElementHandle[]> {
  const parts = splitSelectorChain(rawSelector);
  try {
    const result = await root.evaluateHandle((startRoot, segments) => {
      interface ChainNode {
        nodeType?: number;
        tagName?: string;
        textContent?: string | null;
        shadowRoot?: ChainNode | null;
        contentDocument?: ChainNode | null;
        querySelectorAll?: (sel: string) => ArrayLike<ChainNode>;
        getAttribute?: (name: string) => string | null;
        children?: ArrayLike<ChainNode>;
      }
      const norm = (s: unknown): string => String(s ?? '').replace(/\s+/g, ' ').trim();
      const stripQuotes = (s: string): string => {
        if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
          return s.slice(1, -1);
        }
        return s;
      };
      const queryOneScope = (scope: ChainNode, rawSeg: string): ChainNode[] => {
        if (!scope || typeof scope.querySelectorAll !== 'function') return [];
        const seg = rawSeg.replace(/^css=/i, '').trim();
        if (!seg) return [];
        if (seg.startsWith('text=')) {
          const rawNeedle = seg.slice(5).trim();
          const exact = (rawNeedle.startsWith('"') && rawNeedle.endsWith('"')) || (rawNeedle.startsWith("'") && rawNeedle.endsWith("'"));
          const needle = norm(stripQuotes(rawNeedle));
          const all = Array.from(scope.querySelectorAll('*'));
          const hits = (el: ChainNode): boolean => {
            if (/^(SCRIPT|STYLE|NOSCRIPT)$/.test(String(el.tagName || ''))) return false;
            const txt = norm(el.textContent);
            return exact ? txt === needle : txt.includes(needle);
          };
          return all.filter((el) => hits(el) && !Array.from(el.children || []).some((ch) => hits(ch)));
        }
        if (seg.startsWith('testid=')) {
          const id = stripQuotes(seg.slice(7).trim());
          return Array.from(scope.querySelectorAll('*')).filter((el) => el.getAttribute?.('data-testid') === id);
        }
        const hasTextMatch = /^(.*):has-text\((["'])(.*?)\2\)$/.exec(seg);
        if (hasTextMatch) {
          const base = (hasTextMatch[1] || '*').trim() || '*';
          const needle = norm(hasTextMatch[3]).toLowerCase();
          return Array.from(scope.querySelectorAll(base)).filter((el) => norm(el.textContent).toLowerCase().includes(needle));
        }
        return Array.from(scope.querySelectorAll(seg));
      };
      const queryFromNode = (node: ChainNode, seg: string): ChainNode[] => {
        const out: ChainNode[] = [];
        const seen = new Set<ChainNode>();
        const pushUnique = (items: ChainNode[]): void => {
          for (const item of items) {
            if (!seen.has(item)) {
              seen.add(item);
              out.push(item);
            }
          }
        };
        if (node.nodeType === 9 || node.nodeType === 11) {
          pushUnique(queryOneScope(node, seg));
          return out;
        }
        if (node.shadowRoot) {
          pushUnique(queryOneScope(node.shadowRoot, seg));
        }
        pushUnique(queryOneScope(node, seg));
        return out;
      };
      let current: ChainNode[] = [startRoot as ChainNode];
      for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i] ?? '';
        const nextSet = new Set<ChainNode>();
        const next: ChainNode[] = [];
        for (const scope of current) {
          for (const matched of queryFromNode(scope, seg)) {
            if (nextSet.has(matched)) continue;
            nextSet.add(matched);
            if (i < segments.length - 1 && (matched.tagName === 'IFRAME' || matched.tagName === 'FRAME')) {
              try {
                if (matched.contentDocument) {
                  next.push(matched.contentDocument);
                  continue;
                }
              } catch {
                // Cross-origin frame handled by Playwright locator fallback.
              }
            }
            next.push(matched);
          }
        }
        current = next;
        if (!current.length) break;
      }
      return current;
    }, parts);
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
    const message = rawMsg.split(/\r?\n/)[0] ?? rawMsg;
    throw new StepError(LOCATOR, `定位读取失败：${message}`);
  }
}

async function queryViaPlaywrightLocator(frame: Frame, locator: LocatorSpec): Promise<ElementHandle[]> {
  if (!hasChainedSelector(locator) || typeof locator.value !== 'string' || typeof frame.locator !== 'function') {
    return [];
  }
  try {
    const normalized = splitSelectorChain(locator.value).map(translateTestIdSegment).join(' >> ');
    return await frame.locator(normalized).elementHandles();
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const message = rawMsg.split(/\r?\n/)[0] ?? rawMsg;
    throw new StepError(LOCATOR, `定位读取失败：${message}`);
  }
}

async function scrollIntoScrollableAncestors(node: ElementHandle): Promise<boolean> {
  try {
    return Boolean(await node.evaluate((rawEl) => {
      interface ScrollNode {
        nodeType?: number;
        parentElement?: ScrollNode | null;
        getRootNode?: () => { host?: ScrollNode | null } | null;
        ownerDocument?: { defaultView?: { getComputedStyle: (el: ScrollNode) => { overflowX: string; overflowY: string } } | null };
        getBoundingClientRect: () => { top: number; bottom: number; left: number; right: number; width: number; height: number };
        scrollIntoView: (opts?: { block?: string; inline?: string; behavior?: string }) => void;
      }
      const el = rawEl as unknown as ScrollNode;
      const win = el.ownerDocument?.defaultView;
      if (!win) return false;
      const rect = el.getBoundingClientRect();
      if (!rect.width && !rect.height) return false;
      let cur: ScrollNode | null = el.parentElement || el.getRootNode?.()?.host || null;
      let clipped = false;
      while (cur && cur.nodeType === 1) {
        const style = win.getComputedStyle(cur);
        const scrollY = /^(auto|scroll|overlay)$/.test(style.overflowY);
        const scrollX = /^(auto|scroll|overlay)$/.test(style.overflowX);
        if (scrollY || scrollX) {
          const ar = cur.getBoundingClientRect();
          if (
            (scrollY && (rect.top < ar.top || rect.bottom > ar.bottom))
            || (scrollX && (rect.left < ar.left || rect.right > ar.right))
          ) {
            clipped = true;
            break;
          }
        }
        cur = cur.parentElement || cur.getRootNode?.()?.host || null;
      }
      if (clipped) {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        return true;
      }
      return false;
    }));
  } catch {
    return false;
  }
}

async function setFileInputFilesViaFallback(
  context: BrowserContext | null,
  page: Page | null,
  node: ElementHandle,
  files: string[],
): Promise<boolean> {
  const isFileInput = await node.evaluate((el) => {
    const elem = el as {
      tagName?: string;
      getAttribute?: (name: string) => string | null;
      namespaceURI?: string | null;
    } | null;
    if (!elem) return false;
    const isInput = String(elem.tagName || '').toLowerCase() === 'input';
    const isHtmlNs = !elem.namespaceURI || elem.namespaceURI === 'http://www.w3.org/1999/xhtml';
    return isInput && isHtmlNs && String(elem.getAttribute?.('type') || '').toLowerCase() === 'file';
  }).catch(() => false);
  if (!isFileInput) return false;

  if (context && page && typeof context.newCDPSession === 'function') {
    const tempKey = `__autoskillUploadEl_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const tagged = await node.evaluate((el, key) => {
      const topWin = (el as { ownerDocument?: { defaultView?: { top?: Record<string, unknown> | null } | null } }).ownerDocument?.defaultView?.top;
      if (!topWin) return false;
      topWin[key] = el;
      return true;
    }, tempKey).catch(() => false);
    if (tagged) {
      let cdp: Awaited<ReturnType<BrowserContext['newCDPSession']>> | null = null;
      try {
        cdp = await context.newCDPSession(page);
        const evalRes = await cdp.send('Runtime.evaluate', { expression: `globalThis[${JSON.stringify(tempKey)}]` });
        const objectId = evalRes.result?.objectId;
        if (objectId) {
          await cdp.send('DOM.setFileInputFiles', { files, objectId });
          return true;
        }
      } catch {
        // Fall through to DataTransfer fallback for restricted/cross-origin frames.
      } finally {
        await page.evaluate((key) => {
          delete (globalThis as Record<string, unknown>)[key];
        }, tempKey).catch(() => undefined);
        await cdp?.detach().catch(() => undefined);
      }
    }
  }

  const payloads = files.map((filePath) => ({
    name: basename(filePath),
    bytes: Array.from(readFileSync(filePath)),
  }));
  await node.evaluate((el, items) => {
    interface DtLike {
      items: { add(file: unknown): void };
      files: unknown;
    }
    const g = globalThis as unknown as {
      DataTransfer: new () => DtLike;
      File: new (parts: Uint8Array[], name: string) => unknown;
      Event: new (type: string, init?: { bubbles?: boolean }) => unknown;
    };
    const input = el as unknown as {
      files: unknown;
      dispatchEvent: (ev: unknown) => boolean;
    };
    const dt = new g.DataTransfer();
    for (const item of items) {
      dt.items.add(new g.File([new Uint8Array(item.bytes)], item.name));
    }
    input.files = dt.files;
    input.dispatchEvent(new g.Event('input', { bubbles: true }));
    input.dispatchEvent(new g.Event('change', { bubbles: true }));
  }, payloads);
  return true;
}

export class PlaywrightAction {
  page: Page;
  tabs: PlaywrightTabManager;
  change: TabChangeSpec;

  constructor(page: Page, tabs: PlaywrightTabManager, change: TabChangeSpec | null | undefined) {
    this.page = page;
    this.tabs = tabs;
    this.change = change ?? {};
  }

  canSwallow(error: unknown): boolean {
    const err = error as { message?: unknown; name?: unknown } | null | undefined;
    const msg = String(err?.message ?? '');
    if (!msg.includes('Target page, context or browser has been closed') && err?.name !== 'TargetClosedError') {
      return false;
    }
    const closed = (this.change.closed ?? []).map((tab) => this.tabs.known[tab]);
    const active = this.change.active ? this.tabs.known[this.change.active] : undefined;
    const browser = this.page.context().browser();
    return Boolean(
      closed.includes(this.page)
      && this.page.isClosed()
      && browser?.isConnected()
      && active
      && active !== this.page
      && this.page.context().pages().includes(active)
      && !active.isClosed(),
    );
  }
}

export class PlaywrightDriver {
  static name = 'playwright';

  name: string;
  config: DriverConfig;
  allowed: string[];
  timeoutMs: number;
  loadMs: number;
  headless: boolean;
  browser: Browser | null;
  context: BrowserContext | null;
  page: Page | null;
  tabs: PlaywrightTabManager | null;
  blocked: unknown[];
  cancel_requested: (() => boolean) | undefined;
  lastReadTruncated = false;
  lastReadRedacted = false;
  lastReadRedactionReason: string | null = null;
  private _tempFolder: string | null;
  private _pooledSlot: WarmBrowserSlot | null;
  private _borrowedBrowser: boolean;
  private _frameStack: Frame[];
  private _frameWatches: WeakMap<Page, FrameWatch>;
  private _skipAutoFollowTab: boolean;
  private _networkSeq: number;
  private _networkEntries: NetworkEntry[];
  private _inFlightRequests: Set<Request>;
  private _inFlightScripts: Set<Request>;
  private _pageSawAsyncResources: WeakSet<Page>;
  private _trackedPages: WeakSet<Page>;
  private _pendingDialogs: PendingDialog[] = [];
  private _dialogHistory: ObservedDialogEvent[] = [];
  private _unhandledDialogs: ObservedDialogEvent[] = [];
  private _pageCrashed = false;

  declare storage_state: PlaywrightDriver['storageState'];
  declare tab_action: PlaywrightDriver['tabAction'];
  declare sync_tabs: PlaywrightDriver['syncTabs'];
  declare action_scope: PlaywrightDriver['actionScope'];
  declare focus_hint: PlaywrightDriver['focusHint'];

  constructor(config: DriverConfig, headless: boolean | null = null) {
    this.name = 'playwright';
    this.config = config;
    this.allowed = [...(config.allowed_origins ?? [])];
    this.timeoutMs = Math.round(Number(config.timeout_seconds ?? 20) * 1000);
    this.loadMs = Math.round(Number(config.page_load_seconds ?? 90) * 1000);
    this.headless = headless === null ? !headed() : headless;
    this.browser = null;
    this.context = null;
    this.page = null;
    this.tabs = null;
    this.blocked = [];
    this._tempFolder = null;
    this._pooledSlot = null;
    this._borrowedBrowser = false;
    this._frameStack = [];
    this._frameWatches = new WeakMap();
    this._skipAutoFollowTab = false;
    this._networkSeq = 0;
    this._networkEntries = [];
    this._inFlightRequests = new Set();
    this._inFlightScripts = new Set();
    this._pageSawAsyncResources = new WeakSet();
    this._trackedPages = new WeakSet();
  }

  get isPooledBrowser(): boolean {
    return Boolean(this._pooledSlot);
  }

  get dialogHistory(): readonly ObservedDialogEvent[] {
    return this._dialogHistory.map((entry) => ({ ...entry }));
  }

  get unhandledDialogs(): readonly ObservedDialogEvent[] {
    return this._unhandledDialogs.map((entry) => ({ ...entry }));
  }

  private _recordDialogEvent(event: ObservedDialogEvent): void {
    this._dialogHistory.push(event);
    if (this._dialogHistory.length > MAX_DIALOG_HISTORY) {
      this._dialogHistory.splice(0, this._dialogHistory.length - MAX_DIALOG_HISTORY);
    }
    if (!event.matched) {
      this._unhandledDialogs.push(event);
      if (this._unhandledDialogs.length > MAX_DIALOG_HISTORY) {
        this._unhandledDialogs.splice(0, this._unhandledDialogs.length - MAX_DIALOG_HISTORY);
      }
    }
  }

  createContextWorker(): PlaywrightDriver | null {
    if (!this.browser?.isConnected?.()) return null;
    const worker = new PlaywrightDriver(this.config, this.headless);
    worker.browser = this.browser;
    worker._borrowedBrowser = true;
    worker.cancel_requested = this.cancel_requested;
    return worker;
  }

  static async create(config: DriverConfig, headless: boolean | null = null): Promise<PlaywrightDriver> {
    const driver = new PlaywrightDriver(config, headless);
    await driver.launch();
    return driver;
  }

  static async attached(page: Page, config: DriverConfig): Promise<PlaywrightDriver> {
    const driver = new PlaywrightDriver(config, true);
    driver.page = page;
    driver.context = page.context();
    page.setDefaultTimeout(driver.timeoutMs);
    // Do NOT attach a page-level dialog auto-accept listener here: recorder/controller.mts
    // owns the single authoritative context-level 'dialog' listener on attached pages.
    driver._bindPageNetwork(page);
    driver.tabs = (await playwrightTabs(page as unknown as Parameters<typeof playwrightTabs>[0])) as unknown as PlaywrightTabManager;
    driver.blocked = [];
    return driver;
  }

  ensureNetworkTracker(): void {
    if (this.page) this._bindPageNetwork(this.page);
  }

  networkCursor(): number {
    this.ensureNetworkTracker();
    return this._networkSeq;
  }

  responsesSince(seq = 0): NetworkEntry[] {
    return this._networkEntries.filter((entry) => entry.seq > seq);
  }

  inFlightCount(): number {
    return this._inFlightRequests.size;
  }

  _bindPageNetwork(page: Page): void {
    if (!page || this._trackedPages.has(page) || typeof page.on !== 'function') return;
    this._trackedPages.add(page);
    page.on('request', (req) => {
      const rType = req.resourceType?.() || '';
      if (rType === 'script' || rType === 'xhr' || rType === 'fetch') {
        this._pageSawAsyncResources.add(page);
      }
      if (rType === 'script') {
        this._inFlightScripts.add(req);
      } else if (rType === 'xhr' || rType === 'fetch') {
        const headers = req.headers?.() || {};
        if (!String(headers.accept || '').includes('text/event-stream')) {
          this._inFlightRequests.add(req);
        }
      }
    });
    const clearReq = (req: Request): void => {
      this._inFlightRequests.delete(req);
    };
    const clearFinishedReq = (req: Request): void => {
      this._inFlightRequests.delete(req);
      this._inFlightScripts.delete(req);
    };
    page.on('requestfinished', clearFinishedReq);
    page.on('requestfailed', clearFinishedReq);
    page.on('response', async (res) => {
      try {
        const req = res.request();
        clearReq(req);
        const headers = res.headers?.() || {};
        const contentType = String(headers['content-type'] || '').toLowerCase();
        const resourceType = req.resourceType?.() || '';
        const isSse = contentType.includes('text/event-stream');
        const isTextLike = !isSse && (
          contentType.includes('json')
          || contentType.startsWith('text/')
          || resourceType === 'xhr'
          || resourceType === 'fetch'
        );
        const seq = ++this._networkSeq;
        const entry: NetworkEntry = {
          seq,
          url: String(fromBrowserLoopbackUrl(res.url())),
          method: req.method?.() || 'GET',
          resourceType,
          status: res.status(),
          ok: res.ok(),
          contentType,
          bodyText: '',
          json: null,
          timestamp_ms: Date.now(),
        };
        this._networkEntries.push(entry);
        if (this._networkEntries.length > 400) {
          this._networkEntries.splice(0, this._networkEntries.length - 400);
        }
        if (isTextLike) {
          const raw = await within(res.text().catch(() => ''), 3000);
          if (typeof raw === 'string' && raw.length <= 262144) {
            let json: unknown = null;
            const trimmed = raw.trim();
            if (contentType.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
              try { json = JSON.parse(trimmed); } catch { json = null; }
            }
            const idx = this._networkEntries.indexOf(entry);
            if (idx !== -1) {
              this._networkEntries[idx] = { ...entry, bodyText: raw, json };
            }
          }
        }
      } catch {
        // Ignore transient response-observer errors so listeners never trigger unhandled rejections.
      }
    });
  }

  async launch(): Promise<void> {
    const problem = displayProblem(!this.headless);
    if (problem) throw new Error(problem);
    const options: LaunchOptions = {
      headless: this.headless,
      args: [...QUIET_CHROME_ARGS, ...(this.headless ? ['--window-size=1920,1080'] : ['--start-maximized'])],
    };
    const runtime = this.config._execution_runtime;
    const [chosen, ours] = runtime !== undefined && runtime !== null
      ? [runtime.browser ?? null, runtime.fallback_browser ?? null]
      : [chrome() as string | null, chrome({ bundled: true }) as string | null];
    if (!(chosen || ours)) {
      throw new Error(String(missingChromeMessage()));
    }
    const exePath = (chosen || ours) as string;
    options.executablePath = exePath;

    const canUsePool = isWarmPoolEnabled() && this.headless && Boolean(exePath);
    if (canUsePool) {
      const slot = acquireWarmBrowserSlot(exePath);
      if (slot) {
        this.browser = slot.browser;
        this._pooledSlot = slot;
        return;
      }
    }

    const environment: Record<string, string | undefined> = { ...process.env };
    this._tempFolder = (browserTemp.prepare(environment) as string | null) ?? null;
    if (this._tempFolder) {
      options.env = Object.fromEntries(
        Object.entries(environment).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
      );
    }
    const initialHandles = canUsePool ? getActiveHandles() : null;
    const beforeHandles = initialHandles ? new Set(initialHandles) : null;
    try {
      try {
        this.browser = await chromium.launch(options);
      } catch (err) {
        if (!ours || ours === options.executablePath) throw err;
        this.browser = await chromium.launch({ ...options, executablePath: ours });
      }
      if (canUsePool && this.browser) {
        const slot = tryStoreWarmBrowserSlot(this.browser, this._tempFolder, exePath, beforeHandles);
        if (slot) {
          this._tempFolder = null;
          this._pooledSlot = slot;
        }
      }
    } catch (err) {
      browserTemp.release(this._tempFolder);
      this._tempFolder = null;
      throw err;
    }
  }

  async reset(state: StorageStateLike | null = null, { targetUrl = null }: { targetUrl?: string | null } = {}): Promise<void> {
    if (this._pageCrashed) {
      this._pageCrashed = false;
      if (this.context) {
        try {
          await this.context.close();
        } catch {
          // Ignore errors while tearing down a crashed context.
        }
        this.context = null;
      }
      this.page = null;
    } else if (this.context) {
      try {
        await this.context.close();
      } catch {
        // Ignore already-closed context errors when recovering from a dropped browser.
      }
      this.context = null;
    }
    if (!this.browser || (typeof this.browser.isConnected === 'function' && !this.browser.isConnected())) {
      if (this._borrowedBrowser) {
        this.browser = null;
        throw new StepError('browser_crashed', '共享浏览器已断连或崩溃，需由主会话重建');
      }
      try {
        await this.close();
      } catch {
        // Ensure temp profile folder is released before relaunching.
      }
      this.browser = null;
      await this.launch();
    }
    const browser = this.browser;
    if (!browser) throw new Error('浏览器未初始化');
    const resolvedTarget = targetUrl || this.config.base_url;
    let prepared: StorageStateLike | null = state;
    if (state && typeof state === 'object' && typeof resolvedTarget === 'string' && /^https?:\/\//i.test(resolvedTarget)) {
      const parsed = new URL(resolvedTarget);
      const targetOrigin = `${parsed.protocol}//${parsed.host}`;
      const existingOrigins = new Set(
        (state.origins ?? []).filter((entry) => entry && typeof entry === 'object').map((entry) => entry.origin),
      );
      const existingSs = state._session_storage && typeof state._session_storage === 'object'
        ? state._session_storage
        : {};
      if (!existingOrigins.has(targetOrigin) || (Object.keys(existingSs).length && !Object.hasOwn(existingSs, targetOrigin))) {
        prepared = sessions.cloneStateForOrigin(state, resolvedTarget) as StorageStateLike;
      }
    }
    let sessionStorageMap: Record<string, Record<string, string>> | null = null;
    let cleanState: StorageStateLike | null = prepared;
    if (prepared && typeof prepared === 'object' && Object.hasOwn(prepared, '_session_storage')) {
      sessionStorageMap = prepared._session_storage ?? null;
      cleanState = Object.fromEntries(Object.entries(prepared).filter(([k]) => k !== '_session_storage')) as StorageStateLike;
    }
    const mappedCleanState = cleanState
      ? (toBrowserStorageState(cleanState) as Parameters<Browser['newContext']>[0] extends { storageState?: infer S } ? S : never)
      : undefined;
    this.context = await browser.newContext({
      storageState: mappedCleanState,
      ignoreHTTPSErrors: Boolean(ir.ignore_https_errors(this.config, (resolvedTarget ?? null) as unknown as Parameters<typeof ir.ignore_https_errors>[1])),
      viewport: this.headless ? { width: 1920, height: 1080 } : null,
    });
    const mappedSsContainer = sessionStorageMap
      ? (toBrowserStorageState({ _session_storage: sessionStorageMap }) as StorageStateLike)
      : null;
    const mappedSessionStorage = mappedSsContainer?._session_storage ?? null;
    if (mappedSessionStorage && typeof mappedSessionStorage === 'object' && Object.keys(mappedSessionStorage).length) {
      const payload = JSON.stringify(mappedSessionStorage);
      await this.context.addInitScript(
        `(() => {
          const data = ${payload};
          const items = data[window.location.origin];
          if (!items) return;
          for (const [k, v] of Object.entries(items)) {
            if (window.sessionStorage.getItem(k) === null) window.sessionStorage.setItem(k, String(v));
          }
        })();`,
      );
    }
    this._pendingDialogs = [];
    this._dialogHistory = [];
    this._unhandledDialogs = [];
    this.context.on('dialog', (dialog) => {
      const dialogType = String(dialog.type?.() || 'dialog');
      const dialogMessage = String(dialog.message?.() || '');
      const next = this._pendingDialogs.shift();
      if (next) {
        const isDismiss = next.response === 'dismiss';
        const promptText = next.promptText;
        const acceptText = promptText !== null && promptText !== undefined
          ? String(promptText)
          : (dialogType === 'prompt' ? dialog.defaultValue() : undefined);
        this._recordDialogEvent({
          type: dialogType,
          message: dialogMessage,
          action: isDismiss ? 'dismiss' : 'accept',
          promptText: isDismiss ? null : (acceptText ?? null),
          matched: true,
          ts: Date.now(),
        });
        const pending = isDismiss ? dialog.dismiss() : dialog.accept(acceptText);
        pending.catch(() => { /* ignore closed dialog */ });
        return;
      }
      // Never silently auto-accept unexpected alert/confirm/prompt dialogs.
      // Only accept beforeunload so navigation/teardown does not deadlock.
      const fallbackAction: 'accept' | 'dismiss' = dialogType === 'beforeunload' ? 'accept' : 'dismiss';
      this._recordDialogEvent({
        type: dialogType,
        message: dialogMessage,
        action: fallbackAction,
        promptText: null,
        matched: false,
        ts: Date.now(),
      });
      const settled = fallbackAction === 'accept' ? dialog.accept() : dialog.dismiss();
      settled.catch(() => { /* ignore closed dialog */ });
    });
    this.context.on('page', (p) => this._bindPageNetwork(p));
    this.context.setDefaultTimeout(this.timeoutMs);
    this._networkSeq = 0;
    this._networkEntries = [];
    this._inFlightRequests.clear();
    this._inFlightScripts.clear();
    this.page = await this.context.newPage();
    this._bindPageNetwork(this.page);
    if (typeof this.page.on === 'function') {
      this.page.on('crash', () => { this._pageCrashed = true; });
    }
    this.tabs = (await playwrightTabs(this.page as unknown as Parameters<typeof playwrightTabs>[0])) as unknown as PlaywrightTabManager;
    this.blocked = [];
    this._frameStack = [];
    this._skipAutoFollowTab = false;
  }

  async storageState(): Promise<unknown> {
    if (!this.context) throw new Error('浏览器上下文未初始化');
    const state = (await this.context.storageState()) as unknown as StorageStateLike;
    if (this.page) {
      try {
        const captured = await this.page.evaluate(() => {
          const g = globalThis as unknown as DomGlobalScope;
          return {
            origin: g.window.location.origin,
            items: Object.fromEntries(Object.entries(g.window.sessionStorage)),
          };
        });
        if (
          captured
          && typeof captured.origin === 'string'
          && /^https?:\/\//i.test(captured.origin)
          && captured.items
          && typeof captured.items === 'object'
          && Object.keys(captured.items).length
        ) {
          state._session_storage = {
            [captured.origin]: Object.fromEntries(Object.entries(captured.items).map(([k, v]) => [String(k), String(v)])),
          };
        }
      } catch {
        // Ignore cross-origin / closed page errors.
      }
    }
    return fromBrowserStorageState(state);
  }

  async close(): Promise<void> {
    const slot = this._pooledSlot;
    this._pooledSlot = null;
    try {
      this._pendingDialogs = [];
      if (this.context) {
        await this.context.close().catch(() => { /* ignore closed context */ });
        this.context = null;
      }
      this.page = null;
      if (this._borrowedBrowser) {
        this.browser = null;
      } else if (slot) {
        this.browser = null;
        returnWarmBrowserSlot(slot);
      } else if (this.browser) {
        await this.browser.close();
        this.browser = null;
      }
    } finally {
      browserTemp.release(this._tempFolder);
      this._tempFolder = null;
    }
  }

  async tabAction(step: StepLike, timeout: number): Promise<void> {
    if (!this.tabs) throw new Error('标签页管理器未初始化');
    this.page = await this.tabs.action(step, timeout);
    this._bindPageNetwork(this.page);
    this._frameStack = [];
  }

  async syncTabs(change: TabChangeSpec, timeout: number): Promise<void> {
    if (!this.tabs) throw new Error('标签页管理器未初始化');
    this._skipAutoFollowTab = false;
    this.page = await this.tabs.sync(change, timeout);
    this._bindPageNetwork(this.page);
    this._frameStack = [];
  }

  actionScope(step: StepLike | null | undefined): PlaywrightAction {
    if (!this.page || !this.tabs) throw new Error('浏览器页面未初始化');
    this._skipAutoFollowTab = Boolean(step?.tabs);
    return new PlaywrightAction(this.page, this.tabs, step?.tabs);
  }

  private async _settleMainNavigation(page: Page): Promise<void> {
    await page.waitForLoadState('load', { timeout: Math.min(this.loadMs, 5000) }).catch(() => undefined);
    if (!this._pageSawAsyncResources.has(page)) return;
    await page.waitForLoadState('networkidle', { timeout: Math.min(this.loadMs, 3000) }).catch(() => undefined);
  }

  async goto(url: string): Promise<void> {
    const page = this._requirePage();
    this._frameStack = [];
    this._pageSawAsyncResources.delete(page);
    try {
      await page.goto(String(toBrowserLoopbackUrl(url)), { waitUntil: 'domcontentloaded', timeout: this.loadMs });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('ERR_ABORTED')) {
        await page.waitForLoadState('domcontentloaded', { timeout: Math.min(this.loadMs, 5000) }).catch(() => undefined);
        if (page.url() && page.url() !== 'about:blank') {
          await this._settleMainNavigation(page);
          return;
        }
      }
      throw err;
    }
    await this._settleMainNavigation(page);
  }

  async reload(): Promise<void> {
    const page = this._requirePage();
    // Wait for in-flight xhr/fetch mutations to settle before reload aborts them.
    const deadline = Date.now() + Math.min(this.timeoutMs, 8000);
    let quietSince = 0;
    while (Date.now() < deadline) {
      if (this._inFlightRequests.size === 0) {
        if (!quietSince) quietSince = Date.now();
        else if (Date.now() - quietSince >= 250) break;
      } else {
        quietSince = 0;
      }
      await page.waitForTimeout(80);
    }
    this._frameStack = [];
    this._pageSawAsyncResources.delete(page);
    await page.reload({ waitUntil: 'domcontentloaded', timeout: this.loadMs });
    await this._settleMainNavigation(page);
  }

  url(): string {
    return String(fromBrowserLoopbackUrl(this._requirePage().url()));
  }

  title(): Promise<string> {
    return this._requirePage().title();
  }

  async screenshot(filePath: string): Promise<void> {
    const page = this._requirePage();
    const selectors = [
      ...new Set(
        ['input[type=password]', ...(this.config.screenshot_masks ?? [])]
          .filter((css): css is string => typeof css === 'string')
          .map((css) => css.trim())
          .filter(Boolean),
      ),
    ];
    const first = selectors[0] ?? 'input[type=password]';
    let combinedMask = page.locator(first);
    for (const css of selectors.slice(1)) {
      combinedMask = combinedMask.or(page.locator(css));
    }
    await page.screenshot({ path: String(filePath), fullPage: true, mask: [combinedMask] });
  }

  static async _query(root: JSHandle, locator: LocatorSpec): Promise<ElementHandle[]> {
    if (hasChainedSelector(locator) && typeof locator.value === 'string') {
      return queryChainedInRoot(root, locator.value);
    }
    return queryElements(root, locator);
  }

  private _requirePage(): Page {
    if (!this.page) throw new Error('浏览器页面未初始化');
    return this.page;
  }

  _activeFrame(): Frame {
    while (this._frameStack.length && this._frameStack.at(-1)?.isDetached?.()) {
      this._frameStack.pop();
    }
    return this._frameStack.at(-1) ?? this._requirePage().mainFrame();
  }

  _frameWatch(): FrameWatch {
    const page = this._requirePage();
    let watch = this._frameWatches.get(page);
    if (!watch) {
      watch = { settled: new WeakSet(), busy: new WeakSet() };
      this._frameWatches.set(page, watch);
      if (typeof page.on === 'function') {
        page.on('framenavigated', (frame) => {
          watch?.settled.delete(frame);
        });
      }
    }
    return watch;
  }

  async _settleFrames(deadline = performance.now() + this.timeoutMs, only: Frame | null = null): Promise<void> {
    try {
      const page = this.page;
      if (!page || typeof page.frames !== 'function') return;
      const main = page.mainFrame();
      const watch = this._frameWatch();
      const fresh = (only ? [only] : page.frames()).filter((frame) => frame !== main && !frame.isDetached() && !watch.settled.has(frame));
      if (!fresh.length) return;
      const budget = Math.min(FRAME_SETTLE_MS, deadline - performance.now() - FRAME_SETTLE_RESERVE_MS);
      if (budget <= 0) return;
      await Promise.all(
        fresh.map((frame) => settleFrame(
          frame as unknown as Parameters<typeof settleFrame>[0],
          watch as unknown as Parameters<typeof settleFrame>[1],
          budget,
          frame === only,
        )),
      );
    } catch {
      // Best-effort child frame settle.
    }
  }

  async enterFrame(locator: LocatorSpec | null, timeoutMs = 20000, step: StepLike | null = null): Promise<void> {
    const deadline = performance.now() + Math.max(0, Number(timeoutMs) || 0);
    const candidates: LocatorSpec[] = [];
    if (locator) candidates.push(locator);
    for (const item of step?.locators ?? []) {
      if (item !== locator) candidates.push(item);
    }
    const { wantedPath, srcHint, hasIdentity } = extractFrameIdentity(candidates, locator?.frame_url || step?.frame_url || '') as {
      wantedPath: string;
      srcHint: string;
      hasIdentity: boolean;
    };
    while (true) {
      const currentFrame = this._activeFrame();
      if (candidates.length) {
        let root: JSHandle | null = null;
        try {
          root = await currentFrame.evaluateHandle(() => (globalThis as unknown as DomGlobalScope).document);
          for (const cand of candidates) {
            const matches = await PlaywrightDriver._query(root, cand);
            const wanted = cand.nth ?? 0;
            const node = matches.length > wanted ? (matches[wanted] ?? null) : null;
            for (const m of matches) {
              if (m !== node) await m.dispose();
            }
            if (!node) continue;
            try {
              const target = await node.contentFrame();
              if (target && !target.isDetached()) {
                this._frameStack.push(target);
                await this._settleFrames(deadline, target);
                return;
              }
            } finally {
              await node.dispose();
            }
          }
        } catch {
          // Retry until deadline or fall back to mounted child frames.
        } finally {
          if (root) await root.dispose().catch(() => { /* ignore */ });
        }
      }
      const children = currentFrame.childFrames().filter((f) => !f.isDetached());
      const nonBlank = children.filter((f) => {
        const u = f.url();
        return Boolean(u) && !/^about:blank$/i.test(u);
      });
      if (wantedPath || srcHint) {
        const matching = nonBlank.filter((f) => (
          (wantedPath && normalizePathname(f.url()) === wantedPath)
          || (srcHint && f.url().includes(srcHint))
        ));
        let matched: Frame | null = null;
        for (const cand of matching) {
          if (await isFrameHostVisible(cand)) {
            matched = cand;
            break;
          }
        }
        matched = matched || matching[0] || null;
        if (matched) {
          this._frameStack.push(matched);
          await this._settleFrames(deadline, matched);
          return;
        }
      }
      if (!hasIdentity) {
        const visibleNonBlank: Frame[] = [];
        for (const f of nonBlank) {
          if (await isFrameHostVisible(f)) visibleNonBlank.push(f);
        }
        const sole = visibleNonBlank.length === 1 ? (visibleNonBlank[0] ?? null) : (nonBlank.length === 1 ? (nonBlank[0] ?? null) : null);
        if (sole) {
          this._frameStack.push(sole);
          await this._settleFrames(deadline, sole);
          return;
        }
      }
      if (performance.now() >= deadline) {
        throw new StepError(LOCATOR, '找不到目标 iframe');
      }
      await sleepMs(100);
    }
  }

  exitFrame(to = 'top'): void {
    if (to === 'parent' && this._frameStack.length > 0) {
      this._frameStack.pop();
    } else {
      this._frameStack = [];
    }
  }

  private async _resolveFromRoot(
    startFrame: Frame,
    startRoot: JSHandle,
    path: readonly LocatorContextSegment[],
  ): Promise<[Frame, JSHandle]> {
    let frame = startFrame;
    let root = startRoot;
    try {
      for (let i = 0; i < path.length; i += 1) {
        const index = i + 1;
        const segment = path[i];
        if (!segment) continue;
        let node: ElementHandle | null = null;
        for (const candidate of segment.locators) {
          const matches = await PlaywrightDriver._query(root, candidate);
          if (matches.length > 1 && candidate.nth === undefined) {
            for (const match of matches) {
              if (await isElementRenderedVisible(match)) {
                node = match;
                break;
              }
            }
          }
          if (node === null) {
            const wanted = candidate.nth ?? 0;
            node = matches.length > wanted ? (matches[wanted] ?? null) : null;
          }
          for (const match of matches) {
            if (match !== node) await match.dispose();
          }
          if (node !== null) break;
        }
        if (node === null && segment.kind === 'frame') {
          const allFrames = await PlaywrightDriver._query(root, { by: 'css', value: 'iframe,frame' });
          const visFrames: ElementHandle[] = [];
          for (const candFrame of allFrames) {
            if (await isElementRenderedVisible(candFrame)) visFrames.push(candFrame);
          }
          if (segment.frame_url) {
            const wantedPath = normalizePathname(segment.frame_url);
            for (const candFrame of [...visFrames, ...allFrames]) {
              const cf = await candFrame.contentFrame().catch(() => null);
              if (cf && wantedPath && normalizePathname(cf.url()) === wantedPath) {
                node = candFrame;
                break;
              }
            }
          }
          if (node === null && visFrames.length === 1) {
            node = visFrames[0] ?? null;
          }
          for (const candFrame of allFrames) {
            if (candFrame !== node) await candFrame.dispose();
          }
        }
        if (node === null) {
          throw new StepError(LOCATOR, `第 ${index} 层 ${segment.kind} 上下文未找到，不能判断目标元素不存在`);
        }
        let nextRoot: JSHandle;
        try {
          if (segment.kind === 'frame') {
            const contentFrame = await node.contentFrame();
            if (contentFrame === null) {
              throw new StepError(LOCATOR, `第 ${index} 层上下文不是已加载的 iframe`);
            }
            frame = contentFrame;
            nextRoot = await frame.evaluateHandle(() => (globalThis as unknown as DomGlobalScope).document);
          } else {
            nextRoot = await node.evaluateHandle((el) => (el as unknown as DomElementLike).shadowRoot);
            if (await nextRoot.evaluate((r) => r === null)) {
              await nextRoot.dispose();
              throw new StepError(LOCATOR, `第 ${index} 层没有开放的 Shadow DOM；不支持 closed 模式`);
            }
          }
        } finally {
          await node.dispose();
        }
        await root.dispose();
        root = nextRoot;
      }
      return [frame, root];
    } catch (error) {
      await root.dispose();
      if (error instanceof StepError) throw error;
      const name = error instanceof Error ? error.name : 'Error';
      throw new StepError(LOCATOR, `定位上下文读取失败：${name}`);
    }
  }

  async _root(path: readonly LocatorContextSegment[]): Promise<[Frame, JSHandle]> {
    const frame: Frame = path.length === 0 ? this._activeFrame() : this._requirePage().mainFrame();
    let root: JSHandle;
    try {
      root = await frame.evaluateHandle(() => (globalThis as unknown as DomGlobalScope).document);
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';
      throw new StepError(LOCATOR, `定位上下文读取失败：${name}`);
    }
    return this._resolveFromRoot(frame, root, path);
  }

  async _all(locator: LocatorSpec): Promise<ElementHandle[]> {
    const context = normalizeContextFromScopeFields(locator);
    const hasFrameContext = context.some((seg) => seg?.kind === 'frame');
    const hasShadowContext = context.some((seg) => seg?.kind === 'shadow');
    const isChained = hasChainedSelector(locator);
    let savedRootError: StepError | null = null;
    let resolvedContextFrame: Frame | null = null;
    try {
      const [ctxFrame, root] = await this._root(context);
      resolvedContextFrame = ctxFrame;
      try {
        const found = await PlaywrightDriver._query(root, locator);
        if (found.length > 0) return found;
        if (isChained && !hasShadowContext) {
          const pwFound = await queryViaPlaywrightLocator(ctxFrame, locator);
          if (pwFound.length > 0) return pwFound;
        }
      } finally {
        await root.dispose();
      }
    } catch (error) {
      if (error instanceof StepError && (error as { category?: unknown }).category === LOCATOR && context.length > 0) {
        savedRootError = error;
      } else {
        throw error;
      }
    }
    const page = this._requirePage();
    const candidateFrames = hasFrameContext && resolvedContextFrame && !savedRootError
      ? resolvedContextFrame.childFrames()
      : page.frames().filter((f) => f !== page.mainFrame());
    for (const frame of candidateFrames) {
      if (frame.isDetached?.()) continue;
      try {
        const hostEl = await frame.frameElement().catch(() => null);
        if (hostEl) {
          const vis = await isElementRenderedVisible(hostEl);
          await hostEl.dispose().catch(() => null);
          if (!vis) continue;
        }
        const subRoot = await frame.evaluateHandle(() => (globalThis as unknown as DomGlobalScope).document);
        if (context.length > 0 && !hasFrameContext) {
          // Shadow-only context: re-resolve the shadow host inside this child frame instead of leaking light-DOM matches.
          let scopedRoot: JSHandle | null = null;
          try {
            [, scopedRoot] = await this._resolveFromRoot(frame, subRoot, context);
            const found = await PlaywrightDriver._query(scopedRoot, locator);
            if (found.length > 0) return found;
          } catch (subErr) {
            if (!(subErr instanceof StepError && (subErr as { category?: unknown }).category === LOCATOR)) {
              throw subErr;
            }
          } finally {
            if (scopedRoot) await scopedRoot.dispose().catch(() => undefined);
          }
          continue;
        }
        try {
          const found = await PlaywrightDriver._query(subRoot, locator);
          if (found.length > 0) return found;
          if (isChained && !hasShadowContext) {
            const pwFound = await queryViaPlaywrightLocator(frame, locator);
            if (pwFound.length > 0) return pwFound;
          }
        } finally {
          await subRoot.dispose();
        }
      } catch {
        // Ignore detached frames during fallback scan.
      }
    }
    if (savedRootError) throw savedRootError;
    return [];
  }

  private async _filterUnoccludedVisible(visibleNodes: ElementHandle[]): Promise<{
    nodes: ElementHandle[];
    droppedByOverlay: boolean;
  }> {
    if (visibleNodes.length < 2) {
      return { nodes: visibleNodes, droppedByOverlay: false };
    }
    const unoccluded: ElementHandle[] = [];
    let droppedByOverlay = false;
    for (const item of visibleNodes) {
      const coveredByOverlay = await item.evaluate((el, overlaySel) => {
        const domEl = el as unknown as DomElementLike;
        const doc: DomDocumentLike | undefined = domEl.ownerDocument;
        const win = doc?.defaultView;
        if (!win || !doc || typeof doc.elementFromPoint !== 'function') return false;
        const r = domEl.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        if (cx < 0 || cy < 0 || cx >= win.innerWidth || cy >= win.innerHeight) return false;
        const hit = doc.elementFromPoint(cx, cy);
        if (!hit || hit === domEl || domEl.contains(hit) || hit.contains(domEl)) return false;
        return Boolean(hit.closest?.(overlaySel));
      }, INTERACTION_OCCLUDING_OVERLAY_SELECTOR).catch(() => false);
      if (coveredByOverlay) droppedByOverlay = true;
      else {
        unoccluded.push(item);
      }
    }
    if (droppedByOverlay && unoccluded.length >= 1) {
      return { nodes: unoccluded, droppedByOverlay: true };
    }
    return { nodes: visibleNodes, droppedByOverlay: false };
  }

  async visibleCount(locator: LocatorSpec): Promise<number> {
    const found = await this._all(locator);
    try {
      const visibleNodes: ElementHandle[] = [];
      for (const node of found) {
        if (await isElementRenderedVisible(node)) visibleNodes.push(node);
      }
      const { nodes } = await this._filterUnoccludedVisible(visibleNodes);
      return nodes.length;
    } finally {
      for (const node of found) {
        await node.dispose();
      }
    }
  }

  async _one(locator: LocatorSpec, { requireUnique = false }: { requireUnique?: boolean } = {}): Promise<ElementHandle> {
    const found = await this._all(locator);
    const hasExplicitNth = Object.hasOwn(locator, 'nth') && locator.nth !== undefined && locator.nth !== null;
    if (requireUnique && !hasExplicitNth && found.length > 1) {
      const visibleNodes: ElementHandle[] = [];
      for (const item of found) {
        if (await isElementRenderedVisible(item)) visibleNodes.push(item);
      }
      if (visibleNodes.length >= 2) {
        const { nodes: activeVisible } = await this._filterUnoccludedVisible(visibleNodes);
        if (activeVisible.length === 1 && activeVisible[0]) {
          const chosen = activeVisible[0];
          for (const item of found) {
            if (item !== chosen) await item.dispose();
          }
          return chosen;
        }
        for (const item of found) {
          await item.dispose();
        }
        throw new StepError(
          TARGET_AMBIGUOUS,
          `目标不唯一（target_ambiguous）：定位器「${ir.describe_locator(locator)}」匹配到 ${activeVisible.length} 个可见可交互元素，拒绝盲点操作`,
        );
      }
      if (visibleNodes.length === 1 && visibleNodes[0]) {
        const chosen = visibleNodes[0];
        for (const item of found) {
          if (item !== chosen) await item.dispose();
        }
        return chosen;
      }
    }
    const index = locator.nth ?? 0;
    const node = found.length > index ? (found[index] ?? null) : null;
    for (const item of found) {
      if (item !== node) await item.dispose();
    }
    if (node === null) {
      throw new StepError(LOCATOR, `页面上找不到：${ir.describe_locator(locator)}`);
    }
    return node;
  }

  async count(locator: LocatorSpec): Promise<number> {
    const found = await this._all(locator);
    try {
      return found.length;
    } finally {
      for (const node of found) {
        await node.dispose();
      }
    }
  }

  async read(locator: LocatorSpec, what: string, arg: string | null = null): Promise<unknown> {
    this.lastReadTruncated = false;
    this.lastReadRedacted = false;
    this.lastReadRedactionReason = null;
    if (
      what === 'text'
      && !locator.context?.length
      && locator.by === 'css'
      && /^(body|html)$/i.test(String(locator.value || '').trim())
    ) {
      const { text, truncated } = await readAggregatedPageText(this._requirePage());
      this.lastReadTruncated = truncated;
      if (truncated) {
        console.warn(`[playwright-driver] read(text) truncated at ${MAX_AGGREGATED_TEXT_CHARS} chars`);
      }
      if (text !== null) return text;
    }
    const node = await this._one(locator);
    try {
      if (what === 'visible') return await node.isVisible();
      if (what === 'checked') return await node.isChecked();
      if (what === 'enabled') return await node.isEnabled();
      if (what === 'attribute') return await node.getAttribute(String(arg ?? ''));
      if (what === 'value' || what === 'text') {
        const meta = await node.evaluate((el: unknown) => {
          const elem = el as {
            tagName?: string;
            type?: string;
            autocomplete?: string;
            getAttribute?: (name: string) => string | null;
          } | null;
          return {
            tagName: elem?.tagName ?? '',
            type: elem?.type ?? '',
            autocomplete: elem?.getAttribute?.('autocomplete') || elem?.autocomplete || '',
          };
        }).catch(() => null);
        if (meta && isSensitiveInputSpec(meta)) {
          this.lastReadRedacted = true;
          this.lastReadRedactionReason = 'sensitive_input_redacted';
          return '';
        }
      }
      if (what === 'value') return await node.evaluate(READ_SAFE_INPUT_VALUE_FN as unknown as (el: unknown) => unknown);
      return await node.evaluate(READ_FORM_CONTROL_VALUE_FN as unknown as (el: unknown) => unknown);
    } finally {
      await node.dispose();
    }
  }

  async image(locator: LocatorSpec): Promise<Buffer> {
    const node = await this._one(locator);
    try {
      return await node.screenshot();
    } finally {
      await node.dispose();
    }
  }

  async _ensureActionable(node: ElementHandle, op: string, deadline: number): Promise<void> {
    await scrollIntoScrollableAncestors(node);
    try {
      return await ensureNodeActionable(this.page, node, op, deadline);
    } catch (error) {
      const errObj = error as { category?: unknown; blocker?: unknown } | null | undefined;
      if (errObj?.category !== 'target_occluded') throw error;
      const blocker = String(errObj.blocker || '').toLowerCase();
      if (blocker && blocker !== 'body' && blocker !== 'html') throw error;
      const scrolled = (await scrollIntoScrollableAncestors(node))
        || (await node.scrollIntoViewIfNeeded().then(() => true).catch(() => false));
      if (!scrolled) throw error;
      return ensureNodeActionable(this.page, node, op, deadline);
    }
  }

  async _executeNodeAction(node: ElementHandle, op: string, value: unknown, deadline: number): Promise<void> {
    if (op === 'drag') {
      const target = await this._one(value as LocatorSpec, { requireUnique: true });
      try {
        await this._ensureActionable(target, op, deadline);
        await dragBetween(this._requirePage(), node, target);
      } finally {
        await target.dispose();
      }
      return;
    }
    if (op === 'fill') {
      await node.fill(String(value ?? ''));
      return;
    }
    if (op === 'type') {
      const text = String(value ?? '');
      const elWithType = node as unknown as {
        pressSequentially?: (t: string) => Promise<void>;
        type?: (t: string) => Promise<void>;
      };
      if (typeof elWithType.pressSequentially === 'function') {
        await elWithType.pressSequentially(text);
      } else if (typeof elWithType.type === 'function') {
        await elWithType.type(text);
      } else {
        await node.focus();
        await this._requirePage().keyboard.type(text);
      }
      return;
    }
    if (op === 'select') {
      await node.selectOption(value as Parameters<ElementHandle['selectOption']>[0]);
      return;
    }
    if (op === 'upload') {
      try {
        await node.setInputFiles(value as Parameters<ElementHandle['setInputFiles']>[0]);
        return;
      } catch (uploadErr) {
        const msg = uploadErr instanceof Error ? uploadErr.message : String(uploadErr);
        const fileList = Array.isArray(value)
          ? value.filter((item): item is string => typeof item === 'string')
          : (typeof value === 'string' ? [value] : []);
        if (/Node is not an HTMLInputElement/i.test(msg) && fileList.length > 0) {
          const handled = await setFileInputFilesViaFallback(this.context, this.page, node, fileList);
          if (handled) return;
        }
        throw uploadErr;
      }
    }
    const method = (node as unknown as Record<string, unknown>)[op];
    if (typeof method !== 'function') {
      throw new Error(`不支持的动作：${op}`);
    }
    const remainingMs = Math.max(1, Math.ceil(deadline - performance.now()));
    const isToggleOp = ['click', 'check', 'uncheck'].includes(op);
    const timeout = remainingMs;
    try {
      await (method as NodeActionMethod).call(node, { timeout });
    } catch (actErr) {
      const errMsg = (actErr instanceof Error ? actErr.message : String(actErr ?? '')).toLowerCase();
      if (errMsg.includes('waiting for scheduled navigations to finish')) {
        await this.page?.waitForLoadState?.('domcontentloaded', { timeout: 5000 }).catch(() => undefined);
        return;
      }
      if (errMsg.includes('intercepts pointer events') || errMsg.includes('subtree intercepts')) {
        throw await buildOccludedError(
          this.page,
          node,
          '',
          '目标被遮挡（target_occluded）：指针事件被上层遮罩或弹窗拦截',
        );
      }
      if (!isToggleOp) throw actErr;
      const handled = await tryToggleLabelClick(node, op);
      if (!handled) throw actErr;
    }
  }

  async _adoptPopupIfOpened(watchPopup: boolean, succeeded: boolean, openedPage: Page | null, actionPage: Page): Promise<void> {
    if (watchPopup && succeeded && openedPage && !openedPage.isClosed()) {
      this._bindPageNetwork(openedPage);
      await openedPage.waitForLoadState('domcontentloaded', { timeout: Math.min(this.loadMs, 15000) }).catch(() => { /* ignore */ });
      if (!openedPage.isClosed()) {
        this.page = openedPage;
        if (typeof openedPage.on === 'function') {
          openedPage.on('crash', () => { this._pageCrashed = true; });
        }
        this._frameStack = [];
        if (this.tabs?.known) {
          const existing = Object.values(this.tabs.known).includes(openedPage);
          if (!existing) {
            let nextId = Object.keys(this.tabs.known).length + 1;
            while (Object.hasOwn(this.tabs.known, `t${nextId}`)) {
              nextId += 1;
            }
            this.tabs.known[`t${nextId}`] = openedPage;
          }
          this.tabs.current = openedPage;
        }
      }
    } else if (watchPopup && succeeded && actionPage.isClosed()) {
      const opener = await actionPage.opener();
      if (opener && !opener.isClosed()) {
        this.page = opener;
        this._bindPageNetwork(opener);
        this._frameStack = [];
        if (this.tabs) this.tabs.current = opener;
      }
    }
  }

  async act(locator: LocatorSpec, op: string, value: unknown, deadline = performance.now() + this.timeoutMs): Promise<void> {
    const skipAutoFollow = this._skipAutoFollowTab;
    this._skipAutoFollowTab = false;
    const watchPopup = !skipAutoFollow && (op === 'click' || op === 'dblclick') && Boolean(this.context);
    const actionPage = this._requirePage();
    let openedPage: Page | null = null;
    let resolvePopup: ((page: Page | null) => void) | null = null;
    const onPage = (page: Page): void => {
      if (!openedPage && page !== this.page) {
        openedPage = page;
        if (resolvePopup) resolvePopup(page);
      }
    };
    await this._settleFrames(deadline);
    const node = await this._one(locator, { requireUnique: true });
    let twinNode: ElementHandle | null = null;
    let succeeded = false;
    if (watchPopup && this.context) this.context.on('page', onPage);
    try {
      if (['click', 'dblclick', 'hover', 'check', 'uncheck'].includes(op)) {
        twinNode = await resolveFixedColumnTwin(node);
      }
      const activeNode = twinNode || node;
      await this._ensureActionable(activeNode, op, deadline);
      await this._executeNodeAction(activeNode, op, value, deadline);
      succeeded = true;
    } finally {
      if (twinNode) await twinNode.dispose().catch(() => null);
      await node.dispose();
      if (watchPopup && this.context) {
        if (succeeded && !openedPage) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await new Promise<Page | null>((resolve) => {
            resolvePopup = resolve;
            timer = setTimeout(() => resolve(null), 300);
          });
          clearTimeout(timer);
          resolvePopup = null;
        }
        this.context.off('page', onPage);
      }
    }
    await this._adoptPopupIfOpened(watchPopup, succeeded, openedPage, actionPage);
  }

  async focusHint(): Promise<unknown> {
    try {
      return await this._requirePage().evaluate(DOM_FOCUS_HINT_FN);
    } catch {
      return null;
    }
  }

  handleDialog(response: string, promptText: string | null = null): void {
    this._pendingDialogs.push({ response, promptText });
  }

  async press(locator: LocatorSpec | null, key: string): Promise<void> {
    await this._settleFrames();
    if (locator) {
      const node = await this._one(locator, { requireUnique: true });
      try {
        await this._ensureActionable(node, 'press', performance.now() + this.timeoutMs);
        await node.press(key);
      } finally {
        await node.dispose();
      }
    } else {
      await this._requirePage().keyboard.press(key);
    }
  }
}

PlaywrightDriver.prototype.storage_state = PlaywrightDriver.prototype.storageState;
PlaywrightDriver.prototype.tab_action = PlaywrightDriver.prototype.tabAction;
PlaywrightDriver.prototype.sync_tabs = PlaywrightDriver.prototype.syncTabs;
PlaywrightDriver.prototype.action_scope = PlaywrightDriver.prototype.actionScope;
PlaywrightDriver.prototype.focus_hint = PlaywrightDriver.prototype.focusHint;
