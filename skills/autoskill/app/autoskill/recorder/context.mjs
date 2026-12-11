// Inspect the recorder's owned browser in explicit frame and open-shadow scopes.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { PlaywrightDriver, scrollTargetIntoView } from '../replay/playwright-driver.mjs';
import { LOCATOR, StepError } from '../replay/ui.mjs';
import * as agent from './agent.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DOM_JS = readFileSync(join(THIS_DIR, '..', 'replay', 'dom.js'), 'utf-8');
const DOM_TARGET_FN = new Function('root', 'spec', `return (${DOM_JS})(root).target(spec);`);
const DOM_READ_FN = new Function('root', 'args', `return (${DOM_JS})(root).read(...args);`);
const DOM_XPATH_LOCATORS_FN = new Function('el', `return (${DOM_JS})(el.ownerDocument).xpathLocators(el);`);
const DEFAULT_AI_BUSY_PATTERN = '思考中|正在思考|处理中|正在生成|生成中|深度思考|努力思考|Thinking|Generating|停止生成|Stop generating';
const DOM_AI_STATE_FN = new Function(
  'root', 'args',
  `const [locator, busyPattern, busyText] = args;
  const dom = (${DOM_JS})(root);
  const scope = locator ? (dom.find(locator)[locator.nth || 0] || null) : (root.body || root);
  if (!scope) return { busy: false, text: '', length: 0 };
  const isVisible = (el) => {
    if (!el || !el.getClientRects || !el.getClientRects().length) return false;
    const win = el.ownerDocument && el.ownerDocument.defaultView;
    if (!win) return true;
    const style = win.getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && Number.parseFloat(style.opacity || '1') > 0;
  };
  const regex = new RegExp(busyPattern, 'i');
  const busySel = '[aria-busy="true"], [role="progressbar"], .loading, .thinking, .generating';
  let busy = false;
  if (scope.matches && scope.matches(busySel) && isVisible(scope)) busy = true;
  if (!busy && scope.querySelectorAll) {
    for (const el of scope.querySelectorAll(busySel)) {
      if (isVisible(el)) { busy = true; break; }
    }
  }
  const hasBusyText = (el) => {
    if (!isVisible(el)) return false;
    const raw = (el.innerText || el.textContent || '').trim();
    if (!raw || raw.length > 40) return false;
    return regex.test(raw) || Boolean(busyText && raw.includes(busyText));
  };
  if (!busy && hasBusyText(scope)) busy = true;
  if (!busy && scope.querySelectorAll) {
    for (const el of scope.querySelectorAll('*')) {
      if (hasBusyText(el)) { busy = true; break; }
    }
  }
  const norm = String(scope.innerText || scope.textContent || '').replace(/\\s+/g, ' ').trim();
  return { busy, text: norm, length: norm.length };`,
);
const DOM_ELEMENT_FN = new Function(
  'root', '[loc, unique]',
  `const matches = (${DOM_JS})(root).find(loc); return unique && loc.nth === undefined && matches.length > 1 ? false : matches[loc.nth || 0] ?? null;`,
);
const DOM_SNAPSHOT_FN = new Function(
  'root', 'interactive',
  `const dom = (${DOM_JS})(root);
  return Array.from(root.querySelectorAll('*')).flatMap(el => {
    if (/^(HTML|HEAD|BODY|SCRIPT|STYLE|NOSCRIPT)$/.test(el.tagName) || !el.getClientRects().length) return [];
    const item = dom.describe(el);
    const frame = /^(IFRAME|FRAME)$/.test(el.tagName), shadow = !!el.shadowRoot;
    const active = item.editable || item.checkable || /^(button|link|combobox|slider)$/.test(item.role || '');
    if (interactive ? !(active || frame || shadow) : !(active || frame || shadow || (item.name && (!el.children.length || item.role)))) return [];
    return item.locators.length ? [{...item, frame, shadow}] : [];
  });`,
);

export class ElementLookupError extends StepError {
  constructor(reason, message) {
    super(LOCATOR, message);
    this.name = 'ElementLookupError';
    this.reason = reason;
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
  }

  static async open(session, rec, callback, options = {}) {
    const attached = new AttachedPage(session, rec, options);
    await attached.connect();
    try { return await callback(attached); } finally { await attached.close(); }
  }

  _callAgent(args) {
    return this.useAsync && typeof this.agentMod.callAsync === 'function'
      ? this.agentMod.callAsync(this.session, args)
      : this.agentMod.call(this.session, args);
  }

  async connect() {
    const endpoint = (await this._callAgent(['get', 'cdp-url']))?.cdpUrl;
    if (!endpoint) throw new StepError(LOCATOR, '当前录制浏览器没有提供连接地址，未连接其他浏览器');
    this.browser = await chromium.connectOverCDP(endpoint);
    try {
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
    if (this.browser) {
      // Closing a CDP-connected browser in Playwright closes the connection, not the owned browser process.
      try { await this.browser.close(); } catch { /* Ignore disconnect errors. */ }
      this.browser = null;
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

      if (item && !/^i?frame$/i.test(item.tag || '')) return { ...item, context: [] };

      if (depth < 2) {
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
      return item ? { ...item, context: [] } : null;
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

  async readAiState(locator = null, context = [], options = {}) {
    const busyText = typeof options?.busyText === 'string' && options.busyText.trim() ? options.busyText.trim() : '';
    const hasContext = Array.isArray(context) && context.length > 0;
    if (!locator && !hasContext) {
      let busy = false;
      const texts = [];
      for (const frame of this.page.frames()) {
        let docHandle = null;
        try {
          docHandle = await frame.evaluateHandle(() => document);
          const state = await docHandle.evaluate(DOM_AI_STATE_FN, [null, DEFAULT_AI_BUSY_PATTERN, busyText]);
          if (state?.busy) busy = true;
          if (state?.text) texts.push(state.text);
        } catch { /* Ignore detached or inaccessible frames. */ } finally {
          if (docHandle) await docHandle.dispose().catch(() => null);
        }
      }
      const combined = texts.join('\n').trim();
      return { busy, text: combined, length: combined.length };
    }
    const state = await this.evaluate(DOM_AI_STATE_FN, [locator, DEFAULT_AI_BUSY_PATTERN, busyText], hasContext ? context : []);
    return state || { busy: false, text: '', length: 0 };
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
    try {
      await scrollTargetIntoView(node);
      if (op === 'fill' || op === 'press') await node[op](value);
      else if (op === 'type') await node.pressSequentially(value);
      else if (op === 'select') await node.selectOption(value);
      else if (op === 'upload') await node.setInputFiles(value);
      else await node[op]();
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

  async snapshot(interactive = true) {
    const rows = await this.evaluate(DOM_SNAPSHOT_FN, interactive);
    const refs = {};
    const lines = rows.map((row, idx) => {
      const key = `e${idx + 1}`;
      refs[key] = { role: row.role, name: row.name, locators: row.locators, context: structuredClone(this.rec.context ?? []) };
      const kind = row.frame ? 'iframe' : row.shadow ? 'open shadow' : (row.role || row.tag);
      return `- ${kind} "${row.name ?? ''}" [ref=${key}]`;
    });
    return [lines.join('\n'), refs];
  }
}

// Wait until AI thinking/streaming stops and visible text stays quiet, returning observed timing for replay.
export async function waitForAiIdle(attached, {
  locator = null,
  context = [],
  timeoutSeconds = 300,
  quietMs = 2000,
  initialGraceMs = 1500,
  busyText = '',
} = {}) {
  const startedAt = Date.now();
  const maxMs = Math.max(1000, Math.round(Number(timeoutSeconds || 300) * 1000));
  const deadline = startedAt + maxMs;
  const pollMs = 300;
  const initial = await attached.readAiState(locator, context, { busyText });
  let lastText = initial.text;
  let lastChangeAt = startedAt;
  let sawBusy = Boolean(initial.busy);
  let textChanged = false;
  let timedOut = false;

  while (Date.now() < deadline) {
    await new Promise((done) => { setTimeout(done, pollMs); });
    const now = Date.now();
    const state = await attached.readAiState(locator, context, { busyText });
    if (state.busy) {
      sawBusy = true;
      lastChangeAt = now;
    }
    if (state.text !== lastText) {
      textChanged = true;
      lastText = state.text;
      lastChangeAt = now;
    }
    const elapsed = now - startedAt;
    const quietFor = now - lastChangeAt;
    if (!state.busy && quietFor >= quietMs && (sawBusy || textChanged || elapsed >= initialGraceMs + quietMs)) {
      break;
    }
  }
  const elapsedMs = Date.now() - startedAt;
  if (Date.now() >= deadline) timedOut = true;
  const observedSeconds = Math.max(1, Math.ceil(elapsedMs / 1000));
  const replayTimeoutSeconds = Math.min(600, observedSeconds + 120);
  return {
    elapsedMs,
    observedSeconds,
    replayTimeoutSeconds,
    quietMs,
    sawBusy,
    textChanged,
    timedOut,
  };
}
