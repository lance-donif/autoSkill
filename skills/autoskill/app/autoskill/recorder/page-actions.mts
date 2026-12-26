import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserContext, Dialog, Locator, Page } from 'playwright-core';
import {
  fromBrowserLoopbackUrl,
  fromBrowserStorageState,
  isManagedLoopbackBlocked,
  toBrowserLoopbackUrl,
} from '../browser-config.mts';
import {
  AT_REF_RE,
  BARE_REF_RE,
  READ_FORM_CONTROL_VALUE_FN,
  READ_SAFE_INPUT_VALUE_FN,
  isSensitiveInputSpec,
  normalizeAgentSelectorChain,
  splitSelectorChain,
} from '../core/target-semantics.mts';
import { dragBetween } from '../replay/drag.mts';

export const MAX_RAW_OUTPUT_CHARS = 16_000;

interface DiagResponseEntry {
  url?: string;
  status?: number;
  contentType?: string;
  contentLength?: string | number | null;
  resourceType?: string;
  ts?: number;
}

interface DiagAnomalyEntry extends DiagResponseEntry {
  kind: string;
}

interface DiagDownloadEntry {
  ts?: number;
  [key: string]: unknown;
}

interface DiagBuffer {
  responses: DiagResponseEntry[];
  downloads: DiagDownloadEntry[];
  responsesSeq?: number;
  responsesDropped?: number;
  downloadsSeq?: number;
  downloadsDropped?: number;
}

export interface ControllerDiagState {
  page?: Page | null;
  context: BrowserContext;
  dialog: Dialog | null;
  tabs: Map<Page, Promise<string | null>>;
  diag?: WeakMap<Page, DiagBuffer>;
  cdpUrl?: string;
  lastSnapshot?: string;
  getDiag?: (opts: { recent: number }) => Promise<{ anomalies?: DiagAnomalyEntry[]; downloads?: DiagDownloadEntry[] }>;
}

interface SnapshotFilterOptions {
  grep?: string | null;
  context?: number;
  offset?: number | null;
  limit?: number | null;
}

interface SnapshotFilterMeta {
  partial: boolean;
  full?: boolean;
  total_lines: number;
  matched_count?: number;
  grep?: string;
  offset?: number;
  limit?: number;
  has_more?: boolean;
  next_offset?: number | null;
}

interface DiagCursor {
  responses: number;
  downloads: number;
  sinceTs: number;
}

export function capStringResult(key: string, value: unknown, maxChars = MAX_RAW_OUTPUT_CHARS): Record<string, unknown> {
  if (typeof value === 'string' && value.length > maxChars) {
    return { [key]: value.slice(0, maxChars), truncated: true, total_chars: value.length };
  }
  return { [key]: value };
}

function locator(page: Page, token: string): Locator {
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
  if (splitSelectorChain(trimmed).length > 1) {
    return page.locator(normalizeAgentSelectorChain(trimmed));
  }
  if (token.startsWith('testid=')) return page.getByTestId(token.slice(7));
  if (token.startsWith('label=')) return page.getByLabel(token.slice(6));
  if (token.startsWith('placeholder=')) return page.getByPlaceholder(token.slice(12));
  return page.locator(token);
}

const VALUE_TAKING_FLAGS = new Set([
  '-s', '--selector', '-d', '--depth', '--grep', '--context', '-C', '--offset', '--limit',
  '--screenshot-dir', '--screenshot-format', '--screenshot-quality',
]);

function option(args: readonly string[], ...names: string[]): string | undefined {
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

export function filterSnapshotLines(
  fullText: unknown,
  { grep = null, context = 0, offset = null, limit = null }: SnapshotFilterOptions = {},
): SnapshotFilterMeta & { snapshot: string } {
  const text = typeof fullText === 'string' ? fullText : '';
  const allLines = text.length > 0 ? text.split('\n') : [];
  const rawGrep = typeof grep === 'string' ? grep.trim() : '';
  const hasGrep = rawGrep.length > 0;
  const hasSlice = (offset !== null && offset !== undefined) || (limit !== null && limit !== undefined);
  if (!hasGrep && !hasSlice) {
    return { snapshot: text, partial: false, total_lines: allLines.length };
  }

  let workingLines = allLines;
  const meta: SnapshotFilterMeta = { partial: true, full: false, total_lines: allLines.length };

  if (hasGrep) {
    const branches = rawGrep
      .toLowerCase()
      .split('|')
      .map((branch) => branch.split(/\s+/).filter(Boolean))
      .filter((branch) => branch.length > 0);
    const hitIndices: number[] = [];
    if (branches.length > 0) {
      const stack: Array<{ indent: number; text: string }> = [];
      for (let i = 0; i < allLines.length; i += 1) {
        const line = allLines[i] ?? '';
        if (!line.trim()) continue;
        const indent = line.length - line.trimStart().length;
        while (stack.length > 0) {
          const top = stack[stack.length - 1];
          if (!top || top.indent < indent) break;
          stack.pop();
        }
        const lineLower = line.toLowerCase();
        const directHit = branches.some((branch) => branch.every((term) => lineLower.includes(term)));
        let contextHit = false;
        if (!directHit && stack.length > 0) {
          const chainLower = stack.map((item) => item.text).join(' ') + ' ' + lineLower;
          contextHit = branches.some(
            (branch) => branch.length > 1 && branch.some((term) => lineLower.includes(term)) && branch.every((term) => chainLower.includes(term)),
          );
        }
        if (directHit || contextHit) hitIndices.push(i);
        stack.push({ indent, text: lineLower });
      }
    }
    const ctx = Math.max(0, Number.parseInt(String(context ?? 0), 10) || 0);
    const kept: string[] = [];
    if (hitIndices.length > 0) {
      const keepMask = new Uint8Array(allLines.length);
      for (const hit of hitIndices) {
        const lo = Math.max(0, hit - ctx);
        const hi = Math.min(allLines.length - 1, hit + ctx);
        for (let k = lo; k <= hi; k += 1) {
          keepMask[k] = 1;
        }
      }
      for (let k = 0; k < allLines.length; k += 1) {
        if (keepMask[k]) kept.push(allLines[k] ?? '');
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

async function resolveSnapshotTarget(page: Page, rawSelector?: string): Promise<Locator> {
  if (rawSelector) return locator(page, rawSelector);
  const primary = locator(page, 'html > :is(body, frameset)');
  try {
    await primary.waitFor({ state: 'attached', timeout: 10000 });
    return primary;
  } catch (primaryErr) {
    const rootTarget = locator(page, ':root');
    const rootTag = await rootTarget
      .evaluate((el) => String((el as { tagName?: string } | null)?.tagName || '').toLowerCase())
      .catch(() => '');
    if (rootTag && rootTag !== 'html') return rootTarget;
    throw primaryErr;
  }
}

async function runWithDomNavigationFallback<T>(page: Page, actionFn: () => Promise<T>): Promise<T | { navigationCommitted: true }> {
  try {
    return await actionFn();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('waiting for scheduled navigations to finish')) {
      await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => undefined);
      return { navigationCommitted: true };
    }
    throw error;
  }
}

export interface BlockingOverlayButton {
  text: string;
  selector: string;
}

export interface BlockingOverlay {
  selector: string;
  title: string;
  text: string;
  buttons: BlockingOverlayButton[];
}

export function parseAriaSnapshotRefs(tree: unknown, { interactive = false } = {}) {
  const refs: Record<string, { role: string; name: string }> = {};
  const fallbackRefs: Record<string, { role: string; name: string }> = {};
  const lines: string[] = [];
  let dialogIndent: number | null = null;
  for (const line of String(tree || '').split('\n')) {
    const match = line.match(/^\s*- '?([\w-]+)(?: "((?:\\.|[^"\\])*)")?.*?\[ref=((?:f\d+)?e\d+)\]/);
    if (match && match[3] && match[1]) {
      fallbackRefs[match[3]] = { role: match[1], name: (match[2] || '').replaceAll('\\"', '"') };
    }
    if (interactive) {
      const trimmed = line.trim();
      const indent = line.length - line.trimStart().length;
      let inDialogSubtree = false;
      if (trimmed) {
        if (dialogIndent !== null && indent <= dialogIndent) {
          dialogIndent = null;
        }
        if (dialogIndent !== null && indent > dialogIndent) {
          inDialogSubtree = true;
        } else if (/^\s*- '?(?:dialog|alertdialog)\b/.test(line)) {
          dialogIndent = indent;
          inDialogSubtree = true;
        }
      }
      const isInteractiveLine = /- '?(button|link|textbox|searchbox|combobox|checkbox|radio|menuitem\w*|option|tab|switch|slider|spinbutton|treeitem|listbox|iframe|dialog|alert|alertdialog|status|log)\b|\[cursor=pointer\]/.test(line);
      if (!inDialogSubtree && !isInteractiveLine) {
        continue;
      }
    }
    if (match && match[3]) {
      const entry = fallbackRefs[match[3]];
      if (entry) refs[match[3]] = entry;
    }
    lines.push(line);
  }
  const fullText = lines.length ? lines.join('\n') : String(tree || '');
  const effectiveRefs = lines.length ? refs : fallbackRefs;
  return { fullText, refs: effectiveRefs };
}

async function detectBlockingOverlays(page: Page): Promise<BlockingOverlay[]> {
  if (!page || typeof page.evaluate !== 'function') return [];
  return page.evaluate((): BlockingOverlay[] => {
    interface OverlayEl {
      nodeType: number;
      tagName: string;
      localName?: string;
      id?: string;
      className?: string;
      textContent: string | null;
      innerText?: string;
      parentElement: OverlayEl | null;
      children?: ArrayLike<OverlayEl>;
      getAttribute(name: string): string | null;
      getClientRects(): ArrayLike<unknown>;
      getBoundingClientRect(): { width: number; height: number };
      querySelector(selector: string): OverlayEl | null;
      querySelectorAll(selector: string): ArrayLike<OverlayEl>;
    }
    const g = globalThis as unknown as {
      document: {
        body?: OverlayEl | null;
        querySelectorAll(selector: string): ArrayLike<OverlayEl>;
      };
      window: {
        CSS?: { escape?: (s: string) => string };
        getComputedStyle(el: OverlayEl): { display: string; visibility: string; opacity: string };
      };
    };
    const norm = (v: unknown): string => String(v || '').replace(/\s+/g, ' ').trim();
    const esc = (s: string): string => (g.window.CSS?.escape ? g.window.CSS.escape(s) : String(s).replace(/([^\w-])/g, '\\$1'));
    const isVis = (el: OverlayEl | null | undefined): el is OverlayEl => {
      if (!el || el.nodeType !== 1 || !el.getClientRects().length) return false;
      const st = g.window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number.parseFloat(st.opacity || '1') <= 0) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const cssSel = (el: OverlayEl): string => {
      const testid = el.getAttribute('data-testid');
      if (testid) return `[data-testid="${esc(testid)}"]`;
      if (el.id) {
        const idSel = `#${esc(el.id)}`;
        try {
          if (g.document.querySelectorAll(idSel).length === 1) return idSel;
        } catch { /* ignore */ }
      }
      const tag = (el.localName || el.tagName || '').toLowerCase();
      const cls = typeof el.className === 'string' && el.className.trim()
        ? '.' + el.className.trim().split(/\s+/).slice(0, 2).map(esc).join('.')
        : '';
      if (tag || cls) {
        const candidate = `${tag}${cls}`;
        try {
          if (g.document.querySelectorAll(candidate).length === 1) return candidate;
        } catch { /* ignore */ }
      }
      const parts: string[] = [];
      let cur: OverlayEl | null = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && cur !== g.document.body && depth < 5) {
        const curTag = (cur.localName || cur.tagName || '').toLowerCase();
        const parent: OverlayEl | null = cur.parentElement;
        if (!parent) {
          parts.unshift(curTag);
          break;
        }
        const siblings = Array.from(parent.children || []).filter((c) => c.tagName === cur?.tagName);
        const idx = siblings.indexOf(cur) + 1;
        parts.unshift(siblings.length > 1 ? `${curTag}:nth-of-type(${idx})` : curTag);
        cur = parent;
        depth += 1;
      }
      return parts.join(' > ');
    };

    const modalSel = '[role="dialog"],[aria-modal="true"],dialog[open],.layui-layer-dialog:not(.layui-layer-msg),.layui-layer-page,.layui-layer-iframe,.el-dialog,.el-message-box,.ant-modal,.modal.show';
    const titleSel = '.layui-layer-title,.el-message-box__title,.el-dialog__title,.ant-modal-title,[role="heading"],h1,h2,h3,h4';
    const btnSel = '.layui-layer-btn a,.el-message-box__btns button,.el-dialog__footer button,.ant-modal-footer button,button,[role="button"],a:not([href])';
    const overlays: BlockingOverlay[] = [];
    for (const el of Array.from(g.document.querySelectorAll(modalSel))) {
      if (overlays.length >= 5) break;
      if (!isVis(el)) continue;
      const titleEl = el.querySelector(titleSel);
      const title = norm(titleEl?.textContent || el.getAttribute('aria-label') || '').slice(0, 80);
      const text = norm(el.innerText || el.textContent || '').slice(0, 160);
      const buttons: BlockingOverlayButton[] = [];
      for (const btn of Array.from(el.querySelectorAll(btnSel))) {
        if (!isVis(btn)) continue;
        const btnText = norm(btn.innerText || btn.textContent || btn.getAttribute('aria-label') || btn.getAttribute('title') || '').slice(0, 40);
        buttons.push({ text: btnText, selector: cssSel(btn) });
      }
      overlays.push({ selector: cssSel(el), title, text, buttons });
    }
    return overlays;
  }).catch(() => []);
}

function snapshotDiagCursor(state: ControllerDiagState): DiagCursor {
  const buf = state?.page && state?.diag?.get?.(state.page);
  if (!buf) return { responses: 0, downloads: 0, sinceTs: Date.now() };
  const respList = Array.isArray(buf.responses) ? buf.responses : [];
  const dlList = Array.isArray(buf.downloads) ? buf.downloads : [];
  return {
    responses: Number.isInteger(buf.responsesSeq) ? (buf.responsesSeq as number) : respList.length + (buf.responsesDropped ?? 0),
    downloads: Number.isInteger(buf.downloadsSeq) ? (buf.downloadsSeq as number) : dlList.length + (buf.downloadsDropped ?? 0),
    sinceTs: Date.now(),
  };
}

async function collectDiagAnomalies(state: ControllerDiagState, cursor: DiagCursor) {
  const buf = state?.page && state?.diag?.get?.(state.page);
  const anomalies: DiagAnomalyEntry[] = [];
  let downloads: DiagDownloadEntry[] = [];
  if (buf) {
    const respList = Array.isArray(buf.responses) ? buf.responses : [];
    const respDropped = Number.isInteger(buf.responsesDropped)
      ? (buf.responsesDropped as number)
      : (Number.isInteger(buf.responsesSeq) ? Math.max(0, (buf.responsesSeq as number) - respList.length) : 0);
    const respStart = Math.max(0, cursor.responses - respDropped);
    const newResponses = respList.slice(respStart);
    for (const r of newResponses) {
      const mime = (String(r.contentType || '').toLowerCase().split(';', 1)[0] ?? '').trim();
      const isDocOrFrame = r.resourceType === 'document' || r.resourceType === 'iframe';
      const isZero = r.contentLength !== null && r.contentLength !== undefined && String(r.contentLength).trim() === '0';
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
    const dlList = Array.isArray(buf.downloads) ? buf.downloads : [];
    const dlDropped = Number.isInteger(buf.downloadsDropped)
      ? (buf.downloadsDropped as number)
      : (Number.isInteger(buf.downloadsSeq) ? Math.max(0, (buf.downloadsSeq as number) - dlList.length) : 0);
    const dlStart = Math.max(0, cursor.downloads - dlDropped);
    downloads = dlList.slice(dlStart);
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

async function captureSessionStorage(context: BrowserContext, activePage: Page | null | undefined): Promise<Record<string, Record<string, string>> | null> {
  const pages: Page[] = [];
  if (activePage) pages.push(activePage);
  for (const p of context?.pages?.() ?? []) {
    if (p && p !== activePage) pages.push(p);
  }
  const map: Record<string, Record<string, string>> = {};
  for (const p of pages) {
    try {
      const captured = await p.evaluate(() => {
        const win = (globalThis as unknown as {
          location: { origin: string };
          sessionStorage: Record<string, unknown>;
        });
        return {
          origin: win.location.origin,
          items: Object.fromEntries(Object.entries(win.sessionStorage)),
        };
      });
      if (
        captured
        && typeof captured.origin === 'string'
        && /^https?:\/\//i.test(captured.origin)
        && captured.items
        && typeof captured.items === 'object'
        && Object.keys(captured.items).length
      ) {
        map[captured.origin] = {
          ...map[captured.origin],
          ...Object.fromEntries(Object.entries(captured.items).map(([k, v]) => [String(k), String(v)])),
        };
      }
    } catch {
      // Ignore cross-origin / closed page errors.
    }
  }
  return Object.keys(map).length ? map : null;
}

async function snapshot(state: ControllerDiagState, args: readonly string[]) {
  const page = state.page!;
  const rawSelector = option(args, '-s', '--selector');
  const depth = option(args, '-d', '--depth');
  const grep = option(args, '--grep');
  const contextOpt = option(args, '--context', '-C');
  const offsetOpt = option(args, '--offset');
  const limitOpt = option(args, '--limit');
  // Chromium can commit navigation while a blocking script still holds the parser in <head>,
  // and standalone SVG/XML documents have a non-HTML :root element without <body>/<frameset>.
  const target = await resolveSnapshotTarget(page, rawSelector);
  let tree = await target.ariaSnapshot({ mode: 'ai', depth: depth ? Number(depth) : undefined } as Parameters<Locator['ariaSnapshot']>[0]);
  if (!rawSelector && !tree.trim()) {
    const hasAsyncWork = await page
      .evaluate(() => {
        const doc = (globalThis as unknown as {
          document: { readyState: string; querySelectorAll: (s: string) => ArrayLike<unknown> };
        }).document;
        return doc.readyState !== 'complete' || doc.querySelectorAll('script').length > 0;
      })
      .catch(() => false);
    if (hasAsyncWork) {
      const deadline = Date.now() + 3000;
      while (!tree.trim() && Date.now() < deadline) {
        await page.waitForTimeout(100);
        tree = await target.ariaSnapshot({ mode: 'ai', depth: depth ? Number(depth) : undefined } as Parameters<Locator['ariaSnapshot']>[0]);
      }
    }
  }
  const interactive = args.includes('-i') || args.includes('--interactive');
  const { fullText, refs: effectiveRefs } = parseAriaSnapshotRefs(tree, { interactive });
  const blockingOverlays = !rawSelector ? await detectBlockingOverlays(page) : [];
  const overlayField = blockingOverlays.length > 0 ? { blocking_overlays: blockingOverlays } : {};
  const hasFilter = grep !== undefined || offsetOpt !== undefined || limitOpt !== undefined;
  if (hasFilter) {
    const filtered = filterSnapshotLines(fullText, {
      grep: grep ?? null,
      context: contextOpt !== undefined ? Number(contextOpt) : 0,
      offset: offsetOpt !== undefined ? Number(offsetOpt) : null,
      limit: limitOpt !== undefined ? Number(limitOpt) : null,
    });
    state.lastSnapshot = fullText;
    return { origin: fromBrowserLoopbackUrl(page.url()), refs: effectiveRefs, ...filtered, ...overlayField };
  }
  const hasSelector = Boolean(rawSelector);
  const forceFull = args.includes('--full') && !hasSelector;
  const unchanged = !forceFull && args.includes('--delta') && state.lastSnapshot === fullText;
  state.lastSnapshot = fullText;
  return {
    origin: fromBrowserLoopbackUrl(page.url()),
    refs: effectiveRefs,
    ...(unchanged
      ? { unchanged }
      : { snapshot: fullText, full: !hasSelector, ...(hasSelector ? { partial: true } : {}) }),
    ...overlayField,
  };
}

async function tabCommand(state: ControllerDiagState, command?: string, value?: string) {
  const { context, tabs } = state;
  if (command === 'new') {
    const page = await context.newPage();
    if (value) await page.goto(toBrowserLoopbackUrl(value), { waitUntil: 'domcontentloaded' });
  } else if (command && command !== 'list') {
    const target = command === 'close' || command === 'switch' ? value : command;
    const ids = await Promise.all(tabs.values());
    const idx = target == null
      ? -1
      : (ids.includes(target)
          ? ids.indexOf(target)
          : (/^\d+$/.test(target.trim()) ? Number.parseInt(target.trim(), 10) : -1));
    const page = target == null ? state.page : [...tabs.keys()][idx];
    if (!page) throw new Error('找不到指定标签页');
    if (command === 'close') {
      if (tabs.size <= 1) throw new Error('至少保留一个标签页，无法关闭最后一个标签页');
      await page.close();
    } else {
      await page.bringToFront();
      state.page = page;
    }
  }
  return { tabs: await Promise.all([...tabs].filter(([page]) => !page.isClosed()).map(async ([page, id], index) => ({
    index,
    tabId: await id,
    targetId: await id,
    title: await page.title().catch(() => ''),
    url: fromBrowserLoopbackUrl(page.url()),
    active: state.page === page,
  }))) };
}

async function screenshot(page: Page, args: readonly string[]) {
  const dir = option(args, '--screenshot-dir') || '.';
  const format = option(args, '--screenshot-format');
  const quality = option(args, '--screenshot-quality');
  const positional = args.filter((arg, i) => !arg.startsWith('-') && !['--screenshot-dir', '--screenshot-format', '--screenshot-quality'].includes(args[i - 1] ?? ''));
  let path = positional.pop() || join(dir, 'capture');
  const type: 'jpeg' | 'png' = format === 'jpeg' || /\.jpe?g$/i.test(path) ? 'jpeg' : 'png';
  if (!/\.(png|jpe?g)$/i.test(path)) path += '.' + type;
  const options = { path, type, scale: 'css' as const, ...(quality && type === 'jpeg' ? { quality: Number(quality) } : {}) };
  if (positional[0]) await locator(page, positional[0]).screenshot(options);
  else {
    await page.screenshot({ ...options, fullPage: args.includes('--full') || args.includes('-f') });
  }
  return { path };
}

export async function perform(
  state: ControllerDiagState,
  { args, stdinText }: { args: readonly string[]; stdinText?: string | null },
): Promise<unknown> {
  const { page, context, dialog } = state;
  const [op = '', a = '', b, c] = args;
  if (op === 'tab') return tabCommand(state, a || undefined, b);
  if (op === 'dialog') {
    if (dialog && page?.isClosed()) {
      state.dialog = null;
      if (a === 'status') return { hasDialog: false };
      throw new Error('当前没有浏览器对话框');
    }
    if (a === 'status') return dialog ? { hasDialog: true, type: dialog.type(), message: dialog.message() } : { hasDialog: false };
    if (!dialog) throw new Error('当前没有浏览器对话框');
    try {
      return await (a === 'accept'
        ? (b !== undefined
            ? dialog.accept(b)
            : (dialog.type() === 'prompt' ? dialog.accept(dialog.defaultValue()) : dialog.accept()))
        : dialog.dismiss());
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/No dialog is showing|Target page, context or browser has been closed|already handled/i.test(msg)) {
        throw new Error('当前原生对话框已关闭或已被处理（请重新触发对话框后再执行 accept/dismiss）');
      }
      throw error;
    } finally {
      if (state.dialog === dialog) state.dialog = null;
    }
  }
  if (op === 'state' && a === 'save') {
    const captured = (await context.storageState()) as Record<string, unknown>;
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
    const options = { waitUntil: 'domcontentloaded' as const };
    const response = await (
      op === 'reload' ? page.reload(options)
        : op === 'back' ? page.goBack(options)
          : op === 'forward' ? page.goForward(options)
            : page.goto(toBrowserLoopbackUrl(a), options)
    );
    if (response && response.status() >= 500) {
      throw new Error('主文档 HTTP ' + response.status() + ' ' + response.statusText() + '，请检查目标服务或网络');
    }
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
    if (a === 'attr' || a === 'attribute') return { [a]: await node.getAttribute(c ?? '') };
    if (a === 'value') {
      const value = await node.evaluate(READ_SAFE_INPUT_VALUE_FN as (el: unknown) => unknown);
      const meta = await node.evaluate((el: unknown) => {
        const elem = el as {
          tagName?: string;
          type?: string;
          value?: string;
          autocomplete?: string;
          getAttribute?: (name: string) => string | null;
        } | null;
        return {
          tagName: elem?.tagName ?? '',
          type: elem?.type ?? '',
          autocomplete: elem?.getAttribute?.('autocomplete') || elem?.autocomplete || '',
          hasValue: typeof elem?.value === 'string' && elem.value.length > 0,
        };
      }).catch(() => null);
      if (meta && isSensitiveInputSpec(meta)) {
        return {
          value: '',
          redacted: true,
          redaction_reason: 'sensitive_input_redacted',
          has_value: meta.hasValue,
          message: '密码/OTP/支付类输入框的值出于安全策略已脱敏为 ""；如需验证 reset/清空，请改用 has_value 或非敏感字段。',
        };
      }
      return { value };
    }
    if (a === 'text') {
      const raw = await node.innerText();
      const value = await node.evaluate(READ_FORM_CONTROL_VALUE_FN as (el: unknown, fallback: string) => unknown, raw).catch(() => raw);
      return capStringResult(a, value);
    }
    if (a === 'html') return capStringResult(a, await node.innerHTML());
    if (a === 'box') return { [a]: await node.boundingBox() };
    if (a === 'count') return { [a]: await node.count() };
    if (a === 'visible') return { [a]: await node.isVisible() };
    if (a === 'enabled') return { [a]: await node.isEnabled() };
    if (a === 'checked') return { [a]: await node.isChecked() };
    if (a === 'editable') return { [a]: await node.isEditable() };
  }
  if (op === 'wait') {
    if (/^\d+$/.test(a)) return page.waitForTimeout(Number(a));
    if (a === '--load') return page.waitForLoadState(b as 'load' | 'domcontentloaded' | 'networkidle' | undefined);
    if (a === '--url') return page.waitForURL(typeof b === 'string' ? toBrowserLoopbackUrl(b) : (b ?? ''));
    if (a === '--text') return page.getByText(b ?? '').first().waitFor();
    return locator(page, a).waitFor();
  }
  if (op === 'mouse' && a === 'move') return page.mouse.move(Number(b), Number(c));
  if (op === 'mouse' && a === 'up') return page.mouse.up();
  if (op === 'mouse' && a === 'down') return page.mouse.down();
  if (op === 'scroll') {
    const delta = Number(b || 500) * (['up', 'left'].includes(a) ? -1 : 1);
    return ['up', 'down'].includes(a) ? page.mouse.wheel(0, delta) : page.mouse.wheel(delta, 0);
  }
  if (op === 'press') {
    return runWithDomNavigationFallback(page, () => (b ? locator(page, a).press(b) : page.keyboard.press(a)));
  }
  if (op === 'click' || op === 'dblclick') {
    const diagCursor = snapshotDiagCursor(state);
    const beforeUrl = fromBrowserLoopbackUrl(page.url());
    const beforeFrames = page.frames().length;
    const countModals = async () => page.evaluate(() => {
      const doc = (globalThis as unknown as {
        document: { querySelectorAll: (s: string) => ArrayLike<{ getClientRects: () => ArrayLike<unknown> }> };
      }).document;
      const sel = '[role="dialog"],[aria-modal="true"],dialog[open],.layui-layer,.el-dialog,.ant-modal,.modal.show';
      let count = 0;
      for (const el of Array.from(doc.querySelectorAll(sel))) {
        if (el.getClientRects().length > 0) count += 1;
      }
      return count;
    }).catch(() => 0);
    const beforeModals = await countModals();
    const targetLoc = locator(page, a);
    let occludedBy: string | null = null;
    try {
      occludedBy = await targetLoc.first().evaluate((rawEl) => {
        interface HitEl {
          tagName?: string;
          id?: string;
          className?: string;
          contains: (other: HitEl) => boolean;
          closest?: (sel: string) => HitEl | null;
          getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
          ownerDocument?: {
            defaultView?: { innerWidth: number; innerHeight: number } | null;
            elementFromPoint?: (x: number, y: number) => HitEl | null;
          } | null;
        }
        const el = rawEl as unknown as HitEl;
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
    const clickRes = await runWithDomNavigationFallback(page, () => (op === 'click' ? targetLoc.click() : targetLoc.dblclick()));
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
        ...diagDelta,
      },
    };
  }
  if (op === 'hover') return locator(page, a).hover();
  if (op === 'check') return locator(page, a).check();
  if (op === 'uncheck') return locator(page, a).uncheck();
  if (op === 'focus') return locator(page, a).focus();
  if (op === 'scrollintoview') return locator(page, a).scrollIntoViewIfNeeded();
  if (op === 'fill') return locator(page, a).fill(b ?? '');
  if (op === 'type') return locator(page, a).pressSequentially(b ?? '');
  if (op === 'select') return { values: await locator(page, a).selectOption(args.slice(2)) };
  if (op === 'upload') return locator(page, a).setInputFiles(args.slice(2));
  if (op === 'drag') {
    await dragBetween(
      page,
      locator(page, a) as unknown as Parameters<typeof dragBetween>[1],
      locator(page, b ?? '') as unknown as Parameters<typeof dragBetween>[2],
    );
    return { dragged: true };
  }
  if (op === 'frame') {
    throw new Error('不支持独立的 frame 切换命令：autoSkill 通过 snapshot 跨 iframe 生成 @编号，或直接传目标选择器由框架按 frame 路径定位，无需手动切换 frame');
  }
  throw new Error('不支持的浏览器命令：' + op);
}
