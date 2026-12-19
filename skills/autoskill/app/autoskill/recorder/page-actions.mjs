import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  fromBrowserLoopbackUrl,
  fromBrowserStorageState,
  isManagedLoopbackBlocked,
  toBrowserLoopbackUrl,
} from '../browser-config.mjs';
import { AT_REF_RE, BARE_REF_RE, READ_FORM_CONTROL_VALUE_FN, READ_SAFE_INPUT_VALUE_FN } from '../core/target-semantics.mjs';
import { dragBetween } from '../replay/drag.mjs';
export const MAX_RAW_OUTPUT_CHARS = 16_000;

export function capStringResult(key, value, maxChars = MAX_RAW_OUTPUT_CHARS) {
  if (typeof value === 'string' && value.length > maxChars) {
    return { [key]: value.slice(0, maxChars), truncated: true, total_chars: value.length };
  }
  return { [key]: value };
}

function locator(page, token) {
  if (typeof token !== 'string' || !token.trim()) {
    throw Object.assign(new Error('目标选择器不能为空'), { code: 'validation_error' });
  }
  const trimmed = token.trim();
  if (BARE_REF_RE.test(trimmed)) {
    throw Object.assign(
      new Error(`元素引用不能省略 @ 前缀：请将 "${trimmed}" 改为 "@${trimmed}"`),
      { code: 'validation_error' },
    );
  }
  if (AT_REF_RE.test(trimmed)) return page.locator('aria-ref=' + trimmed.slice(1));
  if (token.startsWith('testid=')) return page.getByTestId(token.slice(7));
  if (token.startsWith('label=')) return page.getByLabel(token.slice(6));
  if (token.startsWith('placeholder=')) return page.getByPlaceholder(token.slice(12));
  return page.locator(token);
}

const VALUE_TAKING_FLAGS = new Set([
  '-s', '--selector', '-d', '--depth', '--grep', '--context', '-C', '--offset', '--limit',
  '--screenshot-dir', '--screenshot-format', '--screenshot-quality',
]);

function option(args, ...names) {
  for (let i = 0; i < args.length; i += 1) {
    const value = String(args[i]);
    if (names.includes(value)) return i + 1 < args.length ? args[i + 1] : undefined;
    for (const name of names) {
      if (value.startsWith(name + '=')) return value.slice(name.length + 1);
    }
    if (VALUE_TAKING_FLAGS.has(value)) i += 1;
  }
  return undefined;
}

export function filterSnapshotLines(fullText, { grep = null, context = 0, offset = null, limit = null } = {}) {
  const text = typeof fullText === 'string' ? fullText : '';
  const allLines = text.length > 0 ? text.split('\n') : [];
  const rawGrep = typeof grep === 'string' ? grep.trim() : '';
  const hasGrep = rawGrep.length > 0;
  const hasSlice = (offset !== null && offset !== undefined) || (limit !== null && limit !== undefined);
  if (!hasGrep && !hasSlice) {
    return { snapshot: text, partial: false, total_lines: allLines.length };
  }

  let workingLines = allLines;
  const meta = { partial: true, full: false, total_lines: allLines.length };

  if (hasGrep) {
    const terms = rawGrep.toLowerCase().split(/\s+/).filter(Boolean);
    const hitIndices = [];
    const stack = [];
    for (let i = 0; i < allLines.length; i += 1) {
      const line = allLines[i];
      if (!line.trim()) continue;
      const indent = line.length - line.trimStart().length;
      while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
        stack.pop();
      }
      const lineLower = line.toLowerCase();
      const directHit = terms.every((term) => lineLower.includes(term));
      let contextHit = false;
      if (!directHit && terms.length > 1 && stack.length > 0 && terms.some((term) => lineLower.includes(term))) {
        const chainLower = stack.map((item) => item.text).join(' ') + ' ' + lineLower;
        contextHit = terms.every((term) => chainLower.includes(term));
      }
      if (directHit || contextHit) hitIndices.push(i);
      stack.push({ indent, text: lineLower });
    }
    const ctx = Math.max(0, Number.parseInt(String(context ?? 0), 10) || 0);
    const kept = [];
    if (hitIndices.length > 0) {
      const keepMask = new Uint8Array(allLines.length);
      for (const hit of hitIndices) {
        const lo = Math.max(0, hit - ctx);
        const hi = Math.min(allLines.length - 1, hit + ctx);
        for (let k = lo; k <= hi; k += 1) keepMask[k] = 1;
      }
      for (let k = 0; k < allLines.length; k += 1) {
        if (keepMask[k]) kept.push(allLines[k]);
      }
    }
    workingLines = kept;
    meta.matched_count = hitIndices.length;
    meta.grep = rawGrep;
  }

  if (hasSlice) {
    const basisTotal = workingLines.length;
    const start = Math.max(0, Number(offset) || 0);
    const count = Number(limit) > 0 ? Number(limit) : 50;
    const sliced = workingLines.slice(start, start + count);
    const hasMore = start + count < basisTotal;
    workingLines = sliced;
    meta.offset = start;
    meta.limit = count;
    meta.has_more = hasMore;
    meta.next_offset = hasMore ? start + count : null;
  }

  return { snapshot: workingLines.join('\n'), ...meta };
}

async function resolveSnapshotTarget(page, rawSelector) {
  if (rawSelector) return locator(page, rawSelector);
  const primary = locator(page, 'html > :is(body, frameset)');
  try {
    await primary.waitFor({ state: 'attached', timeout: 10000 });
    return primary;
  } catch (primaryErr) {
    const rootTarget = locator(page, ':root');
    const rootTag = await rootTarget
      .evaluate((el) => String(el?.tagName || '').toLowerCase())
      .catch(() => '');
    if (rootTag && rootTag !== 'html') return rootTarget;
    throw primaryErr;
  }
}

async function runWithDomNavigationFallback(page, actionFn) {
  try {
    return await actionFn();
  } catch (error) {
    if (String(error?.message || '').includes('waiting for scheduled navigations to finish')) {
      await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => undefined);
      return { navigationCommitted: true };
    }
    throw error;
  }
}

export function parseAriaSnapshotRefs(tree, { interactive = false } = {}) {
  const refs = {};
  const fallbackRefs = {};
  const lines = [];
  for (const line of String(tree || '').split('\n')) {
    const match = line.match(/^\s*- '?([\w-]+)(?: "((?:\\.|[^"\\])*)")?.*?\[ref=((?:f\d+)?e\d+)\]/);
    if (match) fallbackRefs[match[3]] = { role: match[1], name: (match[2] || '').replaceAll('\\"', '"') };
    if (
      interactive
      && !(/- '?(button|link|textbox|searchbox|combobox|checkbox|radio|menuitem\w*|option|tab|switch|slider|spinbutton|treeitem|listbox|iframe|alert|alertdialog|status|log)\b|\[cursor=pointer\]/.test(line))
    ) {
      continue;
    }
    if (match) refs[match[3]] = fallbackRefs[match[3]];
    lines.push(line);
  }
  const fullText = lines.length ? lines.join('\n') : String(tree || '');
  const effectiveRefs = lines.length ? refs : fallbackRefs;
  return { fullText, refs: effectiveRefs };
}

function snapshotDiagCursor(state) {
  const buf = state?.page && state?.diag?.get?.(state.page);
  if (!buf) return { responses: 0, downloads: 0, sinceTs: Date.now() };
  return {
    responses: Array.isArray(buf.responses) ? buf.responses.length : 0,
    downloads: Array.isArray(buf.downloads) ? buf.downloads.length : 0,
    sinceTs: Date.now(),
  };
}

async function collectDiagAnomalies(state, cursor) {
  const buf = state?.page && state?.diag?.get?.(state.page);
  const anomalies = [];
  let downloads = [];
  if (buf) {
    const newResponses = Array.isArray(buf.responses) ? buf.responses.slice(cursor.responses) : [];
    for (const r of newResponses) {
      const mime = String(r.contentType || '').toLowerCase().split(';', 1)[0].trim();
      const isDocOrFrame = r.resourceType === 'document' || r.resourceType === 'iframe';
      const isZero = r.contentLength !== null && String(r.contentLength).trim() === '0';
      const isNonHtmlDoc = isDocOrFrame && Boolean(mime) && mime !== 'text/html' && mime !== 'application/xhtml+xml' && mime !== 'text/plain';
      if (isDocOrFrame && (isZero || isNonHtmlDoc)) {
        anomalies.push({
          kind: isNonHtmlDoc ? 'non_html_document' : 'zero_byte_document',
          url: r.url,
          status: r.status,
          contentType: r.contentType,
          contentLength: r.contentLength,
          resourceType: r.resourceType,
        });
      }
    }
    downloads = Array.isArray(buf.downloads) ? buf.downloads.slice(cursor.downloads) : [];
  } else if (typeof state?.getDiag === 'function') {
    const diag = await state.getDiag({ recent: 20 }).catch(() => null);
    if (diag) {
      const since = (cursor?.sinceTs ?? 0) - 50;
      for (const a of diag.anomalies ?? []) {
        if ((a.kind === 'non_html_document' || a.kind === 'zero_byte_document') && (!a.ts || a.ts >= since)) {
          anomalies.push(a);
        }
      }
      for (const d of diag.downloads ?? []) {
        if (!d.ts || d.ts >= since) downloads.push(d);
      }
    }
  }
  if (!downloads.length && !anomalies.length) return null;
  return {
    ...(downloads.length ? { downloads } : {}),
    ...(anomalies.length ? { anomalies } : {}),
  };
}

async function captureSessionStorage(context, activePage) {
  const pages = [];
  if (activePage) pages.push(activePage);
  for (const p of context?.pages?.() ?? []) {
    if (p && p !== activePage) pages.push(p);
  }
  const map = {};
  for (const p of pages) {
    try {
      const captured = await p.evaluate(() => ({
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
        map[captured.origin] = {
          ...(map[captured.origin] || {}),
          ...Object.fromEntries(Object.entries(captured.items).map(([k, v]) => [String(k), String(v)])),
        };
      }
    } catch {
      // Ignore cross-origin / closed page errors.
    }
  }
  return Object.keys(map).length ? map : null;
}

async function snapshot(state, args) {
  const rawSelector = option(args, '-s', '--selector');
  const depth = option(args, '-d', '--depth');
  const grep = option(args, '--grep');
  const contextOpt = option(args, '--context', '-C');
  const offsetOpt = option(args, '--offset');
  const limitOpt = option(args, '--limit');
  // Chromium can commit navigation while a blocking script still holds the parser in <head>,
  // and standalone SVG/XML documents have a non-HTML :root element without <body>/<frameset>.
  const target = await resolveSnapshotTarget(state.page, rawSelector);
  let tree = await target.ariaSnapshot({ mode: 'ai', depth: depth ? Number(depth) : undefined });
  if (!rawSelector && !tree.trim()) {
    const hasAsyncWork = await state.page
      .evaluate(() => document.readyState !== 'complete' || document.querySelectorAll('script').length > 0)
      .catch(() => false);
    if (hasAsyncWork) {
      const deadline = Date.now() + 3000;
      while (!tree.trim() && Date.now() < deadline) {
        await state.page.waitForTimeout(100);
        tree = await target.ariaSnapshot({ mode: 'ai', depth: depth ? Number(depth) : undefined });
      }
    }
  }
  const interactive = args.includes('-i') || args.includes('--interactive');
  const { fullText, refs: effectiveRefs } = parseAriaSnapshotRefs(tree, { interactive });
  const hasFilter = grep !== undefined || offsetOpt !== undefined || limitOpt !== undefined;
  if (hasFilter) {
    const filtered = filterSnapshotLines(fullText, {
      grep: grep ?? null,
      context: contextOpt !== undefined ? Number(contextOpt) : 0,
      offset: offsetOpt !== undefined ? Number(offsetOpt) : null,
      limit: limitOpt !== undefined ? Number(limitOpt) : null,
    });
    state.lastSnapshot = fullText;
    return { origin: fromBrowserLoopbackUrl(state.page.url()), refs: effectiveRefs, ...filtered };
  }
  const hasSelector = Boolean(rawSelector);
  const forceFull = args.includes('--full') && !hasSelector;
  const unchanged = !forceFull && args.includes('--delta') && state.lastSnapshot === fullText;
  state.lastSnapshot = fullText;
  return {
    origin: fromBrowserLoopbackUrl(state.page.url()),
    refs: effectiveRefs,
    ...(unchanged
      ? { unchanged }
      : { snapshot: fullText, full: !hasSelector, ...(hasSelector ? { partial: true } : {}) }),
  };
}

async function tabCommand(state, command, value) {
  const { context, tabs } = state;
  if (command === 'new') {
    const page = await context.newPage();
    if (value) await page.goto(toBrowserLoopbackUrl(value), { waitUntil: 'domcontentloaded' });
  } else if (command && command !== 'list') {
    const target = command === 'close' || command === 'switch' ? value : command;
    const ids = await Promise.all(tabs.values());
    const page = target == null ? state.page : [...tabs.keys()][ids.includes(target) ? ids.indexOf(target) : Number(target)];
    if (!page) throw new Error('找不到指定标签页');
    if (command === 'close') {
      if (tabs.size <= 1) throw new Error('至少保留一个标签页，无法关闭最后一个标签页');
      await page.close();
    } else {
      await page.bringToFront();
      state.page = page;
    }
  }
  return { tabs: await Promise.all([...tabs].map(async ([page, id], index) => ({
    index, tabId: await id, targetId: await id, title: await page.title(), url: fromBrowserLoopbackUrl(page.url()), active: state.page === page,
  }))) };
}

async function screenshot(page, args) {
  const dir = option(args, '--screenshot-dir') || '.';
  const format = option(args, '--screenshot-format');
  const quality = option(args, '--screenshot-quality');
  const positional = args.filter((arg, i) => !arg.startsWith('-') && !['--screenshot-dir', '--screenshot-format', '--screenshot-quality'].includes(args[i - 1]));
  let path = positional.pop() || join(dir, 'capture');
  const type = format === 'jpeg' || /\.jpe?g$/i.test(path) ? 'jpeg' : 'png';
  if (!/\.(png|jpe?g)$/i.test(path)) path += '.' + type;
  const options = { path, type, scale: 'css', ...(quality && type === 'jpeg' ? { quality: Number(quality) } : {}) };
  if (positional.length) await locator(page, positional[0]).screenshot(options);
  else await page.screenshot({ ...options, fullPage: args.includes('--full') || args.includes('-f') });
  return { path };
}

export async function perform(state, { args, stdinText }) {
  const { page, context, dialog } = state;
  const [op, a, b, c] = args;
  if (op === 'tab') return tabCommand(state, a, b);
  if (op === 'dialog') {
    if (a === 'status') return dialog ? { hasDialog: true, type: dialog.type(), message: dialog.message() } : { hasDialog: false };
    if (!dialog) throw new Error('当前没有浏览器对话框');
    state.dialog = null;
    return a === 'accept' ? dialog.accept(b) : dialog.dismiss();
  }
  if (op === 'state' && a === 'save') {
    const captured = await context.storageState();
    const sessionStorageMap = await captureSessionStorage(context, page);
    if (sessionStorageMap) captured._session_storage = sessionStorageMap;
    const serialized = isManagedLoopbackBlocked() ? fromBrowserStorageState(captured) : captured;
    if (b) {
      writeFileSync(b, JSON.stringify(serialized, null, 2), 'utf8');
    }
    return { path: b };
  }
  if (op === 'get' && a === 'cdp-url') return { cdpUrl: state.cdpUrl };
  if (!page) throw new Error('请先打开页面');
  if (['open', 'navigate', 'goto', 'reload', 'back', 'forward'].includes(op)) {
    const diagCursor = snapshotDiagCursor(state);
    const options = { waitUntil: 'domcontentloaded' };
    const response = await ({
      reload: () => page.reload(options), back: () => page.goBack(options), forward: () => page.goForward(options),
    }[op] ?? (() => page.goto(toBrowserLoopbackUrl(a), options)))();
    if (response?.status() >= 500) throw new Error('主文档 HTTP ' + response.status() + ' ' + response.statusText() + '，请检查目标服务或网络');
    const diagDelta = await collectDiagAnomalies(state, diagCursor);
    return {
      url: fromBrowserLoopbackUrl(page.url()),
      title: await page.title(),
      status: response?.status(),
      ...(diagDelta ? { state_diff: diagDelta } : {}),
    };
  }
  if (op === 'eval') return capStringResult('result', await page.evaluate(stdinText ?? a));
  if (op === 'snapshot') return snapshot(state, args);
  if (op === 'screenshot') return screenshot(page, args.slice(1));
  if (op === 'set' && a === 'viewport') return page.setViewportSize({ width: Number(b), height: Number(c) });
  if (op === 'get' || op === 'is') {
    if (a === 'url') return { url: fromBrowserLoopbackUrl(page.url()) };
    if (a === 'title') return { title: await page.title() };
    const node = locator(page, b || 'body');
    if (a === 'attr' || a === 'attribute') return { [a]: await node.getAttribute(c) };
    if (a === 'value') {
      return { value: await node.evaluate(READ_SAFE_INPUT_VALUE_FN) };
    }
    const method = { text: 'innerText', html: 'innerHTML', box: 'boundingBox', count: 'count',
      visible: 'isVisible', enabled: 'isEnabled', checked: 'isChecked', editable: 'isEditable' }[a];
    if (method) {
      let value = await node[method]();
      if (a === 'text') {
        value = await node.evaluate(READ_FORM_CONTROL_VALUE_FN, value).catch(() => value);
      }
      return (a === 'text' || a === 'html') ? capStringResult(a, value) : { [a]: value };
    }
  }
  if (op === 'wait') {
    if (/^\d+$/.test(a)) return page.waitForTimeout(Number(a));
    if (a === '--load') return page.waitForLoadState(b);
    if (a === '--url') return page.waitForURL(typeof b === 'string' ? toBrowserLoopbackUrl(b) : b);
    if (a === '--text') return page.getByText(b).first().waitFor();
    return locator(page, a).waitFor();
  }
  if (op === 'mouse' && a === 'move') return page.mouse.move(Number(b), Number(c));
  if (op === 'mouse' && ['up', 'down'].includes(a)) return page.mouse[a]();
  if (op === 'scroll') {
    const delta = Number(b || 500) * (['up', 'left'].includes(a) ? -1 : 1);
    return ['up', 'down'].includes(a) ? page.mouse.wheel(0, delta) : page.mouse.wheel(delta, 0);
  }
  if (op === 'press') {
    return runWithDomNavigationFallback(page, () => (b ? locator(page, a).press(b) : page.keyboard.press(a)));
  }
  if (['click', 'dblclick'].includes(op)) {
    const diagCursor = snapshotDiagCursor(state);
    const beforeUrl = fromBrowserLoopbackUrl(page.url());
    const beforeFrames = page.frames().length;
    const countModals = async () => page.evaluate(() => {
      const sel = '[role="dialog"],[aria-modal="true"],dialog[open],.layui-layer,.el-dialog,.ant-modal,.modal.show';
      let count = 0;
      for (const el of document.querySelectorAll(sel)) {
        if (el.getClientRects().length > 0) count += 1;
      }
      return count;
    }).catch(() => 0);
    const beforeModals = await countModals();
    const targetLoc = locator(page, a);
    let occludedBy = null;
    try {
      occludedBy = await targetLoc.first().evaluate((el) => {
        const doc = el.ownerDocument;
        const win = doc?.defaultView;
        if (!win || typeof doc.elementFromPoint !== 'function') return null;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        if (cx < 0 || cy < 0 || cx >= win.innerWidth || cy >= win.innerHeight) return null;
        const hit = doc.elementFromPoint(cx, cy);
        if (!hit || hit === el || el.contains(hit) || hit.contains(el)) return null;
        const fixedHost = hit.closest?.('.layui-table-fixed-r,.layui-table-fixed-l,.el-table__fixed-right,.el-table__fixed,.ant-table-cell-fix-right,.ant-table-cell-fix-left');
        const target = fixedHost || hit;
        const cls = typeof target.className === 'string' && target.className.trim()
          ? '.' + target.className.trim().split(/\s+/).slice(0, 2).join('.')
          : '';
        return (target.tagName || '').toLowerCase() + (target.id ? '#' + target.id : '') + cls;
      }).catch(() => null);
    } catch { occludedBy = null; }
    const clickRes = await runWithDomNavigationFallback(page, () => targetLoc[op]());
    const afterUrl = fromBrowserLoopbackUrl(page.url());
    const afterFrames = page.frames().length;
    const afterModals = await countModals();
    const diagDelta = await collectDiagAnomalies(state, diagCursor);
    return {
      ...(clickRes && typeof clickRes === 'object' ? clickRes : {}),
      state_diff: {
        url_changed: afterUrl !== beforeUrl,
        frame_count: afterFrames,
        frame_count_changed: afterFrames !== beforeFrames,
        dialog_opened: afterModals > beforeModals,
        modal_detected: afterModals > 0,
        ...(occludedBy ? { occluded_by: occludedBy } : {}),
        ...(diagDelta || {}),
      },
    };
  }
  if (['hover', 'check', 'uncheck', 'focus'].includes(op)) {
    return locator(page, a)[op]();
  }
  if (op === 'scrollintoview') return locator(page, a).scrollIntoViewIfNeeded();
  if (op === 'fill') return locator(page, a).fill(b);
  if (op === 'type') return locator(page, a).pressSequentially(b);
  if (op === 'select') return { values: await locator(page, a).selectOption(args.slice(2)) };
  if (op === 'upload') return locator(page, a).setInputFiles(args.slice(2));
  if (op === 'drag') {
    await dragBetween(page, locator(page, a), locator(page, b));
    return { dragged: true };
  }
  throw new Error('不支持的浏览器命令：' + op);
}
