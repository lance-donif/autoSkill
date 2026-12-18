import { dragBetween } from './drag.mjs';
// Playwright driver for the shared UI replay loop.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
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
} from '../browser-config.mjs';
import * as browserTemp from '../browser-temp.mjs';
import * as sessions from '../sessions.mjs';
import {
  LOCATOR,
  StepError,
  TARGET_AMBIGUOUS,
  TARGET_NOT_ACTIONABLE,
  TARGET_OCCLUDED,
} from './action-contract.mjs';
import * as ir from './ir.mjs';
import { playwrightTabs } from './tabs.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DOM_JS = readFileSync(join(THIS_DIR, 'dom.js'), 'utf-8');
const DOM_FIND_FN = new Function('root', 'locator', `return (${DOM_JS})(root).find(locator);`);
const DOM_FOCUS_HINT_FN = new Function(`return (${DOM_JS})().focusHint();`);
const DOM_MASK_OWNER_FN = new Function('el', `const doc = el?.ownerDocument || document; return (${DOM_JS})(doc).maskOwner();`);
const FIXED_OVERLAY_SELECTOR = '.layui-table-fixed-r,.layui-table-fixed-l,.el-table__fixed-right,.el-table__fixed,.ant-table-cell-fix-right,.ant-table-cell-fix-left';

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const FRAME_SETTLE_MS = 10000;
const FRAME_SETTLE_RESERVE_MS = 3000;
const FRAME_COMMIT_MS = 2000;
const FRAME_IDLE_MS = 5000;
const ACTIONABILITY_BUDGET_MS = 3500;

function within(promise, ms) {
  let timer = null;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

async function frameHostState(frame) {
  let host = null;
  try {
    host = await frame.frameElement();
    return await host.evaluate((el) => {
      const src = (el.getAttribute('src') || '').trim();
      return {
        shown: el.getClientRects().length > 0,
        named: Boolean(src) && !/^(about:|javascript:)/i.test(src) && el.getAttribute('loading') !== 'lazy',
      };
    });
  } catch {
    return null;
  } finally {
    if (host) await host.dispose().catch(() => { /* ignore */ });
  }
}

async function isFrameHostVisible(frame) {
  let cur = frame;
  while (cur && typeof cur.parentFrame === 'function' && cur.parentFrame()) {
    const state = await frameHostState(cur);
    if (state && !state.shown) return false;
    cur = cur.parentFrame();
  }
  return true;
}

async function settleFrame(frame, watch, budgetMs, entered = false) {
  const until = performance.now() + budgetMs;
  const left = () => Math.max(1, Math.ceil(until - performance.now()));
  const host = (await within(frameHostState(frame), Math.min(left(), FRAME_COMMIT_MS))) ?? { shown: true, named: false };
  if (!host.shown && !entered) return;
  try {
    const blank = () => !frame.url() || /^about:blank$/i.test(frame.url());
    const commitBy = performance.now() + Math.min(budgetMs, FRAME_COMMIT_MS);
    while (host.named && blank() && !frame.isDetached() && performance.now() < commitBy) await sleepMs(50);
    await frame.waitForLoadState('load', { timeout: left() });
    if (!watch.busy.has(frame)) {
      try {
        await frame.waitForLoadState('networkidle', { timeout: Math.min(left(), FRAME_IDLE_MS) });
      } catch {
        watch.busy.add(frame);
      }
    }
  } catch {
    // Frame did not settle in budget; action reports page state directly.
  }
  if (!frame.isDetached()) watch.settled.add(frame);
}

function normalizePathname(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    return (new URL(trimmed, 'http://localhost/').pathname || '').replace(/\/+$/, '');
  } catch {
    return trimmed.split(/[?#]/)[0].replace(/\/+$/, '');
  }
}

function extractFrameIdentity(candidates, explicitFrameUrl = '') {
  let frameUrl = String(explicitFrameUrl || '').trim();
  let srcHint = '';
  let hasIdentity = Boolean(frameUrl);
  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object') continue;
    if (!frameUrl && typeof cand.frame_url === 'string' && cand.frame_url.trim()) {
      frameUrl = cand.frame_url.trim();
      hasIdentity = true;
    }
    const val = String(cand.value || '');
    if (cand.by === 'testid') {
      hasIdentity = true;
      continue;
    }
    if (!srcHint) {
      const match = val.match(/(?:@src|\[src[*^$]?)[\s]*(?:=|,)[\s]*['"]([^'"]+)['"]/i);
      if (match?.[1]) srcHint = match[1].trim();
    }
    if (/(?:iframe|frame)\[[^\]]*(?:@src|@id|@name|@data-testid)|(?:iframe|frame)(?:#|\[(?:src|id|name|data-testid))/i.test(val)) {
      hasIdentity = true;
    }
  }
  const wantedPath = normalizePathname(frameUrl || srcHint);
  return { wantedPath, srcHint, hasIdentity: hasIdentity || Boolean(wantedPath) };
}

const SCROLL_INTO_VIEW_FN = (el) => {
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
    const related = (a, b) => {
      if (!a || !b) return true;
      if (a === b || a.contains(b) || b.contains(a)) return true;
      let cur = a;
      while (cur) {
        const r = cur.getRootNode?.();
        if (!r?.host) break;
        cur = r.host;
        if (cur === b || cur.contains(b) || b.contains(cur)) return true;
      }
      return false;
    };
    if (hit && !related(el, hit)) {
      let cur = hit;
      while (cur && cur.nodeType === 1) {
        const pos = win ? win.getComputedStyle(cur).position : '';
        if (pos === 'fixed' || pos === 'sticky') {
          covered = true;
          break;
        }
        cur = cur.parentElement || (cur.getRootNode?.().host) || null;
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

export const SCROLL_INTO_VIEW_JS = SCROLL_INTO_VIEW_FN.toString();

export async function scrollTargetIntoView(node) {
  try {
    return Boolean(await node.evaluate(SCROLL_INTO_VIEW_FN));
  } catch {
    return false;
  }
}

const INSPECT_ACTIONABILITY_FN = (el, actionOp) => {
  const doc = el.ownerDocument || document;
  const win = doc.defaultView || window;
  if (el.matches?.(':disabled') || el.getAttribute('aria-disabled') === 'true' || el.closest?.('fieldset[disabled]')) {
    return { state: 'disabled', detail: '元素处于禁用状态' };
  }
  if (actionOp === 'upload') return { state: 'ok' };

  const isToggleInput = el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
  const isRoleToggle = ['checkbox', 'radio', 'switch'].includes(el.getAttribute('role') || '');
  const isToggle = isToggleInput || isRoleToggle;
  const labelEl = isToggle
    ? ((el.id && doc.querySelector(`label[for="${win.CSS?.escape ? win.CSS.escape(el.id) : el.id}"]`))
      || el.closest('label, .ant-checkbox-wrapper, .el-checkbox, .ant-radio-wrapper, .el-radio, [role="checkbox"], [role="switch"]'))
    : null;

  const elStyle = win.getComputedStyle(el);
  const elRect = el.getBoundingClientRect();
  const elDirectlyVisible = (elRect.width > 0 && elRect.height > 0)
    && elStyle.display !== 'none'
    && elStyle.visibility !== 'hidden'
    && Number(elStyle.opacity) > 0;

  const hitHost = (!elDirectlyVisible && labelEl) ? labelEl : el;
  const hostStyle = win.getComputedStyle(hitHost);
  const rect = hitHost.getBoundingClientRect();
  const clientRects = Array.from(hitHost.getClientRects?.() || []).filter((r) => r.width > 0 && r.height > 0);
  const sampleRect = clientRects.length > 1 ? clientRects[0] : rect;
  const vw = win.innerWidth || doc.documentElement?.clientWidth || 0;
  const vh = win.innerHeight || doc.documentElement?.clientHeight || 0;
  // Oversized targets cannot fit after scrolling. Hit-test their visible portion.
  const midpoint = (start, size, limit) => limit > 0 && size > limit
    ? (Math.max(0, start) + Math.min(limit, start + size)) / 2
    : start + size / 2;
  const cx = midpoint(sampleRect.left, sampleRect.width, vw);
  const cy = midpoint(sampleRect.top, sampleRect.height, vh);
  const canHover = rect.width > 0 && rect.height > 0 && hostStyle.display !== 'none'
    && (vw <= 0 || vh <= 0 || (cx >= 0 && cy >= 0 && cx < vw && cy < vh));
  if (
    rect.width <= 0
    || rect.height <= 0
    || hostStyle.display === 'none'
    || hostStyle.visibility === 'hidden'
    || Number(hostStyle.opacity) === 0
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
  const associatedLabel = hit?.closest?.('label');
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

async function isElementRenderedVisible(node) {
  try {
    return await node.evaluate((el) => {
      if (el.tagName === 'OPTION') return true;
      const style = (el.ownerDocument?.defaultView || window).getComputedStyle(el);
      return el.getClientRects().length > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    });
  } catch {
    return false;
  }
}

export class PlaywrightAction {
  constructor(page, tabs, change) {
    this.page = page;
    this.tabs = tabs;
    this.change = change ?? {};
  }

  canSwallow(error) {
    const msg = String(error?.message ?? '');
    if (!msg.includes('Target page, context or browser has been closed') && error?.name !== 'TargetClosedError') {
      return false;
    }
    const closed = (this.change.closed ?? []).map((tab) => this.tabs.known[tab]);
    const active = this.tabs.known[this.change.active];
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

const MAX_WARM_BROWSERS = 6;
const WARM_BROWSER_IDLE_MS = 45_000;
let warmPoolEnabled = process.env.AUTOSKILL_WARM_BROWSER_POOL !== '0';
const warmHeadlessSlots = [];
let warmReapTimer = null;
let warmPoolExitHooked = false;

function setSlotHandlesRef(slot, shouldRef) {
  if (!Array.isArray(slot?.handles)) return;
  for (const h of slot.handles) {
    try {
      if (shouldRef) h.ref?.();
      else h.unref?.();
    } catch { /* ignore handle errors */ }
  }
}

function releaseWarmSlot(slot) {
  const idx = warmHeadlessSlots.indexOf(slot);
  if (idx >= 0) warmHeadlessSlots.splice(idx, 1);
  if (slot.tempFolder) {
    const folder = slot.tempFolder;
    slot.tempFolder = null;
    browserTemp.release(folder);
  }
}

function ensureWarmPoolExitHooks() {
  if (warmPoolExitHooked) return;
  warmPoolExitHooked = true;
  process.on('beforeExit', () => {
    if (warmHeadlessSlots.some((s) => !s.busy)) {
      void closeWarmBrowserPool();
    }
  });
  process.once('exit', () => {
    for (const slot of warmHeadlessSlots.splice(0, warmHeadlessSlots.length)) {
      if (slot.tempFolder) {
        const folder = slot.tempFolder;
        slot.tempFolder = null;
        browserTemp.release(folder);
      }
    }
  });
}

function scheduleWarmPoolReap() {
  if (warmReapTimer) {
    clearTimeout(warmReapTimer);
    warmReapTimer = null;
  }
  if (!warmHeadlessSlots.some((s) => !s.busy)) return;
  warmReapTimer = setTimeout(() => {
    warmReapTimer = null;
    const cutoff = Date.now() - WARM_BROWSER_IDLE_MS;
    for (let i = warmHeadlessSlots.length - 1; i >= 0; i -= 1) {
      const slot = warmHeadlessSlots[i];
      if (!slot.busy && (slot.lastUsed <= cutoff || !slot.browser?.isConnected?.())) {
        setSlotHandlesRef(slot, true);
        releaseWarmSlot(slot);
        slot.browser?.close?.().catch(() => { /* ignore */ });
      }
    }
    if (warmHeadlessSlots.some((s) => !s.busy)) scheduleWarmPoolReap();
  }, 15_000);
  warmReapTimer.unref?.();
}

export function setWarmBrowserPoolEnabled(enabled) {
  warmPoolEnabled = Boolean(enabled);
}

export async function closeWarmBrowserPool() {
  if (warmReapTimer) {
    clearTimeout(warmReapTimer);
    warmReapTimer = null;
  }
  const draining = warmHeadlessSlots.splice(0, warmHeadlessSlots.length);
  await Promise.all(
    draining.map(async (slot) => {
      slot.busy = true;
      setSlotHandlesRef(slot, true);
      await slot.browser?.close?.().catch(() => { /* ignore */ });
      if (slot.tempFolder) {
        const folder = slot.tempFolder;
        slot.tempFolder = null;
        browserTemp.release(folder);
      }
    }),
  );
}

export class PlaywrightDriver {
  static name = 'playwright';

  constructor(config, headless = null) {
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
    this._trackedPages = new WeakSet();
  }

  get isPooledBrowser() {
    return Boolean(this._pooledSlot);
  }

  createContextWorker() {
    if (!this.browser?.isConnected?.()) return null;
    const worker = new PlaywrightDriver(this.config, this.headless);
    worker.browser = this.browser;
    worker._borrowedBrowser = true;
    worker.cancel_requested = this.cancel_requested;
    return worker;
  }

  static async create(config, headless = null) {
    const driver = new PlaywrightDriver(config, headless);
    await driver.launch();
    return driver;
  }

  static async attached(page, config) {
    const driver = new PlaywrightDriver(config, true);
    driver.page = page;
    driver.context = page.context();
    page.setDefaultTimeout(driver.timeoutMs);
    page.on('dialog', (dialog) => {
      dialog.accept().catch(() => { /* ignore */ });
    });
    driver._bindPageNetwork(page);
    driver.tabs = await playwrightTabs(page);
    driver.blocked = [];
    return driver;
  }

  ensureNetworkTracker() {
    if (this.page) this._bindPageNetwork(this.page);
  }

  networkCursor() {
    this.ensureNetworkTracker();
    return this._networkSeq;
  }

  responsesSince(seq = 0) {
    return this._networkEntries.filter((entry) => entry.seq > seq);
  }

  inFlightCount() {
    return this._inFlightRequests.size;
  }

  _bindPageNetwork(page) {
    if (!page || this._trackedPages.has(page) || typeof page.on !== 'function') return;
    this._trackedPages.add(page);
    page.on('request', (req) => {
      const rType = req.resourceType?.() || '';
      if (rType === 'xhr' || rType === 'fetch') {
        const headers = req.headers?.() || {};
        if (!String(headers.accept || '').includes('text/event-stream')) {
          this._inFlightRequests.add(req);
        }
      }
    });
    const clearReq = (req) => { this._inFlightRequests.delete(req); };
    page.on('requestfinished', clearReq);
    page.on('requestfailed', clearReq);
    page.on('response', async (res) => {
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
      let bodyText = '';
      let json = null;
      if (isTextLike) {
        const raw = await within(res.text().catch(() => ''), 3000);
        if (typeof raw === 'string' && raw.length <= 262144) {
          bodyText = raw;
          const trimmed = raw.trim();
          if (contentType.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try { json = JSON.parse(trimmed); } catch { json = null; }
          }
        }
      }
      this._networkSeq += 1;
      this._networkEntries.push({
        seq: this._networkSeq,
        url: fromBrowserLoopbackUrl(res.url()),
        method: req.method?.() || 'GET',
        resourceType,
        status: res.status(),
        ok: res.ok(),
        contentType,
        bodyText,
        json,
        timestamp_ms: Date.now(),
      });
      if (this._networkEntries.length > 400) {
        this._networkEntries.splice(0, this._networkEntries.length - 400);
      }
    });
  }

  async launch() {
    const problem = displayProblem(!this.headless);
    if (problem) throw new Error(problem);
    const options = {
      headless: this.headless,
      args: [...QUIET_CHROME_ARGS, ...(this.headless ? ['--window-size=1920,1080'] : ['--start-maximized'])],
    };
    const runtime = this.config._execution_runtime;
    const [chosen, ours] = runtime !== undefined && runtime !== null
      ? [runtime.browser, runtime.fallback_browser]
      : [chrome(), chrome({ bundled: true })];
    if (!(chosen || ours)) {
      throw new Error(missingChromeMessage());
    }
    const exePath = chosen || ours;
    options.executablePath = exePath;

    const canUsePool = warmPoolEnabled && this.headless && Boolean(exePath);
    if (canUsePool) {
      for (let i = warmHeadlessSlots.length - 1; i >= 0; i -= 1) {
        const slot = warmHeadlessSlots[i];
        if (!slot.browser?.isConnected?.()) {
          warmHeadlessSlots.splice(i, 1);
          browserTemp.release(slot.tempFolder);
          continue;
        }
        if (!slot.busy && slot.executablePath === exePath) {
          slot.busy = true;
          slot.lastUsed = Date.now();
          setSlotHandlesRef(slot, true);
          this.browser = slot.browser;
          this._pooledSlot = slot;
          return;
        }
      }
    }

    const environment = { ...process.env };
    this._tempFolder = browserTemp.prepare(environment);
    if (this._tempFolder) options.env = environment;
    const beforeHandles = canUsePool && typeof process._getActiveHandles === 'function'
      ? new Set(process._getActiveHandles())
      : null;
    try {
      try {
        this.browser = await chromium.launch(options);
      } catch (err) {
        if (!ours || ours === options.executablePath) throw err;
        this.browser = await chromium.launch({ ...options, executablePath: ours });
      }
      if (canUsePool && warmHeadlessSlots.length < MAX_WARM_BROWSERS) {
        ensureWarmPoolExitHooks();
        const ownedHandles = beforeHandles && typeof process._getActiveHandles === 'function'
          ? process._getActiveHandles().filter((h) => !beforeHandles.has(h) && typeof h?.unref === 'function')
          : [];
        const slot = {
          browser: this.browser,
          tempFolder: this._tempFolder,
          executablePath: exePath,
          handles: ownedHandles,
          busy: true,
          lastUsed: Date.now(),
        };
        this._tempFolder = null;
        this._pooledSlot = slot;
        warmHeadlessSlots.push(slot);
        this.browser.on?.('disconnected', () => {
          releaseWarmSlot(slot);
          scheduleWarmPoolReap();
        });
      }
    } catch (err) {
      browserTemp.release(this._tempFolder);
      this._tempFolder = null;
      throw err;
    }
  }

  async reset(state = null, { targetUrl = null } = {}) {
    if (this.context) {
      try {
        await this.context.close();
      } catch {
        // Ignore already-closed context errors when recovering from a dropped browser.
      }
      this.context = null;
    }
    if (!this.browser || (typeof this.browser.isConnected === 'function' && !this.browser.isConnected())) {
      try {
        await this.close();
      } catch {
        // Ensure temp profile folder is released before relaunching.
      }
      this.browser = null;
      await this.launch();
    }
    const resolvedTarget = targetUrl || this.config.base_url;
    let prepared = state;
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
        prepared = sessions.cloneStateForOrigin(state, resolvedTarget);
      }
    }
    let sessionStorageMap = null;
    let cleanState = prepared;
    if (prepared && typeof prepared === 'object' && Object.hasOwn(prepared, '_session_storage')) {
      sessionStorageMap = prepared._session_storage;
      cleanState = Object.fromEntries(Object.entries(prepared).filter(([k]) => k !== '_session_storage'));
    }
    this.context = await this.browser.newContext({
      storageState: cleanState ? toBrowserStorageState(cleanState) : undefined,
      ignoreHTTPSErrors: ir.ignore_https_errors(this.config, resolvedTarget),
      viewport: this.headless ? { width: 1920, height: 1080 } : null,
    });
    const mappedSessionStorage = sessionStorageMap ? toBrowserStorageState({ _session_storage: sessionStorageMap })._session_storage : null;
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
    this._pendingDialog = null;
    this.context.on('dialog', (dialog) => {
      const next = this._pendingDialog;
      this._pendingDialog = null;
      if (next?.response === 'dismiss') {
        dialog.dismiss().catch(() => { /* ignore */ });
      } else {
        const promptText = next?.promptText;
        dialog.accept(promptText !== null && promptText !== undefined ? String(promptText) : undefined).catch(() => { /* ignore */ });
      }
    });
    this.context.on('page', (p) => this._bindPageNetwork(p));
    this.context.setDefaultTimeout(this.timeoutMs);
    this._networkSeq = 0;
    this._networkEntries = [];
    this._inFlightRequests.clear();
    this.page = await this.context.newPage();
    this._bindPageNetwork(this.page);
    this.tabs = await playwrightTabs(this.page);
    this.blocked = [];
    this._frameStack = [];
    this._skipAutoFollowTab = false;
  }

  async storageState() {
    const state = await this.context.storageState();
    if (this.page) {
      try {
        const captured = await this.page.evaluate(() => ({
          origin: window.location.origin,
          items: Object.fromEntries(Object.entries(window.sessionStorage)),
        }));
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

  async close() {
    const slot = this._pooledSlot;
    this._pooledSlot = null;
    try {
      if (this.context) {
        await this.context.close().catch(() => { /* ignore closed context */ });
        this.context = null;
      }
      this.page = null;
      if (this._borrowedBrowser) {
        this.browser = null;
      } else if (slot) {
        this.browser = null;
        if (slot.browser?.isConnected?.()) {
          slot.busy = false;
          slot.lastUsed = Date.now();
          setSlotHandlesRef(slot, false);
          scheduleWarmPoolReap();
        } else {
          releaseWarmSlot(slot);
        }
      } else if (this.browser) {
        await this.browser.close();
        this.browser = null;
      }
    } finally {
      browserTemp.release(this._tempFolder);
      this._tempFolder = null;
    }
  }

  async tabAction(step, timeout) {
    this.page = await this.tabs.action(step, timeout);
    this._bindPageNetwork(this.page);
    this._frameStack = [];
  }

  async syncTabs(change, timeout) {
    this._skipAutoFollowTab = false;
    this.page = await this.tabs.sync(change, timeout);
    this._bindPageNetwork(this.page);
    this._frameStack = [];
  }

  actionScope(step) {
    this._skipAutoFollowTab = Boolean(step?.tabs);
    return new PlaywrightAction(this.page, this.tabs, step.tabs);
  }

  async goto(url) {
    this._frameStack = [];
    try {
      await this.page.goto(toBrowserLoopbackUrl(url), { waitUntil: 'domcontentloaded', timeout: this.loadMs });
    } catch (err) {
      if (String(err?.message || '').includes('ERR_ABORTED')) {
        await this.page.waitForLoadState('domcontentloaded', { timeout: Math.min(this.loadMs, 5000) }).catch(() => undefined);
        if (this.page.url() && this.page.url() !== 'about:blank') return;
      }
      throw err;
    }
  }

  async reload() {
    this._frameStack = [];
    await this.page.reload({ waitUntil: 'domcontentloaded', timeout: this.loadMs });
  }

  url() {
    return fromBrowserLoopbackUrl(this.page.url());
  }

  title() {
    return this.page.title();
  }

  async screenshot(filePath) {
    const selectors = [
      ...new Set(
        ['input[type=password]', ...(this.config.screenshot_masks ?? [])]
          .filter((css) => typeof css === 'string')
          .map((css) => css.trim())
          .filter(Boolean),
      ),
    ];
    let combinedMask = this.page.locator(selectors[0]);
    for (const css of selectors.slice(1)) {
      combinedMask = combinedMask.or(this.page.locator(css));
    }
    await this.page.screenshot({ path: String(filePath), fullPage: true, mask: [combinedMask] });
  }

  static async _query(root, locator) {
    try {
      const result = await root.evaluateHandle(DOM_FIND_FN, locator);
      try {
        const props = await result.getProperties();
        const elements = [];
        for (const handle of props.values()) {
          const el = handle.asElement();
          if (el) elements.push(el);
          else await handle.dispose();
        }
        return elements;
      } finally {
        await result.dispose();
      }
    } catch (error) {
      let message = String(error?.message ?? error).split(/\r?\n/)[0];
      if (message.includes('业务目标不唯一：')) {
        message = message.slice(message.indexOf('业务目标不唯一：'));
        throw new StepError(TARGET_AMBIGUOUS, message);
      }
      throw new StepError(LOCATOR, `定位读取失败：${message}`);
    }
  }

  _activeFrame() {
    while (this._frameStack.length && this._frameStack.at(-1)?.isDetached?.()) {
      this._frameStack.pop();
    }
    return this._frameStack.length ? this._frameStack.at(-1) : this.page.mainFrame();
  }

  _frameWatch() {
    const page = this.page;
    let watch = this._frameWatches.get(page);
    if (!watch) {
      watch = { settled: new WeakSet(), busy: new WeakSet() };
      this._frameWatches.set(page, watch);
      if (typeof page.on === 'function') page.on('framenavigated', (frame) => { watch.settled.delete(frame); });
    }
    return watch;
  }

  async _settleFrames(deadline = performance.now() + this.timeoutMs, only = null) {
    try {
      const page = this.page;
      if (!page || typeof page.frames !== 'function') return;
      const main = page.mainFrame();
      const watch = this._frameWatch();
      const fresh = (only ? [only] : page.frames()).filter((frame) => frame !== main && !frame.isDetached() && !watch.settled.has(frame));
      if (!fresh.length) return;
      const budget = Math.min(FRAME_SETTLE_MS, deadline - performance.now() - FRAME_SETTLE_RESERVE_MS);
      if (budget <= 0) return;
      await Promise.all(fresh.map((frame) => settleFrame(frame, watch, budget, frame === only)));
    } catch {
      // Best-effort child frame settle.
    }
  }

  async enterFrame(locator, timeoutMs = 20000, step = null) {
    const deadline = performance.now() + Math.max(0, Number(timeoutMs) || 0);
    const candidates = [];
    if (locator) candidates.push(locator);
    for (const item of step?.locators ?? []) {
      if (item !== locator) candidates.push(item);
    }
    const { wantedPath, srcHint, hasIdentity } = extractFrameIdentity(candidates, locator?.frame_url || step?.frame_url || '');
    while (true) {
      const currentFrame = this._activeFrame();
      if (candidates.length) {
        let root = null;
        try {
          root = await currentFrame.evaluateHandle(() => document);
          for (const cand of candidates) {
            const matches = await PlaywrightDriver._query(root, cand);
            const wanted = cand.nth ?? 0;
            const node = matches.length > wanted ? matches[wanted] : null;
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
        let matched = null;
        for (const cand of matching) {
          if (await isFrameHostVisible(cand)) { matched = cand; break; }
        }
        matched = matched || matching[0] || null;
        if (matched) {
          this._frameStack.push(matched);
          await this._settleFrames(deadline, matched);
          return;
        }
      }
      if (!hasIdentity) {
        const visibleNonBlank = [];
        for (const f of nonBlank) {
          if (await isFrameHostVisible(f)) visibleNonBlank.push(f);
        }
        const sole = visibleNonBlank.length === 1 ? visibleNonBlank[0] : (nonBlank.length === 1 ? nonBlank[0] : null);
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

  exitFrame(to = 'top') {
    if (to === 'parent' && this._frameStack.length > 0) {
      this._frameStack.pop();
    } else {
      this._frameStack = [];
    }
  }

  async _root(path) {
    let frame = path.length === 0 ? this._activeFrame() : this.page.mainFrame();
    let root;
    try {
      root = await frame.evaluateHandle(() => document);
    } catch (error) {
      throw new StepError(LOCATOR, `定位上下文读取失败：${error?.name || 'Error'}`);
    }
    try {
      for (let i = 0; i < path.length; i += 1) {
        const index = i + 1;
        const segment = path[i];
        let node = null;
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
            node = matches.length > wanted ? matches[wanted] : null;
          }
          for (const match of matches) {
            if (match !== node) await match.dispose();
          }
          if (node !== null) break;
        }
        if (node === null && segment.kind === 'frame') {
          const allFrames = await PlaywrightDriver._query(root, { by: 'css', value: 'iframe,frame' });
          const visFrames = [];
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
            node = visFrames[0];
          }
          for (const candFrame of allFrames) {
            if (candFrame !== node) await candFrame.dispose();
          }
        }
        if (node === null) {
          throw new StepError(LOCATOR, `第 ${index} 层 ${segment.kind} 上下文未找到，不能判断目标元素不存在`);
        }
        let nextRoot;
        try {
          if (segment.kind === 'frame') {
            frame = await node.contentFrame();
            if (frame === null) {
              throw new StepError(LOCATOR, `第 ${index} 层上下文不是已加载的 iframe`);
            }
            nextRoot = await frame.evaluateHandle(() => document);
          } else {
            nextRoot = await node.evaluateHandle((el) => el.shadowRoot);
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
      throw new StepError(LOCATOR, `定位上下文读取失败：${error?.name || 'Error'}`);
    }
  }

  async _all(locator) {
    const context = locator.context ?? [];
    const hasFrameContext = context.some((seg) => seg?.kind === 'frame');
    let savedRootError = null;
    let resolvedContextFrame = null;
    try {
      const [ctxFrame, root] = await this._root(context);
      resolvedContextFrame = ctxFrame;
      try {
        const found = await PlaywrightDriver._query(root, locator);
        if (found.length > 0) return found;
        if (context.length && !hasFrameContext) return [];
      } finally {
        await root.dispose();
      }
    } catch (error) {
      if (error instanceof StepError && error.category === LOCATOR && hasFrameContext) {
        savedRootError = error;
      } else {
        throw error;
      }
    }
    const candidateFrames = hasFrameContext && resolvedContextFrame && !savedRootError
      ? resolvedContextFrame.childFrames()
      : this.page.frames().filter((f) => f !== this.page.mainFrame());
    for (const frame of candidateFrames) {
      if (frame.isDetached?.()) continue;
      try {
        const hostEl = await frame.frameElement().catch(() => null);
        if (hostEl) {
          const vis = await isElementRenderedVisible(hostEl);
          await hostEl.dispose().catch(() => null);
          if (!vis) continue;
        }
        const subRoot = await frame.evaluateHandle(() => document);
        try {
          const found = await PlaywrightDriver._query(subRoot, locator);
          if (found.length > 0) return found;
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

  async visibleCount(locator) {
    const found = await this._all(locator);
    let visible = 0;
    try {
      for (const node of found) {
        if (await isElementRenderedVisible(node)) visible += 1;
      }
      return visible;
    } finally {
      for (const node of found) await node.dispose();
    }
  }

  async _one(locator, { requireUnique = false } = {}) {
    const found = await this._all(locator);
    const hasExplicitNth = Object.hasOwn(locator, 'nth') && locator.nth !== undefined && locator.nth !== null;
    if (requireUnique && !hasExplicitNth && found.length > 1) {
      const visibleNodes = [];
      for (const item of found) {
        if (await isElementRenderedVisible(item)) visibleNodes.push(item);
      }
      if (visibleNodes.length >= 2) {
        const unoccluded = [];
        let droppedByFixedOverlay = false;
        for (const item of visibleNodes) {
          const coveredByFixed = await item.evaluate((el, fixedSel) => {
            const doc = el.ownerDocument;
            const win = doc?.defaultView;
            if (!win || typeof doc.elementFromPoint !== 'function') return false;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            if (cx < 0 || cy < 0 || cx >= win.innerWidth || cy >= win.innerHeight) return false;
            const hit = doc.elementFromPoint(cx, cy);
            if (!hit || hit === el || el.contains(hit) || hit.contains(el)) return false;
            return Boolean(hit.closest?.(fixedSel));
          }, FIXED_OVERLAY_SELECTOR).catch(() => false);
          if (coveredByFixed) droppedByFixedOverlay = true;
          else unoccluded.push(item);
        }
        if (droppedByFixedOverlay && unoccluded.length === 1) {
          const chosen = unoccluded[0];
          for (const item of found) {
            if (item !== chosen) await item.dispose();
          }
          return chosen;
        }
        for (const item of found) await item.dispose();
        throw new StepError(
          TARGET_AMBIGUOUS,
          `目标不唯一（target_ambiguous）：定位器「${ir.describe_locator(locator)}」匹配到 ${visibleNodes.length} 个可见可交互元素，拒绝盲点操作`,
        );
      }
      if (visibleNodes.length === 1) {
        const chosen = visibleNodes[0];
        for (const item of found) {
          if (item !== chosen) await item.dispose();
        }
        return chosen;
      }
    }
    const index = locator.nth ?? 0;
    const node = found.length > index ? found[index] : null;
    for (const item of found) {
      if (item !== node) await item.dispose();
    }
    if (node === null) {
      throw new StepError(LOCATOR, `页面上找不到：${ir.describe_locator(locator)}`);
    }
    return node;
  }

  async count(locator) {
    const found = await this._all(locator);
    try {
      return found.length;
    } finally {
      for (const node of found) {
        await node.dispose();
      }
    }
  }

  async read(locator, what, arg = null) {
    if (
      what === 'text'
      && !locator.context?.length
      && locator.by === 'css'
      && /^(body|html)$/i.test(String(locator.value || '').trim())
    ) {
      const chunks = [];
      for (const frame of this.page.frames()) {
        try {
          // biome-ignore lint/performance/useDomNodeTextContent: rendered text required
          const text = await frame.evaluate(() => document.body?.innerText ?? document.documentElement?.textContent ?? '');
          if (text && String(text).trim()) chunks.push(String(text));
        } catch {
          // Ignore detached or cross-origin child frames when reading aggregate text.
        }
      }
      if (chunks.length) return chunks.join('\n');
    }
    const node = await this._one(locator);
    try {
      if (what === 'visible') return await node.isVisible();
      if (what === 'checked') return await node.isChecked();
      if (what === 'enabled') return await node.isEnabled();
      if (what === 'value') return await node.inputValue();
      if (what === 'attribute') return await node.getAttribute(arg);
      // biome-ignore lint/performance/useDomNodeTextContent: rendered text required
      return await node.evaluate((el) => el.innerText ?? el.textContent ?? '');
    } finally {
      await node.dispose();
    }
  }

  async image(locator) {
    const node = await this._one(locator);
    try {
      return await node.screenshot();
    } finally {
      await node.dispose();
    }
  }

  async _readMaskOwner(node) {
    const empty = { title: '', buttons: [] };
    let owner = await node.evaluate(DOM_MASK_OWNER_FN).catch(() => null);
    if (!owner || (!owner.title && !(owner.buttons?.length))) {
      owner = await this.page?.evaluate(DOM_MASK_OWNER_FN, null).catch(() => null);
    }
    if (!owner || typeof owner !== 'object') return empty;
    return {
      title: String(owner.title || ''),
      buttons: Array.isArray(owner.buttons) ? owner.buttons.filter(Boolean).map(String) : [],
    };
  }

  async _buildOccludedError(node, blocker, baseMessage) {
    const owner = await this._readMaskOwner(node);
    const hints = [];
    if (owner.title) hints.push(`弹窗标题：「${owner.title}」`);
    if (owner.buttons.length) hints.push(`可见按钮：${owner.buttons.map((b) => `「${b}」`).join('、')}`);
    const message = hints.length ? `${baseMessage}（${hints.join('；')}）` : baseMessage;
    const err = new StepError(TARGET_OCCLUDED, message);
    err.blocker = blocker || '';
    err.mask_owner = owner;
    err.details = {
      blocker: blocker || '',
      ...(owner.title ? { modal_title: owner.title } : {}),
      ...(owner.buttons.length ? { modal_buttons: owner.buttons } : {}),
    };
    return err;
  }

  async _resolveFixedColumnTwin(node) {
    await scrollTargetIntoView(node);
    const twinHandle = await node.evaluateHandle((el, fixedSel) => {
      const doc = el.ownerDocument;
      const win = doc?.defaultView;
      if (!win || typeof doc.elementFromPoint !== 'function') return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (cx < 0 || cy < 0 || cx >= win.innerWidth || cy >= win.innerHeight) return null;
      const hit = doc.elementFromPoint(cx, cy);
      if (!hit || hit === el || el.contains(hit) || hit.contains(el)) return null;
      const fixedHost = hit.closest?.(fixedSel);
      if (!fixedHost || fixedHost.contains(el)) return null;
      const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      const targetText = norm(el.textContent);
      const targetEvent = norm(el.getAttribute?.('lay-event'));
      const targetAria = norm(el.getAttribute?.('aria-label') || el.getAttribute?.('title'));
      if (!targetText && !targetEvent && !targetAria) return null;
      let best = null;
      let bestDy = Infinity;
      for (const cand of fixedHost.querySelectorAll('a,button,[role="button"],[lay-event],input[type="checkbox"],input[type="radio"]')) {
        if (!cand.getClientRects().length) continue;
        const matchesText = targetText && norm(cand.textContent) === targetText;
        const matchesEvent = !targetText && targetEvent && norm(cand.getAttribute?.('lay-event')) === targetEvent;
        const matchesAria = !targetText && !targetEvent && targetAria && norm(cand.getAttribute?.('aria-label') || cand.getAttribute?.('title')) === targetAria;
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

  async _ensureActionable(node, op, deadline) {
    const remainingMs = Math.max(80, Math.ceil(deadline - performance.now()));
    const checkDeadline = performance.now() + Math.min(remainingMs, ACTIONABILITY_BUDGET_MS);
    let lastVerdict = { state: 'ok' };
    for (;;) {
      await scrollTargetIntoView(node);
      lastVerdict = await node.evaluate(INSPECT_ACTIONABILITY_FN, op);
      if (lastVerdict.state === 'ok') return;
      if (lastVerdict.hoverPoint && this.page?.mouse) {
        await this.page.mouse.move(lastVerdict.hoverPoint.x, lastVerdict.hoverPoint.y).catch(() => null);
      }
      if (performance.now() >= checkDeadline) break;
      await sleepMs(60);
    }
    if (lastVerdict.state === 'occluded') {
      throw await this._buildOccludedError(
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

  async _executeNodeAction(node, op, value, deadline) {
    if (op === 'drag') {
      const target = await this._one(value, { requireUnique: true });
      try {
        await this._ensureActionable(target, op, deadline);
        await dragBetween(this.page, node, target);
      } finally {
        await target.dispose();
      }
      return;
    }
    if (op === 'fill') {
      await node.fill(value);
      return;
    }
    if (op === 'type') {
      await node.pressSequentially(value);
      return;
    }
    if (op === 'select') {
      await node.selectOption(value);
      return;
    }
    if (op === 'upload') {
      await node.setInputFiles(value);
      return;
    }
    if (typeof node[op] !== 'function') {
      throw new Error(`不支持的动作：${op}`);
    }
    const remainingMs = Math.max(1, Math.ceil(deadline - performance.now()));
    const isToggleOp = ['click', 'check', 'uncheck'].includes(op);
    const timeout = remainingMs;
    try {
      await node[op]({ timeout });
    } catch (actErr) {
      const errMsg = String(actErr?.message ?? '').toLowerCase();
      if (errMsg.includes('waiting for scheduled navigations to finish')) {
        await this.page?.waitForLoadState?.('domcontentloaded', { timeout: 5000 }).catch(() => undefined);
        return;
      }
      if (errMsg.includes('intercepts pointer events') || errMsg.includes('subtree intercepts')) {
        throw await this._buildOccludedError(
          node,
          '',
          '目标被遮挡（target_occluded）：指针事件被上层遮罩或弹窗拦截',
        );
      }
      if (!isToggleOp) throw actErr;
      const handled = await node.evaluate((el, actionOp) => {
        if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true' || el.closest('fieldset[disabled]')) {
          return false;
        }
        const isToggleInput = el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
        const isRoleToggle = ['checkbox', 'radio', 'switch'].includes(el.getAttribute('role') || '');
        if (!isToggleInput && !isRoleToggle) return false;
        const doc = el.ownerDocument || document;
        const labelEl = (el.id && doc.querySelector(`label[for="${CSS.escape(el.id)}"]`))
          || el.closest('label, .ant-checkbox-wrapper, .el-checkbox, .ant-radio-wrapper, .el-radio, [role="checkbox"], [role="switch"]');
        if (!labelEl || labelEl === el) return false;
        const rect = labelEl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const hit = doc.elementFromPoint(cx, cy);
        if (!hit || (!labelEl.contains(hit) && !el.contains(hit))) return false;
        if (isToggleInput && actionOp === 'check' && el.checked) return true;
        if (isToggleInput && actionOp === 'uncheck' && !el.checked) return true;
        labelEl.click();
        return true;
      }, op).catch(() => false);
      if (!handled) throw actErr;
    }
  }

  async _adoptPopupIfOpened(watchPopup, succeeded, openedPage, actionPage) {
    if (watchPopup && succeeded && openedPage && !openedPage.isClosed()) {
      this._bindPageNetwork(openedPage);
      await openedPage.waitForLoadState('domcontentloaded', { timeout: Math.min(this.loadMs, 15000) }).catch(() => { /* ignore */ });
      if (!openedPage.isClosed()) {
        this.page = openedPage;
        this._frameStack = [];
        if (this.tabs?.known) {
          const existing = Object.values(this.tabs.known).includes(openedPage);
          if (!existing) {
            let nextId = Object.keys(this.tabs.known).length + 1;
            while (Object.hasOwn(this.tabs.known, `t${nextId}`)) nextId += 1;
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

  async act(locator, op, value, deadline = performance.now() + this.timeoutMs) {
    const skipAutoFollow = this._skipAutoFollowTab;
    this._skipAutoFollowTab = false;
    const watchPopup = !skipAutoFollow && (op === 'click' || op === 'dblclick') && Boolean(this.context);
    const actionPage = this.page;
    let openedPage = null;
    let resolvePopup = null;
    const onPage = (page) => {
      if (!openedPage && page !== this.page) {
        openedPage = page;
        if (resolvePopup) resolvePopup(page);
      }
    };
    await this._settleFrames(deadline);
    const node = await this._one(locator, { requireUnique: true });
    let twinNode = null;
    let succeeded = false;
    if (watchPopup) this.context.on('page', onPage);
    try {
      if (['click', 'dblclick', 'hover', 'check', 'uncheck'].includes(op)) {
        twinNode = await this._resolveFixedColumnTwin(node);
      }
      const activeNode = twinNode || node;
      await this._ensureActionable(activeNode, op, deadline);
      await this._executeNodeAction(activeNode, op, value, deadline);
      succeeded = true;
    } finally {
      if (twinNode) await twinNode.dispose().catch(() => null);
      await node.dispose();
      if (watchPopup) {
        if (succeeded && !openedPage) {
          await new Promise((resolve) => {
            resolvePopup = resolve;
            setTimeout(() => resolve(null), 300);
          });
          resolvePopup = null;
        }
        this.context.off('page', onPage);
      }
    }
    await this._adoptPopupIfOpened(watchPopup, succeeded, openedPage, actionPage);
  }

  async focusHint() {
    try {
      return await this.page.evaluate(DOM_FOCUS_HINT_FN);
    } catch {
      return null;
    }
  }

  handleDialog(response, promptText = null) {
    this._pendingDialog = { response, promptText };
  }

  async press(locator, key) {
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
      await this.page.keyboard.press(key);
    }
  }
}

PlaywrightDriver.prototype.storage_state = PlaywrightDriver.prototype.storageState;
PlaywrightDriver.prototype.tab_action = PlaywrightDriver.prototype.tabAction;
PlaywrightDriver.prototype.sync_tabs = PlaywrightDriver.prototype.syncTabs;
PlaywrightDriver.prototype.action_scope = PlaywrightDriver.prototype.actionScope;
PlaywrightDriver.prototype.focus_hint = PlaywrightDriver.prototype.focusHint;

export const scroll_target_into_view = scrollTargetIntoView;
