// Zero-dependency W3C WebDriver runtime support for standalone Selenium (.mjs) exports.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFormControlValueExpr, readSafeInputValueExpr } from '../core/target-semantics.mts';
import { extractFrameIdentity, normalizeFramePath } from './frame-helpers.mts';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DOM_JS = readFileSync(join(THIS_DIR, 'dom.js'), 'utf-8');

export const KEYS = Object.freeze({
  Enter: '\uE007',
  Escape: '\uE00C',
  Tab: '\uE004',
  Backspace: '\uE003',
  Delete: '\uE017',
  Space: '\uE00D',
  ArrowUp: '\uE013',
  ArrowDown: '\uE015',
  ArrowLeft: '\uE012',
  ArrowRight: '\uE014',
  Home: '\uE011',
  End: '\uE010',
  PageUp: '\uE00E',
  PageDown: '\uE00F',
  Control: '\uE009',
  Shift: '\uE008',
  Alt: '\uE00A',
  Meta: '\uE03D',
});

export function seleniumRuntimeSupport() {
  return `
const ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';
const KEYS = ${JSON.stringify(KEYS)};
const wdFrameStacks = new WeakMap();
const READ_FORM_CONTROL_VALUE_FN = ${readFormControlValueExpr};
// sensitive_input_redacted: password, OTP, and payment (cc-*) inputs intentionally read as '' (no plaintext or length leaked).
const READ_SAFE_INPUT_VALUE_FN = ${readSafeInputValueExpr};

${normalizeFramePath.toString()}

${extractFrameIdentity.toString()}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

class WebDriverClient {
  constructor(baseUrl, sessionId) {
    this.baseUrl = baseUrl.replace(/\\/+$/, '');
    this.sessionId = sessionId;
    this.child = null;
  }

  static async launch({ headless, ignoreHttpsErrors: acceptInsecureCerts, chromeBinary, chromedriver, chromeArgs, timeoutSeconds, unhandledPromptBehavior }) {
    let endpoint = process.env.CHROMEDRIVER_URL || '';
    let child = null;
    if (!endpoint) {
      const port = await findFreePort();
      const bin = chromedriver || 'chromedriver';
      const args = ['--port=' + port, '--allowed-ips=127.0.0.1'];
      child = spawn(bin, args, { stdio: 'ignore', windowsHide: true });
      let spawnError = null;
      child.on('error', (err) => { spawnError = err; });
      endpoint = 'http://127.0.0.1:' + port;
      const deadline = performance.now() + 15000;
      let ready = false;
      while (performance.now() < deadline) {
        if (spawnError) {
          throw new Error('ChromeDriver 启动失败：' + (spawnError.message || spawnError.code || String(spawnError)));
        }
        try {
          const res = await fetch(endpoint + '/status');
          if (res.ok) {
            ready = true;
            break;
          }
        } catch {
          // Wait for ChromeDriver to listen.
        }
        if (spawnError) {
          throw new Error('ChromeDriver 启动失败：' + (spawnError.message || spawnError.code || String(spawnError)));
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error('ChromeDriver 启动失败，' + (child.signalCode ? '信号 ' + child.signalCode : '退出码 ' + child.exitCode));
        }
        await sleepMs(50);
      }
      if (!ready) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        throw new Error('ChromeDriver 启动超时（15s 内未就绪）');
      }
    }

    const args = [...chromeArgs, headless ? '--window-size=1920,1080' : '--start-maximized'];
    if (headless) args.push('--headless=new');
    if (acceptInsecureCerts) args.push('--ignore-certificate-errors');
    const chromeOptions = { args };
    if (chromeBinary) chromeOptions.binary = chromeBinary;

    const VALID_PROMPT_BEHAVIORS = new Set(['accept', 'dismiss', 'ignore', 'accept and notify', 'dismiss and notify']);
    const requestedPromptBehavior = String(unhandledPromptBehavior || process.env.UNHANDLED_PROMPT_BEHAVIOR || 'ignore').trim().toLowerCase();
    const promptBehavior = VALID_PROMPT_BEHAVIORS.has(requestedPromptBehavior) ? requestedPromptBehavior : 'ignore';

    const payload = {
      capabilities: {
        alwaysMatch: {
          browserName: 'chrome',
          acceptInsecureCerts,
          unhandledPromptBehavior: promptBehavior,
          pageLoadStrategy: 'eager',
          'goog:chromeOptions': chromeOptions,
        },
      },
    };
    let client = null;
    try {
      const res = await fetch(endpoint + '/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || data.value?.error) {
        throw new Error('创建 WebDriver 会话失败：' + (data.value?.message || res.status));
      }
      client = new WebDriverClient(endpoint, data.value.sessionId);
      client.child = child;
      await client.cmd('POST', '/timeouts', { pageLoad: Math.round(timeoutSeconds * 1000) });
      return client;
    } catch (err) {
      if (client) await client.quit().catch(() => {});
      else if (child && child.exitCode === null && child.signalCode === null) child.kill();
      throw err;
    }
  }

  async cmd(method, path, body = undefined) {
    const res = await fetch(this.baseUrl + '/session/' + this.sessionId + path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (!res.ok || (data.value && typeof data.value === 'object' && data.value.error)) {
      const msg = data.value?.message || data.value?.error || ('HTTP ' + res.status);
      const err = new Error(msg);
      if (String(msg).toLowerCase().includes('timeout')) err.name = 'TimeoutError';
      throw err;
    }
    return data.value;
  }

  async get(url) { wdFrameStacks.set(this, []); await this.cmd('POST', '/url', { url }); }
  async refresh() { wdFrameStacks.set(this, []); await this.cmd('POST', '/refresh', {}); }
  async currentUrl() { return this.cmd('GET', '/url'); }
  async title() { return this.cmd('GET', '/title'); }
  async windowHandles() { return this.cmd('GET', '/window/handles'); }
  async currentWindowHandle() { return this.cmd('GET', '/window'); }
  async switchToWindow(handle) { await this.cmd('POST', '/window', { handle }); }
  async newWindow(type = 'tab') { return this.cmd('POST', '/window/new', { type }); }
  async closeWindow() { return this.cmd('DELETE', '/window'); }
  async switchToDefaultContent() { await this.cmd('POST', '/frame', { id: null }); }
  async switchToFrame(element) { await this.cmd('POST', '/frame', { id: element }); }
  async executeScript(script, ...args) { return this.cmd('POST', '/execute/sync', { script, args }); }

  async quit() {
    try {
      await this.cmd('DELETE', '');
    } catch {
      // Ignore close failures.
    } finally {
      if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
        this.child.kill();
      }
    }
  }
}

async function seleniumTabs(driver) {
  const handles = await driver.windowHandles();
  if (!handles.length) throw new Error('所有标签页都已关闭');
  let current;
  try {
    current = await driver.currentWindowHandle();
  } catch {
    current = handles[0];
  }
  for (const h of handles) {
    if (h !== current) {
      await driver.switchToWindow(h);
      await driver.closeWindow();
    }
  }
  await driver.switchToWindow(current);

  return new Tabs(
    () => driver.windowHandles(),
    (h) => driver.switchToWindow(h),
    async (url) => {
      const created = await driver.newWindow('tab');
      const handle = created?.handle ?? (await driver.currentWindowHandle());
      await driver.switchToWindow(handle);
      await driver.get(url);
      return handle;
    },
    async (h) => {
      await driver.switchToWindow(h);
      await driver.closeWindow();
    },
    async (h) => {
      let old = null;
      try { old = await driver.currentWindowHandle(); } catch { old = null; }
      await driver.switchToWindow(h);
      const val = await driver.currentUrl();
      const live = await driver.windowHandles();
      if (old && live.includes(old)) await driver.switchToWindow(old);
      return val;
    },
    async (h, timeout) => {
      if (h === null) {
        await sleepMs(timeout * 1000);
        return;
      }
      const deadline = performance.now() + timeout * 1000;
      while ((await driver.executeScript('return document.readyState')) === 'loading') {
        if (performance.now() >= deadline) throw new Error('标签页加载超时');
        await sleepMs(50);
      }
    },
    current,
  );
}

class AssertionDriver {
  constructor(wd) {
    this.wd = wd;
    this.timeoutMs = Math.round(TIMEOUT * 1000);
    this._pendingDialogs = [];
  }

  _isNoSuchAlert(error) {
    return /no such alert/i.test(String(error?.message ?? error));
  }

  _isUnexpectedAlert(error) {
    return /unexpected alert open/i.test(String(error?.message ?? error));
  }

  async _answerAlert({ response, promptText = null }) {
    if (promptText !== null && promptText !== undefined) {
      await this.wd.cmd('POST', '/alert/text', { text: String(promptText) });
    }
    await this.wd.cmd('POST', response === 'dismiss' ? '/alert/dismiss' : '/alert/accept', {});
  }

  async _drainQueuedDialogs(waitMs = 0) {
    const deadline = performance.now() + Math.max(0, waitMs);
    while (this._pendingDialogs.length > 0) {
      try {
        await this.wd.cmd('GET', '/alert/text');
      } catch (error) {
        if (!this._isNoSuchAlert(error)) throw error;
        if (performance.now() >= deadline) return false;
        await sleepMs(50);
        continue;
      }
      const next = this._pendingDialogs.shift();
      await this._answerAlert(next);
    }
    return true;
  }

  _elementId(node) {
    return node[ELEMENT_KEY] || node.ELEMENT;
  }

  async _query(locator, root = null) {
    try {
      const found = await this.wd.executeScript(
        'return (' + DOM_JS + ')(arguments[1] ? arguments[1].shadowRoot : document).find(arguments[0]);',
        locator,
        root,
      );
      return Array.isArray(found) ? found : [];
    } catch (error) {
      let message = String(error?.message ?? error).split(/\\r?\\n/)[0];
      if (message.includes('业务目标不唯一：')) {
        message = message.slice(message.indexOf('业务目标不唯一：'));
      }
      throw new StepError(LOCATOR, '定位读取失败：' + message);
    }
  }

  get _frameStack() {
    let stack = wdFrameStacks.get(this.wd);
    if (!stack) {
      stack = [];
      wdFrameStacks.set(this.wd, stack);
    }
    return stack;
  }

  set _frameStack(value) {
    wdFrameStacks.set(this.wd, value);
  }

  _frameContextKey(ctx) {
    const list = Array.isArray(ctx) ? ctx : [];
    if (!list.length) {
      return this._frameStack.length > 0
        ? JSON.stringify({ activeStack: this._frameStack.length })
        : JSON.stringify({ explicitTop: true });
    }
    const frames = list.filter((seg) => seg && seg.kind === 'frame');
    if (!frames.length) return JSON.stringify({ explicitTop: true });
    return JSON.stringify({ frames });
  }

  async _findFrameNode(entry) {
    for (const cand of entry.candidates || []) {
      try {
        const found = await this._query(cand, null);
        const wanted = cand.nth ?? 0;
        if (found.length > wanted) {
          const candidateNode = found[wanted];
          const tag = String(await this.wd.executeScript('return (arguments[0].tagName || "").toLowerCase();', candidateNode));
          if (tag === 'iframe' || tag === 'frame') return candidateNode;
        }
      } catch {
        // Retry or fall back to child iframe identity scan.
      }
    }
    try {
      const matched = await this.wd.executeScript(
        'const wantedPath = arguments[0], srcHint = arguments[1], hasIdentity = arguments[2];'
        + 'const norm = ' + normalizeFramePath.toString() + ';'
        + 'const frames = Array.from(document.querySelectorAll("iframe, frame"));'
        + 'const nonBlank = frames.filter((f) => { const s = (f.getAttribute("src") || "").trim(); return s && !/^about:blank$/i.test(s); });'
        + 'if (wantedPath || srcHint) {'
        + '  const hit = nonBlank.find((f) => { const s = (f.getAttribute("src") || "").trim(); return (wantedPath && norm(s) === wantedPath) || (srcHint && s.includes(srcHint)); });'
        + '  if (hit) return hit;'
        + '}'
        + 'if (!hasIdentity && nonBlank.length === 1) return nonBlank[0];'
        + 'return null;',
        entry.wantedPath || '',
        entry.srcHint || '',
        Boolean(entry.hasIdentity),
      );
      if (matched) return matched;
    } catch {
      // Ignore transient frame lookup failure during polling.
    }
    return null;
  }

  async _applyFrameStack() {
    await this.wd.switchToDefaultContent();
    for (const entry of this._frameStack) {
      let switched = false;
      if (entry.node) {
        try {
          await this.wd.switchToFrame(entry.node);
          switched = true;
        } catch {
          entry.node = null;
        }
      }
      if (!switched) {
        const node = await this._findFrameNode(entry);
        if (!node) throw new StepError(LOCATOR, '当前 iframe 已不存在或已卸载');
        entry.node = node;
        await this.wd.switchToFrame(node);
      }
    }
  }

  async enterFrame(locator, timeoutMs = 20000, step = null) {
    const deadline = performance.now() + Math.max(0, Number(timeoutMs) || 0);
    const candidates = [];
    if (locator) candidates.push(locator);
    for (const item of (step && step.locators) || []) {
      if (item !== locator) candidates.push(item);
    }
    const { wantedPath, srcHint, hasIdentity } = extractFrameIdentity(candidates, (locator && locator.frame_url) || (step && step.frame_url) || '');
    const entry = { candidates, wantedPath, srcHint, hasIdentity, node: null };
    while (true) {
      await this._applyFrameStack();
      const node = await this._findFrameNode(entry);
      if (node) {
        await this.wd.switchToFrame(node);
        entry.node = node;
        this._frameStack.push(entry);
        return;
      }
      if (performance.now() >= deadline) throw new StepError(LOCATOR, '找不到目标 iframe');
      await sleepMs(100);
    }
  }

  async exitFrame(to = 'top') {
    if (to === 'parent' && this._frameStack.length > 0) this._frameStack.pop();
    else this._frameStack = [];
    await this._applyFrameStack();
  }

  async _root(path) {
    if (!path.length) {
      await this._applyFrameStack();
      return null;
    }
    await this.wd.switchToDefaultContent();
    let root = null;
    for (let i = 0; i < path.length; i += 1) {
      const index = i + 1;
      const segment = path[i];
      let node = null;
      for (const candidate of segment.locators) {
        const found = await this._query(candidate, root);
        const wanted = candidate.nth ?? 0;
        if (found.length > wanted) {
          node = found[wanted];
          break;
        }
      }
      if (!node) {
        throw new StepError(LOCATOR, '第 ' + index + ' 层 ' + segment.kind + ' 上下文未找到，不能判断目标元素不存在');
      }
      if (segment.kind === 'frame') {
        const tag = await this.wd.executeScript('return (arguments[0].tagName || "").toLowerCase();', node);
        if (tag !== 'iframe' && tag !== 'frame') {
          throw new StepError(LOCATOR, '第 ' + index + ' 层上下文不是 iframe');
        }
        await this.wd.switchToFrame(node);
        root = null;
      } else {
        const hasShadow = await this.wd.executeScript('return arguments[0].shadowRoot !== null;', node);
        if (!hasShadow) {
          throw new StepError(LOCATOR, '第 ' + index + ' 层没有开放的 Shadow DOM；不支持 closed 模式');
        }
        root = node;
      }
    }
    return root;
  }

  async _all(locator) {
    try {
      const root = await this._root(locator.context ?? []);
      return await this._query(locator, root);
    } catch (error) {
      if (error instanceof StepError) throw error;
      throw new StepError(LOCATOR, '定位上下文读取失败：' + (error?.name || 'Error'));
    }
  }

  async _one(locator) {
    const found = await this._all(locator);
    const index = locator.nth ?? 0;
    if (found.length <= index) {
      throw new StepError(LOCATOR, '页面上找不到：' + ir.describeLocator(locator));
    }
    return found[index];
  }

  async count(locator) {
    return (await this._all(locator)).length;
  }

  async _checked(node) {
    const state = await this.wd.executeScript('return (' + DOM_JS + ')().checkedState(arguments[0]);', node);
    if (state !== null && state !== undefined) return Boolean(state);
    return Boolean(await this.wd.cmd('GET', '/element/' + this._elementId(node) + '/selected'));
  }

  async read(locator, what, arg = null) {
    const node = await this._one(locator);
    const eid = this._elementId(node);
    if (what === 'visible') {
      return Boolean(await this.wd.cmd('GET', '/element/' + eid + '/displayed'));
    }
    if (what === 'checked') return this._checked(node);
    if (what === 'enabled') {
      return Boolean(await this.wd.cmd('GET', '/element/' + eid + '/enabled'));
    }
    if (what === 'value') {
      return this.wd.executeScript('return (' + READ_SAFE_INPUT_VALUE_FN + ')(arguments[0]);', node);
    }
    if (what === 'attribute') {
      return this.wd.executeScript('return arguments[0].getAttribute(arguments[1]);', node, arg);
    }
    return this.wd.executeScript('return (' + READ_FORM_CONTROL_VALUE_FN + ')(arguments[0]);', node);
  }

  async image(locator) {
    const node = await this._one(locator);
    const b64 = await this.wd.cmd('GET', '/element/' + this._elementId(node) + '/screenshot');
    return Buffer.from(b64, 'base64');
  }

  async act(locator, op, value) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const node = await this._one(locator);
        const eid = this._elementId(node);
        await this.wd.executeScript('arguments[0].scrollIntoView({block:"center"});', node);
        if (op === 'fill' || op === 'type') {
          if (op === 'fill') await this.wd.cmd('POST', '/element/' + eid + '/clear', {});
          if (value) await this.wd.cmd('POST', '/element/' + eid + '/value', { text: String(value) });
        } else if (op === 'select') {
          const ok = await this.wd.executeScript(
            'const sel = arguments[0], values = arguments[1];'
            + 'const opts = Array.from(sel.options);'
            + 'const chosen = (sel.multiple ? values : values.slice(0, 1)).map(val =>'
            + 'opts.find(o => o.value === val) || opts.find(o => o.text.trim() === val));'
            + 'if ((!sel.multiple && !chosen.length) || chosen.some(option => !option)) return false;'
            + 'if (sel.multiple) for (const option of opts) option.selected = chosen.includes(option);'
            + 'else sel.value = chosen[0].value;'
            + 'sel.dispatchEvent(new Event("input", { bubbles: true }));'
            + 'sel.dispatchEvent(new Event("change", { bubbles: true }));'
            + 'return true;',
            node,
            (Array.isArray(value) ? value : [value]).map(String),
          );
          if (!ok) throw new Error('下拉选项不存在：' + value);
        } else if (op === 'upload') {
          const files = Array.isArray(value) ? value.join('\\n') : String(value);
          await this.wd.cmd('POST', '/element/' + eid + '/value', { text: files });
        } else if (op === 'click') {
          await this.wd.cmd('POST', '/element/' + eid + '/click', {});
        } else if (op === 'drag') {
          if (this._frameContextKey(locator.context) !== this._frameContextKey(value?.context)) {
            throw new Error('Selenium 导出暂不支持跨 iframe 拖拽，请改用 Playwright 回放');
          }
          const destination = await this._one(value);
          await this.wd.cmd('POST', '/actions', {
            actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [
              { type: 'pointerMove', origin: node, x: 0, y: 0 },
              { type: 'pointerDown', button: 0 },
              { type: 'pointerMove', origin: destination, x: 0, y: 0, duration: 350 },
              { type: 'pointerUp', button: 0 },
            ] }],
          });
        } else if (op === 'dblclick') {
          await this.wd.cmd('POST', '/actions', {
            actions: [{
              type: 'pointer',
              id: 'mouse',
              parameters: { pointerType: 'mouse' },
              actions: [
                { type: 'pointerMove', origin: node, x: 0, y: 0 },
                { type: 'pointerDown', button: 0 },
                { type: 'pointerUp', button: 0 },
                { type: 'pointerDown', button: 0 },
                { type: 'pointerUp', button: 0 },
              ],
            }],
          });
        } else if (op === 'hover') {
          await this.wd.cmd('POST', '/actions', {
            actions: [{
              type: 'pointer',
              id: 'mouse',
              parameters: { pointerType: 'mouse' },
              actions: [{ type: 'pointerMove', origin: node, x: 0, y: 0 }],
            }],
          });
        } else if (op === 'check' || op === 'uncheck') {
          if ((await this._checked(node)) !== (op === 'check')) {
            await this.wd.cmd('POST', '/element/' + eid + '/click', {});
          }
        } else {
          throw new Error('不支持的动作：' + op);
        }
        break;
      } catch (error) {
        if (attempt === 0 && this._isUnexpectedAlert(error) && this._pendingDialogs.length > 0) {
          const before = this._pendingDialogs.length;
          await this._drainQueuedDialogs(0);
          if (this._pendingDialogs.length < before) continue;
        }
        throw error;
      }
    }
    if (this._pendingDialogs.length > 0) {
      const waitMs = ['click', 'dblclick', 'check', 'uncheck'].includes(op) ? Math.min(this.timeoutMs, 1000) : 0;
      await this._drainQueuedDialogs(waitMs);
    }
  }

  async focusHint() {
    try {
      await this.wd.switchToDefaultContent();
      return await this.wd.executeScript('return (' + DOM_JS + ')().focusHint();');
    } catch {
      return null;
    }
  }

  async handleDialog(response, promptText = null) {
    const spec = { response, promptText };
    try {
      await this.wd.cmd('GET', '/alert/text');
      await this._answerAlert(spec);
      return;
    } catch (error) {
      if (!this._isNoSuchAlert(error)) throw error;
    }
    this._pendingDialogs.push(spec);
  }

  async press(locator, key) {
    const parts = key.split('+').map((p) => KEYS[p] || p);
    const text = parts.join('');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        if (locator) {
          const node = await this._one(locator);
          await this.wd.cmd('POST', '/element/' + this._elementId(node) + '/value', { text });
        } else {
          await this.wd.switchToDefaultContent();
          const keyActions = [];
          for (const k of parts.slice(0, -1)) keyActions.push({ type: 'keyDown', value: k });
          keyActions.push({ type: 'keyDown', value: parts.at(-1) });
          keyActions.push({ type: 'keyUp', value: parts.at(-1) });
          for (const k of parts.slice(0, -1).reverse()) keyActions.push({ type: 'keyUp', value: k });
          await this.wd.cmd('POST', '/actions', {
            actions: [{ type: 'key', id: 'keyboard', actions: keyActions }],
          });
        }
        break;
      } catch (error) {
        if (attempt === 0 && this._isUnexpectedAlert(error) && this._pendingDialogs.length > 0) {
          const before = this._pendingDialogs.length;
          await this._drainQueuedDialogs(0);
          if (this._pendingDialogs.length < before) continue;
        }
        throw error;
      }
    }
    if (this._pendingDialogs.length > 0) {
      await this._drainQueuedDialogs(Math.min(this.timeoutMs, 1000));
    }
  }

  async url() { return this.wd.currentUrl(); }
  async title() { await this.wd.switchToDefaultContent(); return this.wd.title(); }
}
`;
}
