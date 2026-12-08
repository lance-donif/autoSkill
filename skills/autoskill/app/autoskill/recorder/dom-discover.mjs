// Playwright-grade full page control discovery:
// Covers standard ARIA/semantic elements, custom cursor:pointer clickables, UI framework menu/tab items,
// sibling-inferred nav/menu items lacking static cursor:pointer, hidden file inputs,
// tabs/modals/more-menus, hover-revealed card/row actions, open Shadow DOM, iframes,
// and tags global navigation chrome (nav/aside/sider) with in_global_nav: true.
import { synthesizePlaybooks } from '../control-playbooks.mjs';

const MAX_HOVER_REVEALED = 30;

export function buildDiscoveryScript() {
  return (root) => {
    const MAX_VISIBLE = 80;
    const MAX_GLOBAL_NAV_VISIBLE = 25;
    const MAX_HOVER_HINTS = 30;
    const MAX_GLOBAL_NAV_HOVER_HINTS = 5;
    const MAX_FILE_INPUTS = 15;
    const MAX_IFRAMES = 10;

    const doc = root?.ownerDocument || root;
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
    const DIALOG_SELECTOR = '[role="dialog"],[aria-modal="true"],dialog,.ant-modal,.ant-drawer,.el-dialog,.el-drawer';
    const GLOBAL_NAV_SELECTOR = 'nav, aside, [role="navigation"], .ant-layout-sider, .el-aside, .global-sider, .el-menu, .ant-menu';
    const UI_CLICKABLE_CLASS_RE = /(?:^|[\s_-])(?:el-menu-item|el-sub-?menu__title|el-tabs__item|el-dropdown-menu__item|el-segmented__item|el-radio-button|ant-menu-item|ant-menu-submenu-title|ant-tabs-tab|ant-dropdown-menu-item|ant-segmented-item|menu-item|nav-item|tab-item|sidebar-item|sider-item)(?:$|[\s_-])/i;
    const MORE_HINT_RE = /^(?:\.\.\.|…|⋯|⋮|更多|操作|展开|菜单|more|actions?)$/i;
    const HOVER_CLASS_RE = /(?:group-hover|hover:|card-action|row-action|item-action|hover-action|oper|toolbar)/i;
    const CARD_CONTAINER_RE = /(?:card|item|tile|row|agent|product|record|entry)/i;

    const normText = (v) => String(v || '').replace(/\s+/g, ' ').trim();
    const esc = (s) => (win.CSS?.escape ? win.CSS.escape(s) : String(s).replace(/([^\w-])/g, '\\$1'));

    const checkInGlobalNav = (el, inheritedInNav = false) => {
      if (!el || typeof el.closest !== 'function') return Boolean(inheritedInNav);
      if (el.closest(DIALOG_SELECTOR)) return false;
      if (el.closest(GLOBAL_NAV_SELECTOR)) return true;
      return Boolean(inheritedInNav);
    };

    const buildSelector = (el) => {
      if (!el || el.nodeType !== 1) return '';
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
        el.innerText,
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

    // Count unique leaf text occurrences so discovered controls can expose direct click_target="text=..."
    const leafTextCounts = new Map();
    if (typeof root.querySelectorAll === 'function') {
      for (const node of root.querySelectorAll('*')) {
        if (/^(SCRIPT|STYLE|NOSCRIPT)$/.test(node.tagName)) continue;
        const txt = normText(node.textContent);
        if (!txt || txt.length > 40) continue;
        if (!isVisible(node)) continue;
        const childHasSame = Array.from(node.children || []).some((ch) => normText(ch.textContent) === txt);
        if (!childHasSame) {
          leafTextCounts.set(txt, (leafTextCounts.get(txt) || 0) + 1);
        }
      }
    }

    const resolveClickTarget = (el, label, selector) => {
      const testid = el.getAttribute?.('data-testid');
      if (testid) return `testid=${testid}`;
      const exactText = normText(el.textContent);
      if (exactText && exactText === label && exactText.length <= 40 && leafTextCounts.get(exactText) === 1) {
        return `text=${exactText}`;
      }
      return selector ? `css=${selector}` : '';
    };

    const visibleControls = [];
    const seenKeys = new Set();
    const recordedVisibleEls = new WeakSet();
    const interactiveParents = new WeakSet();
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

    const markInteractiveParent = (el) => {
      const parent = el?.parentElement;
      if (!parent || parent === doc.body) return;
      const childCount = parent.children?.length || 0;
      if (childCount >= 2 && childCount <= 25) {
        interactiveParents.add(parent);
      }
    };

    const pushVisible = (el, source, inShadow = false, inheritedInNav = false, isMenuOrTabHint = false) => {
      const inGlobalNav = checkInGlobalNav(el, inheritedInNav);
      if (!inGlobalNav && mainVisibleCount >= MAX_VISIBLE) return;
      const selector = buildSelector(el);
      const label = getLabel(el);
      const role = el.getAttribute('role') || el.localName;
      const key = `${role}|${label}|${selector}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      recordedVisibleEls.add(el);

      if (inGlobalNav) {
        globalNavCount += 1;
        if (navVisibleCount >= MAX_GLOBAL_NAV_VISIBLE) return;
        navVisibleCount += 1;
      } else {
        mainVisibleCount += 1;
      }

      const clickTarget = resolveClickTarget(el, label, selector);
      visibleControls.push({
        tag: el.localName,
        role,
        label,
        selector,
        ...(clickTarget ? { click_target: clickTarget } : {}),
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
          dialogs.push({
            selector: buildSelector(dlg),
            label: getLabel(dlg).slice(0, 60),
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
      for (const el of container.querySelectorAll(SEMANTIC_SELECTOR)) {
        if (el.tagName === 'INPUT' && el.type === 'file') continue;
        const inGlobalNav = checkInGlobalNav(el, inheritedInNav);
        if (isVisible(el)) {
          recordedSemantic.add(el);
          markInteractiveParent(el);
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

      // 5. Custom non-ARIA clickable controls (cursor:pointer, onclick, tabindex, UI framework menu/tab classes,
      // and sibling items next to cursor:pointer items in custom Vue/Element/AntD menus lacking static cursor:pointer)
      const allEls = Array.from(container.querySelectorAll('div,span,li,svg,i,a,label,p,img'));
      const directInteractive = new WeakSet();
      for (const el of allEls) {
        if (recordedSemantic.has(el) || !isVisible(el)) continue;
        const style = win.getComputedStyle(el);
        const cls = typeof el.className === 'string' ? el.className : '';
        if (
          style.cursor === 'pointer'
          || (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1')
          || el.hasAttribute('onclick')
          || UI_CLICKABLE_CLASS_RE.test(cls)
        ) {
          directInteractive.add(el);
          markInteractiveParent(el);
        }
      }

      for (const el of allEls) {
        if (mainVisibleCount >= MAX_VISIBLE && navVisibleCount >= MAX_GLOBAL_NAV_VISIBLE) break;
        if (recordedSemantic.has(el)) continue;
        if (!isVisible(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width > 520 && rect.height > 180) continue;
        const cls = typeof el.className === 'string' ? el.className : '';
        const isUiItem = UI_CLICKABLE_CLASS_RE.test(cls);
        const isDirect = directInteractive.has(el);
        const label = getLabel(el);
        const isSiblingNavOrTab = !isDirect
          && Boolean(el.parentElement && interactiveParents.has(el.parentElement))
          && rect.width >= 24 && rect.width <= 420
          && rect.height >= 16 && rect.height <= 84
          && (el.children?.length || 0) <= 4
          && Boolean(label && label.length <= 32)
          && !el.querySelector?.('input,textarea,select,button');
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

    walk(root, false, false);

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
