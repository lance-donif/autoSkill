// Playwright-grade full page control discovery:
// Covers standard ARIA/semantic elements, custom cursor:pointer clickables, UI framework menu/tab items,
// strictly scoped sibling nav/menu/tab items lacking static cursor:pointer, hidden file inputs,
// tabs/modals/more-menus, hover-revealed card/row actions, open Shadow DOM, iframes,
// DOM constraint attributes, and tags global navigation chrome (nav/aside/sider) with in_global_nav: true.
import { synthesizePlaybooks } from '../control-playbooks.mts';

type JsonRecord = Record<string, unknown>;

interface DomRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface DomOption {
  value: string;
  label: string;
  disabled?: boolean;
  textContent?: string | null;
}

interface DomStyle {
  display?: string;
  visibility?: string;
  opacity?: string;
  cursor?: string;
}

interface DomNodeLike {
  nodeType: number;
  nodeValue?: string | null;
  parentElement: DomElLike | null;
}

interface DomElLike {
  nodeType: number;
  tagName: string;
  localName: string;
  id?: string;
  className?: string;
  type?: string;
  value?: string;
  required?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  multiple?: boolean;
  size?: number;
  open?: boolean;
  onclick?: unknown;
  ondragstart?: unknown;
  textContent?: string | null;
  options?: ArrayLike<DomOption>;
  labels?: ArrayLike<DomElLike>;
  children?: ArrayLike<DomElLike>;
  parentElement: DomElLike | null;
  ownerDocument?: DomDocLike | null;
  shadowRoot?: DomContainerLike | null;
  contentDocument?: DomDocLike | null;
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
  getBoundingClientRect: () => DomRect;
  getClientRects?: () => { length: number };
  closest?: (selector: string) => DomElLike | null;
  querySelector?: (selector: string) => DomElLike | null;
  querySelectorAll?: (selector: string) => Iterable<DomElLike>;
  cloneNode?: (deep: boolean) => DomElLike;
  remove?: () => void;
}

interface DomContainerLike {
  ownerDocument?: DomDocLike | null;
  querySelector?: (selector: string) => DomElLike | null;
  querySelectorAll: (selector: string) => Iterable<DomElLike>;
}

interface DomDocLike {
  URL: string;
  title?: string;
  body?: DomElLike | null;
  documentElement?: DomElLike | null;
  defaultView?: DomWinLike | null;
  getElementById?: (id: string) => DomElLike | null;
  querySelector?: (selector: string) => DomElLike | null;
  querySelectorAll: (selector: string) => Iterable<DomElLike>;
  createTreeWalker?: (root: unknown, whatToShow: number) => { nextNode: () => DomNodeLike | null };
}

interface DomWinLike {
  CSS?: { escape?: (s: string) => string };
  getComputedStyle: (el: DomElLike) => DomStyle;
}

interface DomConfig {
  MAX_VISIBLE: number;
  MAX_GLOBAL_NAV_VISIBLE: number;
  MAX_DISABLED_VISIBLE: number;
  MAX_HOVER_HINTS: number;
  MAX_GLOBAL_NAV_HOVER_HINTS: number;
  MAX_FILE_INPUTS: number;
  MAX_IFRAMES: number;
  MAX_SELECT_OPTIONS: number;
  SEMANTIC_SELECTOR: string;
  DIALOG_SELECTOR: string;
  GLOBAL_NAV_SELECTOR: string;
  PAGINATION_CONTAINER_SELECTOR: string;
  MENU_OR_TAB_CONTAINER_RE: RegExp;
  EXACT_UI_ITEM_CLASSES: Set<string>;
  CUSTOM_UI_ITEM_TOKEN_RE: RegExp;
  NON_CLICKABLE_TOKEN_RE: RegExp;
  NON_INTERACTIVE_STRUCT_RE: RegExp;
  DISABLED_CLASS_SET: Set<string>;
  CONSTRAINT_TAGS: Set<string>;
  CONSTRAINT_ROLES: Set<string>;
  BUTTON_INPUT_TYPES: Set<string>;
  DATE_INPUT_TYPES: Set<string>;
  NUMBER_INPUT_TYPES: Set<string>;
  ICON_TAGS: Set<string>;
  DRAGGABLE_CLASS_RE: RegExp;
  SIBLING_TAGS: Set<string>;
  ROLE_TO_TYPE: Record<string, string>;
  INPUT_TYPE_TO_ROLE: Record<string, string>;
  CONSTRAINT_ATTRS: string[];
  MORE_HINT_RE: RegExp;
  HOVER_CLASS_RE: RegExp;
  CARD_CONTAINER_RE: RegExp;
  SEARCH_HINT_RE: RegExp;
  PAGINATION_HINT_RE: RegExp;
  SORT_HINT_RE: RegExp;
  FILTER_HINT_RE: RegExp;
  PERMISSION_HINT_RE: RegExp;
  STATE_ACTION_HINT_RE: RegExp;
}

interface DomEnv {
  cfg: DomConfig;
  doc: DomDocLike;
  win: DomWinLike;
  leafTextOwners: Map<string, DomElLike[]>;
  frameChain?: string[];
  shadowChain?: string[];
}

interface DomState {
  visibleControls: JsonRecord[];
  seenKeys: Set<string>;
  recordedVisibleEls: WeakSet<DomElLike>;
  hoverCandidates: JsonRecord[];
  fileInputs: JsonRecord[];
  tabsAndMenus: JsonRecord[];
  dialogs: JsonRecord[];
  iframes: JsonRecord[];
  hoverContainers: HoverBox[];
  mainVisibleCount: number;
  navVisibleCount: number;
  disabledVisibleCount: number;
  mainHoverHintCount: number;
  navHoverHintCount: number;
  globalNavCount: number;
  shadowRoots: number;
  closedShadowHosts: ClosedShadowHost[];
  closedShadowSeen: Set<string>;
  closedShadowTotal: number;
}

interface HoverBox {
  selector: string;
  x: number;
  y: number;
  label: string;
}

interface SemanticInfo {
  recordedSemantic: WeakSet<DomElLike>;
  pointerCountByParent: Map<DomElLike, number>;
  bumpParent: (parent: DomElLike | null) => void;
}

interface CustomCtx {
  recordedSemantic: WeakSet<DomElLike>;
  directInteractive: WeakSet<DomElLike>;
  uiClassInteractive: WeakSet<DomElLike>;
  eligibleParents: WeakSet<DomElLike>;
  inShadow: boolean;
  inheritedInNav: boolean;
}

interface PushOptions {
  source: string;
  inShadow: boolean;
  inheritedInNav: boolean;
  isMenuOrTabHint: boolean;
}

interface ClosedShadowHost {
  tag?: string;
  id?: string;
  selector?: string;
  frame_path?: string[];
}

interface DiscoveryResult {
  url: string;
  title: string;
  active_tab: string;
  business_state: string;
  visible_controls: JsonRecord[];
  hover_candidates: JsonRecord[];
  hover_containers?: HoverBox[];
  file_inputs: JsonRecord[];
  tabs_and_menus: JsonRecord[];
  dialogs: JsonRecord[];
  iframes: JsonRecord[];
  shadow_roots: number;
  closed_shadow_hosts?: ClosedShadowHost[];
  closed_shadow_count?: number;
  closed_shadow_hook_active?: boolean;
  global_nav_count: number;
}

interface AttachedPageLike {
  page?: {
    mouse: { move: (x: number, y: number) => Promise<void> };
    waitForTimeout: (ms: number) => Promise<void>;
    context?: () => { addInitScript?: (script: string) => Promise<unknown> } | null;
  } | null;
  evaluate: <R = unknown>(expression: unknown) => Promise<R>;
}

const MAX_HOVER_REVEALED = 20;

export const CLOSED_SHADOW_INIT_JS = `(() => {
  try {
    const proto = typeof Element !== 'undefined' && Element.prototype;
    if (!proto || typeof proto.attachShadow !== 'function' || proto.__autoskillAttachShadowWrapped) return;
    const orig = proto.attachShadow;
    const hosts = [];
    Object.defineProperty(globalThis, '__autoskillClosedShadowHosts', {
      value: hosts,
      configurable: true,
      writable: false,
    });
    Object.defineProperty(proto, '__autoskillAttachShadowWrapped', { value: true, configurable: false });
    proto.attachShadow = function(init) {
      const root = orig.call(this, init);
      try {
        if (init && init.mode === 'closed' && hosts.length < 100) {
          const tag = String(this.localName || this.tagName || 'unknown').toLowerCase();
          const id = typeof this.id === 'string' && this.id ? '#' + this.id : '';
          const cls = typeof this.className === 'string' && this.className.trim()
            ? '.' + this.className.trim().split(/\\s+/).slice(0, 2).join('.')
            : '';
          hosts.push({ tag, id: this.id || '', selector: tag + id + cls });
        }
      } catch { /* never break attachShadow */ }
      return root;
    };
  } catch { /* ignore */ }
})();`;

// Framework click listeners (Vue 3 _vei, React props, Vue 2 component roots) are invisible to cursor/role heuristics:
// a menu item rendered as a bare <div> never reaches the snapshot. A no-op onclick property makes the native
// snapshot list it with a real ref, without touching attributes, styles or behaviour.
export const MARK_CLICKABLES_JS = `(() => {
  const NATIVE = /^(a|button|input|select|textarea|option|summary|html|body)$/;
  const HANDLER = /^on(Click|Mousedown|Mouseup|Pointerdown)/;
  const noop = function autoskillClickable() {};
  const limit = innerWidth * innerHeight * 0.5;
  let marked = 0;
  const docs = [document];
  for (const frame of document.querySelectorAll('iframe,frame')) {
    let inner = null;
    try { inner = frame.contentDocument; } catch { inner = null; }
    if (inner) docs.push(inner);
  }
  for (const doc of docs) for (const el of doc.querySelectorAll('div,span,li,p,td,th,dd,dt,i,em,b,img,svg,section,article,label')) {
    if (marked >= 300) break;
    if (el.onclick || NATIVE.test(el.localName)) continue;
    let hit = false;
    const vei = el._vei;
    if (vei) hit = Object.keys(vei).some((key) => HANDLER.test(key) && vei[key]);
    if (!hit) {
      for (const key of Object.keys(el)) {
        if (!key.startsWith('__reactProps$')) continue;
        const props = el[key];
        hit = Boolean(props && (props.onClick || props.onMouseDown || props.onPointerDown));
        break;
      }
    }
    if (!hit) {
      const vm = el.__vue__;
      const nativeOn = vm && vm.$vnode && vm.$vnode.data && vm.$vnode.data.nativeOn;
      hit = Boolean(vm && ((vm.$listeners && vm.$listeners.click) || (nativeOn && nativeOn.click)));
    }
    if (!hit) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4 || rect.width * rect.height > limit) continue;
    el.onclick = noop;
    marked += 1;
  }
  const DIALOG_SEL = '[role="dialog"],[aria-modal="true"],dialog[open],.layui-layer-dialog:not(.layui-layer-msg),.layui-layer-page,.layui-layer-iframe,.el-dialog,.el-message-box,.ant-modal,.modal.show';
  const DIALOG_BTN_SEL = 'a:not([href]),.layui-layer-btn a,.layui-layer-close,.el-dialog__headerbtn,.el-message-box__headerbtn,.ant-modal-close';
  const isOverlayVis = (doc, el) => {
    if (!el || !el.getClientRects || !el.getClientRects().length) return false;
    const win = doc.defaultView || window;
    const st = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle(el) : null;
    if (st && (st.display === 'none' || st.visibility === 'hidden' || Number.parseFloat(st.opacity || '1') <= 0)) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  for (const doc of docs) {
    if (marked >= 300) break;
    for (const dlg of doc.querySelectorAll(DIALOG_SEL)) {
      if (marked >= 300) break;
      if (!isOverlayVis(doc, dlg)) continue;
      if ((!dlg.getAttribute || !dlg.getAttribute('role')) && dlg.localName !== 'dialog' && typeof dlg.setAttribute === 'function') {
        dlg.setAttribute('role', 'dialog');
        marked += 1;
      }
      for (const el of dlg.querySelectorAll(DIALOG_BTN_SEL)) {
        if (marked >= 300) break;
        if (!isOverlayVis(doc, el)) continue;
        const needClick = !el.onclick;
        const needRole = (!el.getAttribute || !el.getAttribute('role')) && el.localName !== 'button';
        if (!needClick && !needRole) continue;
        if (needClick) el.onclick = noop;
        if (needRole && typeof el.setAttribute === 'function') el.setAttribute('role', 'button');
        marked += 1;
      }
    }
  }
  return marked;
})()`;

// Toasts and alerts vanish within seconds, long before the model looks again. One observer per document keeps their
// text until the next call drains it, so a "created" or "name already exists" notice is never lost between two calls.
export const PAGE_FEED_JS = String.raw`(() => {
  const LIVE = '[role="alert"],[role="status"],[aria-live="polite"],[aria-live="assertive"],.el-message,.el-notification,.el-message-box__message,.ant-message-notice,.ant-notification-notice,.n-message,.van-toast,.layui-layer-msg,.layui-layer-tips';
  const feed = window.__autoskillFeed || (window.__autoskillFeed = { last: new WeakMap(), unread: [] });
  if (!feed.watched) feed.watched = new WeakSet();
  const note = (node) => {
    if (!node.getClientRects().length) return;
    const text = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!text || feed.last.get(node) === text) return;
    feed.last.set(node, text);
    if (feed.unread.length < 10 && !feed.unread.includes(text)) feed.unread.push(text);
  };
  const scan = (node) => {
    if (node.nodeType !== 1) return;
    if (node.matches(LIVE)) note(node);
    for (const el of node.querySelectorAll(LIVE)) note(el);
  };
  const watch = (doc, depth) => {
    if (!doc || !doc.documentElement) return;
    if (!feed.watched.has(doc)) {
      feed.watched.add(doc);
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) scan(node);
          const host = record.target.nodeType === 1 ? record.target : record.target.parentElement;
          const live = host && host.closest(LIVE);
          if (live) note(live);
        }
      }).observe(doc.documentElement, { childList: true, subtree: true, characterData: true });
    }
    if (doc.body) scan(doc.body);
    if (depth >= 2) return;
    for (const frame of doc.querySelectorAll('iframe,frame')) {
      let inner = null;
      try { inner = frame.contentDocument; } catch { inner = null; }
      if (inner) watch(inner, depth + 1);
    }
  };
  watch(document, 0);
  return feed.unread.splice(0);
})()`;

// One round trip before every page read: mark framework-only clickables, then drain the message feed.
export const PAGE_PREP_JS = '(() => { ' + MARK_CLICKABLES_JS + '; return ' + PAGE_FEED_JS + '; })()';

function createDomConfig(): DomConfig {
  return {
    MAX_VISIBLE: 80,
    MAX_GLOBAL_NAV_VISIBLE: 25,
    MAX_DISABLED_VISIBLE: 20,
    MAX_HOVER_HINTS: 30,
    MAX_GLOBAL_NAV_HOVER_HINTS: 5,
    MAX_FILE_INPUTS: 15,
    MAX_IFRAMES: 10,
    MAX_SELECT_OPTIONS: 30,
    SEMANTIC_SELECTOR: [
      'button', 'a[href]', 'a[download]', 'input', 'select', 'textarea', 'summary',
      '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]',
      '[role="switch"]', '[role="checkbox"]', '[role="radio"]', '[role="combobox"]',
      '[role="listbox"]', '[role="spinbutton"]', '[role="searchbox"]',
      '[role="slider"]', '[role="option"]', '[aria-sort]', '[data-sort-field]',
      '[aria-multiselectable="true"]', '[data-testid]',
      '[contenteditable]:not([contenteditable="false"])',
    ].join(','),
    DIALOG_SELECTOR: '[role="dialog"],[aria-modal="true"],dialog,.ant-modal,.ant-drawer,.el-dialog,.el-drawer,.el-message-box,.layui-layer:not(.layui-layer-msg):not(.layui-layer-tips)',
    GLOBAL_NAV_SELECTOR: 'nav, aside, [role="navigation"], .ant-layout-sider, .el-aside, .global-sider, .layui-side, .layui-header, .layui-nav',
    PAGINATION_CONTAINER_SELECTOR: '.ant-pagination,.el-pagination,.layui-laypage,[role="pagination"],nav[aria-label*="分页"],nav[aria-label*="pagination" i],[role="navigation"][aria-label*="分页"],[role="navigation"][aria-label*="pagination" i]',
    MENU_OR_TAB_CONTAINER_RE: /(?:^|\s)(?:el-menu|ant-menu|el-tabs__nav|ant-tabs-nav|layui-nav|layui-tab-title|nav-list|menu-list|tab-list|sidebar-menu|sider-menu)(?:\s|$)/i,
    EXACT_UI_ITEM_CLASSES: new Set([
      'el-menu-item', 'el-sub-menu__title', 'el-submenu__title', 'el-tabs__item',
      'el-dropdown-menu__item', 'el-segmented__item', 'el-radio-button',
      'ant-menu-item', 'ant-menu-submenu-title', 'ant-tabs-tab',
      'ant-dropdown-menu-item', 'ant-segmented-item',
      'layui-nav-item',
    ]),
    CUSTOM_UI_ITEM_TOKEN_RE: /^(?:[a-z0-9]+-)?(?:menu-item|nav-item|tab-item|sidebar-item|sider-item)$/i,
    NON_CLICKABLE_TOKEN_RE: /(?:group|divider|title|header|icon|badge|extra|content|wrapper|container|panel|pane)(?:$|__|--|-)/i,
    NON_INTERACTIVE_STRUCT_RE: /(?:item-group|menu-group|group__title|group-title|divider|separator)/i,
    DISABLED_CLASS_SET: new Set(['is-disabled', 'disabled', 'ant-menu-item-disabled', 'ant-tabs-tab-disabled', 'el-menu-item-disabled']),
    CONSTRAINT_TAGS: new Set(['input', 'select', 'textarea']),
    CONSTRAINT_ROLES: new Set(['textbox', 'searchbox', 'combobox', 'listbox', 'spinbutton', 'slider', 'checkbox', 'radio', 'switch']),
    BUTTON_INPUT_TYPES: new Set(['button', 'submit', 'reset', 'image']),
    DATE_INPUT_TYPES: new Set(['date', 'datetime', 'datetime-local', 'month', 'time', 'week']),
    NUMBER_INPUT_TYPES: new Set(['number', 'range', 'integer', 'decimal', 'float']),
    ICON_TAGS: new Set(['svg', 'i', 'img']),
    DRAGGABLE_CLASS_RE: /(?:^|\s)(?:ui-draggable|draggable|dragme|drag-handle|sortable-item)(?:\s|$)/i,
    SIBLING_TAGS: new Set(['div', 'li', 'a', 'span']),
    ROLE_TO_TYPE: {
      spinbutton: 'number',
      slider: 'range',
      searchbox: 'search',
      combobox: 'select',
      listbox: 'select',
      checkbox: 'checkbox',
      switch: 'checkbox',
      radio: 'radio',
      textbox: 'text',
    },
    INPUT_TYPE_TO_ROLE: {
      number: 'spinbutton',
      range: 'slider',
      search: 'searchbox',
      checkbox: 'checkbox',
      radio: 'radio',
      file: 'file',
    },
    CONSTRAINT_ATTRS: [
      'required', 'aria-required', 'min', 'max', 'step', 'minlength', 'maxlength',
      'pattern', 'accept', 'multiple', 'readonly', 'aria-readonly', 'aria-valuemin', 'aria-valuemax',
    ],
    MORE_HINT_RE: /^(?:\.\.\.|…|⋯|⋮|更多|操作|展开|菜单|more|actions?)$/i,
    HOVER_CLASS_RE: /(?:group-hover|hover:|card-action|row-action|item-action|hover-action|oper|toolbar)/i,
    CARD_CONTAINER_RE: /(?:card|item|tile|row|agent|product|record|entry)/i,
    SEARCH_HINT_RE: /(?:^(?:搜索|查询|检索|search)\b|搜索关键词|请输入.*(?:搜索|查询|关键词)|search\s*(?:input|box|keyword))/i,
    PAGINATION_HINT_RE: /(?:上一页|下一页|首页|末页|尾页|跳至|分页|\b(?:prev(?:ious)?|next)\s*page\b|\bpagination\b|\bpager\b)/i,
    SORT_HINT_RE: /(?:^|\b|[\s_-])(?:排序|升序|降序|sort(?:[-_\s]*by)?)(?:$|\b|[\s_-])/i,
    FILTER_HINT_RE: /(?:^|\b|[\s_-])(?:筛选|过滤|重置筛选|filter)(?:$|\b|[\s_-])/i,
    PERMISSION_HINT_RE: /(?:权限|授权|审批|角色分配|访问控制|登录解锁|\b(?:permission|authorize|role[-_\s]*guard|access[-_\s]*control)\b)/i,
    STATE_ACTION_HINT_RE: /(?:发布|上架|下架|启用|停用|禁用|激活|归档|撤回|审核|驳回|提交审核|开启|关闭|\b(?:publish|unpublish|enable|disable|activate|deactivate|archive|approve|reject)\b)/i,
  };
}

function domNormText(v: unknown): string {
  return String(v || '').replace(/\s+/g, ' ').trim();
}

function domLooksLikeScriptText(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  return /(?:^|\s)(?:function\s*\w*\s*\(|var\s+\w+\s*=|let\s+\w+\s*=|const\s+\w+\s*=|document\.(?:getElementById|querySelector|write)|window\.(?:location|onload|addEventListener)|console\.\w+\s*\(|=>\s*\{)/.test(s)
    && /[;{}()]/.test(s);
}

function domVisibleTextContent(el: DomElLike | null | undefined): string {
  if (!el) return '';
  const doc = el.ownerDocument;
  const createWalker = doc?.createTreeWalker;
  if (typeof createWalker === 'function') {
    try {
      const parts: string[] = [];
      const walker = createWalker.call(doc, el, 4);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        let cur: DomElLike | null = node.parentElement;
        let skip = false;
        while (cur && cur !== el) {
          const tn = String(cur.tagName || cur.localName || '').toUpperCase();
          if (tn === 'SCRIPT' || tn === 'STYLE' || tn === 'NOSCRIPT' || tn === 'TEMPLATE') {
            skip = true;
            break;
          }
          cur = cur.parentElement;
        }
        if (!skip && node.nodeValue) parts.push(node.nodeValue);
      }
      const joined = domNormText(parts.join(' '));
      return domLooksLikeScriptText(joined) ? '' : joined;
    } catch { /* fallback below */ }
  }
  if (typeof el.cloneNode === 'function') {
    try {
      const clone = el.cloneNode(true);
      for (const bad of clone.querySelectorAll?.('script,style,noscript,template') || []) {
        bad.remove?.();
      }
      const cleaned = domNormText(clone.textContent);
      return domLooksLikeScriptText(cleaned) ? '' : cleaned;
    } catch { /* fallback below */ }
  }
  const raw = domNormText(el.textContent);
  return domLooksLikeScriptText(raw) ? '' : raw;
}

function domEsc(win: DomWinLike, s: string): string {
  return win.CSS?.escape ? win.CSS.escape(s) : String(s).replace(/([^\w-])/g, '\\$1');
}

function domReadAttr(el: DomElLike, name: string): string | null {
  const val = el.getAttribute?.(name);
  if (val === null || val === undefined) return null;
  const trimmed = String(val).trim();
  return trimmed !== '' ? trimmed : null;
}

function domParseBound(raw: string | null): string | number | undefined {
  if (raw === null) return undefined;
  if (!/^-?\d+(?:\.\d+)?$/.test(raw)) return raw;
  const num = Number(raw);
  return Number.isFinite(num) ? num : undefined;
}

function domReadLength(el: DomElLike, attrName: string): number | undefined {
  const attrVal = domReadAttr(el, attrName);
  if (attrVal === null) return undefined;
  const parsed = Number(attrVal);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : undefined;
}

function domIsContentEditable(el: DomElLike): boolean {
  if (!el.hasAttribute?.('contenteditable')) return false;
  const val = String(el.getAttribute?.('contenteditable') ?? '').trim().toLowerCase();
  return val === '' || val === 'true' || val === 'plaintext-only';
}

function domResolveInputType(cfg: DomConfig, el: DomElLike): string {
  const tag = el.localName || '';
  if (tag === 'input') {
    const rawType = String(el.getAttribute?.('type') || el.type || 'text').trim().toLowerCase();
    return cfg.BUTTON_INPUT_TYPES.has(rawType) ? '' : rawType;
  }
  if (tag === 'select' || tag === 'textarea') return tag;
  if (tag === 'a' && el.hasAttribute?.('download')) return 'download';
  const role = String(el.getAttribute?.('role') || '').trim().toLowerCase();
  if (cfg.ROLE_TO_TYPE[role]) return cfg.ROLE_TO_TYPE[role];
  return domIsContentEditable(el) ? 'richtext' : '';
}

function domResolveRole(cfg: DomConfig, el: DomElLike, inputType: string): string {
  const explicitRole = domNormText(el.getAttribute?.('role')).toLowerCase();
  if (explicitRole) return explicitRole;
  const tag = el.localName || '';
  if (tag === 'th') return 'columnheader';
  if (tag === 'a' && el.hasAttribute?.('href')) return 'link';
  if (tag === 'button') return 'button';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'select') return el.multiple || Number(el.size) > 1 ? 'listbox' : 'combobox';
  if (tag !== 'input') return tag;
  const rawType = String(el.getAttribute?.('type') || el.type || 'text').trim().toLowerCase();
  if (cfg.BUTTON_INPUT_TYPES.has(rawType)) return 'button';
  return cfg.INPUT_TYPE_TO_ROLE[inputType] || 'textbox';
}

function domExtractNativeSelectOptions(cfg: DomConfig, el: DomElLike): Array<{ value: string; label: string }> | undefined {
  const opts: Array<{ value: string; label: string }> = [];
  for (const opt of Array.from(el.options || [])) {
    if (opts.length >= cfg.MAX_SELECT_OPTIONS) break;
    const val = String(opt.value ?? '').trim();
    const lbl = domNormText(opt.label || opt.textContent);
    if (opt.disabled && !val) continue;
    if (val || lbl) opts.push({ value: val || lbl, label: lbl || val });
  }
  return opts.length ? opts : undefined;
}

function domExtractAriaOptions(cfg: DomConfig, el: DomElLike): Array<{ value: string; label: string }> | undefined {
  const opts: Array<{ value: string; label: string }> = [];
  for (const optEl of el.querySelectorAll?.('[role="option"]') || []) {
    if (opts.length >= cfg.MAX_SELECT_OPTIONS) break;
    const val = domNormText(optEl.getAttribute?.('data-value') || optEl.getAttribute?.('value') || optEl.textContent);
    const lbl = domNormText(optEl.textContent || val);
    if (val || lbl) opts.push({ value: val || lbl, label: lbl || val });
  }
  return opts.length ? opts : undefined;
}

function domExtractOptions(cfg: DomConfig, el: DomElLike): Array<{ value: string; label: string }> | undefined {
  if (el.localName === 'select') return domExtractNativeSelectOptions(cfg, el);
  const role = String(el.getAttribute?.('role') || '').toLowerCase();
  if (role === 'listbox' || role === 'combobox') return domExtractAriaOptions(cfg, el);
  return undefined;
}

function domShouldExtractConstraints(cfg: DomConfig, el: DomElLike): boolean {
  const tag = el.localName || '';
  if (tag === 'input') {
    const rawType = String(el.getAttribute?.('type') || el.type || 'text').toLowerCase();
    if (cfg.BUTTON_INPUT_TYPES.has(rawType)) return false;
  }
  const role = String(el.getAttribute?.('role') || '').toLowerCase();
  if (cfg.CONSTRAINT_TAGS.has(tag) || cfg.CONSTRAINT_ROLES.has(role)) return true;
  if (domIsContentEditable(el)) return true;
  if (el.getAttribute?.('aria-multiselectable') === 'true') return true;
  if (tag === 'a' && el.hasAttribute?.('download')) return true;
  return cfg.CONSTRAINT_ATTRS.some((attr) => Boolean(el.hasAttribute?.(attr)));
}

function domAssignOptionalBounds(cfg: DomConfig, el: DomElLike, out: JsonRecord): void {
  const pairs: Array<[string, unknown]> = [
    ['min', domParseBound(domReadAttr(el, 'min') ?? domReadAttr(el, 'aria-valuemin'))],
    ['max', domParseBound(domReadAttr(el, 'max') ?? domReadAttr(el, 'aria-valuemax'))],
    ['step', domParseBound(domReadAttr(el, 'step'))],
    ['minlength', domReadLength(el, 'minlength')],
    ['maxlength', domReadLength(el, 'maxlength')],
    ['options', domExtractOptions(cfg, el)],
  ];
  for (const [k, v] of pairs) {
    if (v !== undefined) out[k] = v;
  }
  const pattern = domReadAttr(el, 'pattern');
  if (pattern !== null) out.pattern = pattern;
}

function domExtractConstraints(cfg: DomConfig, el: DomElLike, inputType: string): JsonRecord | null {
  if (!domShouldExtractConstraints(cfg, el)) return null;
  const tag = el.localName || '';
  const out: JsonRecord = {};
  if (inputType) out.type = inputType;
  out.required = Boolean(el.required || el.hasAttribute?.('required') || el.getAttribute?.('aria-required') === 'true');
  out.disabled = Boolean(el.disabled || el.hasAttribute?.('disabled') || el.getAttribute?.('aria-disabled') === 'true');
  out.readonly = Boolean(el.readOnly || el.hasAttribute?.('readonly') || el.getAttribute?.('aria-readonly') === 'true');
  domAssignOptionalBounds(cfg, el, out);

  const isMulti = Boolean(el.multiple || el.hasAttribute?.('multiple') || el.getAttribute?.('aria-multiselectable') === 'true');
  if (inputType === 'file') {
    out.accept = domReadAttr(el, 'accept') || '*';
    out.multiple = isMulti;
  } else if (isMulti && (tag === 'select' || inputType === 'email' || el.getAttribute?.('aria-multiselectable') === 'true')) {
    out.multiple = true;
  }
  return out;
}

function domInferActionKind(cfg: DomConfig, el: DomElLike, blob: string): string {
  if (cfg.PAGINATION_HINT_RE.test(blob)) return 'pagination';
  if (el.hasAttribute?.('aria-sort') || el.hasAttribute?.('data-sort-field') || cfg.SORT_HINT_RE.test(blob)) return 'sort';
  if (cfg.FILTER_HINT_RE.test(blob)) return 'filter';
  if (cfg.PERMISSION_HINT_RE.test(blob)) return 'permission_gate';
  if (cfg.STATE_ACTION_HINT_RE.test(blob)) return 'state_action';
  return 'action';
}

function domIsEnumControl(tag: string, role: string, inputType: string, constraints: JsonRecord | null): boolean {
  if (tag === 'select' || inputType === 'select' || inputType === 'radio') return true;
  if (role === 'combobox' || role === 'listbox' || role === 'radio') return true;
  return Array.isArray(constraints?.options);
}

function domInferControlKind(
  cfg: DomConfig,
  el: DomElLike,
  meta: { tag: string; role: string; inputType: string; label: string; name: string; selector: string; constraints: JsonRecord | null },
): string {
  const { tag, role, inputType, label, name, selector, constraints } = meta;
  const blob = [label, name, selector].filter(Boolean).join(' ');
  if (inputType === 'color') return 'color';
  if (inputType === 'range' || role === 'slider') return 'range';
  if (domIsContentEditable(el) || inputType === 'richtext') return 'richtext';
  if ((tag === 'a' && el.hasAttribute?.('download')) || inputType === 'download') return 'download';
  if (inputType === 'file' || role === 'file') return 'file';
  if (cfg.NUMBER_INPUT_TYPES.has(inputType) || role === 'spinbutton') return 'number';
  if (cfg.DATE_INPUT_TYPES.has(inputType)) return 'date';
  if (role === 'switch') return 'switch';
  if (role === 'checkbox' || inputType === 'checkbox') return 'checkbox';
  if (role === 'radio' || inputType === 'radio') return 'radio';
  if (inputType === 'search' || role === 'searchbox' || ((tag === 'input' || role === 'textbox') && cfg.SEARCH_HINT_RE.test(blob))) {
    return 'search';
  }
  if (el.getAttribute?.('aria-multiselectable') === 'true' || ((tag === 'select' || role === 'listbox' || role === 'combobox') && constraints?.multiple === true)) {
    return 'multiselect';
  }
  if (domIsEnumControl(tag, role, inputType, constraints)) return 'enum';
  if (tag === 'textarea' || role === 'textbox' || (tag === 'input' && Boolean(inputType))) return 'textbox';
  return domInferActionKind(cfg, el, blob);
}

function domClassTokens(el: DomElLike | null | undefined): string[] {
  const raw = typeof el?.className === 'string' ? el.className : '';
  return raw ? raw.trim().split(/\s+/).filter(Boolean) : [];
}

function domIsStructuralOnly(cfg: DomConfig, el: DomElLike | null | undefined): boolean {
  if (el?.nodeType !== 1) return false;
  const role = el.getAttribute?.('role') || '';
  if (role === 'separator' || role === 'presentation' || role === 'none' || role === 'group') return true;
  return domClassTokens(el).some((tok) => cfg.NON_INTERACTIVE_STRUCT_RE.test(tok));
}

function domIsDisabledControl(cfg: DomConfig, el: DomElLike | null | undefined): boolean {
  if (el?.nodeType !== 1) return false;
  if (el.disabled || el.hasAttribute?.('disabled') || el.getAttribute?.('aria-disabled') === 'true') return true;
  return domClassTokens(el).some((tok) => cfg.DISABLED_CLASS_SET.has(tok));
}

function domIsDisabledOrStructural(cfg: DomConfig, el: DomElLike | null | undefined): boolean {
  return domIsStructuralOnly(cfg, el) || domIsDisabledControl(cfg, el);
}

function domHasUiItemClass(cfg: DomConfig, el: DomElLike): boolean {
  for (const tok of domClassTokens(el)) {
    if (cfg.EXACT_UI_ITEM_CLASSES.has(tok)) return true;
    if (cfg.CUSTOM_UI_ITEM_TOKEN_RE.test(tok) && !cfg.NON_CLICKABLE_TOKEN_RE.test(tok)) return true;
  }
  return false;
}

function domIsDraggable(cfg: DomConfig, el: DomElLike | null | undefined): boolean {
  if (el?.nodeType !== 1) return false;
  if (String(el.getAttribute?.('draggable') || '').toLowerCase() === 'true') return true;
  if (el.hasAttribute?.('ondragstart') || typeof el.ondragstart === 'function') return true;
  const cls = typeof el.className === 'string' ? el.className : '';
  return cfg.DRAGGABLE_CLASS_RE.test(cls);
}

function domFallbackVisualLabel(cfg: DomConfig, el: DomElLike | null | undefined): string {
  const id = domNormText(el?.id);
  if (id) return id.slice(0, 80);
  if (el?.localName === 'img') {
    const src = domNormText(el.getAttribute?.('src'));
    if (src && !/^data:/i.test(src)) {
      const base = (src.split(/[?#]/)[0] || '').split('/').pop() || '';
      const stem = domNormText(base.replace(/\.[a-z0-9]{2,5}$/i, ''));
      if (stem) return stem.slice(0, 60);
    }
  }
  if (domIsDraggable(cfg, el)) return 'draggable_item';
  return el && cfg.ICON_TAGS.has(el.localName) ? `${el.localName}_icon` : '';
}

function domIsHiddenByOpacity(doc: DomDocLike, win: DomWinLike, el: DomElLike): boolean {
  let cur: DomElLike | null = el;
  let depth = 0;
  while (cur && cur.nodeType === 1 && cur !== doc.body && depth < 6) {
    if (Number.parseFloat(win.getComputedStyle(cur).opacity || '1') <= 0.05) return true;
    cur = cur.parentElement;
    depth += 1;
  }
  return false;
}

function domIsVisible(doc: DomDocLike, win: DomWinLike, el: DomElLike | null | undefined): boolean {
  if (!el || el.nodeType !== 1) return false;
  if (el.localName === 'dialog' && !el.open) return false;
  const style = win.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  if (domIsHiddenByOpacity(doc, win, el)) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 1 && rect.height > 1;
}

function domFindOpenDialog(cfg: DomConfig, doc: DomDocLike, win: DomWinLike, el: DomElLike): DomElLike | null {
  const dlg = el?.closest?.(cfg.DIALOG_SELECTOR) ?? null;
  return dlg && domIsVisible(doc, win, dlg) ? dlg : null;
}

function domCheckInGlobalNav(cfg: DomConfig, el: DomElLike | null | undefined, inheritedInNav: boolean): boolean {
  if (!el || typeof el.closest !== 'function') return Boolean(inheritedInNav);
  if (el.closest(cfg.DIALOG_SELECTOR)) return false;
  if (el.closest(cfg.PAGINATION_CONTAINER_SELECTOR)) return false;
  if (el.closest(cfg.GLOBAL_NAV_SELECTOR)) return true;
  return Boolean(inheritedInNav);
}

function domBuildPathFallback(doc: DomDocLike, el: DomElLike): string {
  const parts: string[] = [];
  let cur: DomElLike | null = el;
  let depth = 0;
  while (cur && cur.nodeType === 1 && cur !== doc.body && depth < 6) {
    const tag = cur.localName || cur.tagName.toLowerCase();
    const parent: DomElLike | null = cur.parentElement;
    if (!parent) {
      parts.unshift(tag);
      break;
    }
    const siblings = Array.from(parent.children || []).filter((c) => c.tagName === cur?.tagName);
    const idx = siblings.indexOf(cur) + 1;
    parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${idx})` : tag);
    cur = parent;
    depth += 1;
  }
  return parts.join(' > ');
}

function domBuildSelector(doc: DomDocLike, win: DomWinLike, el: DomElLike): string {
  if (el?.nodeType !== 1) return '';
  const testid = el.getAttribute?.('data-testid');
  if (testid) return `[data-testid="${domEsc(win, testid)}"]`;
  if (el.id) {
    const idSel = `#${domEsc(win, el.id)}`;
    try {
      if (Array.from(doc.querySelectorAll(idSel)).length === 1) return idSel;
    } catch { /* ignore */ }
  }
  return domBuildPathFallback(doc, el);
}

function domReadAssociatedLabel(doc: DomDocLike, win: DomWinLike, el: DomElLike): string {
  const byIds = domReadAttr(el, 'aria-labelledby');
  if (byIds) {
    const parts = byIds.split(/\s+/).map((id) => domNormText(doc.getElementById?.(id)?.textContent)).filter(Boolean);
    if (parts.length) return parts.join(' ');
  }
  const labelEl = el.labels?.[0] || (el.id ? doc.querySelector?.(`label[for="${domEsc(win, el.id)}"]`) : null);
  if (!labelEl) return '';
  const clone = labelEl.cloneNode ? labelEl.cloneNode(true) : labelEl;
  for (const nested of clone.querySelectorAll?.('select,textarea,input,button,script,style,noscript,template') || []) {
    nested.remove?.();
  }
  return domVisibleTextContent(clone);
}

function domGetLabel(doc: DomDocLike, win: DomWinLike, el: DomElLike): string {
  const tag = el.localName || '';
  const inputType = tag === 'input' ? String(el.getAttribute?.('type') || el.type || 'text').trim().toLowerCase() : '';
  const isInputButton = tag === 'input' && (inputType === 'button' || inputType === 'submit' || inputType === 'reset' || inputType === 'image');
  const inputValue = isInputButton ? (el.getAttribute?.('value') ?? el.value ?? '') : '';
  const candidates = [
    el.getAttribute?.('aria-label'),
    domReadAssociatedLabel(doc, win, el),
    ...(isInputButton ? [inputValue, el.getAttribute?.('alt')] : []),
    el.getAttribute?.('title'),
    el.getAttribute?.('placeholder'),
    el.getAttribute?.('alt'),
    el.getAttribute?.('data-testid'),
    el.getAttribute?.('name'),
    tag !== 'select' ? domVisibleTextContent(el) : '',
    el.id,
  ];
  for (const item of candidates) {
    const cleaned = domNormText(item);
    if (cleaned && !domLooksLikeScriptText(cleaned)) return cleaned.slice(0, 80);
  }
  return '';
}

function domGetDialogHeading(doc: DomDocLike, win: DomWinLike, dlg: DomElLike | null): string {
  if (!dlg) return '';
  const heading = dlg.querySelector?.('.layui-layer-title,.el-dialog__title,.el-drawer__title,.el-message-box__title,.ant-modal-title,.ant-drawer-title,[role="heading"],h1,h2,h3,h4');
  return (domVisibleTextContent(heading) || domNormText(dlg.getAttribute?.('aria-label')) || domGetLabel(doc, win, dlg)).slice(0, 60);
}

function domIndexLeafTextOwners(doc: DomDocLike, effectiveRoot: DomContainerLike | null): Map<string, DomElLike[]> {
  const leafTextOwners = new Map<string, DomElLike[]>();
  const recordOwner = (owner: DomElLike | null, textVal: string | null | undefined): void => {
    if (!owner || owner.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(owner.tagName)) return;
    const cleaned = domNormText(textVal);
    if (!cleaned || cleaned.length > 40 || domLooksLikeScriptText(cleaned) || domNormText(owner.textContent) !== cleaned) return;
    const list = leafTextOwners.get(cleaned);
    if (!list) leafTextOwners.set(cleaned, [owner]);
    else if (list.length < 3 && !list.includes(owner)) list.push(owner);
  };
  if (typeof doc.createTreeWalker === 'function') {
    const walker = doc.createTreeWalker(effectiveRoot, 4);
    for (let tNode = walker.nextNode(); tNode; tNode = walker.nextNode()) {
      recordOwner(tNode.parentElement, tNode.nodeValue);
    }
  } else {
    for (const node of effectiveRoot?.querySelectorAll?.('*') || []) {
      if ((node.children?.length || 0) === 0) recordOwner(node, node.textContent);
    }
  }
  return leafTextOwners;
}

function domIsUniqueVisibleText(doc: DomDocLike, win: DomWinLike, leafTextOwners: Map<string, DomElLike[]>, txt: string): boolean {
  const owners = leafTextOwners.get(txt);
  if (!owners?.length) return false;
  let visCount = 0;
  for (const node of owners) {
    if (domIsVisible(doc, win, node)) visCount += 1;
    if (visCount > 1) return false;
  }
  return visCount === 1;
}

function domResolveClickTarget(env: DomEnv, el: DomElLike, label: string, selector: string): string {
  const testid = el.getAttribute?.('data-testid');
  const exactText = el.localName !== 'select' ? domVisibleTextContent(el) : '';
  const shadowPrefix = Array.isArray(env.shadowChain) ? env.shadowChain.filter(Boolean).join(' >> ') : '';
  let leaf = '';
  if (testid) {
    if (shadowPrefix) {
      const escapedAttr = testid.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      leaf = `css=[data-testid="${escapedAttr}"]`;
    } else {
      leaf = `testid=${testid}`;
    }
  } else if (exactText && exactText === label && exactText.length <= 40 && domIsUniqueVisibleText(env.doc, env.win, env.leafTextOwners, exactText)) {
    leaf = `text=${exactText}`;
  } else if (selector) {
    leaf = `css=${selector}`;
  }
  if (!leaf) return '';
  if (shadowPrefix) {
    return leaf.startsWith('css=') ? `css=${shadowPrefix} >> ${leaf.slice(4)}` : `${shadowPrefix} >> ${leaf}`;
  }
  return leaf;
}

function domBuildLocator(el: DomElLike, role: string, label: string, selector: string, clickTarget: string): JsonRecord {
  const testid = domNormText(el.getAttribute?.('data-testid'));
  if (testid) return { by: 'testid', value: testid };
  if (clickTarget.startsWith('text=')) return { by: 'text', value: clickTarget.slice('text='.length) };
  if (selector) return { by: 'css', value: selector };
  return role && label ? { by: 'role', role, name: label } : {};
}

function domIsMenuOrTabParent(env: DomEnv, parent: DomElLike | null, pointerChildCount: number, inheritedInNav: boolean): boolean {
  if (!parent || parent === env.doc.body) return false;
  const children = Array.from(parent.children || []);
  if (children.length < 2 || children.length > 25) return false;
  if (children.some((ch) => /^(INPUT|TEXTAREA|SELECT|BUTTON|LABEL)$/.test(ch.tagName))) return false;
  const pRole = parent.getAttribute?.('role') || '';
  if (['menu', 'menubar', 'tablist', 'navigation'].includes(pRole)) return true;
  const pCls = typeof parent.className === 'string' ? parent.className : '';
  if (env.cfg.MENU_OR_TAB_CONTAINER_RE.test(pCls)) return true;
  if (domCheckInGlobalNav(env.cfg, parent, inheritedInNav) && pointerChildCount >= 1) return true;
  return pointerChildCount >= 2;
}

function domDetectActiveTab(env: DomEnv): string {
  const sel = '[role="tab"][aria-selected="true"], .ant-tabs-tab-active, .el-tabs__item.is-active, .layui-tab-title .layui-this, [role="tab"][data-state="active"]';
  for (const tabEl of env.doc.querySelectorAll?.(sel) || []) {
    if (!domIsVisible(env.doc, env.win, tabEl) || domCheckInGlobalNav(env.cfg, tabEl, false)) continue;
    const lbl = domGetLabel(env.doc, env.win, tabEl);
    if (lbl) return lbl;
  }
  return '';
}

function domDetectBusinessState(env: DomEnv): string {
  const stateEl = env.doc.querySelector?.('[data-business-state],[data-page-state]');
  if (stateEl) {
    const val = domNormText(stateEl.getAttribute?.('data-business-state') || stateEl.getAttribute?.('data-page-state'));
    if (val) return val;
  }
  const emptyEl = env.doc.querySelector?.('[data-empty-state], .ant-empty, .el-empty');
  return emptyEl && domIsVisible(env.doc, env.win, emptyEl) ? 'empty' : '';
}

function domBuildFieldNames(el: DomElLike, label: string): { name: string; field: string } {
  const attrName = domNormText(el.getAttribute?.('name'));
  const field = domNormText(
    el.getAttribute?.('name')
    || el.getAttribute?.('data-field')
    || el.getAttribute?.('data-sort-field')
    || el.getAttribute?.('data-testid')
    || el.id,
  ) || label;
  const name = attrName || label || field;
  return { name, field };
}

function domBuildSortProps(el: DomElLike): JsonRecord {
  const sortField = domNormText(el.getAttribute?.('data-sort-field'));
  if (!el.hasAttribute?.('aria-sort') && !sortField) return {};
  return sortField ? { sortable: true, sortField } : { sortable: true };
}

function domReserveVisibleBudget(state: DomState, cfg: DomConfig, inGlobalNav: boolean, inDialog: boolean): boolean {
  if (!inGlobalNav && !inDialog && state.mainVisibleCount >= cfg.MAX_VISIBLE) return false;
  if (!inGlobalNav) {
    state.mainVisibleCount += 1;
    return true;
  }
  state.globalNavCount += 1;
  if (state.navVisibleCount >= cfg.MAX_GLOBAL_NAV_VISIBLE) return false;
  state.navVisibleCount += 1;
  return true;
}

function domBuildDialogProps(inDialog: boolean, dialogLabel: string): JsonRecord {
  if (!inDialog) return {};
  return dialogLabel ? { in_dialog: true, dialog_label: dialogLabel } : { in_dialog: true };
}

function domShouldRecordTabOrMenu(cfg: DomConfig, el: DomElLike, role: string, label: string, isMenuOrTabHint: boolean): boolean {
  if (isMenuOrTabHint || role === 'tab' || role === 'menuitem') return true;
  return cfg.MORE_HINT_RE.test(label) || Boolean(el.getAttribute?.('aria-haspopup'));
}

function domPushVisible(env: DomEnv, state: DomState, el: DomElLike, opts: PushOptions): void {
  const { cfg, doc, win } = env;
  const inGlobalNav = domCheckInGlobalNav(cfg, el, opts.inheritedInNav);
  const openDlg = domFindOpenDialog(cfg, doc, win, el);
  const inDialog = Boolean(openDlg);
  const selector = domBuildSelector(doc, win, el);
  const rawLabel = domGetLabel(doc, win, el);
  const isDragEl = domIsDraggable(cfg, el);
  const label = rawLabel || ((cfg.ICON_TAGS.has(el.localName) || isDragEl) ? domFallbackVisualLabel(cfg, el) : '');
  const inputType = domResolveInputType(cfg, el);
  const role = domResolveRole(cfg, el, inputType);
  const frameScope = Array.isArray(env.frameChain) && env.frameChain.length ? env.frameChain.join('>>') : 'top';
  const shadowScope = Array.isArray(env.shadowChain) && env.shadowChain.length ? env.shadowChain.join('>>') : '';
  const key = `${frameScope}|${shadowScope}|${inDialog ? 'dlg' : 'page'}|${role}|${label}|${selector}`;
  const isDisabled = domIsDisabledControl(cfg, el);
  if (isDisabled && state.disabledVisibleCount >= cfg.MAX_DISABLED_VISIBLE) return;
  if (state.seenKeys.has(key) || !domReserveVisibleBudget(state, cfg, inGlobalNav, inDialog)) return;
  state.seenKeys.add(key);
  state.recordedVisibleEls.add(el);
  if (isDisabled) state.disabledVisibleCount += 1;

  const { name, field } = domBuildFieldNames(el, label);
  const clickTarget = domResolveClickTarget(env, el, label, selector);
  const extracted = domExtractConstraints(cfg, el, inputType);
  const constraints: JsonRecord | null = isDisabled
    ? { ...(extracted || {}), disabled: true }
    : extracted;
  const controlKind = domInferControlKind(cfg, el, { tag: el.localName, role, inputType, label, name, selector, constraints });
  const dialogProps = domBuildDialogProps(inDialog, inDialog ? domGetDialogHeading(doc, win, openDlg) : '');
  const sortProps = domBuildSortProps(el);

  state.visibleControls.push({
    tag: el.localName,
    role,
    name,
    label,
    field,
    selector,
    input_type: inputType,
    control_kind: controlKind,
    locator: domBuildLocator(el, role, label, selector, clickTarget),
    ...(clickTarget ? { click_target: clickTarget } : {}),
    ...dialogProps,
    ...sortProps,
    ...(constraints ? { constraints } : {}),
    ...(Array.isArray(constraints?.options) ? { options: constraints.options } : {}),
    ...(isDragEl ? { draggable: true } : {}),
    ...(Array.isArray(env.frameChain) && env.frameChain.length
      ? { in_frame: true, frame_selector: env.frameChain.at(-1), frame_path: env.frameChain }
      : {}),
    ...(Array.isArray(env.shadowChain) && env.shadowChain.length
      ? { shadow_path: env.shadowChain }
      : {}),
    source: opts.source,
    in_shadow: opts.inShadow,
    in_global_nav: inGlobalNav,
  });

  if (domShouldRecordTabOrMenu(cfg, el, role, label, opts.isMenuOrTabHint)) {
    state.tabsAndMenus.push({
      tag: el.localName,
      role,
      name,
      label,
      field,
      control_kind: controlKind,
      selector,
      ...(clickTarget ? { click_target: clickTarget } : {}),
      ...dialogProps,
      in_global_nav: inGlobalNav,
    });
  }
}

function domCollectFileInputs(env: DomEnv, state: DomState, container: DomContainerLike, inShadow: boolean, inheritedInNav: boolean): void {
  const { cfg, doc, win } = env;
  for (const input of container.querySelectorAll('input[type="file"]')) {
    if (state.fileInputs.length >= cfg.MAX_FILE_INPUTS) break;
    const enclosingDlg = input.closest?.(cfg.DIALOG_SELECTOR) ?? null;
    if (enclosingDlg && !domIsVisible(doc, win, enclosingDlg)) continue;
    const inDialog = Boolean(enclosingDlg);
    const selector = domBuildSelector(doc, win, input);
    const label = domGetLabel(doc, win, input) || 'file_upload';
    const { name, field } = domBuildFieldNames(input, label);
    const constraints = domExtractConstraints(cfg, input, 'file');
    const dialogProps = domBuildDialogProps(inDialog, inDialog ? domGetDialogHeading(doc, win, enclosingDlg) : '');
    state.fileInputs.push({
      tag: 'input',
      role: 'file',
      input_type: 'file',
      control_kind: 'file',
      name,
      label,
      field,
      selector,
      locator: domBuildLocator(input, 'file', label, selector, ''),
      accept: constraints?.accept || '*',
      multiple: Boolean(input.multiple),
      ...(constraints ? { constraints } : {}),
      ...dialogProps,
      ...(Array.isArray(env.frameChain) && env.frameChain.length
        ? { in_frame: true, frame_selector: env.frameChain.at(-1), frame_path: env.frameChain }
        : {}),
      ...(Array.isArray(env.shadowChain) && env.shadowChain.length
        ? { shadow_path: env.shadowChain }
        : {}),
      in_shadow: inShadow,
      in_global_nav: domCheckInGlobalNav(cfg, input, inheritedInNav),
    });
  }
}

function domCollectDialogsAndIframes(env: DomEnv, state: DomState, container: DomContainerLike): void {
  for (const dlg of container.querySelectorAll(env.cfg.DIALOG_SELECTOR)) {
    if (domIsVisible(env.doc, env.win, dlg)) {
      state.dialogs.push({ selector: domBuildSelector(env.doc, env.win, dlg), label: domGetDialogHeading(env.doc, env.win, dlg) });
    }
  }
  for (const frame of container.querySelectorAll('iframe, frame')) {
    if (state.iframes.length >= env.cfg.MAX_IFRAMES) break;
    state.iframes.push({
      tag: frame.localName || 'iframe',
      src: frame.getAttribute?.('src') || '',
      name: frame.getAttribute?.('name') || '',
      title: frame.getAttribute?.('title') || '',
      selector: domBuildSelector(env.doc, env.win, frame),
      ...(Array.isArray(env.shadowChain) && env.shadowChain.length ? { shadow_path: env.shadowChain } : {}),
    });
  }
}

function domMaybeRecordHoverHint(env: DomEnv, state: DomState, el: DomElLike, inGlobalNav: boolean): void {
  const { cfg, doc, win } = env;
  const underCap = inGlobalNav
    ? state.navHoverHintCount < cfg.MAX_GLOBAL_NAV_HOVER_HINTS
    : state.mainHoverHintCount < cfg.MAX_HOVER_HINTS;
  if (!underCap) return;
  const style = win.getComputedStyle(el);
  const cls = `${el.className || ''} ${el.parentElement?.className || ''}`;
  const opacityHidden = domIsHiddenByOpacity(doc, win, el);
  const hiddenByHover = opacityHidden || style.visibility === 'hidden' || cfg.HOVER_CLASS_RE.test(cls);
  const label = domGetLabel(doc, win, el) || domNormText(el.id);
  if (!hiddenByHover || !label) return;
  if (inGlobalNav) state.navHoverHintCount += 1;
  else {
    state.mainHoverHintCount += 1;
  }
  const inputType = domResolveInputType(cfg, el);
  state.hoverCandidates.push({
    tag: el.localName,
    role: domResolveRole(cfg, el, inputType),
    label,
    selector: domBuildSelector(doc, win, el),
    in_global_nav: inGlobalNav,
    ...(opacityHidden ? { hidden_reason: 'opacity_zero' } : {}),
  });
}

function domScanSemanticElements(env: DomEnv, state: DomState, container: DomContainerLike, inShadow: boolean, inheritedInNav: boolean): SemanticInfo {
  const recordedSemantic = new WeakSet<DomElLike>();
  const pointerCountByParent = new Map<DomElLike, number>();
  const bumpParent = (parent: DomElLike | null): void => {
    if (parent && parent !== env.doc.body) {
      pointerCountByParent.set(parent, (pointerCountByParent.get(parent) || 0) + 1);
    }
  };
  for (const el of container.querySelectorAll(env.cfg.SEMANTIC_SELECTOR)) {
    if (el.tagName === 'INPUT' && (el.type === 'file' || el.type === 'hidden')) continue;
    if (domIsStructuralOnly(env.cfg, el)) continue;
    const inGlobalNav = domCheckInGlobalNav(env.cfg, el, inheritedInNav);
    if (!domIsVisible(env.doc, env.win, el)) {
      domMaybeRecordHoverHint(env, state, el, inGlobalNav);
      continue;
    }
    recordedSemantic.add(el);
    const role = el.getAttribute?.('role') || '';
    if (el.tagName === 'A' || role === 'menuitem' || role === 'tab') bumpParent(el.parentElement);
    domPushVisible(env, state, el, { source: 'semantic', inShadow, inheritedInNav, isMenuOrTabHint: false });
  }
  return { recordedSemantic, pointerCountByParent, bumpParent };
}

function domMarkDirectInteractive(
  env: DomEnv,
  allEls: DomElLike[],
  recordedSemantic: WeakSet<DomElLike>,
  bumpParent: (parent: DomElLike | null) => void,
): { directInteractive: WeakSet<DomElLike>; uiClassInteractive: WeakSet<DomElLike> } {
  const directInteractive = new WeakSet<DomElLike>();
  const uiClassInteractive = new WeakSet<DomElLike>();
  for (const el of allEls) {
    if (recordedSemantic.has(el) || domIsDisabledOrStructural(env.cfg, el) || !domIsVisible(env.doc, env.win, el)) continue;
    const uiItem = domHasUiItemClass(env.cfg, el);
    const hasPointer = env.win.getComputedStyle(el).cursor === 'pointer';
    const hasTabIndex = Boolean(el.hasAttribute?.('tabindex') && el.getAttribute?.('tabindex') !== '-1');
    const hasOnClick = Boolean(el.hasAttribute?.('onclick') || typeof el.onclick === 'function');
    const isDraggable = domIsDraggable(env.cfg, el);
    if (hasPointer || hasTabIndex || hasOnClick || isDraggable || uiItem) {
      directInteractive.add(el);
      if (uiItem) uiClassInteractive.add(el);
      bumpParent(el.parentElement);
    }
  }
  return { directInteractive, uiClassInteractive };
}

function domIsEligibleSiblingItem(cfg: DomConfig, el: DomElLike, rect: DomRect, label: string): boolean {
  if (!cfg.SIBLING_TAGS.has(el.localName)) return false;
  if (rect.width < 24 || rect.width > 420 || rect.height < 16 || rect.height > 84) return false;
  if ((el.children?.length || 0) > 4 || !label || label.length > 32) return false;
  return !el.querySelector?.('input,textarea,select,button,label');
}

function domShouldSkipDuplicateChild(env: DomEnv, state: DomState, recordedSemantic: WeakSet<DomElLike>, el: DomElLike, label: string): boolean {
  const parent = el.parentElement;
  if (!parent || (!recordedSemantic.has(parent) && !state.recordedVisibleEls.has(parent))) return false;
  return domGetLabel(env.doc, env.win, parent) === label;
}

function domClassifyCustomCandidate(env: DomEnv, state: DomState, ctx: CustomCtx, el: DomElLike): { isSibling: boolean } | null {
  if (!domCanEvaluateCustomCandidate(env, ctx, el)) return null;
  const isDirect = ctx.directInteractive.has(el);
  const hasParent = !isDirect && Boolean(el.parentElement && ctx.eligibleParents.has(el.parentElement));
  if (!isDirect && !hasParent) return null;
  const rect = el.getBoundingClientRect();
  if (rect.width > 520 && rect.height > 180) return null;
  const label = domGetLabel(env.doc, env.win, el);
  const isSibling = hasParent && domIsEligibleSiblingItem(env.cfg, el, rect, label);
  if (!isDirect && !isSibling) return null;
  if (domShouldSkipDuplicateChild(env, state, ctx.recordedSemantic, el, label)) return null;
  if (!label && !env.cfg.ICON_TAGS.has(el.localName) && !domIsDraggable(env.cfg, el)) return null;
  return { isSibling };
}

function domTryRecordCustomEl(env: DomEnv, state: DomState, ctx: CustomCtx, el: DomElLike): void {
  const match = domClassifyCustomCandidate(env, state, ctx, el);
  if (!match) return;
  domPushVisible(env, state, el, {
    source: match.isSibling ? 'sibling_menu_item' : 'custom_clickable',
    inShadow: ctx.inShadow,
    inheritedInNav: ctx.inheritedInNav,
    isMenuOrTabHint: ctx.uiClassInteractive.has(el) || match.isSibling,
  });
}

function domScanCustomClickables(env: DomEnv, state: DomState, container: DomContainerLike, semInfo: SemanticInfo, inShadow: boolean, inheritedInNav: boolean): void {
  const allEls = Array.from(container.querySelectorAll('div,span,li,th,svg,i,a,label,p,img'));
  const { directInteractive, uiClassInteractive } = domMarkDirectInteractive(env, allEls, semInfo.recordedSemantic, semInfo.bumpParent);
  const eligibleParents = new WeakSet<DomElLike>();
  for (const [parent, cnt] of semInfo.pointerCountByParent.entries()) {
    if (domIsMenuOrTabParent(env, parent, cnt, inheritedInNav)) eligibleParents.add(parent);
  }
  const ctx: CustomCtx = { recordedSemantic: semInfo.recordedSemantic, directInteractive, uiClassInteractive, eligibleParents, inShadow, inheritedInNav };
  for (const el of allEls) {
    if (state.mainVisibleCount >= env.cfg.MAX_VISIBLE && state.navVisibleCount >= env.cfg.MAX_GLOBAL_NAV_VISIBLE) break;
    domTryRecordCustomEl(env, state, ctx, el);
  }
}

function domMatchHoverContainerBox(env: DomEnv, box: DomElLike, inheritedInNav: boolean): { rect: DomRect; sig: string } | null {
  if (domCheckInGlobalNav(env.cfg, box, inheritedInNav) || !domIsVisible(env.doc, env.win, box)) return null;
  const rect = box.getBoundingClientRect();
  if (rect.width < 80 || rect.height < 30 || rect.height > 480) return null;
  const cls = String(box.className || box.localName);
  if (box.localName !== 'tr' && !env.cfg.CARD_CONTAINER_RE.test(cls)) return null;
  return { rect, sig: `${box.localName}:${cls.slice(0, 60)}` };
}

function domCollectHoverContainers(env: DomEnv, state: DomState, container: DomContainerLike, inShadow: boolean, inheritedInNav: boolean): void {
  if (inShadow || state.hoverContainers.length >= 3) return;
  const candidates = container.querySelectorAll('tbody tr, [role="row"], [class*="card"], [class*="Card"], [class*="item"], [class*="Item"]');
  const seenClasses = new Set<string>();
  for (const box of candidates) {
    if (state.hoverContainers.length >= 3) break;
    const matched = domMatchHoverContainerBox(env, box, inheritedInNav);
    if (!matched || seenClasses.has(matched.sig)) continue;
    seenClasses.add(matched.sig);
    state.hoverContainers.push({
      selector: domBuildSelector(env.doc, env.win, box),
      x: Math.round(matched.rect.left + matched.rect.width / 2),
      y: Math.round(matched.rect.top + matched.rect.height / 2),
      label: domGetLabel(env.doc, env.win, box).slice(0, 50),
    });
  }
}

function domWalkChildFrames(env: DomEnv, state: DomState, container: DomContainerLike, inheritedInNav: boolean, frameDepth: number): void {
  if (frameDepth >= 6) return;
  for (const frame of container.querySelectorAll('iframe, frame')) {
    if (!frame.getClientRects || frame.getClientRects().length === 0) continue;
    try {
      const fStyle = env.win.getComputedStyle(frame);
      if (fStyle.display === 'none' || fStyle.visibility === 'hidden') continue;
    } catch { /* ignore */ }
    let childDoc: DomDocLike | null = null;
    let childWin: DomWinLike | null = null;
    try {
      childDoc = frame.contentDocument ?? null;
      childWin = childDoc?.defaultView ?? null;
    } catch {
      childDoc = null;
      childWin = null;
    }
    if (!childDoc || !childWin) continue;
    const childRoot = childDoc.body || childDoc.documentElement;
    if (!childRoot) continue;
    const frameSelector = domBuildSelector(env.doc, env.win, frame);
    const nextChain = [...(env.frameChain || []), frameSelector].filter(Boolean);
    const childEnv: DomEnv = {
      cfg: env.cfg,
      doc: childDoc,
      win: childWin,
      leafTextOwners: domIndexLeafTextOwners(childDoc, childRoot as unknown as DomContainerLike),
      frameChain: nextChain,
      ...(Array.isArray(env.shadowChain) && env.shadowChain.length ? { shadowChain: env.shadowChain } : {}),
    };
    domWalkContainer(
      childEnv,
      state,
      childRoot as unknown as DomContainerLike,
      false,
      domCheckInGlobalNav(env.cfg, frame, inheritedInNav),
      frameDepth + 1,
      0,
    );
  }
}

function domWalkContainer(env: DomEnv, state: DomState, container: DomContainerLike | null, inShadow: boolean, inheritedInNav: boolean, frameDepth = 0, shadowDepth = 0): void {
  if (!container || typeof container.querySelectorAll !== 'function') return;
  if (!inShadow) {
    const winClosed = (env.win as unknown as { __autoskillClosedShadowHosts?: unknown }).__autoskillClosedShadowHosts;
    if (Array.isArray(winClosed)) {
      const frameScope = Array.isArray(env.frameChain) && env.frameChain.length ? env.frameChain.join('>>') : 'top';
      for (const rawHost of winClosed) {
        if (!rawHost || typeof rawHost !== 'object') continue;
        const host = rawHost as ClosedShadowHost;
        const key = `${frameScope}|${String(host.selector || host.tag || '')}`;
        if (state.closedShadowSeen.has(key)) continue;
        state.closedShadowSeen.add(key);
        state.closedShadowTotal += 1;
        if (state.closedShadowHosts.length < 20) {
          state.closedShadowHosts.push(
            Array.isArray(env.frameChain) && env.frameChain.length
              ? { ...host, frame_path: env.frameChain }
              : host,
          );
        }
      }
    }
  }
  domCollectFileInputs(env, state, container, inShadow, inheritedInNav);
  domCollectDialogsAndIframes(env, state, container);
  const semInfo = domScanSemanticElements(env, state, container, inShadow, inheritedInNav);
  domScanCustomClickables(env, state, container, semInfo, inShadow, inheritedInNav);
  domCollectHoverContainers(env, state, container, inShadow, inheritedInNav);

  if (shadowDepth < 6) {
    for (const el of container.querySelectorAll('*')) {
      if (el.shadowRoot) {
        state.shadowRoots += 1;
        const hostSel = domBuildSelector(env.doc, env.win, el);
        const nextShadow = [...(env.shadowChain || []), hostSel].filter(Boolean);
        const shadowEnv: DomEnv = { ...env, shadowChain: nextShadow };
        domWalkContainer(shadowEnv, state, el.shadowRoot, true, domCheckInGlobalNav(env.cfg, el, inheritedInNav), frameDepth, shadowDepth + 1);
      }
    }
  }
  domWalkChildFrames(env, state, container, inheritedInNav, frameDepth);
}

function domSlimControlForBudget(ctrl: JsonRecord, maxOptions: number): JsonRecord {
  const out: JsonRecord = {};
  for (const [k, v] of Object.entries(ctrl)) {
    if (v === undefined || v === null || v === '') continue;
    if ((k === 'in_shadow' || k === 'in_global_nav') && v === false) continue;
    if (k === 'locator' && ctrl.selector) continue;
    if (k === 'name' && ctrl.label && v === ctrl.label) continue;
    if (k === 'constraints' && v && typeof v === 'object' && !Array.isArray(v)) {
      const c: JsonRecord = {};
      for (const [ck, cv] of Object.entries(v as JsonRecord)) {
        if ((ck === 'required' || ck === 'disabled' || ck === 'readonly') && cv === false) continue;
        if (ck === 'options' && Array.isArray(ctrl.options)) continue;
        c[ck] = cv;
      }
      if (Object.keys(c).length > 0) out.constraints = c;
      continue;
    }
    if (k === 'options' && Array.isArray(v) && maxOptions >= 0 && v.length > maxOptions) {
      out.options = v.slice(0, maxOptions);
      continue;
    }
    out[k] = v;
  }
  return out;
}

function domFitDiscoveryPayload(result: DiscoveryResult, maxChars: number): DiscoveryResult {
  if (JSON.stringify(result).length <= maxChars) return result;
  const fitted: DiscoveryResult = {
    ...result,
    visible_controls: result.visible_controls.map((c) => domSlimControlForBudget(c, -1)),
  };
  if (JSON.stringify(fitted).length <= maxChars) return fitted;
  if (fitted.hover_containers && fitted.hover_containers.length > 0) {
    fitted.hover_containers = fitted.hover_containers.slice(0, 1);
    if (JSON.stringify(fitted).length <= maxChars) return fitted;
  }
  fitted.hover_candidates = [];
  if (JSON.stringify(fitted).length <= maxChars) return fitted;
  fitted.tabs_and_menus = [];
  if (JSON.stringify(fitted).length <= maxChars) return fitted;
  fitted.visible_controls = result.visible_controls.map((c) => domSlimControlForBudget(c, 6));
  if (JSON.stringify(fitted).length <= maxChars) return fitted;
  const inFrame = fitted.visible_controls.filter((c) => c.in_frame === true || (Array.isArray(c.frame_path) && c.frame_path.length > 0));
  const topLevel = fitted.visible_controls.filter((c) => !(c.in_frame === true || (Array.isArray(c.frame_path) && c.frame_path.length > 0)));
  const prioritized = [...inFrame, ...topLevel];
  let lo = 0;
  let hi = prioritized.length;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    fitted.visible_controls = prioritized.slice(0, mid);
    if (JSON.stringify(fitted).length <= maxChars) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  fitted.visible_controls = prioritized.slice(0, best);
  return fitted;
}

function domRunDiscovery(root: DomContainerLike | null | undefined): DiscoveryResult {
  const globalDoc = (globalThis as unknown as { document?: DomDocLike }).document;
  const effectiveRoot = root || globalDoc || null;
  const doc = (effectiveRoot && 'ownerDocument' in effectiveRoot ? effectiveRoot.ownerDocument : null) || (effectiveRoot as DomDocLike | null);
  const win = doc?.defaultView;
  if (!doc || !win) {
    return {
      url: '',
      title: '',
      active_tab: '',
      business_state: '',
      visible_controls: [],
      hover_candidates: [],
      file_inputs: [],
      tabs_and_menus: [],
      dialogs: [],
      iframes: [],
      shadow_roots: 0,
      global_nav_count: 0,
    };
  }
  const cfg = createDomConfig();
  const leafTextOwners = domIndexLeafTextOwners(doc, effectiveRoot);
  const env: DomEnv = { cfg, doc, win, leafTextOwners };
  const state: DomState = {
    visibleControls: [],
    seenKeys: new Set(),
    recordedVisibleEls: new WeakSet(),
    hoverCandidates: [],
    fileInputs: [],
    tabsAndMenus: [],
    dialogs: [],
    iframes: [],
    hoverContainers: [],
    mainVisibleCount: 0,
    navVisibleCount: 0,
    disabledVisibleCount: 0,
    mainHoverHintCount: 0,
    navHoverHintCount: 0,
    globalNavCount: 0,
    shadowRoots: 0,
    closedShadowHosts: [],
    closedShadowSeen: new Set(),
    closedShadowTotal: 0,
  };

  domWalkContainer(env, state, effectiveRoot, false, false);

  const winProto = (win as unknown as { Element?: { prototype?: { __autoskillAttachShadowWrapped?: boolean } } }).Element?.prototype;
  const globalProto = (globalThis as unknown as { Element?: { prototype?: { __autoskillAttachShadowWrapped?: boolean } } }).Element?.prototype;
  const closedShadowHookActive = Boolean(winProto?.__autoskillAttachShadowWrapped || globalProto?.__autoskillAttachShadowWrapped);

  const rawTitle = domNormText(doc.title || '');
  const cleanTitle = domLooksLikeScriptText(rawTitle) ? '' : rawTitle;

  return domFitDiscoveryPayload({
    url: doc.URL,
    title: cleanTitle,
    active_tab: domDetectActiveTab(env),
    business_state: domDetectBusinessState(env),
    visible_controls: state.visibleControls,
    hover_candidates: state.hoverCandidates,
    hover_containers: state.hoverContainers,
    file_inputs: state.fileInputs,
    tabs_and_menus: state.tabsAndMenus.slice(0, 30),
    dialogs: state.dialogs.slice(0, 10),
    iframes: state.iframes,
    shadow_roots: state.shadowRoots,
    closed_shadow_hook_active: closedShadowHookActive,
    ...(state.closedShadowHosts.length > 0 ? { closed_shadow_hosts: state.closedShadowHosts, closed_shadow_count: state.closedShadowTotal } : {}),
    global_nav_count: state.globalNavCount,
  }, 15_000);
}

function domCanEvaluateCustomCandidate(env: DomEnv, ctx: CustomCtx, el: DomElLike): boolean {
  return !ctx.recordedSemantic.has(el)
    && !domIsDisabledOrStructural(env.cfg, el)
    && domIsVisible(env.doc, env.win, el);
}

const SERIALIZED_DISCOVERY_HELPERS = [
  createDomConfig,
  domNormText,
  domLooksLikeScriptText,
  domVisibleTextContent,
  domEsc,
  domReadAttr,
  domParseBound,
  domReadLength,
  domIsContentEditable,
  domResolveInputType,
  domResolveRole,
  domExtractNativeSelectOptions,
  domExtractAriaOptions,
  domExtractOptions,
  domShouldExtractConstraints,
  domAssignOptionalBounds,
  domExtractConstraints,
  domInferActionKind,
  domIsEnumControl,
  domInferControlKind,
  domClassTokens,
  domIsStructuralOnly,
  domIsDisabledControl,
  domIsDisabledOrStructural,
  domHasUiItemClass,
  domIsDraggable,
  domFallbackVisualLabel,
  domIsHiddenByOpacity,
  domIsVisible,
  domFindOpenDialog,
  domCheckInGlobalNav,
  domBuildPathFallback,
  domBuildSelector,
  domReadAssociatedLabel,
  domGetLabel,
  domGetDialogHeading,
  domIndexLeafTextOwners,
  domIsUniqueVisibleText,
  domResolveClickTarget,
  domBuildLocator,
  domIsMenuOrTabParent,
  domDetectActiveTab,
  domDetectBusinessState,
  domBuildFieldNames,
  domBuildSortProps,
  domReserveVisibleBudget,
  domBuildDialogProps,
  domShouldRecordTabOrMenu,
  domPushVisible,
  domCollectFileInputs,
  domCollectDialogsAndIframes,
  domMaybeRecordHoverHint,
  domScanSemanticElements,
  domMarkDirectInteractive,
  domIsEligibleSiblingItem,
  domShouldSkipDuplicateChild,
  domCanEvaluateCustomCandidate,
  domClassifyCustomCandidate,
  domTryRecordCustomEl,
  domScanCustomClickables,
  domMatchHoverContainerBox,
  domCollectHoverContainers,
  domWalkChildFrames,
  domWalkContainer,
  domSlimControlForBudget,
  domFitDiscoveryPayload,
  domRunDiscovery,
].map((fn) => fn.toString()).join('\n');

const DISCOVERY_SCRIPT_FN = new Function('root', `${SERIALIZED_DISCOVERY_HELPERS}\nreturn domRunDiscovery(root);`) as (
  root: unknown,
) => DiscoveryResult;

export function buildDiscoveryScript(): (root: unknown) => DiscoveryResult {
  return DISCOVERY_SCRIPT_FN;
}

function controlVisitKey(ctrl: JsonRecord): string {
  const shadow = Array.isArray(ctrl.shadow_path) ? ctrl.shadow_path.join('>>') : '';
  const frame = Array.isArray(ctrl.frame_path) ? ctrl.frame_path.join('>>') : String(ctrl.frame_selector ?? '');
  return `${frame}|${shadow}|${ctrl.in_dialog ? 'dlg' : 'page'}|${String(ctrl.role ?? '')}|${String(ctrl.label ?? '')}|${String(ctrl.selector ?? '')}`;
}

async function probeHoverBox(
  attachedPage: AttachedPageLike,
  script: (root: unknown) => DiscoveryResult,
  box: HoverBox,
  baseKeys: Set<string>,
  hoverRevealed: JsonRecord[],
): Promise<void> {
  if (!attachedPage.page) return;
  try {
    await attachedPage.page.mouse.move(box.x, box.y);
    await attachedPage.page.waitForTimeout(150);
    const after = await attachedPage.evaluate<DiscoveryResult>(script);
    for (const ctrl of after.visible_controls || []) {
      const key = controlVisitKey(ctrl);
      if (baseKeys.has(key)) continue;
      baseKeys.add(key);
      hoverRevealed.push({
        container: box.label || box.selector,
        container_selector: box.selector,
        ...ctrl,
      });
      if (hoverRevealed.length >= MAX_HOVER_REVEALED) break;
    }
  } catch { /* non-fatal hover probe */ }
}

async function collectHoverRevealed(
  attachedPage: AttachedPageLike,
  script: (root: unknown) => DiscoveryResult,
  base: DiscoveryResult,
): Promise<JsonRecord[]> {
  if (!attachedPage.page || !Array.isArray(base.hover_containers) || base.hover_containers.length === 0) {
    return [];
  }
  const baseKeys = new Set((base.visible_controls || []).map(controlVisitKey));
  const hoverRevealed: JsonRecord[] = [];
  for (const box of base.hover_containers.slice(0, 3)) {
    if (hoverRevealed.length >= MAX_HOVER_REVEALED) break;
    await probeHoverBox(attachedPage, script, box, baseKeys, hoverRevealed);
  }
  try {
    await attachedPage.page.mouse.move(0, 0);
  } catch { /* ignore */ }
  return hoverRevealed;
}

const DISCOVER_COMPACT_STR_MAX = 160;
const DISCOVER_COMPACT_OPTION_MAX = 8;
const DISCOVER_PAYLOAD_MAX_CHARS = 15_000;
const DISCOVER_COMPACT_ITEM_KEYS = [
  'ref',
  'tag',
  'type',
  'input_type',
  'name',
  'id',
  'label',
  'role',
  'selector',
  'locator',
  'click_target',
  'required',
  'min',
  'max',
  'step',
  'pattern',
  'accept',
  'minlength',
  'maxlength',
  'disabled',
  'readonly',
  'multiple',
  'checked',
  'draggable',
  'frame_path',
  'frame_selector',
  'shadow_path',
  'in_shadow',
  'in_frame',
  'in_iframe',
  'in_global_nav',
  'src',
  'title',
  'nested',
  'page_url',
  'url',
  'source',
  'container',
  'container_selector',
  'controls_count',
  'control_count',
] as const;

const DISCOVER_COMPACT_ARRAY_CAPS: Readonly<Record<string, number>> = {
  visible_controls: 60,
  hover_revealed: 20,
  hover_candidates: 15,
  file_inputs: 20,
  tabs_and_menus: 25,
  dialogs: 10,
  iframes: 15,
  closed_shadow_hosts: 10,
  required_playbooks: 15,
};

const PLAYBOOK_NESTED_ARRAY_CAPS: Readonly<Record<string, number>> = {
  trigger_controls: 10,
  required_scenarios: 8,
  deterministic_scenarios: 6,
  unknown_bounds: 6,
};

function isPlainObject(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function truncateDiscoverText(value: unknown, maxLen: number = DISCOVER_COMPACT_STR_MAX): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

function compactShallowObject(value: unknown, allowedKeys: readonly string[]): unknown {
  if (!isPlainObject(value)) return truncateDiscoverText(value);
  const out: JsonRecord = {};
  for (const key of allowedKeys) {
    const val = value[key];
    if (val === undefined || val === null || val === '') continue;
    if (typeof val === 'string') out[key] = truncateDiscoverText(val);
    else if (typeof val === 'number' || typeof val === 'boolean') out[key] = val;
    else if (isPlainObject(val)) {
      const flat: JsonRecord = {};
      for (const [fk, fv] of Object.entries(val).slice(0, 4)) {
        if (typeof fv === 'string' || typeof fv === 'number' || typeof fv === 'boolean') {
          flat[fk] = typeof fv === 'string' ? truncateDiscoverText(fv, 80) : fv;
        }
      }
      if (Object.keys(flat).length > 0) out[key] = flat;
    }
  }
  return out;
}

export function compactDiscoverItem(item: unknown): unknown {
  if (!isPlainObject(item)) return truncateDiscoverText(item);
  const out: JsonRecord = {};
  for (const key of DISCOVER_COMPACT_ITEM_KEYS) {
    const val = item[key];
    if (val !== undefined && val !== null && val !== '') {
      out[key] = truncateDiscoverText(val);
    }
  }
  if (Array.isArray(item.options)) {
    out.options_count = item.options.length;
    if (item.options.length > 0) {
      out.options = item.options.slice(0, DISCOVER_COMPACT_OPTION_MAX).map((opt) => {
        if (typeof opt === 'string') return truncateDiscoverText(opt, 60);
        if (isPlainObject(opt)) {
          const text = opt.label ?? opt.value ?? opt.text;
          return typeof text === 'string' ? truncateDiscoverText(text, 60) : text;
        }
        return opt;
      });
    }
  }
  return out;
}

export function compactPlaybookEntry(entry: unknown, nestedCapOverride?: number): unknown {
  if (!isPlainObject(entry)) return truncateDiscoverText(entry);
  const pb: JsonRecord = {};
  for (const [pk, pv] of Object.entries(entry)) {
    if (pv === undefined || pv === null || pv === '') continue;
    if (Array.isArray(pv)) {
      const baseCap = PLAYBOOK_NESTED_ARRAY_CAPS[pk] ?? 8;
      const cap = nestedCapOverride !== undefined ? Math.min(baseCap, nestedCapOverride) : baseCap;
      if (pk === 'required_scenarios') {
        pb[pk] = pv.slice(0, cap).map((sc) => compactShallowObject(sc, ['id', 'type', 'name', 'description']));
      } else if (pk === 'deterministic_scenarios') {
        pb[pk] = pv.slice(0, cap).map((sc) => compactShallowObject(sc, ['id', 'feature_id', 'method', 'partition_key', 'title', 'name', 'expect', 'expected', 'input']));
      } else if (pk === 'unknown_bounds') {
        pb[pk] = pv.slice(0, cap).map((note) => compactShallowObject(note, ['feature_id', 'bound', 'code', 'reason', 'message']));
      } else {
        pb[pk] = pv.slice(0, cap).map((item) => truncateDiscoverText(item));
      }
      if (pv.length > cap) {
        pb[`${pk}_truncated`] = true;
        pb[`${pk}_total`] = pv.length;
      }
    } else {
      pb[pk] = typeof pv === 'string' ? truncateDiscoverText(pv) : pv;
    }
  }
  return pb;
}

export function fitAssembledDiscoveryPayload(payload: JsonRecord, maxChars: number = DISCOVER_PAYLOAD_MAX_CHARS): JsonRecord {
  if (JSON.stringify(payload).length <= maxChars) return payload;
  const out: JsonRecord = { ...payload };
  if (Array.isArray(out.visible_controls)) out.visible_controls = out.visible_controls.map(compactDiscoverItem);
  if (Array.isArray(out.hover_revealed)) out.hover_revealed = out.hover_revealed.slice(0, MAX_HOVER_REVEALED).map(compactDiscoverItem);
  if (Array.isArray(out.required_playbooks)) out.required_playbooks = out.required_playbooks.map((pb) => compactPlaybookEntry(pb));
  if (JSON.stringify(out).length <= maxChars) return out;

  const trimArray = (key: string, cap: number): void => {
    const arr = out[key];
    if (!Array.isArray(arr) || arr.length <= cap) return;
    out[`${key}_total`] = out[`${key}_total`] ?? arr.length;
    out[`${key}_truncated`] = true;
    out[key] = arr.slice(0, cap);
    out.truncated = true;
  };

  trimArray('hover_candidates', 0);
  if (JSON.stringify(out).length <= maxChars) return out;
  trimArray('tabs_and_menus', 0);
  if (JSON.stringify(out).length <= maxChars) return out;
  trimArray('hover_revealed', 8);
  if (JSON.stringify(out).length <= maxChars) return out;
  if (Array.isArray(out.required_playbooks)) {
    out.required_playbooks = out.required_playbooks.map((pb) => compactPlaybookEntry(pb, 3));
    out.truncated = true;
  }
  if (JSON.stringify(out).length <= maxChars) return out;

  if (Array.isArray(out.visible_controls)) {
    const origLen = Number(out.visible_controls_total ?? out.visible_controls.length);
    const inScoped = out.visible_controls.filter((c) => isPlainObject(c) && (c.in_frame === true || (Array.isArray(c.frame_path) && c.frame_path.length > 0) || c.in_shadow === true || (Array.isArray(c.shadow_path) && c.shadow_path.length > 0)));
    const topLevel = out.visible_controls.filter((c) => !(isPlainObject(c) && (c.in_frame === true || (Array.isArray(c.frame_path) && c.frame_path.length > 0) || c.in_shadow === true || (Array.isArray(c.shadow_path) && c.shadow_path.length > 0))));
    const prioritized = [...inScoped, ...topLevel];
    let lo = 0;
    let hi = prioritized.length;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      out.visible_controls = prioritized.slice(0, mid);
      if (JSON.stringify(out).length <= maxChars) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    out.visible_controls = prioritized.slice(0, best);
    if (best < origLen) {
      out.visible_controls_total = origLen;
      out.visible_controls_truncated = true;
      out.truncated = true;
    }
  }
  if (JSON.stringify(out).length <= maxChars) return out;

  for (const key of ['hover_revealed', 'required_playbooks', 'file_inputs', 'iframes', 'dialogs', 'closed_shadow_hosts']) {
    if (JSON.stringify(out).length <= maxChars) break;
    trimArray(key, 3);
    if (JSON.stringify(out).length > maxChars) trimArray(key, 0);
  }
  return out;
}

export function compactDiscoverPayload(raw: JsonRecord): JsonRecord {
  const out: JsonRecord = { compact: true };
  if (raw.url !== undefined) out.url = raw.url;
  if (raw.summary !== undefined) out.summary = raw.summary;
  const rawVisible = Array.isArray(raw.visible_controls) ? raw.visible_controls : null;
  const rawIframes = Array.isArray(raw.iframes) ? raw.iframes : null;
  const rawSummary = isPlainObject(raw.summary) ? raw.summary : null;
  const readCount = (val: unknown): number | null => (
    typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.floor(val) : null
  );
  const visibleCount = readCount(raw.visible_count)
    ?? readCount(rawSummary?.visible_count)
    ?? (rawVisible ? rawVisible.length : null);
  const iframeCount = readCount(raw.iframe_count)
    ?? readCount(raw.frame_count)
    ?? readCount(rawSummary?.iframe_count)
    ?? (rawIframes ? rawIframes.length : null);
  const derivedInFrameCount = rawVisible
    ? rawVisible.filter((item) => {
        if (!isPlainObject(item)) return false;
        return item.in_frame === true
          || item.in_iframe === true
          || (Array.isArray(item.frame_path) && item.frame_path.length > 0);
      }).length
    : null;
  const inFrameCount = readCount(raw.in_frame_count) ?? derivedInFrameCount;
  if (visibleCount !== null) out.visible_count = visibleCount;
  if (iframeCount !== null) out.iframe_count = iframeCount;
  if (inFrameCount !== null) out.in_frame_count = inFrameCount;
  const frameCount = readCount(raw.frame_count);
  if (frameCount !== null) out.frame_count = frameCount;
  const shadowRoots = readCount(raw.shadow_roots) ?? readCount(rawSummary?.shadow_roots);
  if (shadowRoots !== null) out.shadow_roots = shadowRoots;
  const closedShadowCount = readCount(raw.closed_shadow_count) ?? readCount(rawSummary?.closed_shadow_count);
  if (closedShadowCount !== null) out.closed_shadow_count = closedShadowCount;
  const globalNavCount = readCount(raw.global_nav_count) ?? readCount(rawSummary?.global_nav_count);
  if (globalNavCount !== null) out.global_nav_count = globalNavCount;
  for (const [key, cap] of Object.entries(DISCOVER_COMPACT_ARRAY_CAPS)) {
    const arr = raw[key];
    if (!Array.isArray(arr)) continue;
    if (key === 'required_playbooks') {
      out[key] = arr.slice(0, cap).map((entry) => compactPlaybookEntry(entry));
    } else {
      out[key] = arr.slice(0, cap).map(compactDiscoverItem);
    }
    if (arr.length > cap) {
      out[`${key}_truncated`] = true;
      out[`${key}_total`] = arr.length;
    }
  }
  return fitAssembledDiscoveryPayload(out, DISCOVER_PAYLOAD_MAX_CHARS);
}

export async function discoverPageControls(attachedPage: AttachedPageLike): Promise<JsonRecord> {
  const script = buildDiscoveryScript();
  const base = await attachedPage.evaluate<DiscoveryResult>(script);
  let closedShadowDetection: 'pre_load' | 'post_load_hook_installed' | 'unavailable' = base.closed_shadow_hook_active === true
    ? 'pre_load'
    : 'unavailable';
  if (closedShadowDetection !== 'pre_load') {
    const addInit = attachedPage.page?.context?.()?.addInitScript;
    if (typeof addInit === 'function') {
      try {
        await addInit(CLOSED_SHADOW_INIT_JS);
        closedShadowDetection = 'post_load_hook_installed';
      } catch { /* non-fatal closed-shadow hook installation */ }
    }
  }
  const hoverRevealed = await collectHoverRevealed(attachedPage, script, base);
  const closedShadowHosts = Array.isArray(base.closed_shadow_hosts) ? base.closed_shadow_hosts : [];
  const closedShadowCount = typeof base.closed_shadow_count === 'number' ? base.closed_shadow_count : closedShadowHosts.length;

  const discoveryPayload = {
    title: base.title || '',
    active_tab: base.active_tab || '',
    business_state: base.business_state || '',
    visible_controls: base.visible_controls || [],
    hover_revealed: hoverRevealed,
    hover_candidates: base.hover_candidates || [],
    file_inputs: base.file_inputs || [],
    tabs_and_menus: base.tabs_and_menus || [],
    dialogs: base.dialogs || [],
    iframes: base.iframes || [],
    ...(closedShadowHosts.length > 0 ? { closed_shadow_hosts: closedShadowHosts } : {}),
  };
  const requiredPlaybooks = synthesizePlaybooks(discoveryPayload);
  const globalNavCount = typeof base.global_nav_count === 'number'
    ? base.global_nav_count
    : discoveryPayload.visible_controls.filter((c) => c?.in_global_nav === true).length;

  const assembled: JsonRecord = {
    url: base.url,
    summary: {
      visible_count: discoveryPayload.visible_controls.length,
      global_nav_count: globalNavCount,
      custom_clickable_count: discoveryPayload.visible_controls.filter(
        (c) => c.source === 'custom_clickable' || c.source === 'sibling_menu_item',
      ).length,
      hover_revealed_count: hoverRevealed.length,
      hover_hint_count: discoveryPayload.hover_candidates.length,
      file_input_count: discoveryPayload.file_inputs.length,
      tabs_and_menus_count: discoveryPayload.tabs_and_menus.length,
      dialog_count: discoveryPayload.dialogs.length,
      iframe_count: discoveryPayload.iframes.length,
      shadow_roots: base.shadow_roots || 0,
      closed_shadow_count: closedShadowCount,
      closed_shadow_detection: closedShadowDetection,
      playbook_count: requiredPlaybooks.length,
    },
    ...discoveryPayload,
    hover_revealed: hoverRevealed.map(compactDiscoverItem),
    required_playbooks: requiredPlaybooks.map((pb) => compactPlaybookEntry(pb)),
  };
  return fitAssembledDiscoveryPayload(assembled, DISCOVER_PAYLOAD_MAX_CHARS);
}
