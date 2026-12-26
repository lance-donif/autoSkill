(function domScope(root = document) {
  // DOM helpers shared by the Selenium driver (element lookup) and the recorder
  // (turning the element an agent touched into stable locator candidates).
  // Lookup mirrors Playwright's getBy* locators closely enough that one recorded
  // step resolves to the same element in both engines.
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const stripPua = (s) => norm(String(s || '').replace(/[\uE000-\uF8FF]/g, '').replace(/[\uDB80-\uDBFF][\uDC00-\uDFFF]/g, ''));
  const FIELD = /^(INPUT|TEXTAREA|SELECT)$/;
  const INPUT_ROLES = {
    button: 'button', submit: 'button', reset: 'button', image: 'button', checkbox: 'checkbox',
    radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox', hidden: null,
  };
  const TAG_ROLES = {
    BUTTON: 'button', TEXTAREA: 'textbox', H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading',
    H5: 'heading', H6: 'heading', LI: 'listitem', UL: 'list', OL: 'list', NAV: 'navigation', MAIN: 'main',
    TABLE: 'table', TR: 'row', TD: 'cell', OPTION: 'option', IMG: 'img',
    DIALOG: 'dialog', PROGRESS: 'progressbar', FORM: 'form', ARTICLE: 'article',
  };
  const DIALOG_OVERLAY_SELECTOR = '[aria-modal="true"],.layui-layer-dialog:not(.layui-layer-msg),.layui-layer-page,.layui-layer-iframe,.el-dialog,.el-drawer,.el-message-box,.ant-modal,.ant-drawer,.modal.show';
  const DIALOG_CONTAINER_SELECTOR = '[role="dialog"],dialog[open],' + DIALOG_OVERLAY_SELECTOR;
  const DIALOG_BUTTON_SELECTOR = '.layui-layer-btn a,.layui-layer-close,.el-dialog__headerbtn,.el-message-box__headerbtn,.ant-modal-close';
  function role(el) {
    const explicit = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
    if (explicit) return explicit;
    if (el.tagName === 'TH') {
      const scope = (el.getAttribute('scope') || '').toLowerCase();
      return scope === 'row' || scope === 'rowgroup' ? 'rowheader' : 'columnheader';
    }
    if (el.matches?.(DIALOG_OVERLAY_SELECTOR) && el.localName !== 'dialog') return 'dialog';
    if (
      el.matches?.(DIALOG_BUTTON_SELECTOR)
      || (el.tagName === 'A' && !el.hasAttribute('href') && el.closest?.(DIALOG_CONTAINER_SELECTOR))
    ) {
      return 'button';
    }
    if (el.tagName === 'A') return el.hasAttribute('href') ? 'link' : null;
    if (el.tagName === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type in INPUT_ROLES) return INPUT_ROLES[type];
      return el.hasAttribute('list') ? 'combobox' : 'textbox';
    }
    if (el.tagName === 'SELECT') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    return TAG_ROLES[el.tagName] || null;
  }
  function checkedState(el) {
    // A native control's live property takes precedence over a redundant ARIA attribute.
    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) return el.checked;
    if (['checkbox', 'radio', 'switch'].includes(role(el))) return el.getAttribute('aria-checked') === 'true';
    return null;
  }
  function labelText(el) {
    const ids = el.getAttribute('aria-labelledby');
    if (ids) {
      const text = norm(ids.split(/\s+/).map((id) => (root.querySelector('#' + CSS.escape(id)) || {}).textContent || '').join(' '));
      if (text) return text;
    }
    const aria = norm(el.getAttribute('aria-label'));
    if (aria) return aria;
    if (el.labels && el.labels.length) return norm(Array.from(el.labels).map((l) => l.textContent).join(' '));
    return '';
  }
  // Names from button/link contents include visible image alternatives in source order.
  // Keep inline boundaries (Save<img alt="draft"> is "Savedraft", not "Save draft").
  function contentWithImages(el) {
    function part(node) {
      if (node.nodeType === 3) return getComputedStyle(node.parentElement).visibility === 'hidden' ? '' : node.nodeValue;
      if (node.nodeType !== 1 || /^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/.test(node.tagName)
          || node.getAttribute('aria-hidden') === 'true') return '';
      const style = getComputedStyle(node);
      if (style.display === 'none') return '';
      let content;
      if (node.tagName === 'IMG') {
        if (style.visibility === 'hidden' || ['presentation', 'none'].includes(node.getAttribute('role'))) return '';
        content = labelText(node) || node.getAttribute('alt') || node.getAttribute('title') || '';
      } else {
        content = Array.from(node.childNodes, part).join('');
      }
      return style.display === 'inline' && node.tagName !== 'BR' ? content : ' ' + content + ' ';
    }
    return norm(Array.from(el.childNodes, part).join(''));
  }
  function accessibleName(el) {
    const fromLabel = stripPua(labelText(el));
    if (fromLabel) return fromLabel;
    const tag = el.tagName;
    if (tag === 'INPUT' && ['button', 'submit', 'reset'].includes((el.type || '').toLowerCase())) return stripPua(el.value);
    if (tag === 'IMG') return stripPua(el.getAttribute('alt'));
    if (FIELD.test(tag)) return stripPua(el.getAttribute('placeholder') || el.getAttribute('title'));
    const content = ['button', 'link'].includes(role(el)) && el.querySelector('img')
      ? stripPua(contentWithImages(el)) : stripPua(el.textContent);
    return content || stripPua(el.getAttribute('title'));
  }
  function focusHint() {
    const el = root.activeElement;
    if (!el || el === root.body || el === root.documentElement) return null;
    // Read the current keyboard focus only. Frame and shadow hosts are identified from the top document.
    const literal = (value) => value.replace(/[%${}]/g, encodeURIComponent);  // Observations cannot refer to replay variables.
    if (el.id) return ['id', literal(el.id)];
    if (el.hasAttribute('data-testid')) return ['testid', literal(el.getAttribute('data-testid'))];
    const name = el.isContentEditable ? labelText(el) : accessibleName(el);
    return [literal(role(el) || el.localName), literal(name.slice(0, 80))];
  }
  const rendered = (el) => el.tagName === 'OPTION' || el.getClientRects().length > 0;
  const exposed = (el) => rendered(el) && !el.closest('[aria-hidden="true"]');
  const all = () => Array.from(root.querySelectorAll('*'));

  function xpath(locator) {
    let anchor = root;
    if (locator.xpath_anchor) {
      const matches = root.querySelectorAll(locator.xpath_anchor);
      if (matches.length !== 1) throw new Error('XPath 元素锚点必须唯一匹配');
      anchor = matches[0];
      if (!locator.value.startsWith('.')) throw new Error('带元素锚点的 XPath 必须以 . 开始');
      const expression = locator.value.replace(/'[^']*'|"[^"]*"/g, "''");
      if (/(^|[^.])\.\.([^.]|$)|(?:parent|ancestor(?:-or-self)?|following(?:-sibling)?|preceding(?:-sibling)?)\s*::|[|(=[,]\s*\//.test(expression)) {
        throw new Error('带元素锚点的 XPath 不能使用越界路径或祖先轴');
      }
    } else if (root.nodeType === 11) {
      throw new Error('Shadow DOM 内的 XPath 需要 xpath_anchor 元素锚点');
    }
    const doc = anchor.ownerDocument || anchor;
    const result = doc.evaluate(locator.value, anchor, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    const out = [];
    for (let index = 0; index < result.snapshotLength; index++) {
      const node = result.snapshotItem(index);
      if (node.nodeType === 9 && locator.value.includes(' | (/)[count(')) {
        throw new Error('业务目标不唯一：存在多条匹配记录或操作按钮，无法确定目标。');
      }
      if (node.nodeType !== 1 || node.getRootNode() !== root) throw new Error('XPath 结果必须是当前上下文内的元素');
      out.push(node);
    }
    // A recorded path may be unique only among what the user can see: closed dialogs and dropdowns stay in the DOM.
    return locator.visible ? out.filter(rendered) : out;
  }

  function find(locator) {
    const value = locator.value;
    switch (locator.by) {
      case 'css': {
        const match = /^(.*):has-text\((["'])(.*?)\2\)$/.exec(value);
        if (!match) return Array.from(root.querySelectorAll(value));
        const needle = stripPua(match[3]).toLowerCase();
        if (!needle || !match[1]) throw new Error('请使用 标签:has-text("文字") 或 check contains <目标> <文字>');
        return Array.from(root.querySelectorAll(match[1])).filter(el => stripPua(el.textContent).toLowerCase().includes(needle));
      }
      case 'xpath':
        return xpath(locator);
      case 'testid':
        return all().filter((el) => el.getAttribute('data-testid') === value);
      case 'placeholder':
        return all().filter((el) => el.getAttribute('placeholder') === value);
      case 'label': {
        const matches = all().filter((el) => labelText(el) === norm(value));
        if (locator.conflict_role && matches.length === 1 && role(matches[0]) === locator.conflict_role) return [];
        return matches;
      }
      case 'text': {
        const wanted = stripPua(value);
        const own = (el) => !/^(SCRIPT|STYLE|NOSCRIPT)$/.test(el.tagName) && stripPua(el.textContent) === wanted;
        return all().filter((el) => own(el) && rendered(el) && !Array.from(el.children).some(own));
      }
      case 'role': {
        const name = locator.name == null ? null : stripPua(locator.name);
        const matches = all().filter((el) => role(el) === locator.role && (locator.unique || exposed(el)) && (name === null || accessibleName(el) === name));
        if (!locator.unique) return matches;
        const anchors = locator.anchor ? find(locator.anchor) : matches;
        if (anchors.length > 1) throw new Error('业务目标不唯一：同名控件缺少唯一的定位依据。');
        return anchors.filter((el) => exposed(el) && matches.includes(el));
      }
      default:
        return [];
    }
  }

  // ---- recorder side: element -> locator candidates, best first ----
  const cssEscape = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^\w-]/g, '\\$&'));
  const stableId = (id) => id && !/\d{4,}|[:.]|^(ember|react|radix|headlessui|mui|el-id|layui-layer|el-dialog|el-drawer|el-message-box|ant-modal|ant-drawer|rc-dialog)/i.test(id);
  const TRANSIENT_CLASS = /^(?:layui-show|layui-this|activate|active|is-active)$/i;
  function frameStableSrc(el) {
    const rawSrc = (el.getAttribute('src') || '').trim();
    let frameUrl = '';
    try {
      const innerHref = el.contentWindow?.location?.href || '';
      if (innerHref && !/^(about:|javascript:|data:|blob:)/i.test(innerHref)) frameUrl = innerHref;
    } catch { /* cross-origin */ }
    if (!frameUrl && rawSrc && !/^(about:|javascript:|data:|blob:)/i.test(rawSrc)) {
      try {
        const baseHref = (root.defaultView || window)?.location?.href || 'http://localhost/';
        frameUrl = new URL(rawSrc, baseHref).href;
      } catch {
        frameUrl = rawSrc;
      }
    }
    if (!rawSrc || /^(about:|javascript:|data:|blob:)/i.test(rawSrc)) return { rawSrc: '', stablePath: '', frameUrl };
    let stablePath = '';
    if (/^(https?:)?\/\//i.test(rawSrc)) {
      try {
        stablePath = new URL(rawSrc, 'http://localhost/').pathname || '';
      } catch {
        stablePath = rawSrc.split(/[?#]/)[0];
      }
    } else {
      stablePath = rawSrc.split(/[?#]/)[0];
    }
    stablePath = stablePath.replace(/\/+$/, '');
    if (!stablePath || stablePath === '/' || /\d{4,}/.test(stablePath)) stablePath = '';
    return { rawSrc, stablePath, frameUrl };
  }
  function cssPath(el) {
    if (!el || el.nodeType !== 1 || /^(html|head)$/i.test(String(el.localName || ''))) return '';
    const parts = [];
    for (let node = el; node && node.nodeType === 1 && node !== root.body; node = node.parentElement) {
      if (stableId(node.id)) { parts.unshift('#' + cssEscape(node.id)); break; }
      const testid = node.getAttribute('data-testid');
      if (testid && node !== el) { parts.unshift('[data-testid="' + cssEscape(testid) + '"]'); break; }
      const localTag = node.localName || node.tagName.toLowerCase();
      let part = cssEscape(localTag);
      const classes = Array.from(node.classList)
        .filter((c) => /^[a-z][\w-]*$/i.test(c) && !/\d{3,}/.test(c) && !TRANSIENT_CLASS.test(c))
        .slice(0, 2);
      if (classes.length) part += '.' + classes.map(cssEscape).join('.');
      const same = node.parentNode ? Array.from(node.parentNode.children || []).filter((c) => (c.localName || c.tagName.toLowerCase()) === localTag) : [];
      const sameWithClasses = classes.length && node.parentNode
        ? same.filter((c) => classes.every((cls) => c.classList && c.classList.contains(cls)))
        : same;
      if (same.length > 1 && sameWithClasses.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
      parts.unshift(part);
      if (parts.length >= 5) break;
    }
    return parts.join(' > ');
  }
  function withIndex(locator, el) {
    const index = find(locator).indexOf(el);
    if (index < 0) return null;
    if (index > 0) locator.nth = index;
    return locator;
  }
  function xpathLiteral(value) {
    if (!value.includes("'")) return "'" + value + "'";
    if (!value.includes('"')) return '"' + value + '"';
    return 'concat(' + value.split("'").map((part) => "'" + part + "'").join(',"\'",') + ')';
  }
  function xpathCandidate(el) {
    if (!el || el.nodeType !== 1 || /^(html|head)$/i.test(String(el.localName || ''))) return null;
    const stable = (node) => {
      const testid = node.getAttribute('data-testid');
      if (testid) return '*[@data-testid=' + xpathLiteral(testid) + ']';
      if (stableId(node.id)) return '*[@id=' + xpathLiteral(node.id) + ']';
      return null;
    };
    let anchor = null;
    if (root.nodeType === 11) {
      anchor = el;
      while (anchor.parentElement) anchor = anchor.parentElement;
    }
    const parts = [];
    const candidates = [];
    for (let node = el; node && node.nodeType === 1 && node !== anchor; node = node.parentElement) {
      const hint = stable(node);
      if (hint) candidates.push('.//' + hint + (parts.length ? '/' + parts.join('/') : ''));
      const same = Array.from(node.parentNode.children || []).filter((item) => item.localName === node.localName);
      parts.unshift('*[local-name()=' + xpathLiteral(node.localName) + '][' + (same.indexOf(node) + 1) + ']');
    }
    candidates.push(anchor ? (parts.length ? './' + parts.join('/') : '.') : '/' + parts.join('/'));
    for (const value of candidates) {
      const locator = { by: 'xpath', value };
      if (anchor) locator.xpath_anchor = cssPath(anchor);
      const matches = find(locator);
      if (matches.length === 1 && matches[0] === el) {
        if (value.startsWith('/') || value.includes('local-name()')) locator.fragile = true;
        return locator;
      }
    }
    return null;
  }
  function isIconNode(child) {
    if (!child || child.nodeType !== 1) return false;
    if (child.tagName === 'SVG' || child.getAttribute('aria-hidden') === 'true') return true;
    const rawText = norm(child.textContent);
    if (!rawText || child.children.length) return false;
    const cls = typeof child.className === 'string' ? child.className : String(child.getAttribute('class') || '');
    let font = '';
    try {
      const win = child.ownerDocument && child.ownerDocument.defaultView;
      font = win ? (win.getComputedStyle(child).fontFamily || '') : '';
    } catch { /* ignore */ }
    const iconFont = /icon|glyph|awesome|symbol/i.test(font);
    const iconClass = /(?:^|\s)(?:layui-icon|iconfont|el-icon(?:-[\w-]+)?|anticon(?:-[\w-]+)?|fa|fa-[\w-]+|ri-[\w-]+|bi-[\w-]+|icon(?:-[\w-]+)?)(?=\s|$)/i.test(cls);
    if (!iconFont && !iconClass) return false;
    return iconFont || (rawText.length <= 3 && !/[\u4E00-\u9FFF]/.test(rawText));
  }
  function cleanText(target) {
    const walk = (n) => {
      if (n.nodeType === 3) return String(n.nodeValue || '').replace(/[\uE000-\uF8FF]/g, '').replace(/[\uDB80-\uDBFF][\uDC00-\uDFFF]/g, '');
      if (n.nodeType !== 1 || /^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/.test(n.tagName)) return '';
      if (n !== target && isIconNode(n)) return '';
      let out = '';
      for (const child of n.childNodes) out += walk(child);
      return out;
    };
    return norm(walk(target));
  }
  // XPath candidates for a recorded element, most meaningful first. Each one is kept only when, right now, it selects
  // exactly this element (among all matches, or among the rendered ones), so replay can never land on a namesake.
  function xpathLocators(el) {
    const anchored = xpathCandidate(el);
    if (root.nodeType !== 9) return anchored ? [anchored] : [];
    const strong = [];
    const seen = new Set();
    const add = (value) => {
      if (seen.has(value)) return;
      seen.add(value);
      let plain;
      try { plain = find({ by: 'xpath', value }); } catch { return; }
      if (plain.length === 1 && plain[0] === el) { strong.push({ by: 'xpath', value }); return; }
      // An ordinal among several visible namesakes is never recorded: on a page that renders in stages it shifts.
      const shown = plain.filter(rendered);
      if (shown.length === 1 && shown[0] === el) strong.push({ by: 'xpath', value, visible: true });
    };
    const plainTag = el.namespaceURI === 'http://www.w3.org/1999/xhtml' && /^[a-z][a-z0-9]*$/.test(el.localName);
    const node = plainTag ? el.localName : '*[local-name()=' + xpathLiteral(el.localName) + ']';
    const tests = [];
    const testid = el.getAttribute('data-testid');
    if (testid) tests.push('@data-testid=' + xpathLiteral(testid));
    if (stableId(el.id)) tests.push('@id=' + xpathLiteral(el.id));
    for (const attribute of ['placeholder', 'aria-label', 'title', 'name', 'alt']) {
      const value = el.getAttribute(attribute);
      if (value && value.length <= 80 && !/\d{4,}/.test(value)) tests.push('@' + attribute + '=' + xpathLiteral(value));
    }
    const isRootOrFrame = /^(HTML|BODY|HEAD|IFRAME|FRAME)$/.test(el.tagName);
    const own = isRootOrFrame ? '' : norm(el.textContent);
    const cleanOwn = !isRootOrFrame && !FIELD.test(el.tagName) && own ? cleanText(el) : '';
    const hasCleanDiff = Boolean(cleanOwn && cleanOwn !== own && cleanOwn.length <= 60);
    if (!isRootOrFrame && !FIELD.test(el.tagName) && own && own.length <= 60 && !hasCleanDiff) {
      tests.push('normalize-space(.)=' + xpathLiteral(own));
    }
    for (const test of tests) add('//' + node + '[' + test + ']');
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      const { stablePath } = frameStableSrc(el);
      if (stablePath) {
        add('//' + node + '[contains(@src,' + xpathLiteral(stablePath) + ')]');
      }
      add('//' + node);
    }
    const label = FIELD.test(el.tagName) ? labelText(el) : '';
    if (label && label.length <= 60) add('//label[normalize-space(.)=' + xpathLiteral(label) + ']/following::' + node + '[1]');
    const scopes = [];
    for (let up = el.parentElement; up && up !== root.body && scopes.length < 2; up = up.parentElement) {
      const title = up.getAttribute('aria-label');
      if (title && /^(dialog|alertdialog)$/.test(up.getAttribute('role') || '')) scopes.push('//*[@role=' + xpathLiteral(up.getAttribute('role')) + '][@aria-label=' + xpathLiteral(title) + ']');
      else if (stableId(up.id)) scopes.push('//*[@id=' + xpathLiteral(up.id) + ']');
    }
    for (const scope of scopes) {
      for (const test of tests) add(scope + '//' + node + '[' + test + ']');
    }
    if (hasCleanDiff) {
      const cleanTest = 'contains(normalize-space(.), ' + xpathLiteral(cleanOwn) + ')';
      const before = strong.length;
      add('//' + node + '[' + cleanTest + ']');
      for (const scope of scopes) add(scope + '//' + node + '[' + cleanTest + ']');
      if (strong.length === before) {
        const rawTest = 'normalize-space(.)=' + xpathLiteral(own);
        add('//' + node + '[' + rawTest + ']');
        for (const scope of scopes) add(scope + '//' + node + '[' + rawTest + ']');
      }
    }
    const out = strong.slice(0, 4);
    if (anchored && !out.some((item) => item.value === anchored.value)) out.push(anchored);
    return out;
  }
  function businessLocator(el, controlRole, name) {
    // Scope repeated controls to a real row/card identity, using only existing locator types.
    // Shadow roots retain their current local-anchor rules; a frame document is already its own root.
    if (root.nodeType !== 9 || !['button', 'link'].includes(controlRole) || !name) return null;
    const peers = find({ by: 'role', role: controlRole, name });
    if (peers.length < 2) return null;
    const exact = (locator) => {
      const matches = find(locator);
      return matches.length === 1 && matches[0] === el;
    };
    const unique = (path, containerPath) => {
      // A later duplicate identity is ambiguous too: never select its first occurrence.
      if (!exact({ by: 'xpath', value: path })) return null;
      const guard = (containerPath ? 'count(' + containerPath + ')=1 and ' : '') + 'count(' + path + ')=1';
      const ambiguous = (containerPath ? 'count(' + containerPath + ')>1 or ' : '') + 'count(' + path + ')>1';
      // Non-element validation rejects this document sentinel, so ambiguity cannot pass hidden/count=0.
      const locator = { by: 'xpath', value: '(' + path + ')[' + guard + '] | (/)[' + ambiguous + ']' };
      return exact(locator) ? locator : null;
    };
    const literal = (value) => {
      // DOM text is literal, even when it contains the recording template syntax.
      const parts = value.split(/(\{\{RAND\}\}|\$\{ENV:[A-Za-z_][A-Za-z0-9_]*\})/).filter(Boolean)
        .flatMap((part) => part === '{{RAND}}' || part.startsWith('${ENV:') ? [part.slice(0, 1), part.slice(1)] : [part]);
      return parts.length > 1 ? 'concat(' + parts.map(xpathLiteral).join(',') + ')' : xpathLiteral(value);
    };
    const testid = el.getAttribute('data-testid');
    if (testid && exact({ by: 'testid', value: testid })) return unique('//*[@data-testid=' + literal(testid) + ']');
    if (stableId(el.id) && exact({ by: 'css', value: '#' + cssEscape(el.id) })) return unique('//*[@id=' + literal(el.id) + ']');
    const tag = (node) => '*[local-name()=' + xpathLiteral(node.localName) + ']';
    const normalized = "normalize-space(translate(., '\u00a0\u3000', '  '))";
    let control = tag(el);
    if (el.hasAttribute('aria-label')) control += '[@aria-label=' + literal(el.getAttribute('aria-label')) + ']';
    else if (el.tagName === 'INPUT' && norm(el.value) === name) control += '[@value=' + literal(el.value) + ']';
    else if (norm(el.textContent) === name) control += '[' + normalized + '=' + literal(name) + ']';
    else if (el.getAttribute('title') === name) control += '[@title=' + literal(name) + ']';
    else return null;
    const scoped = (containerPath, container) => {
      const matches = find({ by: 'xpath', value: containerPath });
      return matches.length === 1 && matches[0] === container ? unique(containerPath + '//' + control, containerPath) : null;
    };
    for (let container = el.parentElement; container && container !== root.body; container = container.parentElement) {
      if (peers.filter((peer) => container.contains(peer)).length > 1) break;
      const repeated = Array.from(container.parentElement?.children || []).some((sibling) =>
        sibling !== container && peers.some((peer) => sibling.contains(peer)));
      if (!repeated && !container.matches('tr,li,article,[role="row"],[role="listitem"]')) continue;
      for (const attribute of ['data-testid', 'data-row-key', 'data-product-id', 'data-sku', 'id']) {
        const value = container.getAttribute(attribute);
        if (!value || (attribute === 'id' && !stableId(value))) continue;
        const locator = scoped('//' + tag(container) + '[@' + attribute + '=' + literal(value) + ']', container);
        if (locator) return locator;
      }
      const titles = [...container.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"],[itemprop="name"],th[scope="row"],[role="rowheader"],img[alt]')];
      // Plain product cards use a first paragraph; table rows use their first non-control cell.
      const plain = container.querySelector(container.matches('tr,[role="row"]') ? 'th,td,[role="cell"]' : 'p');
      if (plain) titles.push(plain);
      for (const title of titles) {
        if (title.contains(el) || title.closest('button,input,select,textarea') || !exposed(title)
            || title.querySelector('button,input,select,textarea') || getComputedStyle(title).visibility === 'hidden') continue;
        if (Array.from(title.querySelectorAll('*')).some((node) => !exposed(node) || getComputedStyle(node).visibility === 'hidden')) continue;
        const value = norm(title.tagName === 'IMG' ? title.getAttribute('alt') : title.textContent);
        const identityText = value.replace(/\$\{ENV:[A-Za-z_][A-Za-z0-9_]*\}/g, '');
        if (!value || value.length > 160 || !/\p{L}/u.test(value) || /[$€£¥￥%]|\b(?:USD|EUR|GBP|CNY)\b/.test(identityText)) continue;
        const path = [];
        for (let node = title; node !== container; node = node.parentElement) path.unshift(tag(node));
        const identity = title.tagName === 'IMG' ? '@alt=' + literal(title.getAttribute('alt'))
          : normalized + '=' + literal(value);
        const locator = scoped('//' + tag(container) + '[' + path.join('/') + '[' + identity + ']]', container);
        if (locator) return locator;
      }
    }
    return null;
  }
  function describe(el) {
    const out = [];
    const push = (locator) => { const ok = locator && withIndex(locator, el); if (ok) out.push(ok); };
    const isFrame = el.tagName === 'IFRAME' || el.tagName === 'FRAME';
    let frameIdentifiedBySrc = false;
    let frameUrl = '';
    if (isFrame) {
      const info = frameStableSrc(el);
      frameUrl = info.frameUrl;
      if (info.stablePath) {
        const tag = el.localName || el.tagName.toLowerCase();
        const escapedPath = info.stablePath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        const cssLoc = { by: 'css', value: `${tag}[src*="${escapedPath}"]`, ...(frameUrl ? { frame_url: frameUrl } : {}) };
        const srcMatches = find(cssLoc);
        if (srcMatches.length === 1 && srcMatches[0] === el) {
          out.push(cssLoc);
          frameIdentifiedBySrc = true;
        } else {
          push(cssLoc);
        }
        if (root.nodeType === 9) {
          const xpathVal = `//${tag}[contains(@src,${xpathLiteral(info.stablePath)})]`;
          let xpMatches = [];
          try { xpMatches = find({ by: 'xpath', value: xpathVal }); } catch { xpMatches = []; }
          if (xpMatches.length === 1 && xpMatches[0] === el) {
            out.push({ by: 'xpath', value: xpathVal, ...(frameUrl ? { frame_url: frameUrl } : {}) });
            frameIdentifiedBySrc = true;
          } else {
            const shown = xpMatches.filter(rendered);
            if (shown.length === 1 && shown[0] === el) {
              out.push({ by: 'xpath', value: xpathVal, visible: true, ...(frameUrl ? { frame_url: frameUrl } : {}) });
              frameIdentifiedBySrc = true;
            }
          }
        }
      }
    }
    const testid = el.getAttribute('data-testid');
    const r = role(el);
    const name = accessibleName(el);
    const label = labelText(el);
    const ariaLabelledBy = el.getAttribute('aria-labelledby');
    const labelledByText = ariaLabelledBy
      ? norm(ariaLabelledBy.split(/\s+/).map((id) => (root.querySelector('#' + CSS.escape(id)) || {}).textContent || '').join(' '))
      : '';
    const htmlLabelText = (el.labels && el.labels.length)
      ? norm(Array.from(el.labels).map((l) => l.textContent).join(' '))
      : '';
    const visibleLabel = labelledByText || htmlLabelText;
    const ariaLabel = norm(el.getAttribute('aria-label'));
    let field = null;
    if (r && label && (FIELD.test(el.tagName) || checkedState(el) !== null) && find({ by: 'label', value: label }).length > 1) {
      field = { by: 'role', role: r, name, unique: true };
      const anchors = [];
      if (testid) anchors.push({ by: 'testid', value: testid });
      if (stableId(el.id)) anchors.push({ by: 'css', value: '#' + cssEscape(el.id) });
      const anchor = anchors.find((candidate) => find(candidate).length === 1);
      if (anchor) field.anchor = anchor;
    }
    // Shopify-style locator priority: human-visible semantic anchors first, data-testid demoted to durable fallback.
    if (FIELD.test(el.tagName)) {
      if (visibleLabel && visibleLabel === label && visibleLabel.length <= 60) push({ by: 'label', value: visibleLabel });
      const placeholder = el.getAttribute('placeholder');
      if (placeholder) push({ by: 'placeholder', value: placeholder });
      if (r && name && name.length <= 80) push({ by: 'role', role: r, name });
      if (ariaLabel && ariaLabel.length <= 60 && !(visibleLabel && visibleLabel === label && ariaLabel === visibleLabel)) {
        push({ by: 'label', value: ariaLabel });
      }
    } else {
      if (r && name && name.length <= 80) push({ by: 'role', role: r, name });
      if (!r && !isFrame) {
        const text = norm(el.textContent);
        if (text && text.length <= 60) push({ by: 'text', value: text });
      }
    }
    if (testid) push({ by: 'testid', value: testid });
    if (!frameIdentifiedBySrc) {
      const css = cssPath(el);
      if (css) push({ by: 'css', value: css, ...(isFrame && frameUrl ? { frame_url: frameUrl } : {}) });
      const fallback = xpathCandidate(el);
      if (fallback) out.push(isFrame && frameUrl ? { ...fallback, frame_url: frameUrl } : fallback);
    }
    const type = (el.getAttribute('type') || '').toLowerCase();
    const auto = (el.getAttribute('autocomplete') || '').toLowerCase();
    const identity = businessLocator(el, r, name) || field;
    return {
      // Once identity is known, a global ordinal fallback could silently act on a different row.
      locators: identity ? [identity] : out, tag: el.tagName.toLowerCase(), role: r, name: name.slice(0, 80), type,
      ...(isFrame && frameUrl ? { frame_url: frameUrl } : {}),
      editable: (el.tagName === 'INPUT' && !/^(button|submit|reset|checkbox|radio|file|image|hidden)$/.test(type)) || el.tagName === 'TEXTAREA' || el.isContentEditable,
      checkable: checkedState(el) !== null,
      secret: type === 'password' || /password|one-time-code|^cc-/.test(auto),
      href: el.closest('a[href]')?.href || '',
    };
  }
  // The element an Playwright ref points at: same role and name, nearest to the ref's box.
  function fromRef(ref) {
    let pool = ref.role ? find({ by: 'role', role: ref.role, name: ref.name || null }) : [];
    if (!pool.length && ref.role && ref.name) {
      const plain = norm(ref.name.replace(/[\uE000-\uF8FF]/g, ''));
      if (plain && plain !== norm(ref.name)) pool = find({ by: 'role', role: ref.role, name: plain });
    }
    // Snapshots mark <a> action buttons (e.g. Layui modal buttons without href) as role="link", while role(el) requires href.
    if (!pool.length && ref.role === 'link') {
      const wanted = ref.name == null ? null : norm(ref.name);
      pool = all().filter((el) => (
        el.tagName === 'A'
        && !el.hasAttribute('href')
        && exposed(el)
        && (wanted === null || accessibleName(el) === wanted || cleanText(el) === wanted)
      ));
    }
    if (pool.length === 1) return pool[0];
    if (ref.strictBox && !ref.box) return null;
    if (!pool.length && ref.box && Number.isFinite(ref.box.x) && Number.isFinite(ref.box.y) && Number.isFinite(ref.box.width) && Number.isFinite(ref.box.height)) {
      const doc = root.nodeType === 9 ? root : (root.ownerDocument || document);
      const win = doc.defaultView;
      let cx = ref.box.x + ref.box.width / 2;
      let cy = ref.box.y + ref.box.height / 2;
      if (win && (cx < 0 || cy < 0 || cx >= win.innerWidth || cy >= win.innerHeight)) {
        const prevX = win.scrollX;
        const prevY = win.scrollY;
        win.scrollBy(cx - win.innerWidth / 2, cy - win.innerHeight / 2);
        cx -= (win.scrollX - prevX);
        cy -= (win.scrollY - prevY);
      }
      // A modal mask lying on top is not what the ref was taken from: skip whatever is larger than the ref's own box.
      const isRootNode = (el) => !el || el === root.body || el === root.documentElement || /^(html|head|body)$/i.test(String(el.localName || ''));
      const allowRoot = !ref.role || /^(document|region|generic)$/i.test(String(ref.role));
      const stack = typeof root.elementsFromPoint === 'function' ? root.elementsFromPoint(cx, cy) : [];
      const fits = (el) => { const b = el.getBoundingClientRect(); return b.width <= ref.box.width + 2 && b.height <= ref.box.height + 2; };
      const pointHit = typeof root.elementFromPoint === 'function' ? root.elementFromPoint(cx, cy) : null;
      const hit = stack.find((el) => (allowRoot || !isRootNode(el)) && fits(el))
        || ((allowRoot || !isRootNode(pointHit)) ? pointHit : null);
      if (hit) pool = [hit];
    }
    if (!pool.length) return null;
    if (!ref.box || pool.length === 1) return pool[0];
    const distance = (el) => { const b = el.getBoundingClientRect(); return Math.abs(b.x - ref.box.x) + Math.abs(b.y - ref.box.y); };
    return pool.slice().sort((a, b) => distance(a) - distance(b))[0];
  }
  const LAYER = '[role="dialog"],[aria-modal="true"],dialog[open],.el-dialog,.el-drawer,.el-message-box,.ant-modal,.ant-drawer,.layui-layer:not(.layui-layer-msg):not(.layui-layer-tips)';
  // The topmost open modal layer: nothing behind it can be clicked.
  function layer() {
    const open = Array.from(root.querySelectorAll(LAYER)).filter((el) => rendered(el) && getComputedStyle(el).visibility !== 'hidden');
    if (!open.length) return null;
    const el = open.find((item) => item.contains(open.at(-1)));
    const heading = el.querySelector('.layui-layer-title,.el-dialog__title,.el-drawer__title,.el-message-box__title,.ant-modal-title,.ant-drawer-title,[role="heading"],h1,h2,h3,h4');
    const title = norm(heading?.textContent || el.getAttribute('aria-label') || '').slice(0, 40);
    return { el, title, selector: describe(el).locators.find((item) => item.by === 'css' || item.by === 'id' || item.by === 'testid') ?? null };
  }
  // Whether a real click at the element's centre lands on it.
  function reachable(el) {
    const box = el.getBoundingClientRect();
    const hit = (box.width || box.height) && el.ownerDocument.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return Boolean(hit && (hit === el || el.contains(hit)));
  }
  // Whether the element spans (nearly) the whole viewport, the way a modal mask does.
  function blankets(el) {
    const win = el.ownerDocument.defaultView;
    const box = el.getBoundingClientRect();
    return Boolean(win) && box.width >= win.innerWidth * 0.9 && box.height >= win.innerHeight * 0.9;
  }
  // The dialog a page-wide mask belongs to. Wider than layer(): it only names what blocks a click, it never scopes a lookup.
  function maskOwner() {
    const boxes = Array.from(root.querySelectorAll(LAYER + ',.layui-layer-dialog:not(.layui-layer-msg),.layui-layer-page,.layui-layer-iframe'))
      .filter((el) => rendered(el) && getComputedStyle(el).visibility !== 'hidden');
    const el = boxes.at(-1);
    if (!el) return { title: '', buttons: [] };
    const heading = el.querySelector('.layui-layer-title,.el-dialog__title,.el-drawer__title,.el-message-box__title,.ant-modal-title,.ant-drawer-title,[role="heading"],h1,h2,h3,h4');
    const buttons = [];
    for (const item of el.querySelectorAll('button,[role="button"],.layui-layer-btn a')) {
      const name = norm(item.textContent);
      if (name && name.length <= 12 && rendered(item) && !buttons.includes(name)) buttons.push(name);
    }
    return { title: norm(heading?.textContent || el.getAttribute('aria-label') || '').slice(0, 40), buttons: buttons.slice(0, 4) };
  }
  // What a failed click ran into: the same widget (click that instead), or something in front of the page.
  function cover(spec) {
    const el = spec.ref ? fromRef(spec.ref) : find(spec.locator)[spec.locator.nth || 0];
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    if (reachable(el)) return { retry: true };
    const box = el.getBoundingClientRect();
    const hit = el.ownerDocument.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    const top = layer();
    let widget = el;
    for (let depth = 0; depth < 3 && widget.parentElement; depth += 1) widget = widget.parentElement;
    const sameLayer = !top || top.el.contains(hit) === top.el.contains(el);
    // A page-wide mask is never a part of the widget it covers, and a mask itself is not a control to click through.
    const masked = blankets(el) || Boolean(hit && blankets(hit));
    if (hit && sameLayer && !masked && widget !== root.body && widget.contains(hit)) {
      const instead = describe(hit);
      if (spec.xpathOnly) {
        const paths = xpathLocators(hit);
        if (paths.length) instead.locators = paths;
      }
      if (spec.mark) instead.mark = tag(hit, spec.mark);
      return { instead };
    }
    return { layer: top ? { title: top.title, selector: top.selector } : null, ...(masked ? { mask: maskOwner() } : {}) };
  }
  function findInOpenShadows(hostRoot, hostContext, locator, depth) {
    if (depth > 6) return [];
    const scope = domScope(hostRoot);
    const hits = [];
    for (const candidate of Array.from(hostRoot.querySelectorAll('*'))) {
      if (!candidate.shadowRoot) continue;
      const hostDesc = scope.describe(candidate);
      if (!hostDesc?.locators?.length) continue;
      const nextContext = [...hostContext, { kind: 'shadow', locators: hostDesc.locators }];
      const innerScope = domScope(candidate.shadowRoot);
      let direct = [];
      try {
        direct = innerScope.find(locator);
      } catch {
        direct = [];
      }
      for (const matchedEl of direct) {
        const desc = innerScope.describe(matchedEl);
        if (desc?.locators?.length) hits.push({ el: matchedEl, scope: innerScope, item: { ...desc, context: nextContext } });
      }
      if (depth < 6) {
        hits.push(...findInOpenShadows(candidate.shadowRoot, nextContext, locator, depth + 1));
      }
    }
    return hits;
  }
  function target(spec) {
    const matches = spec.locator ? find(spec.locator) : [];
    if (spec.only && matches.length > 1) return null;
    let pick = matches[spec.locator?.nth || 0];
    if (spec.locator && spec.locator.nth == null && matches.length > 1 && !spec.only) {
      if (spec.preferTop) {
        const top = layer();
        pick = (top && matches.find((el) => top.el.contains(el) && reachable(el)))
          || (top && matches.find((el) => top.el.contains(el)))
          || matches.find(reachable)
          || pick;
      }
      if (pick && !(rendered(pick) && getComputedStyle(pick).visibility !== 'hidden')) {
        const vis = matches.find((el) => rendered(el) && getComputedStyle(el).visibility !== 'hidden');
        if (vis) pick = vis;
      }
    }
    const el = spec.ref ? fromRef(spec.ref) : spec.locator ? pick : root.activeElement;
    const item = el && el !== root.body && el !== root.documentElement && !/^(html|head)$/i.test(String(el.localName || '')) ? describe(el) : null;
    // document.elementFromPoint retargets an open shadow descendant to its host (up to 6 open shadow layers).
    if (el?.shadowRoot && spec.ref?.role && role(el) !== spec.ref.role) {
      const locator = { by: 'role', role: spec.ref.role, ...(spec.ref.name ? { name: spec.ref.name } : {}) };
      if (!item?.locators?.length) return null;
      const inner = domScope(el.shadowRoot);
      const outerCtx = [{ kind: 'shadow', locators: item.locators }];
      const child = inner.target({ locator, only: true });
      if (child) return { ...child, context: [...outerCtx, ...(child.context || [])] };
      const nestedHits = findInOpenShadows(el.shadowRoot, outerCtx, locator, 2);
      if (nestedHits.length === 1) return nestedHits[0].item;
      return null;
    }
    if (!item && root.nodeType === 9) {
      const shadowLocator = spec.locator
        || (spec.ref?.role ? { by: 'role', role: spec.ref.role, ...(spec.ref.name ? { name: spec.ref.name } : {}) } : null);
      if (shadowLocator) {
        const shadowHits = findInOpenShadows(root, [], shadowLocator, 1);
        if (spec.only && shadowHits.length !== 1) return null;
        const chosen = shadowHits[spec.locator?.nth || 0];
        if (chosen) return chosen.item;
      }
    }
    if (spec.only && matches.length !== 1 && !spec.ref) return null;
    if (item?.locators[0]?.unique && spec.locator?.by === 'role' && spec.locator.nth == null && matches.length > 1) {
      throw new Error('业务目标不唯一：多个控件使用相同角色和名称，请用快照编号或唯一标识指定控件。');
    }
    if (item && spec.xpathOnly) {
      const lead = item.locators.length === 1 && item.locators[0].by === 'xpath' ? item.locators : [];
      const paths = xpathLocators(el).filter((path) => !lead.some((kept) => kept.value === path.value));
      if (lead.length || paths.length) item.locators = [...lead, ...paths];
    }
    if (item && spec.mark) item.mark = tag(el, spec.mark);
    return item;
  }
  // A throwaway attribute lets the native command act on exactly the element that was resolved here.
  function tag(el, mark) {
    for (const old of root.querySelectorAll('[data-autoskill-hit]')) old.removeAttribute('data-autoskill-hit');
    el.setAttribute('data-autoskill-hit', mark);
    return mark;
  }
  // One reading of an element property, for checking an assertion while recording.
  function read(locator, what, arg) {
    const found = find(locator);
    if (what === 'count') return found.length;
    const el = found[locator.nth || 0];
    if (!el) return null;
    const visible = rendered(el) && getComputedStyle(el).visibility !== 'hidden';
    if (what === 'visible') return visible;
    if (what === 'checked') return checkedState(el) ?? !!el.checked;
    if (what === 'enabled') return !el.disabled && el.getAttribute('aria-disabled') !== 'true' && !el.closest('fieldset[disabled]');
    if (what === 'value') return el.value == null ? null : String(el.value);
    if (what === 'attribute') return el.getAttribute(arg);
    return el.innerText == null ? el.textContent || '' : el.innerText;
  }
  return { find, target, read, describe, checkedState, focusHint, layer, maskOwner, cover, xpathLocators };
})
