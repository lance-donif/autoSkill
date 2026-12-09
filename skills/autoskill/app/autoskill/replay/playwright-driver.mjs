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
  }

  async syncTabs(change, timeout) {
    this.page = await this.tabs.sync(change, timeout);
  }

  actionScope(step) {
    return new PlaywrightAction(this.page, this.tabs, step.tabs);
  }

  async goto(url) {
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.loadMs });
  }

  async reload() {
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

  async _root(path) {
    let frame = this.page.mainFrame();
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
    const [, root] = await this._root(locator.context ?? []);
    try {
      const found = await PlaywrightDriver._query(root, locator);
      if (found.length > 0 || (locator.context?.length)) return found;
    } finally {
      await root.dispose();
    }
    // Fall back across mounted child frames when no explicit frame context was specified.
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
        // Ignore detached or cross-origin frames during fallback scan.
      }
    }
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

  async act(locator, op, value, deadline = performance.now() + this.timeoutMs) {
    const node = await this._one(locator);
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
            // Never synthesize interaction with a natively disabled control (including a disabled fieldset).
            if (el.matches(':disabled')) return false;
            const doc = el.ownerDocument || document;
            const isToggleInput = el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
            const labelEl = (el.id && doc.querySelector(`label[for="${CSS.escape(el.id)}"]`))
              || el.closest('label, .ant-checkbox-wrapper, .el-checkbox, .ant-radio-wrapper, .el-radio, [role="checkbox"], [role="switch"]');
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
    } finally {
      await node.dispose();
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
