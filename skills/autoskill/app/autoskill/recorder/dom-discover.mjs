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
export const MARK_CLICKABLES_JS = String.raw`(() => {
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
  // Same-origin frames are watched too: a page that hosts its real content in an iframe shows its toasts there.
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

export function buildDiscoveryScript() {
  return (root) => {
    const MAX_VISIBLE = 80;
    const MAX_GLOBAL_NAV_VISIBLE = 25;
    const MAX_HOVER_HINTS = 30;
    const MAX_GLOBAL_NAV_HOVER_HINTS = 5;
    const MAX_FILE_INPUTS = 15;
    const MAX_IFRAMES = 10;
    const MAX_SELECT_OPTIONS = 30;

    const effectiveRoot = root || (typeof document !== 'undefined' ? document : null);
    const doc = effectiveRoot?.ownerDocument || effectiveRoot;
    const win = doc?.defaultView;
    if (!doc || !win) {
      return {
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

    const SEMANTIC_SELECTOR = [
      'button', 'a[href]', 'input', 'select', 'textarea', 'summary',
      '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]',
      '[role="switch"]', '[role="checkbox"]', '[role="radio"]', '[role="combobox"]',
      '[role="slider"]', '[role="option"]', '[data-testid]', '[contenteditable="true"]',
    ].join(',');
    const DIALOG_SELECTOR = '[role="dialog"],[aria-modal="true"],dialog,.ant-modal,.ant-drawer,.el-dialog,.el-drawer,.el-message-box';
    const GLOBAL_NAV_SELECTOR = 'nav, aside, [role="navigation"], .ant-layout-sider, .el-aside, .global-sider';
    const MENU_OR_TAB_CONTAINER_RE = /(?:^|\s)(?:el-menu|ant-menu|el-tabs__nav|ant-tabs-nav|nav-list|menu-list|tab-list|sidebar-menu|sider-menu)(?:\s|$)/i;
    const EXACT_UI_ITEM_CLASSES = new Set([
      'el-menu-item',
      'el-sub-menu__title',
      'el-submenu__title',
      'el-tabs__item',
      'el-dropdown-menu__item',
      'el-segmented__item',
      'el-radio-button',
      'ant-menu-item',
      'ant-menu-submenu-title',
      'ant-tabs-tab',
      'ant-dropdown-menu-item',
      'ant-segmented-item',
    ]);
    const CUSTOM_UI_ITEM_TOKEN_RE = /^(?:[a-z0-9]+-)?(?:menu-item|nav-item|tab-item|sidebar-item|sider-item)$/i;
    const NON_CLICKABLE_TOKEN_RE = /(?:group|divider|title|header|icon|badge|extra|content|wrapper|container|panel|pane)(?:$|__|--|-)/i;
    const DISABLED_CLASS_SET = new Set([
      'is-disabled',
      'disabled',
      'ant-menu-item-disabled',
      'ant-tabs-tab-disabled',
      'el-menu-item-disabled',
    ]);
    const CONSTRAINT_TAGS = new Set(['input', 'select', 'textarea']);
    const CONSTRAINT_ROLES = new Set([
      'textbox', 'searchbox', 'combobox', 'spinbutton', 'slider',
      'checkbox', 'radio', 'switch',
    ]);
    const MORE_HINT_RE = /^(?:\.\.\.|…|⋯|⋮|更多|操作|展开|菜单|more|actions?)$/i;
    const HOVER_CLASS_RE = /(?:group-hover|hover:|card-action|row-action|item-action|hover-action|oper|toolbar)/i;
    const CARD_CONTAINER_RE = /(?:card|item|tile|row|agent|product|record|entry)/i;

    const normText = (v) => String(v || '').replace(/\s+/g, ' ').trim();
    const esc = (s) => (win.CSS?.escape ? win.CSS.escape(s) : String(s).replace(/([^\w-])/g, '\\$1'));

    const readNonEmptyAttr = (el, name) => {
      const val = el.getAttribute?.(name);
      return val !== null && val !== undefined && String(val).trim() !== '' ? String(val).trim() : null;
    };

    const readLengthAttr = (el, attrName, propName, upperSentinel = Infinity) => {
      const attrVal = readNonEmptyAttr(el, attrName);
      if (attrVal !== null) {
        const parsed = Number(attrVal);
        return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null;
      }
      const propVal = el[propName];
      if (typeof propVal === 'number' && Number.isFinite(propVal) && propVal >= 0 && propVal < upperSentinel) {
        return Math.trunc(propVal);
      }
      return null;
    };

    const extractDomConstraints = (el) => {
      const tag = el.localName || '';
      const role = el.getAttribute?.('role') || '';
      const isFormLike = CONSTRAINT_TAGS.has(tag)
        || CONSTRAINT_ROLES.has(role)
        || el.getAttribute?.('contenteditable') === 'true';
      const hasExplicitAttrs = Boolean(
        el.hasAttribute?.('required')
        || el.hasAttribute?.('aria-required')
        || el.hasAttribute?.('min')
        || el.hasAttribute?.('max')
        || el.hasAttribute?.('step')
        || el.hasAttribute?.('minlength')
        || el.hasAttribute?.('maxlength')
        || el.hasAttribute?.('pattern')
        || el.hasAttribute?.('accept')
        || el.hasAttribute?.('multiple')
        || el.hasAttribute?.('readonly')
        || el.hasAttribute?.('aria-readonly')
        || el.hasAttribute?.('aria-valuemin')
        || el.hasAttribute?.('aria-valuemax'),
      );
      if (!isFormLike && !hasExplicitAttrs) return null;

      const inputType = tag === 'input'
        ? String(el.getAttribute?.('type') || el.type || 'text').trim().toLowerCase()
        : (tag === 'select' || tag === 'textarea' ? tag : String(el.getAttribute?.('type') || '').trim().toLowerCase());
      const required = Boolean(el.required || el.hasAttribute?.('required') || el.getAttribute?.('aria-required') === 'true');
      const min = readNonEmptyAttr(el, 'min') ?? readNonEmptyAttr(el, 'aria-valuemin');
      const max = readNonEmptyAttr(el, 'max') ?? readNonEmptyAttr(el, 'aria-valuemax');
      const step = readNonEmptyAttr(el, 'step');
      const minLength = readLengthAttr(el, 'minlength', 'minLength');
      const maxLength = readLengthAttr(el, 'maxlength', 'maxLength', 524288);
      const pattern = readNonEmptyAttr(el, 'pattern');
      const disabled = Boolean(el.disabled || el.hasAttribute?.('disabled') || el.getAttribute?.('aria-disabled') === 'true');
      const readOnly = Boolean(el.readOnly || el.hasAttribute?.('readonly') || el.getAttribute?.('aria-readonly') === 'true');
      const accept = readNonEmptyAttr(el, 'accept');
      const multiple = Boolean(el.multiple || el.hasAttribute?.('multiple'));

      let options = null;
      if (tag === 'select' && el.options) {
        options = Array.from(el.options)
          .slice(0, MAX_SELECT_OPTIONS)
          .map((opt) => ({
            value: String(opt.value ?? ''),
            label: normText(opt.label || opt.textContent),
          }));
      }

      return {
        ...(inputType ? { type: inputType } : {}),
        required,
        min,
        max,
        step,
        minLength,
        maxLength,
        pattern,
        disabled,
        readOnly,
        accept,
        multiple,
        ...(options ? { options } : {}),
      };
    };

    const classTokens = (el) => {
      const raw = typeof el?.className === 'string' ? el.className : '';
      return raw ? raw.trim().split(/\s+/).filter(Boolean) : [];
    };

    const NON_INTERACTIVE_STRUCT_RE = /(?:item-group|menu-group|group__title|group-title|divider|separator)/i;

    const isDisabledOrStructuralEl = (el) => {
      if (el?.nodeType !== 1) return false;
      if (el.hasAttribute?.('disabled') || el.getAttribute?.('aria-disabled') === 'true') return true;
      const role = el.getAttribute?.('role') || '';
      if (role === 'separator' || role === 'presentation' || role === 'none' || role === 'group') return true;
      const tokens = classTokens(el);
      return tokens.some((tok) => DISABLED_CLASS_SET.has(tok) || NON_INTERACTIVE_STRUCT_RE.test(tok));
    };

    const hasUiItemClass = (el) => {
      const tokens = classTokens(el);
      if (!tokens.length) return false;
      for (const tok of tokens) {
        if (EXACT_UI_ITEM_CLASSES.has(tok)) return true;
        if (CUSTOM_UI_ITEM_TOKEN_RE.test(tok) && !NON_CLICKABLE_TOKEN_RE.test(tok)) return true;
      }
      return false;
    };

    const checkInGlobalNav = (el, inheritedInNav = false) => {
      if (!el || typeof el.closest !== 'function') return Boolean(inheritedInNav);
      if (el.closest(DIALOG_SELECTOR)) return false;
      if (el.closest(GLOBAL_NAV_SELECTOR)) return true;
      return Boolean(inheritedInNav);
    };

    const buildSelector = (el) => {
      if (el?.nodeType !== 1) return '';
      const testid = el.getAttribute('data-testid');
      if (testid) return `[data-testid="${esc(testid)}"]`;
      if (el.id) {
        const idSel = `#${esc(el.id)}`;
        try {
          if (doc.querySelectorAll(idSel).length === 1) return idSel;
        } catch { /* ignore */ }
      }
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
    };

    const getLabel = (el) => {
      const candidates = [
        el.getAttribute('aria-label'),
        el.getAttribute('title'),
        el.getAttribute('placeholder'),
        el.getAttribute('alt'),
        el.getAttribute('data-testid'),
        el.textContent,
      ];
      for (const item of candidates) {
        const cleaned = normText(item);
        if (cleaned) return cleaned.slice(0, 80);
      }
      return '';
    };

    const isHiddenByOpacity = (el) => {
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && cur !== doc.body && depth < 6) {
        const cs = win.getComputedStyle(cur);
        if (Number.parseFloat(cs.opacity || '1') <= 0.05) return true;
        cur = cur.parentElement;
        depth += 1;
      }
      return false;
    };

    const isVisible = (el) => {
      const style = win.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      if (isHiddenByOpacity(el)) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 1 && rect.height > 1;
    };

    // Index leaf text owners in O(T) via TreeWalker(SHOW_TEXT) without layout calls,
    // checking visibility lazily only for discovered controls.
    const leafTextOwners = new Map();
    const recordTextOwner = (owner, textVal) => {
      if (owner?.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(owner.tagName)) return;
      const cleaned = normText(textVal);
      if (!cleaned || cleaned.length > 40) return;
      if (normText(owner.textContent) !== cleaned) return;
      const list = leafTextOwners.get(cleaned);
      if (!list) {
        leafTextOwners.set(cleaned, [owner]);
      } else if (list.length < 3 && !list.includes(owner)) {
        list.push(owner);
      }
    };

    if (typeof doc.createTreeWalker === 'function') {
      const walker = doc.createTreeWalker(effectiveRoot, 4);
      let tNode = walker.nextNode();
      while (tNode) {
        const val = normText(tNode.nodeValue);
        if (val && val.length <= 40) recordTextOwner(tNode.parentElement, val);
        tNode = walker.nextNode();
      }
    } else if (effectiveRoot && typeof effectiveRoot.querySelectorAll === 'function') {
      for (const node of effectiveRoot.querySelectorAll('*')) {
        if ((node.children?.length || 0) === 0) recordTextOwner(node, node.textContent);
      }
    }

    const isUniqueVisibleText = (txt) => {
      const owners = leafTextOwners.get(txt);
      if (!owners?.length) return false;
      let visCount = 0;
      for (const node of owners) {
        if (isVisible(node)) visCount += 1;
        if (visCount > 1) return false;
      }
      return visCount === 1;
    };

    const resolveClickTarget = (el, label, selector) => {
      const testid = el.getAttribute?.('data-testid');
      if (testid) return `testid=${testid}`;
      const exactText = normText(el.textContent);
      if (exactText && exactText === label && exactText.length <= 40 && isUniqueVisibleText(exactText)) {
        return `text=${exactText}`;
      }
      return selector ? `css=${selector}` : '';
    };

    const isMenuOrTabParent = (parent, pointerChildCount, inheritedInNav = false) => {
      if (!parent || parent === doc.body) return false;
      const children = Array.from(parent.children || []);
      if (children.length < 2 || children.length > 25) return false;
      // Never infer sibling menu items inside form rows or button toolbars
      if (children.some((ch) => /^(INPUT|TEXTAREA|SELECT|BUTTON|LABEL)$/.test(ch.tagName))) return false;
      const pRole = parent.getAttribute?.('role') || '';
      if (['menu', 'menubar', 'tablist', 'navigation'].includes(pRole)) return true;
      const pCls = typeof parent.className === 'string' ? parent.className : '';
      if (MENU_OR_TAB_CONTAINER_RE.test(pCls)) return true;
      if (checkInGlobalNav(parent, inheritedInNav) && pointerChildCount >= 1) return true;
      return pointerChildCount >= 2;
    };

    const visibleControls = [];
    const seenKeys = new Set();
    const recordedVisibleEls = new WeakSet();
    const hoverCandidates = [];
    const fileInputs = [];
    const tabsAndMenus = [];
    const dialogs = [];
    const iframes = [];
    const hoverContainers = [];
    let mainVisibleCount = 0;
    let navVisibleCount = 0;
    let mainHoverHintCount = 0;
    let navHoverHintCount = 0;
    let globalNavCount = 0;
    let shadowRoots = 0;

    const pushVisible = (el, source, inShadow = false, inheritedInNav = false, isMenuOrTabHint = false) => {
      const inGlobalNav = checkInGlobalNav(el, inheritedInNav);
      // Controls of an open dialog sit last in the DOM; the page behind must not use up the budget before them.
      const inDialog = Boolean(el.closest(DIALOG_SELECTOR));
      if (!inGlobalNav && !inDialog && mainVisibleCount >= MAX_VISIBLE) return;
      const selector = buildSelector(el);
      const label = getLabel(el);
      const role = el.getAttribute('role') || el.localName;
      const key = `${role}|${label}|${selector}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);

      if (inGlobalNav) {
        globalNavCount += 1;
        if (navVisibleCount >= MAX_GLOBAL_NAV_VISIBLE) return;
        navVisibleCount += 1;
      } else {
        mainVisibleCount += 1;
      }
      recordedVisibleEls.add(el);

      const clickTarget = resolveClickTarget(el, label, selector);
      const constraints = extractDomConstraints(el);
      const inputType = constraints?.type || (el.localName === 'input'
        ? String(el.getAttribute('type') || el.type || 'text').toLowerCase()
        : '');
      visibleControls.push({
        tag: el.localName,
        role,
        label,
        selector,
        ...(inputType ? { input_type: inputType } : {}),
        ...(clickTarget ? { click_target: clickTarget } : {}),
        ...(inDialog ? { in_dialog: true } : {}),
        ...(constraints ? { constraints } : {}),
        source,
        in_shadow: inShadow,
        in_global_nav: inGlobalNav,
      });
      if (isMenuOrTabHint || role === 'tab' || role === 'menuitem' || MORE_HINT_RE.test(label) || el.getAttribute('aria-haspopup')) {
        tabsAndMenus.push({
          role,
          label,
          selector,
          ...(clickTarget ? { click_target: clickTarget } : {}),
          in_global_nav: inGlobalNav,
        });
      }
    };

    const walk = (container, inShadow = false, inheritedInNav = false) => {
      if (!container || typeof container.querySelectorAll !== 'function') return;

      // 1. File inputs (including visually hidden ones used behind custom upload buttons)
      for (const input of container.querySelectorAll('input[type="file"]')) {
        if (fileInputs.length >= MAX_FILE_INPUTS) break;
        fileInputs.push({
          accept: input.getAttribute('accept') || '*',
          multiple: Boolean(input.multiple),
          selector: buildSelector(input),
          in_shadow: inShadow,
          in_global_nav: checkInGlobalNav(input, inheritedInNav),
        });
      }

      // 2. Dialogs / drawers
      for (const dlg of container.querySelectorAll(DIALOG_SELECTOR)) {
        if (isVisible(dlg)) {
          // The title names the dialog; its whole text ran field labels and counters together into one misleading string.
          const heading = dlg.querySelector('.el-dialog__title,.el-drawer__title,.el-message-box__title,.ant-modal-title,.ant-drawer-title,[role="heading"],h1,h2,h3,h4');
          dialogs.push({
            selector: buildSelector(dlg),
            label: (normText(heading?.textContent) || normText(dlg.getAttribute('aria-label')) || getLabel(dlg)).slice(0, 60),
          });
        }
      }

      // 3. Iframes
      for (const frame of container.querySelectorAll('iframe')) {
        if (iframes.length >= MAX_IFRAMES) break;
        iframes.push({
          src: frame.getAttribute('src') || '',
          name: frame.getAttribute('name') || '',
          title: frame.getAttribute('title') || '',
          selector: buildSelector(frame),
        });
      }

      // 4. Standard semantic elements + hidden hover-action candidates
      const recordedSemantic = new WeakSet();
      const pointerCountByParent = new Map();
      const bumpParentCount = (parent) => {
        if (parent && parent !== doc.body) {
          pointerCountByParent.set(parent, (pointerCountByParent.get(parent) || 0) + 1);
        }
      };

      for (const el of container.querySelectorAll(SEMANTIC_SELECTOR)) {
        if (el.tagName === 'INPUT' && el.type === 'file') continue;
        if (isDisabledOrStructuralEl(el)) continue;
        const inGlobalNav = checkInGlobalNav(el, inheritedInNav);
        if (isVisible(el)) {
          recordedSemantic.add(el);
          const role = el.getAttribute('role') || '';
          if (el.tagName === 'A' || role === 'menuitem' || role === 'tab') {
            bumpParentCount(el.parentElement);
          }
          pushVisible(el, 'semantic', inShadow, inheritedInNav);
        } else {
          const canRecordHint = inGlobalNav
            ? navHoverHintCount < MAX_GLOBAL_NAV_HOVER_HINTS
            : mainHoverHintCount < MAX_HOVER_HINTS;
          if (!canRecordHint) continue;
          const style = win.getComputedStyle(el);
          const cls = `${el.className || ''} ${el.parentElement?.className || ''}`;
          const hiddenByHoverStyle = isHiddenByOpacity(el)
            || style.visibility === 'hidden'
            || HOVER_CLASS_RE.test(cls);
          const label = getLabel(el);
          if (hiddenByHoverStyle && label) {
            if (inGlobalNav) navHoverHintCount += 1;
            else mainHoverHintCount += 1;
            hoverCandidates.push({
              tag: el.localName,
              role: el.getAttribute('role') || el.localName,
              label,
              selector: buildSelector(el),
              in_global_nav: inGlobalNav,
            });
          }
        }
      }

      // 5. Custom non-ARIA clickable controls (cursor:pointer, onclick, tabindex, exact UI menu/tab classes,
      // and strictly scoped sibling items inside menu/nav/tab containers)
      const allEls = Array.from(container.querySelectorAll('div,span,li,svg,i,a,label,p,img'));
      const directInteractive = new WeakSet();
      const uiClassInteractive = new WeakSet();
      for (const el of allEls) {
        if (recordedSemantic.has(el) || isDisabledOrStructuralEl(el) || !isVisible(el)) continue;
        const style = win.getComputedStyle(el);
        const uiItem = hasUiItemClass(el);
        const hasPointer = style.cursor === 'pointer';
        const hasTabIndex = el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1';
        const hasOnClick = el.hasAttribute('onclick') || typeof el.onclick === 'function';
        if (hasPointer || hasTabIndex || hasOnClick || uiItem) {
          directInteractive.add(el);
          if (uiItem) uiClassInteractive.add(el);
          bumpParentCount(el.parentElement);
        }
      }

      const eligibleSiblingParents = new WeakSet();
      for (const [parent, cnt] of pointerCountByParent.entries()) {
        if (isMenuOrTabParent(parent, cnt, inheritedInNav)) {
          eligibleSiblingParents.add(parent);
        }
      }

      for (const el of allEls) {
        if (mainVisibleCount >= MAX_VISIBLE && navVisibleCount >= MAX_GLOBAL_NAV_VISIBLE) break;
        if (recordedSemantic.has(el) || isDisabledOrStructuralEl(el)) continue;
        const isDirect = directInteractive.has(el);
        const hasEligibleParent = !isDirect && Boolean(el.parentElement && eligibleSiblingParents.has(el.parentElement));
        if (!isDirect && !hasEligibleParent) continue;
        if (!isVisible(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width > 520 && rect.height > 180) continue;
        const isUiItem = uiClassInteractive.has(el);
        const label = getLabel(el);
        const isSiblingNavOrTab = hasEligibleParent
          && (el.localName === 'div' || el.localName === 'li' || el.localName === 'a' || el.localName === 'span')
          && rect.width >= 24 && rect.width <= 420
          && rect.height >= 16 && rect.height <= 84
          && (el.children?.length || 0) <= 4
          && Boolean(label && label.length <= 32)
          && !el.querySelector?.('input,textarea,select,button,label');
        if (!isDirect && !isSiblingNavOrTab) continue;
        if (el.parentElement && (recordedSemantic.has(el.parentElement) || recordedVisibleEls.has(el.parentElement))) {
          const parentLabel = getLabel(el.parentElement);
          if (parentLabel === label) continue;
        }
        if (!label && el.localName !== 'svg' && el.localName !== 'i') continue;
        pushVisible(
          el,
          isSiblingNavOrTab ? 'sibling_menu_item' : 'custom_clickable',
          inShadow,
          inheritedInNav,
          isUiItem || isSiblingNavOrTab,
        );
      }

      // 6. Representative hoverable business cards / table rows for live hover-diff (exclude global nav)
      if (!inShadow && hoverContainers.length < 3) {
        const candidates = container.querySelectorAll('tbody tr, [role="row"], [class*="card"], [class*="Card"], [class*="item"], [class*="Item"]');
        const seenClasses = new Set();
        for (const box of candidates) {
          if (hoverContainers.length >= 3) break;
          if (checkInGlobalNav(box, inheritedInNav)) continue;
          if (!isVisible(box)) continue;
          const rect = box.getBoundingClientRect();
          if (rect.width < 80 || rect.height < 30 || rect.height > 480) continue;
          const cls = String(box.className || box.localName);
          if (box.localName !== 'tr' && !CARD_CONTAINER_RE.test(cls)) continue;
          const sig = `${box.localName}:${cls.slice(0, 60)}`;
          if (seenClasses.has(sig)) continue;
          seenClasses.add(sig);
          hoverContainers.push({
            selector: buildSelector(box),
            x: Math.round(rect.left + rect.width / 2),
            y: Math.round(rect.top + rect.height / 2),
            label: getLabel(box).slice(0, 50),
          });
        }
      }

      // 7. Open Shadow DOM recursion (propagate enclosing global-nav context across shadow boundary)
      for (const el of container.querySelectorAll('*')) {
        if (el.shadowRoot) {
          shadowRoots += 1;
          walk(el.shadowRoot, true, checkInGlobalNav(el, inheritedInNav));
        }
      }
    };

    walk(effectiveRoot, false, false);

    return {
      url: doc.URL,
      visible_controls: visibleControls,
      hover_candidates: hoverCandidates,
      hover_containers: hoverContainers,
      file_inputs: fileInputs,
      tabs_and_menus: tabsAndMenus.slice(0, 30),
      dialogs: dialogs.slice(0, 10),
      iframes,
      shadow_roots: shadowRoots,
      global_nav_count: globalNavCount,
    };
  };
}

export async function discoverPageControls(attachedPage) {
  const script = buildDiscoveryScript();
  const base = await attachedPage.evaluate(script);
  const baseKeys = new Set((base.visible_controls || []).map((c) => `${c.role}|${c.label}|${c.selector}`));
  const hoverRevealed = [];

  if (attachedPage.page && Array.isArray(base.hover_containers) && base.hover_containers.length > 0) {
    for (const box of base.hover_containers.slice(0, 3)) {
      if (hoverRevealed.length >= MAX_HOVER_REVEALED) break;
      try {
        await attachedPage.page.mouse.move(box.x, box.y);
        await attachedPage.page.waitForTimeout(150);
        const after = await attachedPage.evaluate(script);
        for (const ctrl of after.visible_controls || []) {
          const key = `${ctrl.role}|${ctrl.label}|${ctrl.selector}`;
          if (!baseKeys.has(key)) {
            baseKeys.add(key);
            hoverRevealed.push({
              container: box.label || box.selector,
              container_selector: box.selector,
              ...ctrl,
            });
            if (hoverRevealed.length >= MAX_HOVER_REVEALED) break;
          }
        }
      } catch { /* non-fatal hover probe */ }
    }
    try {
      await attachedPage.page.mouse.move(0, 0);
    } catch { /* ignore */ }
  }

  const discoveryPayload = {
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
