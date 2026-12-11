// Playwright driver for the shared UI replay loop.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { chrome, displayProblem, headed, missingChromeMessage, QUIET_CHROME_ARGS } from '../browser-config.mjs';
import * as browserTemp from '../browser-temp.mjs';
import * as sessions from '../sessions.mjs';
import * as ir from './ir.mjs';
import { playwrightTabs } from './tabs.mjs';
import { LOCATOR, StepError } from './ui.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DOM_JS = readFileSync(join(THIS_DIR, 'dom.js'), 'utf-8');
const DOM_FIND_FN = new Function('root', 'locator', `return (${DOM_JS})(root).find(locator);`);
const DOM_FOCUS_HINT_FN = new Function(`return (${DOM_JS})().focusHint();`);
const DEFAULT_AI_BUSY_PATTERN = '思考中|正在思考|处理中|正在生成|生成中|深度思考|努力思考|Thinking|Generating|停止生成|Stop generating';

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The longest one action waits for freshly loaded child frames, and what it always leaves for the action itself.
const FRAME_SETTLE_MS = 10000;
const FRAME_SETTLE_RESERVE_MS = 3000;
// A frame element that names a document gets this long to start loading it.
const FRAME_COMMIT_MS = 2000;
// After its load event a frame gets this long for script-loaded modules and first data requests to finish.
const FRAME_IDLE_MS = 5000;

function within(promise, ms) {
  let timer = null;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** How the element hosting a child frame stands: shown at all, and naming a document the frame should be loading. */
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

/** Give one child frame's current document time to finish loading; a frame that never does is used as it is. */
async function settleFrame(frame, watch, budgetMs, entered = false) {
  const until = performance.now() + budgetMs;
  const left = () => Math.max(1, Math.ceil(until - performance.now()));
  const host = (await within(frameHostState(frame), Math.min(left(), FRAME_COMMIT_MS))) ?? { shown: true, named: false };
  // A hidden frame is not what the step acts on, unless the step entered it; it is looked at again once it shows.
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
        // A frame that keeps polling never goes quiet: that is waited for only once.
        watch.busy.add(frame);
      }
    }
  } catch {
    // Not loaded within the budget: the action goes ahead and reports what it finds.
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

function buildAiBusyPattern(customList) {
  const extras = Array.isArray(customList)
    ? customList.filter((item) => typeof item === 'string' && item.trim())
      .map((item) => item.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    : [];
  return extras.length ? `${DEFAULT_AI_BUSY_PATTERN}|${extras.join('|')}` : DEFAULT_AI_BUSY_PATTERN;
}

const READ_AI_STATE_FN = (target, busyPattern) => {
  const isDoc = target && target.nodeType === 9;
  const doc = isDoc ? target : (target?.ownerDocument || document);
  const win = doc.defaultView || window;
  const scope = isDoc ? (doc.body || doc.documentElement) : target;
  if (!scope) return { busy: false, text: '', length: 0 };
  const busyRe = new RegExp(busyPattern, 'i');
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const style = win.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  let busy = false;
  const busySelector = '[aria-busy="true"], [role="progressbar"], .loading, .thinking, .generating';
  if (scope.nodeType === 1 && scope.matches?.(busySelector) && isVisible(scope)) {
    busy = true;
  }
  if (!busy) {
    for (const el of scope.querySelectorAll(busySelector)) {
      if (isVisible(el)) { busy = true; break; }
    }
  }
  if (!busy) {
    for (const el of scope.querySelectorAll('button, [role="button"], [role="status"], span')) {
      if (!isVisible(el)) continue;
      const txt = (el.innerText || el.textContent || '').trim();
      if (txt && txt.length <= 40 && busyRe.test(txt)) {
        busy = true;
        break;
      }
    }
  }
  const text = (scope.innerText || scope.textContent || '').replace(/\s+/g, ' ').trim();
  return { busy, text, length: text.length };
};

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
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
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
    this._frameStack = [];
    this._frameWatches = new WeakMap();
    this._skipAutoFollowTab = false;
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
    driver.tabs = await playwrightTabs(page);
    driver.blocked = [];
    return driver;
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
    options.executablePath = chosen || ours;
    const environment = { ...process.env };
    this._tempFolder = browserTemp.prepare(environment);
    if (this._tempFolder) options.env = environment;
    try {
      try {
        this.browser = await chromium.launch(options);
      } catch (err) {
        if (!ours || ours === options.executablePath) throw err;
        this.browser = await chromium.launch({ ...options, executablePath: ours });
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
      storageState: cleanState ?? undefined,
      ignoreHTTPSErrors: ir.ignore_https_errors(this.config, resolvedTarget),
      viewport: this.headless ? { width: 1920, height: 1080 } : null,
    });
    if (sessionStorageMap && typeof sessionStorageMap === 'object' && Object.keys(sessionStorageMap).length) {
      const payload = JSON.stringify(sessionStorageMap);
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
    this.context.setDefaultTimeout(this.timeoutMs);
    this.page = await this.context.newPage();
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
    return state;
  }

  async close() {
    try {
      if (this.context) await this.context.close();
      if (this.browser) await this.browser.close();
    } finally {
      browserTemp.release(this._tempFolder);
      this._tempFolder = null;
    }
  }

  async tabAction(step, timeout) {
    this.page = await this.tabs.action(step, timeout);
    this._frameStack = [];
  }

  async syncTabs(change, timeout) {
    this._skipAutoFollowTab = false;
    this.page = await this.tabs.sync(change, timeout);
    this._frameStack = [];
  }

  actionScope(step) {
    this._skipAutoFollowTab = Boolean(step?.tabs);
    return new PlaywrightAction(this.page, this.tabs, step.tabs);
  }

  async goto(url) {
    this._frameStack = [];
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.loadMs });
  }

  async reload() {
    this._frameStack = [];
    await this.page.reload({ waitUntil: 'domcontentloaded', timeout: this.loadMs });
  }

  url() {
    return this.page.url();
  }

  title() {
    return this.page.title();
  }

  async screenshot(filePath) {
    const masks = [this.page.locator('input[type=password]')];
    for (const css of this.config.screenshot_masks ?? []) {
      masks.push(this.page.locator(css));
    }
    await this.page.screenshot({ path: String(filePath), fullPage: true, mask: masks });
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

  /** Per page: the child frames whose current document has already been given time to finish loading. */
  _frameWatch() {
    const page = this.page;
    let watch = this._frameWatches.get(page);
    if (!watch) {
      watch = { settled: new WeakSet(), busy: new WeakSet() };
      this._frameWatches.set(page, watch);
      // A frame that loads another document has to be waited for again.
      if (typeof page.on === 'function') page.on('framenavigated', (frame) => { watch.settled.delete(frame); });
    }
    return watch;
  }

  /**
   * Child frames load on their own clock. A list page inside an iframe shows its buttons before its scripts have bound
   * them, and a dialog button can reach into a form iframe that is still loading: acting then does nothing, and the next
   * step fails to find what the action should have opened. Every shown child frame is waited for once per document.
   */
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
      // Waiting is best-effort; the action itself reports what is wrong with the page.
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
        const matched = nonBlank.find((f) => (
          (wantedPath && normalizePathname(f.url()) === wantedPath)
          || (srcHint && f.url().includes(srcHint))
        ));
        if (matched) {
          this._frameStack.push(matched);
          await this._settleFrames(deadline, matched);
          return;
        }
      }
      if (!hasIdentity && nonBlank.length === 1) {
        this._frameStack.push(nonBlank[0]);
        await this._settleFrames(deadline, nonBlank[0]);
        return;
      }
      if (performance.now() >= deadline) {
        throw new StepError(LOCATOR, '找不到目标 iframe');
      }
      await sleepMs(100);
    }
  }

  async exitFrame(to = 'top') {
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
      // A navigation in flight destroys the context; the caller polls again once the new page is there.
      throw new StepError(LOCATOR, `定位上下文读取失败：${error?.name || 'Error'}`);
    }
    try {
      for (let i = 0; i < path.length; i += 1) {
        const index = i + 1;
        const segment = path[i];
        let node = null;
        for (const candidate of segment.locators) {
          const matches = await PlaywrightDriver._query(root, candidate);
          const wanted = candidate.nth ?? 0;
          node = matches.length > wanted ? matches[wanted] : null;
          for (const match of matches) {
            if (match !== node) await match.dispose();
          }
          if (node !== null) break;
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
    try {
      const [, root] = await this._root(context);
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
    // Fall back across mounted child frames (including cross-origin OOPIFs).
    const main = this.page.mainFrame();
    for (const frame of this.page.frames()) {
      if (frame === main) continue;
      try {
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

  async _one(locator) {
    const found = await this._all(locator);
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

  /** Visible interactive elements of one frame context with a unique xpath each, for the replay self-heal. */
  async indexElements(context = [], limit = 200) {
    const [, root] = await this._root(context);
    try {
      return await root.evaluate((doc, max) => {
        const selector = 'a,button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],'
          + '[role=checkbox],[role=switch],[role=radio],[role=option],[role=treeitem],[role=combobox],[onclick],[contenteditable=true]';
        const win = doc.defaultView;
        const roleOf = (el) => el.getAttribute('role') || ({ a: 'link', button: 'button', select: 'combobox', textarea: 'textbox', summary: 'button' })[el.localName]
          || (el.localName === 'input' ? ({ checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button' })[el.type] || 'textbox' : 'generic');
        const nameOf = (el) => (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.getAttribute('title')
          || (el.localName === 'input' && ['submit', 'button'].includes(el.type) ? el.value : '') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
        const count = (xp) => doc.evaluate(`count(${xp})`, doc, null, win.XPathResult.NUMBER_TYPE, null).numberValue;
        const pathOf = (el) => {
          if (el.id && !/['"]/.test(el.id) && count(`//*[@id='${el.id}']`) === 1) return `//*[@id='${el.id}']`;
          const parts = [];
          for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
            let index = 1;
            for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) if (sib.localName === node.localName) index += 1;
            parts.unshift(`${node.localName}[${index}]`);
          }
          return `/${parts.join('/')}`;
        };
        const out = [];
        const seen = new Set();
        for (const el of doc.querySelectorAll(selector)) {
          if (out.length >= max) break;
          const box = el.getBoundingClientRect();
          const style = win.getComputedStyle(el);
          if (box.width < 1 || box.height < 1 || style.visibility === 'hidden' || style.display === 'none' || el.disabled) continue;
          const name = nameOf(el);
          const role = roleOf(el);
          if (!name && role !== 'textbox') continue;
          const key = `${role}|${name}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const xpath = pathOf(el);
          if (count(xpath) !== 1) continue;
          out.push({ role, name, value: 'value' in el && typeof el.value === 'string' ? el.value.slice(0, 40) : '', xpath });
        }
        return out;
      }, limit);
    } finally {
      await root.dispose();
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

  async readAiState(locator = null, options = {}) {
    const busyPattern = buildAiBusyPattern(options.busyText);
    let state = { busy: false, text: '', length: 0 };
    if (locator) {
      const node = await this._one(locator);
      try {
        state = await node.evaluate(READ_AI_STATE_FN, busyPattern);
      } finally {
        await node.dispose();
      }
      return state;
    }
    const context = options.context ?? [];
    const [, root] = await this._root(context);
    try {
      state = await root.evaluate(READ_AI_STATE_FN, busyPattern);
    } finally {
      await root.dispose();
    }
    if (!context.length && this._frameStack.length === 0) {
      const main = this.page.mainFrame();
      const parts = state.text ? [state.text] : [];
      let busy = state.busy;
      for (const frame of this.page.frames()) {
        if (frame === main || frame.isDetached()) continue;
        try {
          const subRoot = await frame.evaluateHandle(() => document);
          try {
            const child = await subRoot.evaluate(READ_AI_STATE_FN, busyPattern);
            if (child.busy) busy = true;
            if (child.text && (child.busy || child.length > state.length)) {
              parts.push(child.text);
            }
          } finally {
            await subRoot.dispose();
          }
        } catch {
          // Ignore detached or inaccessible child frames.
        }
      }
      const combined = parts.join('\n');
      return { busy, text: combined, length: combined.length };
    }
    return state;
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
    const node = await this._one(locator);
    let succeeded = false;
    if (watchPopup) this.context.on('page', onPage);
    try {
      await scrollTargetIntoView(node);
      if (op === 'fill') {
        await node.fill(value);
      } else if (op === 'type') {
        await node.pressSequentially(value);
      } else if (op === 'select') {
        await node.selectOption(value);
      } else if (op === 'upload') {
        await node.setInputFiles(value);
      } else if (typeof node[op] === 'function') {
        // Lookup and browser actionability consume the same step budget; Playwright uses 0 for unlimited.
        const remainingMs = Math.max(1, Math.ceil(deadline - performance.now()));
        const canRecover = ['click', 'check', 'uncheck'].includes(op);
        // Retain the early styled-control fallback when the configured budget is longer.
        const timeout = canRecover ? Math.min(remainingMs, 6000) : remainingMs;
        try {
          await node[op]({ timeout });
        } catch (actErr) {
          if (!canRecover) throw actErr;
          const handled = await node.evaluate((el, actionOp) => {
            // Never synthesize interaction with a natively disabled control (including a disabled fieldset)
            // or non-toggle elements blocked by an overlay/modal.
            if (el.matches(':disabled')) return false;
            const isToggleInput = el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
            const isRoleToggle = ['checkbox', 'radio', 'switch'].includes(el.getAttribute('role') || '');
            if (!isToggleInput && !isRoleToggle) return false;
            const doc = el.ownerDocument || document;
            const labelEl = (el.id && doc.querySelector(`label[for="${CSS.escape(el.id)}"]`))
              || el.closest('label, .ant-checkbox-wrapper, .el-checkbox, .ant-radio-wrapper, .el-radio, [role="checkbox"], [role="switch"]');
            const hitHost = labelEl && labelEl !== el ? labelEl : el;
            const rect = hitHost.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
              const vw = doc.documentElement?.clientWidth || 0;
              const vh = doc.documentElement?.clientHeight || 0;
              const cx = vw > 0 ? Math.min(Math.max(rect.left + rect.width / 2, 0), vw - 1) : rect.left + rect.width / 2;
              const cy = vh > 0 ? Math.min(Math.max(rect.top + rect.height / 2, 0), vh - 1) : rect.top + rect.height / 2;
              const hit = doc.elementFromPoint(cx, cy);
              if (hit && !hitHost.contains(hit) && !el.contains(hit)) return false;
            }
            if (labelEl && labelEl !== el) {
              labelEl.click();
              return true;
            }
            if (isToggleInput) {
              if (actionOp === 'check' && el.checked) return true;
              if (actionOp === 'uncheck' && !el.checked) return true;
              el.click();
              if (actionOp === 'check' && !el.checked) {
                el.checked = true;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
              } else if (actionOp === 'uncheck' && el.checked) {
                el.checked = false;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
              }
              return true;
            }
            el.click();
            return true;
          }, op).catch(() => false);
          if (!handled) throw actErr;
        }
      } else {
        throw new Error(`不支持的动作：${op}`);
      }
      succeeded = true;
    } finally {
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
    if (watchPopup && succeeded && openedPage && !openedPage.isClosed()) {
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
      // Some popup closes are observed after the recorder samples the click's tab changes.
      const opener = await actionPage.opener();
      if (opener && !opener.isClosed()) {
        this.page = opener;
        this._frameStack = [];
        if (this.tabs) this.tabs.current = opener;
      }
    }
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
      const node = await this._one(locator);
      try {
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
