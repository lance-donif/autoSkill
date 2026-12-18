// Inspect the recorder's owned browser in explicit frame and open-shadow scopes.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { PlaywrightDriver, scrollTargetIntoView } from '../replay/playwright-driver.mjs';
import { LOCATOR, StepError } from '../replay/ui.mjs';
import * as agent from './agent.mjs';
import { filterSnapshotLines } from './page-actions.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DOM_JS = readFileSync(join(THIS_DIR, '..', 'replay', 'dom.js'), 'utf-8');
const DOM_TARGET_FN = new Function('root', 'spec', `return (${DOM_JS})(root).target(spec);`);
const DOM_READ_FN = new Function('root', 'args', `return (${DOM_JS})(root).read(...args);`);
const DOM_XPATH_LOCATORS_FN = new Function('el', `return (${DOM_JS})(el.ownerDocument).xpathLocators(el);`);
const DOM_ELEMENT_FN = new Function(
  'root', '[loc, unique]',
  `const matches = (${DOM_JS})(root).find(loc); return unique && loc.nth === undefined && matches.length > 1 ? false : matches[loc.nth || 0] ?? null;`,
);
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
);

export class ElementLookupError extends StepError {
  constructor(reason, message) {
    super(LOCATOR, message);
    this.name = 'ElementLookupError';
    this.reason = reason;
  }
}

const CDP_IDLE_CLOSE_MS = 15_000;
const _cdpBrowserCache = new Map();
let _cdpExitHookInstalled = false;

function evictCdpEntry(endpoint, entry, { closeBrowser = false } = {}) {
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

export async function closeAllCachedCdpBrowsers() {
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

function ensureCdpExitHook() {
  if (_cdpExitHookInstalled) return;
  _cdpExitHookInstalled = true;
  const cleanup = () => {
    for (const [endpoint, entry] of [..._cdpBrowserCache.entries()]) {
      evictCdpEntry(endpoint, entry, { closeBrowser: true });
    }
  };
  process.once('exit', cleanup);
  process.once('beforeExit', cleanup);
}

function acquireCdpEntry(endpoint) {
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
  const entry = { promise: null, browser: null, refs: 1, idleTimer: null };
  entry.promise = chromium.connectOverCDP(endpoint).then((browser) => {
    if (entry.refs === 0 && _cdpBrowserCache.get(endpoint) !== entry) {
      try { Promise.resolve(browser.close()).catch(() => { /* Ignore disconnect errors. */ }); } catch { /* Ignore disconnect errors. */ }
      return browser;
    }
    entry.browser = browser;
    if (typeof browser.once === 'function') {
      browser.once('disconnected', () => evictCdpEntry(endpoint, entry, { closeBrowser: false }));
    }
    if (typeof browser.isConnected === 'function' && !browser.isConnected()) {
      evictCdpEntry(endpoint, entry, { closeBrowser: false });
    }
    return browser;
  }).catch((error) => {
    evictCdpEntry(endpoint, entry, { closeBrowser: false });
    throw error;
  });
  _cdpBrowserCache.set(endpoint, entry);
  return entry;
}

function releaseCdpEntry(endpoint, entry) {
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
  constructor(session, rec, { agentMod = agent, useAsync = false } = {}) {
    this.session = session;
    this.rec = rec ?? {};
    this.agentMod = agentMod;
    this.useAsync = Boolean(useAsync);
    this.browser = null;
    this.page = null;
    this._endpoint = null;
    this._cacheEntry = null;
  }

  static async open(session, rec, callback, options = {}) {
    const attached = new AttachedPage(session, rec, options);
    await attached.connect();
    try { return await callback(attached); } finally { await attached.close(); }
  }

  static closeAll() {
    return closeAllCachedCdpBrowsers();
  }

  _callAgent(args) {
    return this.useAsync && typeof this.agentMod.callAsync === 'function'
      ? this.agentMod.callAsync(this.session, args)
      : this.agentMod.call(this.session, args);
  }

  async connect() {
    const endpoint = (await this._callAgent(['get', 'cdp-url']))?.cdpUrl;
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
      const tabs = (await this._callAgent(['tab', 'list']))?.tabs ?? [];
      const native = this.rec.active_tab || tabs.find((tab) => tab.active)?.tabId || null;
      const matchTab = tabs.find((tab) => tab.tabId === native);
      const targetId = matchTab ? (matchTab.targetId ?? matchTab.tabId) : null;
      for (const browserContext of this.browser.contexts()) {
        for (const page of browserContext.pages()) {
          const cdp = await browserContext.newCDPSession(page);
          let identity;
          try { identity = (await cdp.send('Target.getTargetInfo')).targetInfo.targetId; } finally { await cdp.detach(); }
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

  async close() {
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

  async root(context = null) {
    const driver = new PlaywrightDriver({}, true);
    driver.page = this.page;
    const [, rootHandle] = await driver._root(context === null ? (this.rec.context ?? []) : context);
    return rootHandle;
  }

  async evaluate(expression, argument = undefined, context = null) {
    const fn = typeof expression === 'string' && /^(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(expression.trim())
      ? new Function(`return (${expression});`)()
      : expression;
    const rootHandle = await this.root(context);
    try { return await rootHandle.evaluate(fn, argument); } finally { await rootHandle.dispose(); }
  }

  target(spec) { return this.evaluate(DOM_TARGET_FN, spec); }

  async _deepTargetInFrame(frame, spec, depth) {
    const frameEntries = [];
    let hostEntry = null;
    const handles = await frame.locator('iframe,frame').elementHandles().catch(() => []);
    try {
      for (const handle of handles) {
        const rect = await handle.evaluate((el) => {
          if (!el.getClientRects().length) return null;
          const r = el.getBoundingClientRect();
          return {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
            clientLeft: el.clientLeft || 0,
            clientTop: el.clientTop || 0,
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
          const { rect } = frameEntries[i];
          if (cx >= rect.left && cx <= rect.right && cy >= rect.top && cy <= rect.bottom) {
            hostEntry = frameEntries[i];
            break;
          }
        }
      }

      const shiftSpec = (entry) => {
        if (!spec?.ref?.box) return spec;
        return {
          ...spec,
          ref: {
            ...spec.ref,
            box: {
              ...spec.ref.box,
              x: spec.ref.box.x - entry.rect.left - entry.rect.clientLeft,
              y: spec.ref.box.y - entry.rect.top - entry.rect.clientTop,
            },
          },
        };
      };

      let item = null;
      if (!hostEntry) {
        const docHandle = await frame.evaluateHandle(() => document).catch(() => null);
        if (docHandle) {
          try {
            item = await docHandle.evaluate(DOM_TARGET_FN, spec);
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
          const frameLocators = await entry.handle.evaluate(DOM_XPATH_LOCATORS_FN).catch(() => []);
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

  async deepTarget(spec) {
    return await this._deepTargetInFrame(this.page.mainFrame(), spec, 0);
  }

  async deepPageText() {
    const parts = [];
    for (const frame of this.page.frames()) {
      try {
        const text = await frame.evaluate(() => document.body?.textContent || '');
        if (text) parts.push(text);
      } catch { /* Ignore detached or inaccessible frames. */ }
    }
    return parts.join('\n');
  }

  read(locator, what, arg = null, context = null) { return this.evaluate(DOM_READ_FN, [locator, what, arg], context); }

  async element(locator, context = null, { unique = false } = {}) {
    const rootHandle = await this.root(context);
    let handle;
    try { handle = await rootHandle.evaluateHandle(DOM_ELEMENT_FN, [locator, unique]); } finally { await rootHandle.dispose(); }
    const node = handle.asElement();
    if (node === null) {
      let ambiguous = false;
      try { ambiguous = (await handle.jsonValue()) === false; } finally { await handle.dispose(); }
      if (ambiguous) throw new ElementLookupError('target_ambiguous', '目标元素不唯一，请缩小选择范围');
      throw new ElementLookupError('target_not_found', '当前定位上下文中找不到目标元素');
    }
    return node;
  }

  async act(locator, op, value = null) {
    const node = await this.element(locator);
    let occludedBy = null;
    let resolvedTwin = false;
    const isClickOp = op === 'click' || op === 'dblclick';
    const targetFrame = isClickOp ? await node.ownerFrame().catch(() => null) : null;
    const beforeUrl = isClickOp ? (this.page?.url?.() || '') : '';
    const beforeFrameUrl = isClickOp && targetFrame ? (targetFrame.url?.() || '') : '';
    const beforeFrames = isClickOp ? (this.page?.frames?.().length || 0) : 0;
    let resolvedLocators = null;
    const countVisibleModals = async () => {
      try {
        return await this.page.evaluate(() => {
          const sel = '[role="dialog"],[aria-modal="true"],dialog[open],.layui-layer,.el-dialog,.ant-modal,.modal.show';
          let count = 0;
          const scan = (doc) => {
            if (!doc?.querySelectorAll) return;
            for (const el of doc.querySelectorAll(sel)) {
              if (el.getClientRects().length > 0) count += 1;
            }
            for (const fr of doc.querySelectorAll('iframe,frame')) {
              try { if (fr.contentDocument) scan(fr.contentDocument); } catch { /* ignore */ }
            }
          };
          scan(document);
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
          const fixedHost = hit.closest ? hit.closest(fixedSel) : null;
          const desc = (n) => {
            if (n?.nodeType !== 1) return '';
            const cls = typeof n.className === 'string' && n.className.trim()
              ? '.' + n.className.trim().split(/\s+/).slice(0, 2).join('.')
              : '';
            return (n.tagName || '').toLowerCase() + (n.id ? '#' + n.id : '') + cls;
          };
          if (!fixedHost || fixedHost.contains(el)) {
            let cur = hit;
            let overlay = null;
            while (cur && cur.nodeType === 1) {
              if (cur.contains(el)) break;
              const pos = win.getComputedStyle(cur).position;
              if (pos === 'fixed' || pos === 'sticky') { overlay = cur; break; }
              cur = cur.parentElement;
            }
            return overlay ? { occluded_by: desc(overlay), has_twin: false } : null;
          }
          const targetText = (el.textContent || '').replace(/\s+/g, ' ').trim();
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
            const twinHandle = await node.evaluateHandle((el, [fixedSel, targetText]) => {
              const doc = el.ownerDocument;
              const r = el.getBoundingClientRect();
              const hit = doc.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              const fixedHost = hit?.closest ? hit.closest(fixedSel) : null;
              if (!fixedHost || fixedHost.contains(el)) return null;
              const maxDy = Math.max(8, r.height * 0.5);
              let best = null;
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
            }, [FIXED_OVERLAY_SELECTOR, occ.target_text]).catch(() => null);
            const twinEl = twinHandle?.asElement?.() ?? null;
            if (twinEl) {
              try {
                const twinDesc = await twinEl.evaluate(
                  new Function('el', `return (${DOM_JS})(el.ownerDocument).describe(el);`),
                ).catch(() => null);
                if (Array.isArray(twinDesc?.locators) && twinDesc.locators.length > 0) {
                  resolvedLocators = twinDesc.locators;
                }
                await twinEl[op]();
                resolvedTwin = true;
              } finally {
                await twinHandle.dispose().catch(() => null);
              }
            } else if (twinHandle) {
              await twinHandle.dispose().catch(() => null);
            }
          }
        }
      }
      if (!resolvedTwin) {
        await scrollTargetIntoView(node);
        if (op === 'fill' || op === 'press') await node[op](value);
        else if (op === 'type') await node.pressSequentially(value);
        else if (op === 'select') await node.selectOption(value);
        else if (op === 'upload') await node.setInputFiles(value);
        else await node[op]();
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
    } catch (error) {
      if (occludedBy && error && typeof error === 'object') {
        error.occluded_by = occludedBy;
      }
      throw error;
    } finally { await node.dispose(); }
  }

  /** The centre of an element in the top viewport, through every frame above it; null when it has no box. */
  async point(locator) {
    const node = await this.element(locator);
    try {
      await scrollTargetIntoView(node);
      const box = await node.boundingBox();
      return box && box.width > 0 && box.height > 0 ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null;
    } finally { await node.dispose(); }
  }

  async image(locator) {
    const node = await this.element(locator);
    try { return await node.screenshot(); } finally { await node.dispose(); }
  }

  async snapshot(interactive = true, filterOpts = null) {
    const opts = typeof interactive === 'object' && interactive !== null
      ? interactive
      : { interactive: Boolean(interactive), ...(filterOpts && typeof filterOpts === 'object' ? filterOpts : {}) };
    const wantInteractive = opts.interactive ?? true;
    const selector = typeof opts.selector === 'string' && opts.selector.trim() ? opts.selector.trim() : null;
    const rows = await this.evaluate(DOM_SNAPSHOT_FN, [wantInteractive, selector]);
    const refs = {};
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
    });
    const { snapshot: filteredText, ...meta } = filtered;
    return [filteredText, refs, meta];
  }
}
