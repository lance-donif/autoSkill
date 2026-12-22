import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';

import {
  MARK_CLICKABLES_JS,
  PAGE_FEED_JS,
  buildDiscoveryScript,
} from '../../skills/autoskill/app/autoskill/recorder/dom-discover.mts';
import { DOM_SNAPSHOT_FN } from '../../skills/autoskill/app/autoskill/recorder/context.mts';
import {
  parseSnapshotArgs,
  mergeDeltaRefs,
} from '../../skills/autoskill/app/autoskill/recorder/session.mts';
import type { RecordingState } from '../../skills/autoskill/app/autoskill/recorder/session-state.mts';

// ---------------------------------------------------------------------------
// 轻量 DOM 模拟器（无真实浏览器依赖）
// ---------------------------------------------------------------------------

interface MockRect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

interface MockStyle {
  display: string;
  visibility: string;
  opacity: string;
  cursor: string;
  position: string;
  fontFamily: string;
  [key: string]: string;
}

interface MockShadowRoot {
  nodeType: 11;
  ownerDocument: MockDocument;
  querySelectorAll: (sel: string) => MockElement[];
  querySelector: (sel: string) => MockElement | null;
}

interface MockElement {
  nodeType: 1;
  tagName: string;
  localName: string;
  namespaceURI: string;
  id: string;
  className: string;
  type: string;
  value: string;
  checked: boolean;
  disabled: boolean;
  readOnly: boolean;
  required: boolean;
  multiple: boolean;
  open: boolean;
  isContentEditable: boolean;
  options: unknown[];
  labels: unknown[];
  parentElement: MockElement | null;
  parentNode: MockElement | MockDocument | null;
  children: MockElement[];
  childNodes: MockElement[];
  ownerDocument: MockDocument | null;
  shadowRoot: MockShadowRoot | null;
  contentDocument: MockDocument | null;
  onclick: (() => void) | null;
  _rect: MockRect;
  _style: MockStyle;
  _ownText: string;
  classList: {
    contains: (c: string) => boolean;
    [Symbol.iterator]: () => Generator<string>;
  };
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, val: unknown) => void;
  removeAttribute: (name: string) => void;
  hasAttribute: (name: string) => boolean;
  getBoundingClientRect: () => MockRect;
  getClientRects: () => MockRect[];
  appendChild: (child: MockElement) => MockElement;
  contains: (other: unknown) => boolean;
  closest: (sel: string) => MockElement | null;
  matches: (sel: string) => boolean;
  querySelectorAll: (sel: string) => MockElement[];
  querySelector: (sel: string) => MockElement | null;
  cloneNode: () => MockElement;
  remove: () => void;
  textContent: string;
  innerText: string;
}

interface MockElementOptions {
  id?: string;
  className?: string;
  attrs?: Record<string, string | number | boolean | null | undefined>;
  rect?: Partial<MockRect>;
  style?: Partial<MockStyle>;
  type?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  required?: boolean;
  multiple?: boolean;
  open?: boolean;
  options?: unknown[];
  labels?: unknown[];
  ownerDocument?: MockDocument | null;
  shadowRoot?: MockShadowRoot | null;
  contentDocument?: MockDocument | null;
  onclick?: (() => void) | null;
  text?: string;
  extra?: Record<string, unknown>;
  children?: MockElement[];
}

interface MockWindow {
  innerWidth: number;
  innerHeight: number;
  scrollX: number;
  scrollY: number;
  location: { href: string };
  CSS: { escape: (s: unknown) => string };
  getComputedStyle: (el?: Partial<MockElement> | null) => MockStyle;
  document: MockDocument;
}

interface MockDocument {
  nodeType: 9;
  URL: string;
  title: string;
  documentElement: MockElement | null;
  body: MockElement | null;
  children: MockElement[];
  defaultView: MockWindow | null;
  querySelectorAll: (sel: string) => MockElement[];
  querySelector: (sel: string) => MockElement | null;
  getElementById: (id: string) => MockElement | null;
  elementFromPoint: (x: number, y: number) => MockElement | null;
  evaluate: () => { snapshotLength: number; snapshotItem: () => null };
}

interface MockDocumentOptions {
  url?: string;
  title?: string;
  innerWidth?: number;
  innerHeight?: number;
  elementFromPoint?: ((x: number, y: number) => MockElement | null) | null;
}

function parseSimpleSelectorList(selectorList: string): string[] {
  return String(selectorList || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function splitClasses(cls: unknown): string[] {
  return typeof cls === 'string' && cls.trim()
    ? cls.trim().split(/\s+/).filter(Boolean)
    : [];
}

function matchesSingleCompound(el: MockElement | null | undefined, compound: string): boolean {
  if (!el || el.nodeType !== 1) return false;
  let sel = compound.trim();
  if (!sel) return false;
  if (sel === '*') return true;

  // 处理 :not(...)
  const notMatches: string[] = [];
  sel = sel.replace(/:not\(([^()]+)\)/g, (_: string, inner: string) => {
    notMatches.push(inner.trim());
    return '';
  });
  for (const neg of notMatches) {
    if (matchesSingleCompound(el, neg)) return false;
  }

  // 处理 [attr], [attr="val"], [attr*="val"]
  const attrRegex = /\[([^\]=~*^$|]+)(?:([*^$]?=)["']?([^"'\]]*)["']?)?(?:\s+[is])?\]/g;
  let m: RegExpExecArray | null;
  while ((m = attrRegex.exec(sel)) !== null) {
    const attrName = m[1] ?? '';
    const op = m[2];
    const expected = m[3] ?? '';
    const actual = el.getAttribute(attrName);
    if (!op) {
      if (!el.hasAttribute(attrName)) return false;
    } else if (op === '=') {
      if (actual === null || actual !== expected) return false;
    } else if (op === '*=') {
      if (actual === null || !actual.includes(expected)) return false;
    } else if (op === '^=') {
      if (actual === null || !actual.startsWith(expected)) return false;
    } else if (op === '$=') {
      if (actual === null || !actual.endsWith(expected)) return false;
    }
  }
  sel = sel.replace(attrRegex, '');

  // 处理 #id
  const idMatch = sel.match(/#([A-Za-z0-9_-]+)/);
  if (idMatch) {
    if (el.id !== idMatch[1]) return false;
    sel = sel.replace(idMatch[0], '');
  }

  // 处理 .class
  const clsRegex = /\.([A-Za-z0-9_-]+)/g;
  const classes = splitClasses(el.className);
  let cm: RegExpExecArray | null;
  while ((cm = clsRegex.exec(sel)) !== null) {
    const clsName = cm[1];
    if (!clsName || !classes.includes(clsName)) return false;
  }
  sel = sel.replace(clsRegex, '');

  // 处理剩余 tagName
  const tag = sel.trim().toLowerCase();
  if (tag && tag !== '*' && el.localName !== tag) return false;

  return true;
}

function matchesSelector(el: MockElement, selectorList: string): boolean {
  const parts = parseSimpleSelectorList(selectorList);
  return parts.some((part) => matchesSingleCompound(el, part));
}

function createMockElement(tagName: string, opts: MockElementOptions = {}): MockElement {
  const localName = String(tagName).toLowerCase();
  const attrs = new Map<string, string>();
  if (opts.id) attrs.set('id', String(opts.id));
  if (opts.className) attrs.set('class', String(opts.className));
  if (opts.attrs) {
    for (const [k, v] of Object.entries(opts.attrs)) {
      if (v === true) attrs.set(k, '');
      else if (v !== false && v !== null && v !== undefined) attrs.set(k, String(v));
    }
  }

  const rect = opts.rect ?? { left: 10, top: 10, width: 120, height: 36, right: 130, bottom: 46 };
  const style: MockStyle = {
    display: 'block',
    visibility: 'visible',
    opacity: '1',
    cursor: 'default',
    position: 'static',
    fontFamily: '',
    ...opts.style,
  };

  const el: MockElement = {
    nodeType: 1,
    tagName: localName.toUpperCase(),
    localName,
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    id: opts.id ?? '',
    className: opts.className ?? '',
    type: opts.type ?? attrs.get('type') ?? '',
    value: opts.value ?? attrs.get('value') ?? '',
    checked: Boolean(opts.checked),
    disabled: Boolean(opts.disabled || attrs.has('disabled')),
    readOnly: Boolean(opts.readOnly || attrs.has('readonly')),
    required: Boolean(opts.required || attrs.has('required')),
    multiple: Boolean(opts.multiple || attrs.has('multiple')),
    open: opts.open !== undefined ? Boolean(opts.open) : true,
    isContentEditable: attrs.get('contenteditable') === 'true',
    options: opts.options ?? [],
    labels: opts.labels ?? [],
    parentElement: null,
    parentNode: null,
    children: [],
    childNodes: [],
    ownerDocument: opts.ownerDocument ?? null,
    shadowRoot: opts.shadowRoot ?? null,
    contentDocument: opts.contentDocument ?? null,
    onclick: opts.onclick ?? null,
    _rect: {
      left: rect.left ?? 0,
      top: rect.top ?? 0,
      width: rect.width ?? 0,
      height: rect.height ?? 0,
      right: (rect.left ?? 0) + (rect.width ?? 0),
      bottom: (rect.top ?? 0) + (rect.height ?? 0),
    },
    _style: style,
    _ownText: opts.text ?? '',
    classList: {
      contains: (c: string) => splitClasses(el.className).includes(c),
      [Symbol.iterator]: function* iter() {
        yield* splitClasses(el.className);
      },
    },
    getAttribute(name: string) {
      if (name === 'id') return el.id || null;
      if (name === 'class') return el.className || null;
      return attrs.get(name) ?? null;
    },
    setAttribute(name: string, val: unknown) {
      attrs.set(name, String(val));
      if (name === 'id') el.id = String(val);
      if (name === 'class') el.className = String(val);
    },
    removeAttribute(name: string) {
      attrs.delete(name);
      if (name === 'id') el.id = '';
      if (name === 'class') el.className = '';
    },
    hasAttribute(name: string) {
      if (name === 'id') return Boolean(el.id);
      if (name === 'class') return Boolean(el.className);
      return attrs.has(name);
    },
    getBoundingClientRect() {
      return { ...el._rect };
    },
    getClientRects() {
      return el._rect.width > 0 && el._rect.height > 0 && el._style.display !== 'none'
        ? [el.getBoundingClientRect()]
        : [];
    },
    appendChild(child: MockElement) {
      child.parentElement = el;
      child.parentNode = el;
      if (el.ownerDocument && !child.ownerDocument) {
        setOwnerDocRecursive(child, el.ownerDocument);
      }
      el.children.push(child);
      el.childNodes.push(child);
      return child;
    },
    contains(other: unknown) {
      if (!other) return false;
      if (other === el) return true;
      for (const ch of el.children) {
        if (ch.contains?.(other)) return true;
      }
      return false;
    },
    closest(sel: string) {
      let cur: MockElement | null = el;
      while (cur && cur.nodeType === 1) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    matches(sel: string) {
      return matchesSelector(el, sel);
    },
    querySelectorAll(sel: string) {
      const results: MockElement[] = [];
      const walk = (node: MockElement) => {
        for (const ch of node.children || []) {
          if (matchesSelector(ch, sel)) results.push(ch);
          walk(ch);
        }
      };
      walk(el);
      return results;
    },
    querySelector(sel: string) {
      return el.querySelectorAll(sel)[0] ?? null;
    },
    cloneNode() {
      return createMockElement(el.localName, {
        id: el.id,
        className: el.className,
        text: el.textContent,
        rect: el._rect,
        style: el._style,
      });
    },
    remove() {
      if (!el.parentElement) return;
      el.parentElement.children = el.parentElement.children.filter((c) => c !== el);
      el.parentElement.childNodes = el.parentElement.childNodes.filter((c) => c !== el);
    },
    get textContent() {
      if (el._ownText) return el._ownText;
      return el.children.map((c) => c.textContent).join(' ');
    },
    set textContent(val: string) {
      el._ownText = String(val);
    },
    get innerText() {
      return el.textContent;
    },
    set innerText(val: string) {
      el._ownText = String(val);
    },
  };

  if (opts.extra && typeof opts.extra === 'object') {
    Object.assign(el, opts.extra);
  }
  if (Array.isArray(opts.children)) {
    for (const child of opts.children) {
      el.appendChild(child);
    }
  }
  return el;
}

function setOwnerDocRecursive(node: MockElement, doc: MockDocument): void {
  node.ownerDocument = doc;
  for (const ch of node.children || []) {
    setOwnerDocRecursive(ch, doc);
  }
}

function createMockDocument({
  url = 'https://shop.example.com/catalog',
  title = '电商微前端测试页',
  innerWidth = 1440,
  innerHeight = 900,
  elementFromPoint = null,
}: MockDocumentOptions = {}): { doc: MockDocument; win: MockWindow; body: MockElement } {
  const doc: MockDocument = {
    nodeType: 9,
    URL: url,
    title,
    documentElement: null,
    body: null,
    children: [],
    defaultView: null,
    querySelectorAll(sel: string) {
      return doc.body ? doc.body.querySelectorAll(sel) : [];
    },
    querySelector(sel: string) {
      return doc.querySelectorAll(sel)[0] ?? null;
    },
    getElementById(id: string) {
      if (!doc.body) return null;
      const walk = (n: MockElement): MockElement | null => {
        if (n.id === id) return n;
        for (const c of n.children || []) {
          const hit = walk(c);
          if (hit) return hit;
        }
        return null;
      };
      return walk(doc.body);
    },
    elementFromPoint(x: number, y: number) {
      return typeof elementFromPoint === 'function' ? elementFromPoint(x, y) : null;
    },
    evaluate() {
      return { snapshotLength: 0, snapshotItem: () => null };
    },
  };

  const win: MockWindow = {
    innerWidth,
    innerHeight,
    scrollX: 0,
    scrollY: 0,
    location: { href: url },
    CSS: { escape: (s: unknown) => String(s).replace(/([^\w-])/g, '\\$1') },
    getComputedStyle: (el?: Partial<MockElement> | null) =>
      el?._style ?? { display: 'block', visibility: 'visible', opacity: '1', cursor: 'default', position: 'static', fontFamily: '' },
    document: doc,
  };
  doc.defaultView = win;

  const html = createMockElement('html', { ownerDocument: doc });
  html.parentNode = doc;
  doc.children = [html];
  const body = createMockElement('body', { ownerDocument: doc, rect: { left: 0, top: 0, width: innerWidth, height: innerHeight } });
  html.appendChild(body);
  doc.documentElement = html;
  doc.body = body;
  return { doc, win, body };
}

function createShadowRoot(ownerDoc: MockDocument, children: MockElement[] = []): MockShadowRoot {
  const hostContainer = createMockElement('div', { ownerDocument: ownerDoc });
  for (const ch of children) {
    hostContainer.appendChild(ch);
  }
  return {
    nodeType: 11,
    ownerDocument: ownerDoc,
    querySelectorAll: (sel: string) => hostContainer.querySelectorAll(sel),
    querySelector: (sel: string) => hostContainer.querySelector(sel),
  };
}

// ---------------------------------------------------------------------------
// 1. MARK_CLICKABLES_JS（Vue 3 / React / Vue 2 + 过滤与上限 300 保护）
// ---------------------------------------------------------------------------

void describe('MARK_CLICKABLES_JS 电商微前端点击标记', () => {
  void it('标记 Vue 3 (_vei)、React (__reactProps$)、Vue 2 (__vue__) 商品卡片/SKU 按钮，跳过非点击事件与原生按钮/异常尺寸', () => {
    const { doc, win, body } = createMockDocument({ innerWidth: 1200, innerHeight: 800 });

    const vue3Sku = createMockElement('div', {
      className: 'sku-card',
      rect: { width: 140, height: 48 },
      extra: { _vei: { onClick: () => {} } },
    });
    const vue3Mousedown = createMockElement('span', {
      className: 'sku-badge',
      rect: { width: 80, height: 24 },
      extra: { _vei: { onMousedown: () => {} } },
    });
    const vue3HoverOnly = createMockElement('div', {
      className: 'sku-hover-only',
      rect: { width: 140, height: 48 },
      extra: { _vei: { onMouseenter: () => {} } },
    });
    const reactCard = createMockElement('div', {
      className: 'product-card',
      rect: { width: 220, height: 180 },
      extra: { __reactProps$9k2a1: { onClick: () => {} } },
    });
    const reactPointer = createMockElement('li', {
      className: 'filter-chip',
      rect: { width: 90, height: 32 },
      extra: { __reactProps$abc: { onPointerDown: () => {} } },
    });
    const reactNoHandler = createMockElement('div', {
      className: 'plain-box',
      rect: { width: 120, height: 40 },
      extra: { __reactProps$def: { className: 'plain-box' } },
    });
    const vue2Listener = createMockElement('div', {
      className: 'vue2-sku-item',
      rect: { width: 100, height: 40 },
      extra: { __vue__: { $listeners: { click: () => {} } } },
    });
    const vue2NativeOn = createMockElement('div', {
      className: 'vue2-native-item',
      rect: { width: 100, height: 40 },
      extra: { __vue__: { $vnode: { data: { nativeOn: { click: () => {} } } } } },
    });

    // 应被跳过的元素
    const nativeBtn = createMockElement('button', {
      className: 'native-buy',
      rect: { width: 100, height: 40 },
      extra: { _vei: { onClick: () => {} } },
    });
    const alreadyHasOnclick = createMockElement('div', {
      className: 'already-clickable',
      rect: { width: 100, height: 40 },
      onclick: () => {},
      extra: { _vei: { onClick: () => {} } },
    });
    const tooSmall = createMockElement('div', {
      className: 'tiny-pixel',
      rect: { width: 3, height: 3 },
      extra: { _vei: { onClick: () => {} } },
    });
    // 1200 * 800 * 0.5 = 480000，这里 900 * 600 = 540000 > limit
    const hugeContainer = createMockElement('div', {
      className: 'huge-wrapper',
      rect: { width: 900, height: 600 },
      extra: { _vei: { onClick: () => {} } },
    });

    // 同源支付 iframe 中的 Vue 3 按钮 + 跨域抛出异常的 iframe
    const { doc: payDoc, body: payBody } = createMockDocument({ url: 'https://shop.example.com/pay' });
    const payFrameBtn = createMockElement('div', {
      className: 'iframe-pay-btn',
      rect: { width: 120, height: 40 },
      extra: { _vei: { onClick: () => {} } },
    });
    payBody.appendChild(payFrameBtn);
    const sameOriginFrame = createMockElement('iframe', { contentDocument: payDoc });
    const crossOriginFrame = createMockElement('iframe');
    Object.defineProperty(crossOriginFrame, 'contentDocument', {
      get() { throw new Error('SecurityError: cross-origin'); },
    });

    for (const el of [
      vue3Sku, vue3Mousedown, vue3HoverOnly,
      reactCard, reactPointer, reactNoHandler,
      vue2Listener, vue2NativeOn,
      nativeBtn, alreadyHasOnclick, tooSmall, hugeContainer,
      sameOriginFrame, crossOriginFrame,
    ]) {
      body.appendChild(el);
    }

    const originalExistingOnclick = alreadyHasOnclick.onclick;
    const marked = vm.runInNewContext(MARK_CLICKABLES_JS, {
      document: doc,
      innerWidth: win.innerWidth,
      innerHeight: win.innerHeight,
    });

    assert.equal(marked, 7);
    assert.equal(typeof vue3Sku.onclick, 'function');
    assert.equal(typeof vue3Mousedown.onclick, 'function');
    assert.equal(vue3HoverOnly.onclick, null);
    assert.equal(typeof reactCard.onclick, 'function');
    assert.equal(typeof reactPointer.onclick, 'function');
    assert.equal(reactNoHandler.onclick, null);
    assert.equal(typeof vue2Listener.onclick, 'function');
    assert.equal(typeof vue2NativeOn.onclick, 'function');
    assert.equal(typeof payFrameBtn.onclick, 'function');

    assert.equal(nativeBtn.onclick, null);
    assert.equal(alreadyHasOnclick.onclick, originalExistingOnclick);
    assert.equal(tooSmall.onclick, null);
    assert.equal(hugeContainer.onclick, null);
  });

  void it('超过 300 个可标记微前端 SKU 节点时触发上限 300 保护', () => {
    const { doc, win, body } = createMockDocument({ innerWidth: 1440, innerHeight: 900 });
    const nodes = [];
    for (let i = 0; i < 320; i += 1) {
      const node = createMockElement('div', {
        className: 'sku-cell',
        rect: { width: 80, height: 32 },
        extra: { _vei: { onClick: () => {} } },
      });
      nodes.push(node);
      body.appendChild(node);
    }

    const marked = vm.runInNewContext(MARK_CLICKABLES_JS, {
      document: doc,
      innerWidth: win.innerWidth,
      innerHeight: win.innerHeight,
    });

    assert.equal(marked, 300);
    assert.equal(typeof nodes[299]?.onclick, 'function');
    assert.equal(nodes[300]?.onclick, null);
    assert.equal(nodes[319]?.onclick, null);
  });
});

// ---------------------------------------------------------------------------
// 2. PAGE_FEED_JS（Element UI / Ant Design / Vant Toast 去重、截断、上限 10、排空）
// ---------------------------------------------------------------------------

void describe('PAGE_FEED_JS 电商 Toast 提示队列', () => {
  type MutationCallback = (records: Array<{ addedNodes: MockElement[]; target: MockElement }>) => void;

  function createFeedSandbox(doc: MockDocument, win: MockWindow) {
    const observers: MockMutationObserver[] = [];
    class MockMutationObserver {
      cb: MutationCallback;
      constructor(cb: MutationCallback) {
        this.cb = cb;
        observers.push(this);
      }
      observe() {}
      disconnect() {}
    }
    return {
      sandbox: {
        window: win,
        document: doc,
        MutationObserver: MockMutationObserver,
        WeakMap,
        WeakSet,
      },
      observers,
    };
  }

  void it('捕获 Element UI / Ant Design / Vant toast，支持去重、120 字符截断、上限 10 条及排空后清空', () => {
    const { doc, win, body } = createMockDocument();

    const elMsg = createMockElement('div', {
      className: 'el-message el-message--success',
      text: '商品已加入购物车',
      rect: { width: 200, height: 40 },
    });
    const elMsgDup = createMockElement('div', {
      className: 'el-message',
      text: '  商品已加入购物车  ',
      rect: { width: 200, height: 40 },
    });
    const hiddenToast = createMockElement('div', {
      className: 'ant-message-notice',
      text: '隐藏提示不应入队',
      rect: { width: 0, height: 0 },
    });
    const longText = `库存预警-${'SKU超长描述'.repeat(30)}`;
    const antLong = createMockElement('div', {
      className: 'ant-message-notice',
      text: longText,
      rect: { width: 260, height: 40 },
    });
    const vanToast = createMockElement('div', {
      className: 'van-toast',
      text: '优惠券领取成功',
      rect: { width: 160, height: 40 },
    });

    body.appendChild(elMsg);
    body.appendChild(elMsgDup);
    body.appendChild(hiddenToast);
    body.appendChild(antLong);
    body.appendChild(vanToast);

    // 再加入 11 条不同提示，验证队列上限 10 条
    for (let i = 1; i <= 11; i += 1) {
      body.appendChild(createMockElement('div', {
        className: 'van-toast',
        text: `批量通知 #${i}`,
        rect: { width: 120, height: 32 },
      }));
    }

    const { sandbox, observers } = createFeedSandbox(doc, win);
    const firstDrain = Array.from(vm.runInNewContext(PAGE_FEED_JS, sandbox) as Iterable<string>);

    assert.equal(firstDrain.length, 10);
    assert.equal(firstDrain[0], '商品已加入购物车');
    assert.equal(firstDrain[1]?.length, 120);
    assert.equal(firstDrain[1], longText.slice(0, 120));
    assert.equal(firstDrain[2], '优惠券领取成功');
    assert.equal(firstDrain[3], '批量通知 #1');
    assert.equal(firstDrain[9], '批量通知 #7');
    assert.ok(!firstDrain.includes('隐藏提示不应入队'));

    // 排空后再次读取为空
    const secondDrain = Array.from(vm.runInNewContext(PAGE_FEED_JS, sandbox) as Iterable<string>);
    assert.deepEqual(secondDrain, []);

    // 通过已注册的 MutationObserver 模拟动态弹出的 Vant Toast
    assert.equal(observers.length, 1);
    const liveToast = createMockElement('div', {
      className: 'van-toast',
      text: '支付成功，正在跳转订单页',
      rect: { width: 220, height: 40 },
    });
    observers[0]?.cb([{ addedNodes: [liveToast], target: body }]);

    const thirdDrain = Array.from(vm.runInNewContext(PAGE_FEED_JS, sandbox) as Iterable<string>);
    assert.deepEqual(thirdDrain, ['支付成功，正在跳转订单页']);
  });
});

// ---------------------------------------------------------------------------
// 3. buildDiscoveryScript()(mockDoc) 复杂电商微前端发现配额、去重键与属性
// ---------------------------------------------------------------------------

void describe('buildDiscoveryScript 复杂电商微前端发现', () => {
  void it('校验主区配额 80、侧边栏配额 25、结账弹窗豁免主区配额、Shadow DOM 与同源 iframe 统计', () => {
    const { doc, body } = createMockDocument({
      url: 'https://shop.example.com/checkout',
      title: '跨境电商收银台',
    });

    // 全局侧边栏导航：32 个链接（应被限制显示 25 个，但 global_nav_count 计数 32）
    const sider = createMockElement('nav', { className: 'ant-layout-sider', attrs: { role: 'navigation' } });
    for (let i = 1; i <= 32; i += 1) {
      sider.appendChild(createMockElement('a', {
        attrs: { href: `/nav/${i}` },
        text: `导航菜单${i}`,
        rect: { left: 0, top: i * 30, width: 160, height: 28 },
      }));
    }
    // 分开测两种配额，避免 15,000 字符的传输预算先截断主区。
    const navPage = createMockDocument();
    navPage.body.appendChild(sider);
    const nav = buildDiscoveryScript()(navPage.doc);
    assert.equal(nav.visible_controls.filter((c) => c.in_global_nav).length, 25);
    assert.equal(nav.global_nav_count, 32);

    // 主商品区：95 个可见 SKU 按钮（应被限制在 MAX_VISIBLE = 80）
    const main = createMockElement('main');
    for (let i = 1; i <= 95; i += 1) {
      main.appendChild(createMockElement('button', {
        id: `s${i}`,
        text: `SKU-${i}`,
        rect: { left: 200, top: i * 20, width: 110, height: 32 },
      }));
    }
    body.appendChild(main);

    // 结账弹窗：主区已满 80 后仍应能被发现（in_dialog: true 且豁免 MAX_VISIBLE）
    const dialogTitle = createMockElement('h2', { className: 'el-dialog__title', text: '结账确认' });
    const dialogConfirm = createMockElement('button', {
      text: '提交订单',
      attrs: { 'aria-label': '提交订单', 'data-testid': 'checkout-submit' },
      rect: { left: 500, top: 300, width: 120, height: 36 },
    });
    const dialog = createMockElement('div', {
      className: 'el-dialog',
      attrs: { role: 'dialog' },
      rect: { left: 400, top: 200, width: 400, height: 260 },
      children: [dialogTitle, dialogConfirm],
    });
    body.appendChild(dialog);

    // Open Shadow DOM 自定义组件
    const shadowBtn = createMockElement('button', {
      text: 'Shadow规格选择',
      attrs: { 'data-testid': 'shadow-sku-btn' },
      rect: { left: 600, top: 100, width: 120, height: 36 },
    });
    const shadowHost = createMockElement('sku-selector', {
      shadowRoot: createShadowRoot(doc, [shadowBtn]),
      rect: { left: 600, top: 100, width: 140, height: 40 },
    });
    body.appendChild(shadowHost);

    // 同源支付 iframe
    const { doc: d1Doc, body: d1Body } = createMockDocument({ url: 'https://shop.example.com/pay/d1' });
    d1Body.appendChild(createMockElement('button', {
      text: '深度1支付按钮',
      attrs: { 'data-testid': 'iframe-d1-btn' },
      rect: { width: 120, height: 36 },
    }));
    const d1Frame = createMockElement('iframe', {
      id: 'pay-iframe',
      attrs: { src: '/pay/d1', title: '同源支付' },
      contentDocument: d1Doc,
      rect: { width: 400, height: 300 },
    });
    body.appendChild(d1Frame);

    const discover = buildDiscoveryScript();
    const res = discover(doc);

    assert.ok(JSON.stringify(res).length <= 15_000);
    const dialogControls = res.visible_controls.filter((c) => c.in_dialog);
    const mainControls = res.visible_controls.filter((c) => !c.in_global_nav && !c.in_dialog);

    assert.equal(mainControls.length, 80);

    assert.equal(dialogControls.length, 1);
    assert.equal(dialogControls[0]?.label, '提交订单');
    assert.equal(dialogControls[0]?.dialog_label, '结账确认');
    assert.equal(res.dialogs.length, 1);
    assert.equal(res.dialogs[0]?.label, '结账确认');

    assert.equal(res.shadow_roots, 1);
    assert.equal(res.iframes.length, 1);
    assert.equal(res.iframes[0]?.title, '同源支付');
  });

  void it('在未触顶配额时验证去重键、in_shadow、in_frame 与 depth>=6 阻断', () => {
    const { doc, body } = createMockDocument({ url: 'https://shop.example.com/detail' });

    // 同一页面两个完全相同 role/label/selector 的按钮 -> 去重为 1 条
    body.appendChild(createMockElement('button', {
      text: '收藏商品',
      attrs: { 'aria-label': '收藏商品', 'data-testid': 'fav-btn' },
      rect: { width: 100, height: 32 },
    }));
    body.appendChild(createMockElement('button', {
      text: '收藏商品',
      attrs: { 'aria-label': '收藏商品', 'data-testid': 'fav-btn' },
      rect: { width: 100, height: 32 },
    }));

    // Shadow DOM 控件标记 in_shadow: true
    const shadowBuy = createMockElement('button', {
      text: '立即购买',
      attrs: { 'aria-label': '立即购买', 'data-testid': 'shadow-buy' },
      rect: { width: 120, height: 36 },
    });
    body.appendChild(createMockElement('buy-widget', {
      shadowRoot: createShadowRoot(doc, [shadowBuy]),
      rect: { width: 140, height: 40 },
    }));

    // 发现脚本允许六层同源 iframe；第七层必须被截断。
    const d3 = createMockDocument({ url: 'https://shop.example.com/p3' });
    let nested = d3;
    for (let depth = 3; depth <= 7; depth += 1) {
      nested.body.appendChild(createMockElement('button', {
        text: `D${depth}支付按钮`,
        attrs: { 'aria-label': `D${depth}支付按钮`, 'data-testid': `d${depth}-btn` },
        rect: { width: 100, height: 32 },
      }));
      if (depth === 7) break;
      const child = createMockDocument({ url: `https://shop.example.com/p${depth + 1}` });
      nested.body.appendChild(createMockElement('iframe', {
        id: `f${depth + 1}`,
        contentDocument: child.doc,
        rect: { width: 200, height: 100 },
      }));
      nested = child;
    }

    const { doc: d2Doc, body: d2Body } = createMockDocument({ url: 'https://shop.example.com/p2' });
    d2Body.appendChild(createMockElement('button', {
      text: 'D2确认按钮',
      attrs: { 'aria-label': 'D2确认按钮', 'data-testid': 'd2-btn' },
      rect: { width: 100, height: 32 },
    }));
    d2Body.appendChild(createMockElement('iframe', {
      id: 'f3',
      contentDocument: d3.doc,
      rect: { width: 200, height: 100 },
    }));

    const { doc: d1Doc, body: d1Body } = createMockDocument({ url: 'https://shop.example.com/p1' });
    d1Body.appendChild(createMockElement('button', {
      text: 'D1支付按钮',
      attrs: { 'aria-label': 'D1支付按钮', 'data-testid': 'd1-btn' },
      rect: { width: 100, height: 32 },
    }));
    d1Body.appendChild(createMockElement('iframe', {
      id: 'f2',
      contentDocument: d2Doc,
      rect: { width: 220, height: 120 },
    }));

    body.appendChild(createMockElement('iframe', {
      id: 'f1',
      contentDocument: d1Doc,
      rect: { width: 260, height: 160 },
    }));

    const res = buildDiscoveryScript()(doc);
    const byLabel = new Map(res.visible_controls.map((c) => [c.label, c]));

    assert.equal(res.visible_controls.filter((c) => c.label === '收藏商品').length, 1);

    const shadowCtrl = byLabel.get('立即购买');
    assert.ok(shadowCtrl);
    assert.equal(shadowCtrl.in_shadow, true);

    const d1Ctrl = byLabel.get('D1支付按钮');
    assert.ok(d1Ctrl);
    assert.equal(d1Ctrl.in_frame, true);
    assert.equal(d1Ctrl.frame_selector, '#f1');
    assert.deepEqual(d1Ctrl.frame_path, ['#f1']);

    const d2Ctrl = byLabel.get('D2确认按钮');
    assert.ok(d2Ctrl);
    assert.equal(d2Ctrl.in_frame, true);
    assert.equal(d2Ctrl.frame_selector, '#f2');
    assert.deepEqual(d2Ctrl.frame_path, ['#f1', '#f2']);

    for (let depth = 3; depth <= 6; depth += 1) {
      const ctrl = byLabel.get(`D${depth}支付按钮`);
      assert.equal(ctrl?.in_frame, true);
      assert.deepEqual(ctrl?.frame_path, Array.from({ length: depth }, (_, index) => `#f${index + 1}`));
    }
    assert.equal(byLabel.has('D7支付按钮'), false);
  });
});

// ---------------------------------------------------------------------------
// 4. DOM_SNAPSHOT_FN（SKU 表格 fixed 表头/右侧固定操作列遮挡 + frame/shadow + 过滤）
// ---------------------------------------------------------------------------

void describe('DOM_SNAPSHOT_FN 遮挡判定与微前端标记', () => {
  void it('识别 fixed 表头与右侧固定操作列遮挡、frame/shadow 标记并过滤零尺寸/script 节点', () => {
    const fixedHeader = createMockElement('div', {
      id: 'sku-fixed-header',
      className: 'sku-header-bar',
      style: { position: 'fixed' },
      rect: { left: 0, top: 0, width: 1200, height: 60 },
    });
    const fixedRightCol = createMockElement('div', {
      className: 'el-table__fixed-right',
      rect: { left: 900, top: 60, width: 200, height: 300 },
    });
    const fixedRightCell = createMockElement('div', {
      className: 'cell',
      rect: { left: 910, top: 100, width: 120, height: 36 },
    });
    fixedRightCol.appendChild(fixedRightCell);

    const occludedByHeaderBtn = createMockElement('button', {
      text: '被表头遮挡SKU',
      attrs: { 'data-testid': 'btn-under-header' },
      rect: { left: 100, top: 20, width: 120, height: 30 },
    });
    const occludedByFixedColBtn = createMockElement('button', {
      text: '编辑价格',
      attrs: { 'data-testid': 'btn-under-fixed-right' },
      rect: { left: 920, top: 100, width: 100, height: 32 },
    });
    const freeBtn = createMockElement('button', {
      text: '正常下单',
      attrs: { 'data-testid': 'btn-free' },
      rect: { left: 300, top: 200, width: 120, height: 36 },
    });
    const zeroSizeBtn = createMockElement('button', {
      text: '隐藏零尺寸按钮',
      rect: { left: 0, top: 0, width: 0, height: 0 },
    });
    const scriptNode = createMockElement('script', {
      text: 'console.log(1)',
      rect: { left: 0, top: 0, width: 10, height: 10 },
    });
    const payFrame = createMockElement('iframe', {
      attrs: { src: '/checkout/pay-widget' },
      rect: { left: 50, top: 300, width: 320, height: 200 },
    });
    const shadowWidget = createMockElement('price-badge', {
      attrs: { 'data-testid': 'shadow-price-badge' },
      rect: { left: 420, top: 300, width: 120, height: 36 },
    });

    const { doc, win, body } = createMockDocument({
      url: 'https://shop.example.com/sku-table',
      elementFromPoint(cx, cy) {
        if (cx >= 100 && cx <= 220 && cy >= 20 && cy <= 50) return fixedHeader;
        if (cx >= 920 && cx <= 1020 && cy >= 100 && cy <= 132) return fixedRightCell;
        if (cx >= 300 && cx <= 420 && cy >= 200 && cy <= 236) return freeBtn;
        return null;
      },
    });
    shadowWidget.shadowRoot = createShadowRoot(doc, []);

    for (const el of [
      fixedHeader, fixedRightCol, occludedByHeaderBtn, occludedByFixedColBtn,
      freeBtn, zeroSizeBtn, scriptNode, payFrame, shadowWidget,
    ]) {
      body.appendChild(el);
    }

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    const prevGetComputedStyle = g.getComputedStyle;
    const prevCSS = g.CSS;
    const prevXPathResult = g.XPathResult;
    g.window = win;
    g.document = doc;
    g.getComputedStyle = win.getComputedStyle;
    g.CSS = win.CSS;
    g.XPathResult = { ORDERED_NODE_SNAPSHOT_TYPE: 7 };
    try {
      const rows = DOM_SNAPSHOT_FN(doc, [true, null]);
      const byName = new Map(rows.map((r) => [r.name, r]));

      const headerHit = byName.get('被表头遮挡SKU');
      assert.ok(headerHit);
      assert.equal(headerHit.occluded, true);
      assert.equal(headerHit.occluded_by, 'div#sku-fixed-header.sku-header-bar');

      const colHit = byName.get('编辑价格');
      assert.ok(colHit);
      assert.equal(colHit.occluded, true);
      assert.equal(colHit.occluded_by, 'div.el-table__fixed-right');

      const freeHit = byName.get('正常下单');
      assert.ok(freeHit);
      assert.equal(freeHit.occluded, undefined);
      assert.equal(freeHit.occluded_by, undefined);

      const frameRow = rows.find((r) => r.tag === 'iframe');
      assert.ok(frameRow);
      assert.equal(frameRow.frame, true);
      assert.equal(frameRow.shadow, false);

      const shadowRow = rows.find((r) => r.tag === 'price-badge');
      assert.ok(shadowRow);
      assert.equal(shadowRow.shadow, true);
      assert.equal(shadowRow.frame, false);

      assert.equal(byName.has('隐藏零尺寸按钮'), false);
      assert.equal(rows.some((r) => r.tag === 'script'), false);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
      g.getComputedStyle = prevGetComputedStyle;
      g.CSS = prevCSS;
      g.XPathResult = prevXPathResult;
    }
  });
});

// ---------------------------------------------------------------------------
// 5. parseSnapshotArgs / mergeDeltaRefs（多页面/抽屉增量快照）
// ---------------------------------------------------------------------------

void describe('session.mjs parseSnapshotArgs 与 mergeDeltaRefs', () => {
  void it('正确解析多页面/抽屉增量快照参数，并在 partial 切片时自动关闭 full', () => {
    const parsedDelta = parseSnapshotArgs(['-i', '-c', '-u', '-d', '3', '-s', '.sku-drawer', '--delta', '--full']);
    assert.equal(parsedDelta.interactive, true);
    assert.equal(parsedDelta.compact, true);
    assert.equal(parsedDelta.urls, true);
    assert.equal(parsedDelta.depth, 3);
    assert.equal(parsedDelta.selector, '.sku-drawer');
    assert.equal(parsedDelta.delta, true);
    assert.equal(parsedDelta.full, true);
    assert.equal(parsedDelta.partial, false);
    assert.deepEqual(parsedDelta.argv, [
      'snapshot', '-i', '-c', '-u', '-d', '3', '-s', '.sku-drawer', '--delta', '--full',
    ]);

    const parsedSlice = parseSnapshotArgs(['--full', '--grep=加入购物车', '-C=2', '--offset=10', '--limit=25']);
    assert.equal(parsedSlice.partial, true);
    assert.equal(parsedSlice.full, false);
    assert.equal(parsedSlice.grep, '加入购物车');
    assert.equal(parsedSlice.context, 2);
    assert.equal(parsedSlice.offset, 10);
    assert.equal(parsedSlice.limit, 25);

    const parsedCompactDefault = parseSnapshotArgs(['-c']);
    assert.equal(parsedCompactDefault.interactive, false);
  });

  void it('非法快照参数抛出错误', () => {
    assert.throws(() => parseSnapshotArgs(['--unknown-flag']), /未知 snapshot 参数/);
    assert.throws(() => parseSnapshotArgs(['--depth', '0']), /正整数/);
    assert.throws(() => parseSnapshotArgs(['--limit=-5']), /正整数/);
    assert.throws(() => parseSnapshotArgs(['--offset', '-1']), /非负整数/);
    assert.throws(() => parseSnapshotArgs(['--context', 'abc']), /非负整数/);
    assert.throws(() => parseSnapshotArgs(['--selector', '   ']), /非空 CSS 选择器/);
    assert.throws(() => parseSnapshotArgs(['--grep', '']), /非空匹配关键词/);
  });

  void it('mergeDeltaRefs 支持 @ 前缀剥离、removedRefs 清理、unchanged 保留与 full 整表重置', () => {
    const rec: RecordingState = {
      project_id: 'ecom-demo',
      steps: [],
      refs: {
        e1: { role: 'button', name: '提交订单' },
        e2: { role: 'textbox', name: '收货人' },
        e3: { role: 'button', name: '旧抽屉关闭' },
      },
    };

    // 1. unchanged: true 且无新增 refs -> 保留原 refs
    mergeDeltaRefs(rec, { unchanged: true, refs: {} }, { delta: true });
    assert.deepEqual(Object.keys(rec.refs ?? {}), ['e1', 'e2', 'e3']);

    // 2. delta + removedRefs（含 @ 前缀）+ incoming（含 @ 前缀）
    mergeDeltaRefs(
      rec,
      {
        removedRefs: ['@e3'],
        refs: {
          '@e4': { role: 'button', name: '选择优惠券' },
        },
      },
      { delta: true },
    );
    assert.deepEqual(Object.keys(rec.refs ?? {}).sort(), ['e1', 'e2', 'e4']);
    assert.equal(rec.refs?.e4?.name, '选择优惠券');
    assert.equal(rec.refs?.e3, undefined);

    // 3. full: true（非 partial）-> 整表重置并剥离 @ 前缀
    mergeDeltaRefs(
      rec,
      {
        full: true,
        refs: {
          '@e10': { role: 'link', name: '支付完成返回首页' },
        },
      },
      { delta: true, full: true },
    );
    assert.deepEqual(rec.refs, {
      e10: { role: 'link', name: '支付完成返回首页' },
    });
  });
});
