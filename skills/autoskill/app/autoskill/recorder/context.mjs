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
      else await node[op]();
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
