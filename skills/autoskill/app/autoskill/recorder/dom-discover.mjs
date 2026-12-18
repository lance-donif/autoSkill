// Playwright-grade full page control discovery:
// Covers standard ARIA/semantic elements, custom cursor:pointer clickables, UI framework menu/tab items,
// strictly scoped sibling nav/menu/tab items lacking static cursor:pointer, hidden file inputs,
// tabs/modals/more-menus, hover-revealed card/row actions, open Shadow DOM, iframes,
// DOM constraint attributes, and tags global navigation chrome (nav/aside/sider) with in_global_nav: true.
import { synthesizePlaybooks } from '../control-playbooks.mjs';

const MAX_HOVER_REVEALED = 30;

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

function createDomConfig() {
  return {
    MAX_VISIBLE: 80,
    MAX_GLOBAL_NAV_VISIBLE: 25,
    MAX_HOVER_HINTS: 30,
    MAX_GLOBAL_NAV_HOVER_HINTS: 5,
    MAX_FILE_INPUTS: 15,
    MAX_IFRAMES: 10,
    MAX_SELECT_OPTIONS: 30,
    SEMANTIC_SELECTOR: [
      'button', 'a[href]', 'input', 'select', 'textarea', 'summary',
      '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]',
      '[role="switch"]', '[role="checkbox"]', '[role="radio"]', '[role="combobox"]',
      '[role="listbox"]', '[role="spinbutton"]', '[role="searchbox"]',
      '[role="slider"]', '[role="option"]', '[aria-sort]', '[data-sort-field]',
      '[data-testid]', '[contenteditable="true"]',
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

function domNormText(v) {
  return String(v || '').replace(/\s+/g, ' ').trim();
}

function domEsc(win, s) {
  return win.CSS?.escape ? win.CSS.escape(s) : String(s).replace(/([^\w-])/g, '\\$1');
}

function domReadAttr(el, name) {
  const val = el.getAttribute?.(name);
  if (val === null || val === undefined) return null;
  const trimmed = String(val).trim();
  return trimmed !== '' ? trimmed : null;
}

function domParseBound(raw) {
  if (raw === null) return undefined;
  if (!/^-?\d+(?:\.\d+)?$/.test(raw)) return raw;
  const num = Number(raw);
  return Number.isFinite(num) ? num : undefined;
}

function domReadLength(el, attrName) {
  const attrVal = domReadAttr(el, attrName);
  if (attrVal === null) return undefined;
  const parsed = Number(attrVal);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : undefined;
}

function domResolveInputType(cfg, el) {
  const tag = el.localName || '';
  if (tag === 'input') {
    const rawType = String(el.getAttribute?.('type') || el.type || 'text').trim().toLowerCase();
    return cfg.BUTTON_INPUT_TYPES.has(rawType) ? '' : rawType;
  }
  if (tag === 'select' || tag === 'textarea') return tag;
  const role = String(el.getAttribute?.('role') || '').trim().toLowerCase();
  if (cfg.ROLE_TO_TYPE[role]) return cfg.ROLE_TO_TYPE[role];
  return el.getAttribute?.('contenteditable') === 'true' ? 'text' : '';
}

function domResolveRole(cfg, el, inputType) {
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

function domExtractNativeSelectOptions(cfg, el) {
  const opts = [];
  for (const opt of Array.from(el.options || [])) {
    if (opts.length >= cfg.MAX_SELECT_OPTIONS) break;
    const val = String(opt.value ?? '').trim();
    const lbl = domNormText(opt.label || opt.textContent);
    if (opt.disabled && !val) continue;
    if (val || lbl) opts.push({ value: val || lbl, label: lbl || val });
  }
  return opts.length ? opts : undefined;
}

function domExtractAriaOptions(cfg, el) {
  const opts = [];
  for (const optEl of el.querySelectorAll?.('[role="option"]') || []) {
    if (opts.length >= cfg.MAX_SELECT_OPTIONS) break;
    const val = domNormText(optEl.getAttribute('data-value') || optEl.getAttribute('value') || optEl.textContent);
    const lbl = domNormText(optEl.textContent || val);
    if (val || lbl) opts.push({ value: val || lbl, label: lbl || val });
  }
  return opts.length ? opts : undefined;
}

function domExtractOptions(cfg, el) {
  if (el.localName === 'select') return domExtractNativeSelectOptions(cfg, el);
  const role = String(el.getAttribute?.('role') || '').toLowerCase();
  if (role === 'listbox' || role === 'combobox') return domExtractAriaOptions(cfg, el);
  return undefined;
}

function domShouldExtractConstraints(cfg, el) {
  const tag = el.localName || '';
  if (tag === 'input') {
    const rawType = String(el.getAttribute?.('type') || el.type || 'text').toLowerCase();
    if (cfg.BUTTON_INPUT_TYPES.has(rawType)) return false;
  }
  const role = String(el.getAttribute?.('role') || '').toLowerCase();
  if (cfg.CONSTRAINT_TAGS.has(tag) || cfg.CONSTRAINT_ROLES.has(role)) return true;
  if (el.getAttribute?.('contenteditable') === 'true') return true;
  return cfg.CONSTRAINT_ATTRS.some((attr) => Boolean(el.hasAttribute?.(attr)));
}

function domAssignOptionalBounds(cfg, el, out) {
  const pairs = [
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

function domExtractConstraints(cfg, el, inputType) {
  if (!domShouldExtractConstraints(cfg, el)) return null;
  const tag = el.localName || '';
  const out = {};
  if (inputType) out.type = inputType;
  out.required = Boolean(el.required || el.hasAttribute?.('required') || el.getAttribute?.('aria-required') === 'true');
  out.disabled = Boolean(el.disabled || el.hasAttribute?.('disabled') || el.getAttribute?.('aria-disabled') === 'true');
  out.readonly = Boolean(el.readOnly || el.hasAttribute?.('readonly') || el.getAttribute?.('aria-readonly') === 'true');
  domAssignOptionalBounds(cfg, el, out);

  const isMulti = Boolean(el.multiple || el.hasAttribute?.('multiple'));
  if (inputType === 'file') {
    out.accept = domReadAttr(el, 'accept') || '*';
    out.multiple = isMulti;
  } else if ((tag === 'select' || inputType === 'email') && isMulti) {
    out.multiple = true;
  }
  return out;
}

function domInferActionKind(cfg, el, blob) {
  if (cfg.PAGINATION_HINT_RE.test(blob)) return 'pagination';
  if (el.hasAttribute?.('aria-sort') || el.hasAttribute?.('data-sort-field') || cfg.SORT_HINT_RE.test(blob)) return 'sort';
  if (cfg.FILTER_HINT_RE.test(blob)) return 'filter';
  if (cfg.PERMISSION_HINT_RE.test(blob)) return 'permission_gate';
  if (cfg.STATE_ACTION_HINT_RE.test(blob)) return 'state_action';
  return 'action';
}

function domIsEnumControl(tag, role, inputType, constraints) {
  if (tag === 'select' || inputType === 'select' || inputType === 'radio') return true;
  if (role === 'combobox' || role === 'listbox' || role === 'radio') return true;
  return Array.isArray(constraints?.options);
}

function domInferControlKind(cfg, el, meta) {
  const { tag, role, inputType, label, name, selector, constraints } = meta;
  const blob = [label, name, selector].filter(Boolean).join(' ');
  if (inputType === 'file' || role === 'file') return 'file';
  if (cfg.NUMBER_INPUT_TYPES.has(inputType) || role === 'spinbutton' || role === 'slider') return 'number';
  if (cfg.DATE_INPUT_TYPES.has(inputType)) return 'date';
  if (role === 'switch' || role === 'checkbox' || inputType === 'checkbox') return 'switch';
  if (inputType === 'search' || role === 'searchbox' || ((tag === 'input' || role === 'textbox') && cfg.SEARCH_HINT_RE.test(blob))) {
    return 'search';
  }
  if (domIsEnumControl(tag, role, inputType, constraints)) return 'enum';
  if (tag === 'textarea' || role === 'textbox' || (tag === 'input' && Boolean(inputType))) return 'textbox';
  return domInferActionKind(cfg, el, blob);
}

function domClassTokens(el) {
  const raw = typeof el?.className === 'string' ? el.className : '';
  return raw ? raw.trim().split(/\s+/).filter(Boolean) : [];
}

function domIsDisabledOrStructural(cfg, el) {
  if (el?.nodeType !== 1) return false;
  if (el.hasAttribute?.('disabled') || el.getAttribute?.('aria-disabled') === 'true') return true;
  const role = el.getAttribute?.('role') || '';
  if (role === 'separator' || role === 'presentation' || role === 'none' || role === 'group') return true;
  return domClassTokens(el).some((tok) => cfg.DISABLED_CLASS_SET.has(tok) || cfg.NON_INTERACTIVE_STRUCT_RE.test(tok));
}

function domHasUiItemClass(cfg, el) {
  for (const tok of domClassTokens(el)) {
    if (cfg.EXACT_UI_ITEM_CLASSES.has(tok)) return true;
    if (cfg.CUSTOM_UI_ITEM_TOKEN_RE.test(tok) && !cfg.NON_CLICKABLE_TOKEN_RE.test(tok)) return true;
  }
  return false;
}

function domIsDraggable(cfg, el) {
  if (el?.nodeType !== 1) return false;
  if (String(el.getAttribute?.('draggable') || '').toLowerCase() === 'true') return true;
  if (el.hasAttribute?.('ondragstart') || typeof el.ondragstart === 'function') return true;
  const cls = typeof el.className === 'string' ? el.className : '';
  return cfg.DRAGGABLE_CLASS_RE.test(cls);
}

function domFallbackVisualLabel(cfg, el) {
  const id = domNormText(el?.id);
  if (id) return id.slice(0, 80);
  if (el?.localName === 'img') {
    const src = domNormText(el.getAttribute?.('src'));
    if (src && !/^data:/i.test(src)) {
      const base = src.split(/[?#]/)[0].split('/').pop() || '';
      const stem = domNormText(base.replace(/\.[a-z0-9]{2,5}$/i, ''));
      if (stem) return stem.slice(0, 60);
    }
  }
  if (domIsDraggable(cfg, el)) return 'draggable_item';
  return cfg.ICON_TAGS.has(el?.localName) ? `${el.localName}_icon` : '';
}

function domIsHiddenByOpacity(doc, win, el) {
  let cur = el;
  let depth = 0;
  while (cur && cur.nodeType === 1 && cur !== doc.body && depth < 6) {
    if (Number.parseFloat(win.getComputedStyle(cur).opacity || '1') <= 0.05) return true;
    cur = cur.parentElement;
    depth += 1;
  }
  return false;
}

function domIsVisible(doc, win, el) {
  if (el?.nodeType !== 1) return false;
  if (el.localName === 'dialog' && !el.open) return false;
  const style = win.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  if (domIsHiddenByOpacity(doc, win, el)) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 1 && rect.height > 1;
}

function domFindOpenDialog(cfg, doc, win, el) {
  const dlg = el?.closest?.(cfg.DIALOG_SELECTOR);
  return dlg && domIsVisible(doc, win, dlg) ? dlg : null;
}

function domCheckInGlobalNav(cfg, el, inheritedInNav) {
  if (!el || typeof el.closest !== 'function') return Boolean(inheritedInNav);
  if (el.closest(cfg.DIALOG_SELECTOR)) return false;
  if (el.closest(cfg.PAGINATION_CONTAINER_SELECTOR)) return false;
  if (el.closest(cfg.GLOBAL_NAV_SELECTOR)) return true;
  return Boolean(inheritedInNav);
}

function domBuildPathFallback(doc, el) {
  const parts = [];
  let cur = el;
  let depth = 0;
  while (cur && cur.nodeType === 1 && cur !== doc.body && depth < 6) {
    const tag = cur.localName || cur.tagName.toLowerCase();
    const parent = cur.parentElement;
    if (!parent) {
      parts.unshift(tag);
      break;
    }
    const siblings = Array.from(parent.children || []).filter((c) => c.tagName === cur.tagName);
    const idx = siblings.indexOf(cur) + 1;
    parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${idx})` : tag);
    cur = parent;
    depth += 1;
  }
  return parts.join(' > ');
}

function domBuildSelector(doc, win, el) {
  if (el?.nodeType !== 1) return '';
  const testid = el.getAttribute('data-testid');
  if (testid) return `[data-testid="${domEsc(win, testid)}"]`;
  if (el.id) {
    const idSel = `#${domEsc(win, el.id)}`;
    try {
      if (doc.querySelectorAll(idSel).length === 1) return idSel;
    } catch { /* ignore */ }
  }
  return domBuildPathFallback(doc, el);
}

function domReadAssociatedLabel(doc, win, el) {
  const byIds = domReadAttr(el, 'aria-labelledby');
  if (byIds) {
    const parts = byIds.split(/\s+/).map((id) => domNormText(doc.getElementById?.(id)?.textContent)).filter(Boolean);
    if (parts.length) return parts.join(' ');
  }
  const labelEl = el.labels?.[0] || (el.id ? doc.querySelector?.(`label[for="${domEsc(win, el.id)}"]`) : null);
  if (!labelEl) return '';
  const clone = labelEl.cloneNode(true);
  for (const nested of clone.querySelectorAll?.('select,textarea,input,button') || []) nested.remove();
  return domNormText(clone.textContent);
}

function domGetLabel(doc, win, el) {
  const tag = el.localName || '';
  const candidates = [
    el.getAttribute?.('aria-label'),
    domReadAssociatedLabel(doc, win, el),
    el.getAttribute?.('title'),
    el.getAttribute?.('placeholder'),
    el.getAttribute?.('alt'),
    el.getAttribute?.('data-testid'),
    el.getAttribute?.('name'),
    tag !== 'select' ? el.textContent : '',
  ];
  for (const item of candidates) {
    const cleaned = domNormText(item);
    if (cleaned) return cleaned.slice(0, 80);
  }
  return '';
}

function domGetDialogHeading(doc, win, dlg) {
  if (!dlg) return '';
  const heading = dlg.querySelector('.layui-layer-title,.el-dialog__title,.el-drawer__title,.el-message-box__title,.ant-modal-title,.ant-drawer-title,[role="heading"],h1,h2,h3,h4');
  return (domNormText(heading?.textContent) || domNormText(dlg.getAttribute('aria-label')) || domGetLabel(doc, win, dlg)).slice(0, 60);
}

function domIndexLeafTextOwners(doc, effectiveRoot) {
  const leafTextOwners = new Map();
  const recordOwner = (owner, textVal) => {
    if (owner?.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(owner.tagName)) return;
    const cleaned = domNormText(textVal);
    if (!cleaned || cleaned.length > 40 || domNormText(owner.textContent) !== cleaned) return;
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

function domIsUniqueVisibleText(doc, win, leafTextOwners, txt) {
  const owners = leafTextOwners.get(txt);
  if (!owners?.length) return false;
  let visCount = 0;
  for (const node of owners) {
    if (domIsVisible(doc, win, node)) visCount += 1;
    if (visCount > 1) return false;
  }
  return visCount === 1;
}

function domResolveClickTarget(env, el, label, selector) {
  const testid = el.getAttribute?.('data-testid');
  if (testid) return `testid=${testid}`;
  const exactText = el.localName !== 'select' ? domNormText(el.textContent) : '';
  if (exactText && exactText === label && exactText.length <= 40 && domIsUniqueVisibleText(env.doc, env.win, env.leafTextOwners, exactText)) {
    return `text=${exactText}`;
  }
  return selector ? `css=${selector}` : '';
}

function domBuildLocator(el, role, label, selector, clickTarget) {
  const testid = domNormText(el.getAttribute?.('data-testid'));
  if (testid) return { by: 'testid', value: testid };
  if (clickTarget.startsWith('text=')) return { by: 'text', value: clickTarget.slice('text='.length) };
  if (selector) return { by: 'css', value: selector };
  return role && label ? { by: 'role', role, name: label } : {};
}

function domIsMenuOrTabParent(env, parent, pointerChildCount, inheritedInNav) {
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

function domDetectActiveTab(env) {
  const sel = '[role="tab"][aria-selected="true"], .ant-tabs-tab-active, .el-tabs__item.is-active, .layui-tab-title .layui-this, [role="tab"][data-state="active"]';
  for (const tabEl of env.doc.querySelectorAll?.(sel) || []) {
    if (!domIsVisible(env.doc, env.win, tabEl) || domCheckInGlobalNav(env.cfg, tabEl, false)) continue;
    const lbl = domGetLabel(env.doc, env.win, tabEl);
    if (lbl) return lbl;
  }
  return '';
}

function domDetectBusinessState(env) {
  const stateEl = env.doc.querySelector?.('[data-business-state],[data-page-state]');
  if (stateEl) {
    const val = domNormText(stateEl.getAttribute('data-business-state') || stateEl.getAttribute('data-page-state'));
    if (val) return val;
  }
  const emptyEl = env.doc.querySelector?.('[data-empty-state], .ant-empty, .el-empty');
  return emptyEl && domIsVisible(env.doc, env.win, emptyEl) ? 'empty' : '';
}

function domBuildFieldNames(el, label) {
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

function domBuildSortProps(el) {
  const sortField = domNormText(el.getAttribute?.('data-sort-field'));
  if (!el.hasAttribute?.('aria-sort') && !sortField) return {};
  return sortField ? { sortable: true, sortField } : { sortable: true };
}

function domReserveVisibleBudget(state, cfg, inGlobalNav, inDialog) {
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

function domBuildDialogProps(inDialog, dialogLabel) {
  if (!inDialog) return {};
  return dialogLabel ? { in_dialog: true, dialog_label: dialogLabel } : { in_dialog: true };
}

function domShouldRecordTabOrMenu(cfg, el, role, label, isMenuOrTabHint) {
  if (isMenuOrTabHint || role === 'tab' || role === 'menuitem') return true;
  return cfg.MORE_HINT_RE.test(label) || Boolean(el.getAttribute?.('aria-haspopup'));
}

function domPushVisible(env, state, el, opts) {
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
  const key = `${frameScope}|${inDialog ? 'dlg' : 'page'}|${role}|${label}|${selector}`;
  if (state.seenKeys.has(key) || !domReserveVisibleBudget(state, cfg, inGlobalNav, inDialog)) return;
  state.seenKeys.add(key);
  state.recordedVisibleEls.add(el);

  const { name, field } = domBuildFieldNames(el, label);
  const clickTarget = domResolveClickTarget(env, el, label, selector);
  const constraints = domExtractConstraints(cfg, el, inputType);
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

function domCollectFileInputs(env, state, container, inShadow, inheritedInNav) {
  const { cfg, doc, win } = env;
  for (const input of container.querySelectorAll('input[type="file"]')) {
    if (state.fileInputs.length >= cfg.MAX_FILE_INPUTS) break;
    const enclosingDlg = input.closest?.(cfg.DIALOG_SELECTOR);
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
      in_shadow: inShadow,
      in_global_nav: domCheckInGlobalNav(cfg, input, inheritedInNav),
    });
  }
}

function domCollectDialogsAndIframes(env, state, container) {
  for (const dlg of container.querySelectorAll(env.cfg.DIALOG_SELECTOR)) {
    if (domIsVisible(env.doc, env.win, dlg)) {
      state.dialogs.push({ selector: domBuildSelector(env.doc, env.win, dlg), label: domGetDialogHeading(env.doc, env.win, dlg) });
    }
  }
  for (const frame of container.querySelectorAll('iframe, frame')) {
    if (state.iframes.length >= env.cfg.MAX_IFRAMES) break;
    state.iframes.push({
      tag: frame.localName || 'iframe',
      src: frame.getAttribute('src') || '',
      name: frame.getAttribute('name') || '',
      title: frame.getAttribute('title') || '',
      selector: domBuildSelector(env.doc, env.win, frame),
    });
  }
}

function domMaybeRecordHoverHint(env, state, el, inGlobalNav) {
  const { cfg, doc, win } = env;
  const underCap = inGlobalNav
    ? state.navHoverHintCount < cfg.MAX_GLOBAL_NAV_HOVER_HINTS
    : state.mainHoverHintCount < cfg.MAX_HOVER_HINTS;
  if (!underCap) return;
  const style = win.getComputedStyle(el);
  const cls = `${el.className || ''} ${el.parentElement?.className || ''}`;
  const hiddenByHover = domIsHiddenByOpacity(doc, win, el) || style.visibility === 'hidden' || cfg.HOVER_CLASS_RE.test(cls);
  const label = domGetLabel(doc, win, el);
  if (!hiddenByHover || !label) return;
  if (inGlobalNav) state.navHoverHintCount += 1;
  else state.mainHoverHintCount += 1;
  const inputType = domResolveInputType(cfg, el);
  state.hoverCandidates.push({
    tag: el.localName,
    role: domResolveRole(cfg, el, inputType),
    label,
    selector: domBuildSelector(doc, win, el),
    in_global_nav: inGlobalNav,
  });
}

function domScanSemanticElements(env, state, container, inShadow, inheritedInNav) {
  const recordedSemantic = new WeakSet();
  const pointerCountByParent = new Map();
  const bumpParent = (parent) => {
    if (parent && parent !== env.doc.body) {
      pointerCountByParent.set(parent, (pointerCountByParent.get(parent) || 0) + 1);
    }
  };
  for (const el of container.querySelectorAll(env.cfg.SEMANTIC_SELECTOR)) {
    if (el.tagName === 'INPUT' && (el.type === 'file' || el.type === 'hidden')) continue;
    if (domIsDisabledOrStructural(env.cfg, el)) continue;
    const inGlobalNav = domCheckInGlobalNav(env.cfg, el, inheritedInNav);
    if (!domIsVisible(env.doc, env.win, el)) {
      domMaybeRecordHoverHint(env, state, el, inGlobalNav);
      continue;
    }
    recordedSemantic.add(el);
    const role = el.getAttribute('role') || '';
    if (el.tagName === 'A' || role === 'menuitem' || role === 'tab') bumpParent(el.parentElement);
    domPushVisible(env, state, el, { source: 'semantic', inShadow, inheritedInNav, isMenuOrTabHint: false });
  }
  return { recordedSemantic, pointerCountByParent, bumpParent };
}

function domMarkDirectInteractive(env, allEls, recordedSemantic, bumpParent) {
  const directInteractive = new WeakSet();
  const uiClassInteractive = new WeakSet();
  for (const el of allEls) {
    if (recordedSemantic.has(el) || domIsDisabledOrStructural(env.cfg, el) || !domIsVisible(env.doc, env.win, el)) continue;
    const uiItem = domHasUiItemClass(env.cfg, el);
    const hasPointer = env.win.getComputedStyle(el).cursor === 'pointer';
    const hasTabIndex = el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1';
    const hasOnClick = el.hasAttribute('onclick') || typeof el.onclick === 'function';
    const isDraggable = domIsDraggable(env.cfg, el);
    if (hasPointer || hasTabIndex || hasOnClick || isDraggable || uiItem) {
      directInteractive.add(el);
      if (uiItem) uiClassInteractive.add(el);
      bumpParent(el.parentElement);
    }
  }
  return { directInteractive, uiClassInteractive };
}

function domIsEligibleSiblingItem(cfg, el, rect, label) {
  if (!cfg.SIBLING_TAGS.has(el.localName)) return false;
  if (rect.width < 24 || rect.width > 420 || rect.height < 16 || rect.height > 84) return false;
  if ((el.children?.length || 0) > 4 || !label || label.length > 32) return false;
  return !el.querySelector?.('input,textarea,select,button,label');
}

function domShouldSkipDuplicateChild(env, state, recordedSemantic, el, label) {
  const parent = el.parentElement;
  if (!parent || (!recordedSemantic.has(parent) && !state.recordedVisibleEls.has(parent))) return false;
  return domGetLabel(env.doc, env.win, parent) === label;
}

function domClassifyCustomCandidate(env, state, ctx, el) {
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

function domTryRecordCustomEl(env, state, ctx, el) {
  const match = domClassifyCustomCandidate(env, state, ctx, el);
  if (!match) return;
  domPushVisible(env, state, el, {
    source: match.isSibling ? 'sibling_menu_item' : 'custom_clickable',
    inShadow: ctx.inShadow,
    inheritedInNav: ctx.inheritedInNav,
    isMenuOrTabHint: ctx.uiClassInteractive.has(el) || match.isSibling,
  });
}

function domScanCustomClickables(env, state, container, semInfo, inShadow, inheritedInNav) {
  const allEls = Array.from(container.querySelectorAll('div,span,li,th,svg,i,a,label,p,img'));
  const { directInteractive, uiClassInteractive } = domMarkDirectInteractive(env, allEls, semInfo.recordedSemantic, semInfo.bumpParent);
  const eligibleParents = new WeakSet();
  for (const [parent, cnt] of semInfo.pointerCountByParent.entries()) {
    if (domIsMenuOrTabParent(env, parent, cnt, inheritedInNav)) eligibleParents.add(parent);
  }
  const ctx = { recordedSemantic: semInfo.recordedSemantic, directInteractive, uiClassInteractive, eligibleParents, inShadow, inheritedInNav };
  for (const el of allEls) {
    if (state.mainVisibleCount >= env.cfg.MAX_VISIBLE && state.navVisibleCount >= env.cfg.MAX_GLOBAL_NAV_VISIBLE) break;
    domTryRecordCustomEl(env, state, ctx, el);
  }
}

function domMatchHoverContainerBox(env, box, inheritedInNav) {
  if (domCheckInGlobalNav(env.cfg, box, inheritedInNav) || !domIsVisible(env.doc, env.win, box)) return null;
  const rect = box.getBoundingClientRect();
  if (rect.width < 80 || rect.height < 30 || rect.height > 480) return null;
  const cls = String(box.className || box.localName);
  if (box.localName !== 'tr' && !env.cfg.CARD_CONTAINER_RE.test(cls)) return null;
  return { rect, sig: `${box.localName}:${cls.slice(0, 60)}` };
}

function domCollectHoverContainers(env, state, container, inShadow, inheritedInNav) {
  if (inShadow || state.hoverContainers.length >= 3) return;
  const candidates = container.querySelectorAll('tbody tr, [role="row"], [class*="card"], [class*="Card"], [class*="item"], [class*="Item"]');
  const seenClasses = new Set();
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

function domWalkChildFrames(env, state, container, inheritedInNav, frameDepth) {
  if (frameDepth >= 2) return;
  for (const frame of container.querySelectorAll('iframe, frame')) {
    if (!frame.getClientRects || frame.getClientRects().length === 0) continue;
    try {
      const fStyle = env.win.getComputedStyle(frame);
      if (fStyle.display === 'none' || fStyle.visibility === 'hidden') continue;
    } catch { /* ignore */ }
    let childDoc = null;
    let childWin = null;
    try {
      childDoc = frame.contentDocument;
      childWin = childDoc?.defaultView;
    } catch {
      childDoc = null;
      childWin = null;
    }
    if (!childDoc || !childWin) continue;
    const childRoot = childDoc.body || childDoc.documentElement;
    if (!childRoot) continue;
    const frameSelector = domBuildSelector(env.doc, env.win, frame);
    const nextChain = [...(env.frameChain || []), frameSelector].filter(Boolean);
    const childEnv = {
      cfg: env.cfg,
      doc: childDoc,
      win: childWin,
      leafTextOwners: domIndexLeafTextOwners(childDoc, childRoot),
      frameChain: nextChain,
    };
    domWalkContainer(
      childEnv,
      state,
      childRoot,
      false,
      domCheckInGlobalNav(env.cfg, frame, inheritedInNav),
      frameDepth + 1,
    );
  }
}

function domWalkContainer(env, state, container, inShadow, inheritedInNav, frameDepth = 0) {
  if (!container || typeof container.querySelectorAll !== 'function') return;
  domCollectFileInputs(env, state, container, inShadow, inheritedInNav);
  domCollectDialogsAndIframes(env, state, container);
  const semInfo = domScanSemanticElements(env, state, container, inShadow, inheritedInNav);
  domScanCustomClickables(env, state, container, semInfo, inShadow, inheritedInNav);
  domCollectHoverContainers(env, state, container, inShadow, inheritedInNav);

  for (const el of container.querySelectorAll('*')) {
    if (el.shadowRoot) {
      state.shadowRoots += 1;
      domWalkContainer(env, state, el.shadowRoot, true, domCheckInGlobalNav(env.cfg, el, inheritedInNav), frameDepth);
    }
  }
  domWalkChildFrames(env, state, container, inheritedInNav, frameDepth);
}

function domRunDiscovery(root) {
  const effectiveRoot = root || (typeof document !== 'undefined' ? document : null);
  const doc = effectiveRoot?.ownerDocument || effectiveRoot;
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
  const env = { cfg, doc, win, leafTextOwners };
  const state = {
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
    mainHoverHintCount: 0,
    navHoverHintCount: 0,
    globalNavCount: 0,
    shadowRoots: 0,
  };

  domWalkContainer(env, state, effectiveRoot, false, false);

  return {
    url: doc.URL,
    title: domNormText(doc.title || ''),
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
    global_nav_count: state.globalNavCount,
  };
}

function domCanEvaluateCustomCandidate(env, ctx, el) {
  return !ctx.recordedSemantic.has(el)
    && !domIsDisabledOrStructural(env.cfg, el)
    && domIsVisible(env.doc, env.win, el);
}

const SERIALIZED_DISCOVERY_HELPERS = [
  createDomConfig,
  domNormText,
  domEsc,
  domReadAttr,
  domParseBound,
  domReadLength,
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
  domRunDiscovery,
].map((fn) => fn.toString()).join('\n');

const DISCOVERY_SCRIPT_FN = new Function('root', `${SERIALIZED_DISCOVERY_HELPERS}\nreturn domRunDiscovery(root);`);

export function buildDiscoveryScript() {
  return DISCOVERY_SCRIPT_FN;
}

function controlVisitKey(ctrl) {
  return `${ctrl.in_dialog ? 'dlg' : 'page'}|${ctrl.role}|${ctrl.label}|${ctrl.selector}`;
}

async function probeHoverBox(attachedPage, script, box, baseKeys, hoverRevealed) {
  try {
    await attachedPage.page.mouse.move(box.x, box.y);
    await attachedPage.page.waitForTimeout(150);
    const after = await attachedPage.evaluate(script);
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

async function collectHoverRevealed(attachedPage, script, base) {
  if (!attachedPage.page || !Array.isArray(base.hover_containers) || base.hover_containers.length === 0) {
    return [];
  }
  const baseKeys = new Set((base.visible_controls || []).map(controlVisitKey));
  const hoverRevealed = [];
  for (const box of base.hover_containers.slice(0, 3)) {
    if (hoverRevealed.length >= MAX_HOVER_REVEALED) break;
    await probeHoverBox(attachedPage, script, box, baseKeys, hoverRevealed);
  }
  try {
    await attachedPage.page.mouse.move(0, 0);
  } catch { /* ignore */ }
  return hoverRevealed;
}

export async function discoverPageControls(attachedPage) {
  const script = buildDiscoveryScript();
  const base = await attachedPage.evaluate(script);
  const hoverRevealed = await collectHoverRevealed(attachedPage, script, base);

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
  };
  const requiredPlaybooks = synthesizePlaybooks(discoveryPayload);
  const globalNavCount = typeof base.global_nav_count === 'number'
    ? base.global_nav_count
    : discoveryPayload.visible_controls.filter((c) => c?.in_global_nav === true).length;

  return {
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
      playbook_count: requiredPlaybooks.length,
    },
    ...discoveryPayload,
    required_playbooks: requiredPlaybooks,
  };
}
