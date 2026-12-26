// Concurrent real-browser batch page scanner & page interaction profile extractor.
// Discovers controls (including frameset/iframe and 2-level open Shadow DOM), form workflows,
// initial baseline headings, static/blank display anchors, and same-origin entry links.

import { existsSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import type { Browser, BrowserContext, Dialog } from 'playwright-core';
import {
  chrome,
  fromBrowserLoopbackUrl,
  missingChromeMessage,
  QUIET_CHROME_ARGS,
  toBrowserLoopbackUrl,
  toBrowserStorageState,
} from '../browser-config.mts';
import { sameOriginOrHttpsUpgrade } from '../core/url.mts';
import { init, transaction, withConnection } from '../database.mts';
import { ExplorationFrontier, type FrontierEntry } from '../exploration/frontier.mts';
import { shortSha256 } from '../files.mts';
import { workspace } from '../paths.mts';
import * as projects from '../projects.mts';
import { buildDiscoveryScript, CLOSED_SHADOW_INIT_JS } from '../recorder/dom-discover.mts';
import * as ir from '../replay/ir.mts';
import * as sessions from '../sessions.mts';
import { parseInventoryJson } from './catalog.mts';
import { ingestDiscovery } from './collector.mts';
import { canonicalizeFeatureId, canonicalizePageId, normalizeRoutePattern } from './deduplicate.mts';
import { analyzeHtmlAst } from './html-ast-analyzer.mts';
import type { HtmlAstAnalysis } from './html-ast-analyzer.mts';
import { derivePageRiskProfile, summarizeBatchRiskProfiles } from './risk-profile.mts';
import type { PageRiskProfile } from './risk-profile.mts';
import { NODE_KINDS, isAuthRoutePattern, type EntryAction, type NodeKind } from './state-tree.mts';

type DbRow = Record<string, unknown>;

interface SqliteStatement {
  get(...params: unknown[]): DbRow | undefined;
  all(...params: unknown[]): DbRow[];
  run(...params: unknown[]): unknown;
}

interface SqliteConnectionLike {
  prepare(sql: string): SqliteStatement;
}

interface DomOptionLike {
  value?: string;
  label?: string;
  textContent?: string | null;
}

interface DomElementLike {
  nodeType?: number;
  localName: string;
  tagName: string;
  id: string;
  textContent: string | null;
  value?: string;
  disabled?: boolean;
  readOnly?: boolean;
  required?: boolean;
  checked?: boolean;
  multiple?: boolean;
  maxLength?: number;
  hidden?: boolean;
  children?: ArrayLike<DomElementLike>;
  parentElement?: DomElementLike | null;
  labels?: ArrayLike<{ textContent: string | null }>;
  options?: ArrayLike<DomOptionLike>;
  shadowRoot?: DomRootLike | null;
  contentDocument?: DomDocumentLike | null;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  getRootNode?(): DomRootLike | null;
  closest?(selector: string): DomElementLike | null;
  querySelector?(selector: string): DomElementLike | null;
  querySelectorAll?(selector: string): ArrayLike<DomElementLike> & Iterable<DomElementLike>;
  getClientRects?(): ArrayLike<unknown>;
}

interface DomRootLike {
  URL?: string;
  querySelector?(selector: string): DomElementLike | null;
  querySelectorAll?(selector: string): ArrayLike<DomElementLike> & Iterable<DomElementLike>;
}

interface DomDocumentLike extends DomRootLike {
  documentElement?: DomElementLike | null;
  body?: DomElementLike | null;
}

interface DomWindowLike {
  CSS?: { escape?: (value: string) => string };
  location: { origin: string; href: string };
  document: DomDocumentLike;
  getComputedStyle(el: DomElementLike): { display: string; visibility: string };
}

interface ScanControlLike {
  feature_id?: string;
  role?: string;
  tag?: string;
  href?: string;
  label?: string;
  name?: string;
  field?: string;
  selector?: string;
  in_global_nav?: boolean;
  frame_selector?: string;
  shadow_path?: string[];
  drop_target_selector?: string;
  [key: string]: unknown;
}

interface ScanFormField {
  selector: string;
  tag: string;
  type: string;
  name: string;
  label: string;
  default_value: boolean | string;
  required: boolean;
  disabled: boolean;
  readonly: boolean;
  maxlength?: number;
  min?: string;
  max?: string;
  options?: Array<{ value: string; label: string }>;
}

interface ScanFormSummary {
  form_selector: string;
  method: string;
  action: string;
  fields: ScanFormField[];
  submit_selector: string;
  submit_label: string;
  frame: string;
}

interface ScanDisplayAnchors {
  headings?: Array<{ selector: string; text: string; in_shadow?: boolean; frame?: string }>;
  table_cells?: Array<{ selector: string; text: string }>;
  images_with_alt?: Array<{ selector: string; alt: string }>;
  graphics?: Array<{ selector: string; tag: string }>;
  paragraphs?: Array<{ selector: string; text: string }>;
  empty_document?: boolean;
  [key: string]: unknown;
}

interface ScanFrameEntry {
  selector: string;
  tag: string;
  name: string;
  src: string;
  has_forms: boolean;
  has_controls: boolean;
}

interface OnloadDialogEntry {
  type: string;
  message: string;
}

interface StructInfoResult {
  root_tag: string;
  has_frameset?: boolean;
  empty_document: boolean;
  body_sample?: string;
  body_fingerprint_text?: string;
  body_text_len?: number;
  active_frame_url?: string;
  baseline_headings: Array<{ selector: string; text: string; in_shadow?: boolean; frame?: string }>;
  baseline_button_labels: string[];
  forms: ScanFormSummary[];
  extra_controls: ScanControlLike[];
  frames: ScanFrameEntry[];
  display_anchors: ScanDisplayAnchors;
  risk_signals?: Record<string, unknown>;
  same_origin_links: string[];
  external_links?: string[];
  closed_shadow_hosts?: Array<{ tag?: string; id?: string; selector?: string }>;
  html_ast?: HtmlAstAnalysis;
  [key: string]: unknown;
}

interface RawDiscoveryPayload {
  title?: string;
  visible_controls?: ScanControlLike[];
  file_inputs?: ScanControlLike[];
  tabs_and_menus?: ScanControlLike[];
  dialogs?: unknown[];
  iframes?: unknown[];
  shadow_roots?: number;
}

interface ProbedTabEntry {
  label: string;
  selector: string;
  body_text_hash: string;
}

interface DiscoveryPagePayload {
  url: string;
  title: string;
  module: string;
  node_kind?: NodeKind;
  parent_page_id?: string;
  active_tab?: string;
  entry_actions?: EntryAction[];
  visible_controls: ScanControlLike[];
  file_inputs: ScanControlLike[];
  tabs_and_menus: ScanControlLike[];
  dialogs: unknown[];
  iframes: unknown[];
  shadow_roots: number;
  closed_shadow_hosts?: Array<{ tag?: string; id?: string; selector?: string }>;
}

interface ScanOkResult {
  ok: true;
  url: string;
  requested_url: string;
  resolved_url: string;
  body_text_hash: string;
  body_text_len: number;
  route: string;
  http_status: number;
  title: string;
  module: string;
  interaction_profile: string;
  risk_profile: PageRiskProfile;
  onload_dialogs: OnloadDialogEntry[];
  struct_info: StructInfoResult;
  probed_tabs?: ProbedTabEntry[];
  discovery_page: DiscoveryPagePayload;
}

interface ScanErrorResult {
  ok: false;
  url: string;
  landed_url: string;
  http_status: number;
  error: string;
}

type ScanResult = ScanOkResult | ScanErrorResult;

interface NormalizedEntryPath {
  origin: string;
  pathname: string;
  fullUrl: string;
}

interface ScanSingleOptions {
  moduleName?: string;
  timeoutMs?: number;
}

export interface EntryStatusRecord {
  status: 'scanned' | 'unreachable' | 'error' | 'external' | 'duplicate';
  http_status?: number;
  reason?: string;
  duplicate_of?: string;
  checked_at: string;
}

interface LedgerErrorInput {
  url: string;
  http_status?: number;
  error?: string;
}

interface LedgerDuplicateInput {
  requested_url: string;
  duplicate_of: string;
  reason?: string;
}

interface LedgerOptions {
  root?: string;
  scannedUrls?: string[];
  externalLinks?: string[];
  errorResults?: LedgerErrorInput[];
  duplicateResults?: LedgerDuplicateInput[];
}

interface EntryLedger {
  origin?: string;
  entries?: Record<string, string>;
  scanned?: Record<string, boolean>;
  statuses?: Record<string, EntryStatusRecord>;
  external_links?: string[];
}

interface ScanUrlsOptions {
  root?: string;
  baseUrl?: string;
  storageState?: unknown;
  platformId?: string;
  environmentId?: string;
  accountId?: string;
  ignoreHTTPSErrors?: boolean;
  insecureTls?: boolean;
  concurrency?: number;
  module?: string;
  timeoutMs?: number;
  source?: string;
  recursive?: boolean;
  maxPages?: number;
  max_pages?: number;
  maxDepth?: number;
  max_depth?: number;
  scopeMode?: 'same_origin' | 'vertical';
  scope_mode?: 'same_origin' | 'vertical';
}

const SCANNER_IDLE_MS = 45_000;
let sharedBrowserPromise: Promise<Browser> | null = null;
let sharedBrowser: Browser | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let activeScans = 0;

function touchScannerIdle(): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (activeScans > 0 || !sharedBrowser) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (activeScans === 0 && sharedBrowser) {
      const closing = sharedBrowser;
      sharedBrowser = null;
      sharedBrowserPromise = null;
      closing.close().catch(() => { /* ignore shutdown error */ });
    }
  }, SCANNER_IDLE_MS);
  idleTimer.unref?.();
}

async function acquireScannerBrowser(): Promise<Browser> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (sharedBrowser?.isConnected()) return sharedBrowser;
  if (!sharedBrowserPromise) {
    const exe = chrome() || chrome({ bundled: true });
    if (!exe) throw new Error(missingChromeMessage());
    sharedBrowserPromise = chromium
      .launch({
        executablePath: exe,
        headless: true,
        args: [...QUIET_CHROME_ARGS, '--window-size=1920,1080'],
      })
      .then((browser) => {
        sharedBrowser = browser;
        browser.on('disconnected', () => {
          if (sharedBrowser === browser) {
            sharedBrowser = null;
            sharedBrowserPromise = null;
          }
        });
        return browser;
      })
      .catch((err: unknown) => {
        sharedBrowserPromise = null;
        throw err;
      });
  }
  return await sharedBrowserPromise;
}

export async function closeScannerBrowser(): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const closing = sharedBrowser;
  sharedBrowser = null;
  sharedBrowserPromise = null;
  if (closing) {
    await closing.close().catch(() => { /* ignore */ });
  }
}

function cleanStr(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function looksLikeScriptText(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  return /(?:^|\s)(?:function\s*\w*\s*\(|var\s+\w+\s*=|let\s+\w+\s*=|const\s+\w+\s*=|document\.(?:getElementById|querySelector|write)|window\.(?:location|onload|addEventListener)|console\.\w+\s*\(|=>\s*\{)/.test(s)
    && /[;{}()]/.test(s);
}

export { sameOriginOrHttpsUpgrade };

const TRACKING_QUERY_KEY_RE = /^(?:utm_[a-z0-9_]+|fbclid|gclid|msclkid|mc_cid|mc_eid|_ga|_gl)$/i;

function canonicalizeQueryString(searchParams: URLSearchParams): string {
  const kept = [...searchParams.entries()]
    .filter(([k]) => Boolean(k) && !TRACKING_QUERY_KEY_RE.test(k))
    .sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv));
  return kept.length ? `?${new URLSearchParams(kept).toString()}` : '';
}

function normalizeEntryPath(rawUrl: unknown, expectedOrigin = ''): NormalizedEntryPath | null {
  const text = cleanStr(rawUrl);
  if (!text || /^(?:javascript:|mailto:|tel:|data:|blob:|about:)/i.test(text)) return null;
  try {
    const parsed = expectedOrigin ? new URL(text, expectedOrigin) : new URL(text);
    if (!/^https?:$/i.test(parsed.protocol)) return null;
    if (expectedOrigin && !sameOriginOrHttpsUpgrade(parsed.origin, expectedOrigin)) return null;
    const query = canonicalizeQueryString(parsed.searchParams);
    const hashRoute = /^#!?\/[^#\s]*$/.test(parsed.hash || '') ? parsed.hash : '';
    const basePath = parsed.pathname || '/';
    const entryKey = `${basePath}${query}${hashRoute}`;
    return {
      origin: parsed.origin,
      pathname: entryKey,
      fullUrl: `${parsed.origin}${basePath}${query}${hashRoute}`,
    };
  } catch {
    return null;
  }
}

const PAGE_STRUCTURE_INSPECT_FN = (): StructInfoResult => {
  const win = globalThis as unknown as DomWindowLike;
  const doc = win.document;
  const loc = win.location;
  const getStyle = (el: DomElementLike): { display: string; visibility: string } => win.getComputedStyle(el);
  const norm = (s: unknown): string => String(s || '').replace(/\s+/g, ' ').trim();
  const esc = (s: string): string => (win.CSS?.escape ? win.CSS.escape(s) : String(s).replace(/([^\w-])/g, '\\$1'));

  const selectorOf = (el: DomElementLike | null | undefined): string => {
    if (el?.nodeType !== 1) return '';
    const tag = el.localName || el.tagName.toLowerCase();
    if (el.id) return `#${esc(el.id)}`;
    const testId = el.getAttribute('data-testid');
    if (testId) return `[data-testid="${testId.replace(/"/g, '\\"')}"]`;
    const name = el.getAttribute('name');
    if (name) {
      const root = el.getRootNode?.() || doc;
      const same = root.querySelectorAll ? root.querySelectorAll(`${tag}[name="${name.replace(/"/g, '\\"')}"]`) : [];
      if (same.length === 1) return `${tag}[name="${name.replace(/"/g, '\\"')}"]`;
    }
    const parent = el.parentElement;
    if (!parent) return tag;
    const siblings = Array.from(parent.children || []).filter((c) => c.localName === tag);
    if (siblings.length === 1) {
      const pSel = parent.id ? `#${esc(parent.id)}` : parent.localName;
      return `${pSel} > ${tag}`;
    }
    const idx = siblings.indexOf(el) + 1;
    return `${tag}:nth-of-type(${idx})`;
  };

  const baselineHeadings: Array<{ selector: string; text: string; in_shadow?: boolean; frame?: string }> = [];
  const baselineButtonLabels: string[] = [];
  const tableCells: Array<{ selector: string; text: string }> = [];
  const imagesWithAlt: Array<{ selector: string; alt: string }> = [];
  const graphics: Array<{ selector: string; tag: string }> = [];
  const paragraphs: Array<{ selector: string; text: string }> = [];
  const forms: ScanFormSummary[] = [];
  const extraControls: ScanControlLike[] = [];
  const sameOriginLinks: string[] = [];
  const externalLinks: string[] = [];
  const frameEntries: ScanFrameEntry[] = [];
  const disabledControls: Array<{ selector: string; tag: string; type: string; label: string; in_frame: boolean }> = [];
  let disabledOptionsCount = 0;
  const readonlyControls: Array<{ selector: string; tag: string; type: string; label: string }> = [];
  const validationRules: Array<{ selector: string; type: string; label: string; rule: string }> = [];
  const dialogTriggers: Array<{ selector: string; label: string }> = [];
  let hasAlertDialog = false;
  let hasConfirmDialog = false;
  let hasPromptDialog = false;
  let hasAsyncTimers = false;
  let hasDynamicDom = false;
  const hiddenControls: string[] = [];
  let fileInputsCount = 0;
  const compositeControls: string[] = [];
  const tableSelectors: string[] = [];
  let tableCount = 0;
  let tableHasSpan = false;
  let tableHasHiddenText = false;
  const origin = loc.origin;
  const sameOriginOrUpgrade = (candUrl: URL, baseOriginStr: string): boolean => {
    if (candUrl.origin === baseOriginStr) return true;
    try {
      const base = new URL(baseOriginStr);
      return base.protocol === 'http:' && !base.port && candUrl.protocol === 'https:' && !candUrl.port && candUrl.hostname === base.hostname;
    } catch {
      return false;
    }
  };

  const addLink = (rawHref: string, baseHref: string): void => {
    if (!rawHref) return;
    try {
      const u = new URL(rawHref, baseHref || loc.href);
      if (!/^https?:$/i.test(u.protocol)) return;
      if (sameOriginOrUpgrade(u, origin)) {
        const hashPart = /^#!?\/[^#\s]*$/.test(u.hash || '') ? u.hash : '';
        const clean = `${u.origin}${u.pathname}${u.search}${hashPart}`;
        if (!sameOriginLinks.includes(clean)) sameOriginLinks.push(clean);
      } else {
        const clean = `${u.origin}${u.pathname}${u.search}`;
        if (externalLinks.length < 200 && !externalLinks.includes(clean)) externalLinks.push(clean);
      }
    } catch { /* ignore malformed href */ }
  };

  const inspectRoot = (
    root: DomRootLike | null | undefined,
    meta: { frameSelector: string; shadowPath: string[] } = { frameSelector: '', shadowPath: [] },
    shadowDepth = 0,
    visitedDocs: Set<DomRootLike> = new Set<DomRootLike>(),
    frameDepth = 0,
  ): void => {
    if (!root?.querySelectorAll) return;
    const baseHref = root.URL || loc.href;

    for (const a of root.querySelectorAll('a[href], area[href], [lay-href], [data-href], [data-url]')) {
      const rawHref = a.getAttribute('href') || '';
      if (rawHref && rawHref !== '#' && !/^javascript:/i.test(rawHref)) {
        addLink(rawHref, baseHref);
      }
      const layHref = a.getAttribute('lay-href');
      if (layHref) addLink(layHref, baseHref);
      const dataHref = a.getAttribute('data-href');
      if (dataHref) addLink(dataHref, baseHref);
      const dataUrl = a.getAttribute('data-url');
      if (dataUrl) addLink(dataUrl, baseHref);
    }

    for (const h of root.querySelectorAll('h1, h2, h3, h4, [role="heading"]')) {
      const text = norm(h.textContent).slice(0, 120);
      if (text && !baselineHeadings.some((item) => item.text === text)) {
        baselineHeadings.push({ selector: selectorOf(h), text, in_shadow: meta.shadowPath.length > 0, frame: meta.frameSelector });
      }
    }

    for (const btn of root.querySelectorAll('button, input[type="button"], input[type="submit"], input[type="reset"], [role="button"]')) {
      const lbl = norm(btn.value || btn.textContent || btn.getAttribute('aria-label')).slice(0, 80);
      if (lbl && !baselineButtonLabels.includes(lbl)) baselineButtonLabels.push(lbl);
    }

    for (const cell of root.querySelectorAll('table td, table th')) {
      if (tableCells.length >= 8) break;
      const text = norm(cell.textContent).slice(0, 80);
      if (text) tableCells.push({ selector: selectorOf(cell), text });
    }

    for (const img of root.querySelectorAll('img')) {
      if (imagesWithAlt.length >= 6) break;
      const alt = norm(img.getAttribute('alt') || img.getAttribute('aria-label')).slice(0, 80);
      if (alt) imagesWithAlt.push({ selector: selectorOf(img), alt });
    }

    for (const g of root.querySelectorAll('svg, canvas, video, audio')) {
      if (graphics.length >= 4) break;
      graphics.push({ selector: selectorOf(g), tag: g.localName || g.tagName.toLowerCase() });
    }

    for (const p of root.querySelectorAll('p, blockquote, pre, code, li, dd, dt, span, div')) {
      if (paragraphs.length >= 6) break;
      if (p.children && p.children.length > 2) continue;
      const text = norm(p.textContent).slice(0, 100);
      if (text && text.length >= 2) {
        if (!paragraphs.some((item) => item.text === text)) {
          paragraphs.push({ selector: selectorOf(p), text });
        }
      }
    }

    // Collect page risk signals (disabled/readonly/validation/native dialogs/async DOM/table structure)
    for (const el of root.querySelectorAll('input, select, textarea, button, fieldset')) {
      const tag = el.localName;
      const type = (el.getAttribute('type') || (tag === 'input' ? 'text' : tag)).toLowerCase();
      if (type === 'hidden') continue;
      const isDisabled = Boolean(el.disabled || el.hasAttribute('disabled') || el.closest?.('fieldset[disabled]'));
      const sel = selectorOf(el);
      const lbl = norm(el.labels?.[0]?.textContent || el.getAttribute('aria-label') || el.getAttribute('name') || el.id || type).slice(0, 50);
      if (isDisabled && tag !== 'fieldset' && disabledControls.length < 10) {
        disabledControls.push({ selector: sel, tag, type, label: lbl, in_frame: Boolean(meta.frameSelector) });
      }
      if ((el.readOnly || el.hasAttribute('readonly')) && readonlyControls.length < 8) {
        readonlyControls.push({ selector: sel, tag, type, label: lbl });
      }
      if (tag === 'select') {
        disabledOptionsCount += el.querySelectorAll ? el.querySelectorAll('option[disabled]').length : 0;
        if (el.multiple && compositeControls.length < 10) compositeControls.push(sel);
      }
      if (type === 'file') fileInputsCount += 1;
      if ((type === 'radio' || type === 'range') && compositeControls.length < 10) compositeControls.push(sel);
      const rules: string[] = [];
      if (['email', 'number', 'url', 'range', 'date'].includes(type)) rules.push(type);
      if (el.required || el.hasAttribute('required')) rules.push('required');
      if (el.getAttribute('pattern')) rules.push('pattern');
      if (el.getAttribute('min') !== null) rules.push(`min=${el.getAttribute('min')}`);
      if (el.getAttribute('max') !== null) rules.push(`max=${el.getAttribute('max')}`);
      if (typeof el.maxLength === 'number' && el.maxLength > 0 && el.maxLength < 100000) rules.push(`maxlength=${el.maxLength}`);
      if (rules.length && validationRules.length < 10) {
        validationRules.push({ selector: sel, type, label: lbl, rule: rules.join(',') });
      }
      if (tag !== 'fieldset') {
        const inlineStyle = (el.getAttribute('style') || '').toLowerCase().replace(/\s+/g, '');
        if ((inlineStyle.includes('display:none') || el.hidden) && hiddenControls.length < 8) {
          hiddenControls.push(sel);
        }
      }
    }

    for (const el of root.querySelectorAll('[onclick], [onchange], [onsubmit], [onblur], [onfocus]')) {
      const handlerText = ['onclick', 'onchange', 'onsubmit', 'onblur', 'onfocus']
        .map((a) => el.getAttribute(a) || '')
        .join(' ');
      if (/\balert\s*\(/i.test(handlerText)) hasAlertDialog = true;
      if (/\bconfirm\s*\(/i.test(handlerText)) hasConfirmDialog = true;
      if (/\bprompt\s*\(/i.test(handlerText)) hasPromptDialog = true;
      if (/\b(?:alert|confirm|prompt|displayPrompt|displayTwoPrompts|slowAlert)\s*\(/i.test(handlerText) && dialogTriggers.length < 10) {
        dialogTriggers.push({ selector: selectorOf(el), label: norm(el.textContent || el.value || el.id).slice(0, 40) });
      }
    }

    for (const sc of root.querySelectorAll('script')) {
      const code = sc.textContent || '';
      if (/\balert\s*\(/i.test(code)) hasAlertDialog = true;
      if (/\bconfirm\s*\(/i.test(code)) hasConfirmDialog = true;
      if (/\bprompt\s*\(/i.test(code)) hasPromptDialog = true;
      if (/\b(?:setTimeout|setInterval|fetch|XMLHttpRequest)\s*\(/i.test(code)) hasAsyncTimers = true;
      if (/\b(?:createElement|appendChild|insertBefore|style\.display)\b/i.test(code)) hasDynamicDom = true;
    }

    for (const tbl of root.querySelectorAll('table')) {
      tableCount += 1;
      if (tableSelectors.length < 4) tableSelectors.push(selectorOf(tbl));
      if (tbl.querySelector?.('[colspan], [rowspan]')) tableHasSpan = true;
      const hiddenNodes = tbl.querySelectorAll ? tbl.querySelectorAll('[style], [hidden]') : [];
      for (const node of hiddenNodes) {
        const st = (node.getAttribute('style') || '').toLowerCase().replace(/\s+/g, '');
        if (st.includes('display:none') || st.includes('visibility:hidden') || node.hidden) {
          tableHasHiddenText = true;
          break;
        }
      }
    }

    // Collect form groupings for multi-step composite form synthesis
    for (const form of root.querySelectorAll('form')) {
      if (forms.length >= 6) break;
      const fields: ScanFormField[] = [];
      let submitSelector = '';
      let submitLabel = '';
      const formElements = form.querySelectorAll ? form.querySelectorAll('input, select, textarea, button') : [];
      for (const el of formElements) {
        const tag = el.localName;
        const type = (el.getAttribute('type') || (tag === 'input' ? 'text' : tag)).toLowerCase();
        if (type === 'hidden') continue;
        if (tag === 'button' || ['submit', 'button', 'image'].includes(type)) {
          if (!submitSelector && type !== 'reset') {
            submitSelector = selectorOf(el);
            submitLabel = norm(el.value || el.textContent || 'Submit').slice(0, 50);
          }
          continue;
        }
        if (type === 'reset') continue;
        const disabled = Boolean(el.disabled || el.hasAttribute('disabled'));
        const readonly = Boolean(el.readOnly || el.hasAttribute('readonly'));
        const options = tag === 'select'
          ? Array.from(el.options || []).slice(0, 12).map((o) => ({
              value: String(o.value ?? '').trim(),
              label: norm(o.label || o.textContent),
            })).filter((o) => o.value || o.label)
          : undefined;
        fields.push({
          selector: selectorOf(el),
          tag,
          type,
          name: norm(el.getAttribute('name') || el.id || ''),
          label: norm(
            (el.labels?.[0]?.textContent)
            || el.getAttribute('aria-label')
            || el.getAttribute('placeholder')
            || el.getAttribute('name')
            || el.id
            || type,
          ).slice(0, 60),
          default_value: type === 'checkbox' || type === 'radio' ? Boolean(el.checked) : String(el.value ?? '').slice(0, 60),
          required: Boolean(el.required || el.hasAttribute('required')),
          disabled,
          readonly,
          maxlength: typeof el.maxLength === 'number' && el.maxLength > 0 ? el.maxLength : undefined,
          min: el.getAttribute('min') ?? undefined,
          max: el.getAttribute('max') ?? undefined,
          ...(options?.length ? { options } : {}),
        });
      }
      if (fields.length > 0 || submitSelector) {
        forms.push({
          form_selector: selectorOf(form),
          method: (form.getAttribute('method') || 'GET').toUpperCase(),
          action: form.getAttribute('action') || '',
          fields,
          submit_selector: submitSelector,
          submit_label: submitLabel,
          frame: meta.frameSelector || '',
        });
      }
    }

    // Collect draggable widgets and controls inside frames or shadow roots that main-doc discovery might miss
    for (const dragEl of root.querySelectorAll('[draggable="true"], .ui-draggable, .draggable, [id*="draggable" i]')) {
      if (extraControls.length >= 25) break;
      const dropEl = root.querySelector?.('.ui-droppable, .droppable, [id*="droppable" i], [data-drop]');
      extraControls.push({
        tag: dragEl.localName,
        role: 'button',
        control_kind: 'action',
        label: norm(dragEl.textContent || dragEl.getAttribute('aria-label') || dragEl.id || 'draggable').slice(0, 60),
        name: norm(dragEl.id || 'draggable'),
        selector: selectorOf(dragEl),
        drop_target_selector: dropEl ? selectorOf(dropEl) : '',
        ...(meta.frameSelector ? { frame_selector: meta.frameSelector } : {}),
      });
    }

    if (meta.frameSelector || meta.shadowPath.length > 0) {
      for (const ctrl of root.querySelectorAll('input:not([type="hidden"]), select, textarea, button, [role="button"], [role="checkbox"], [role="switch"]')) {
        if (extraControls.length >= 40) break;
        const tag = ctrl.localName;
        const type = (ctrl.getAttribute('type') || (tag === 'input' ? 'text' : '')).toLowerCase();
        const role = tag === 'button' || ['button', 'submit', 'reset'].includes(type)
          ? 'button'
          : tag === 'select'
            ? 'combobox'
            : type === 'checkbox'
              ? 'checkbox'
              : type === 'radio'
                ? 'radio'
                : 'textbox';
        const lbl = norm(
          (ctrl.labels?.[0]?.textContent)
          || ctrl.getAttribute('aria-label')
          || ctrl.getAttribute('placeholder')
          || ctrl.value
          || ctrl.textContent
          || ctrl.getAttribute('name')
          || ctrl.id
          || role,
        ).slice(0, 60);
        extraControls.push({
          tag,
          role,
          ...(type ? { type, input_type: type } : {}),
          label: lbl,
          name: norm(ctrl.getAttribute('name') || ctrl.id || lbl),
          selector: selectorOf(ctrl),
          ...(meta.frameSelector ? { frame_selector: meta.frameSelector } : {}),
          ...(meta.shadowPath.length ? { shadow_path: meta.shadowPath } : {}),
        });
      }
    }

    // Pierce open Shadow DOM up to 6 levels
    if (shadowDepth < 6) {
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) {
          const hostSel = selectorOf(el);
          inspectRoot(
            el.shadowRoot,
            { frameSelector: meta.frameSelector, shadowPath: [...meta.shadowPath, hostSel] },
            shadowDepth + 1,
            visitedDocs,
            frameDepth,
          );
        }
      }
    }

    // Pierce same-origin <frame> and <iframe> including nested iframes
    if (frameDepth < 6) {
      for (const fr of root.querySelectorAll('iframe, frame')) {
        const src = fr.getAttribute('src') || '';
        if (src) addLink(src, baseHref);
        const fSel = selectorOf(fr);
        const nextFrameSel = meta.frameSelector ? `${meta.frameSelector} >> ${fSel}` : fSel;
        let innerDoc: DomDocumentLike | null = null;
        try { innerDoc = fr.contentDocument || null; } catch { innerDoc = null; }
        frameEntries.push({
          selector: nextFrameSel,
          tag: fr.localName,
          name: fr.getAttribute('name') || fr.id || '',
          src,
          has_forms: Boolean(innerDoc?.querySelector?.('form')),
          has_controls: Boolean(innerDoc?.querySelector?.('input, select, textarea, button, a[onclick]')),
        });
        if (innerDoc && !visitedDocs.has(innerDoc)) {
          visitedDocs.add(innerDoc);
          let frameVisible = Boolean(fr.getClientRects && fr.getClientRects().length > 0);
          if (frameVisible) {
            try {
              const st = getStyle(fr);
              if (st.display === 'none' || st.visibility === 'hidden') frameVisible = false;
            } catch { /* ignore */ }
          }
          if (frameVisible) {
            inspectRoot(innerDoc, { frameSelector: nextFrameSel, shadowPath: [] }, 0, visitedDocs, frameDepth + 1);
          }
        }
      }
    }
  };

  const rootTag = (doc.documentElement?.localName || 'html').toLowerCase();
  if (rootTag !== 'html') {
    graphics.push({ selector: rootTag, tag: rootTag });
  } else {
    inspectRoot(doc, { frameSelector: '', shadowPath: [] }, 0, new Set<DomRootLike>([doc]), 0);
  }

  const fullBodyText = norm(doc.body?.textContent || doc.documentElement?.textContent || '');
  const bodyText = fullBodyText.slice(0, 200);
  let activeFrameUrl = '';
  let activeFrameBody = '';
  let activeFrameVisible = false;
  const topFrames = doc.querySelectorAll ? doc.querySelectorAll('iframe, frame') : [];
  for (const fr of topFrames) {
    const rawSrc = fr.getAttribute('src') || '';
    if (!rawSrc || /^about:/i.test(rawSrc)) continue;
    try {
      const resolvedSrc = new URL(rawSrc, loc.href);
      if (!sameOriginOrUpgrade(resolvedSrc, origin)) continue;
      let isVisible = Boolean(fr.getClientRects && fr.getClientRects().length > 0);
      if (isVisible) {
        try {
          const st = getStyle(fr);
          if (st.display === 'none' || st.visibility === 'hidden') isVisible = false;
        } catch { /* ignore */ }
      }
      let innerText = '';
      try { innerText = norm(fr.contentDocument?.body?.textContent || ''); } catch { innerText = ''; }
      if (
        !activeFrameUrl
        || (isVisible && !activeFrameVisible)
        || (isVisible === activeFrameVisible && innerText.length > activeFrameBody.length)
      ) {
        activeFrameUrl = `${resolvedSrc.origin}${resolvedSrc.pathname}${resolvedSrc.search}`;
        activeFrameBody = innerText;
        activeFrameVisible = isVisible;
      }
    } catch { /* ignore malformed frame src */ }
  }
  const hasFrameset = Boolean(doc.querySelector?.('frameset'));
  const emptyDocument = !hasFrameset
    && !bodyText
    && !activeFrameBody
    && baselineHeadings.length === 0
    && tableCells.length === 0
    && imagesWithAlt.length === 0
    && graphics.length === 0
    && forms.length === 0
    && frameEntries.length === 0;

  const rawClosed = (globalThis as unknown as { __autoskillClosedShadowHosts?: unknown }).__autoskillClosedShadowHosts;
  const closedShadowHosts = Array.isArray(rawClosed)
    ? (rawClosed as Array<{ tag?: string; id?: string; selector?: string }>).slice(0, 20)
    : [];

  return {
    root_tag: rootTag,
    has_frameset: hasFrameset,
    empty_document: emptyDocument,
    body_sample: bodyText,
    body_fingerprint_text: (activeFrameBody || fullBodyText).slice(0, 4000),
    body_text_len: (activeFrameBody || fullBodyText).length,
    active_frame_url: activeFrameUrl,
    baseline_headings: baselineHeadings.slice(0, 10),
    baseline_button_labels: baselineButtonLabels.slice(0, 15),
    forms,
    extra_controls: extraControls,
    frames: frameEntries.slice(0, 10),
    display_anchors: {
      headings: baselineHeadings.slice(0, 5),
      table_cells: tableCells,
      images_with_alt: imagesWithAlt,
      graphics,
      paragraphs: paragraphs.slice(0, 5),
      empty_document: emptyDocument,
    },
    risk_signals: {
      disabled_controls: disabledControls,
      disabled_options_count: disabledOptionsCount,
      readonly_controls: readonlyControls,
      validation_rules: validationRules,
      native_dialogs: {
        has_alert: hasAlertDialog,
        has_confirm: hasConfirmDialog,
        has_prompt: hasPromptDialog,
        triggers: dialogTriggers,
      },
      async_dom: {
        has_timers: hasAsyncTimers,
        has_dynamic_dom: hasDynamicDom,
        hidden_controls: hiddenControls,
      },
      file_inputs_count: fileInputsCount,
      composite_controls: compositeControls,
      table_structure: {
        table_count: tableCount,
        table_selectors: tableSelectors,
        has_colspan_or_rowspan: tableHasSpan,
        has_hidden_text: tableHasHiddenText,
      },
    },
    same_origin_links: sameOriginLinks,
    external_links: externalLinks,
    ...(closedShadowHosts.length > 0 ? { closed_shadow_hosts: closedShadowHosts } : {}),
  };
};

function isBusinessInteractiveControl(ctrl: unknown): boolean {
  if (!ctrl || typeof ctrl !== 'object') return false;
  const c = ctrl as ScanControlLike;
  if (c.in_global_nav === true) return false;
  const role = cleanStr(c.role || c.tag).toLowerCase();
  if (role === 'link' || role === 'a') {
    const href = cleanStr(c.href || '');
    if (!href || /^javascript:/i.test(href) || href === '#') return true;
    return false;
  }
  if (['heading', 'img', 'paragraph', 'region', 'table', 'cell'].includes(role)) return false;
  return true;
}

function routeSlugForFeature(routePattern: string): string {
  return cleanStr(routePattern)
    .replace(/^\/+/, '')
    .replace(/\.[a-z0-9]+$/i, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'INDEX';
}

function buildDisplaySyntheticControl(
  routePattern: string,
  title: string,
  structInfo: StructInfoResult,
): ScanControlLike {
  const slug = routeSlugForFeature(routePattern);
  const anchors = structInfo?.display_anchors ?? {};
  if (anchors.empty_document) {
    return {
      feature_id: `PAGE_${slug}_EMPTY_DOC`,
      role: 'heading',
      tag: 'body',
      control_kind: 'display',
      label: `${routePattern} 预期空文档结构校验`,
      name: `empty_doc_${slug.toLowerCase()}`,
      selector: 'body',
    };
  }
  if (Array.isArray(anchors.table_cells) && anchors.table_cells.length > 0) {
    const cell = anchors.table_cells[0]!;
    return {
      feature_id: `PAGE_${slug}_TABLE_DISPLAY`,
      role: 'heading',
      tag: 'table',
      control_kind: 'display',
      label: `${title || routePattern} 表格数据展示（${cell.text}）`,
      name: `table_${slug.toLowerCase()}`,
      selector: cell.selector || 'table',
    };
  }
  if (Array.isArray(anchors.images_with_alt) && anchors.images_with_alt.length > 0) {
    const img = anchors.images_with_alt[0]!;
    return {
      feature_id: `PAGE_${slug}_IMAGE_DISPLAY`,
      role: 'img',
      tag: 'img',
      control_kind: 'display',
      label: `${title || routePattern} 图像替代文本展示（${img.alt}）`,
      name: `img_${slug.toLowerCase()}`,
      selector: img.selector || 'img',
    };
  }
  const heading = anchors.headings?.[0];
  const para = anchors.paragraphs?.[0];
  const graphic = anchors.graphics?.[0];
  const anchorText = heading?.text || para?.text || title || graphic?.tag || routePattern;
  const anchorSel = heading?.selector || para?.selector || graphic?.selector || ':root';
  return {
    feature_id: `PAGE_${slug}_CONTENT_DISPLAY`,
    role: 'heading',
    tag: heading ? 'h1' : (graphic?.tag || 'p'),
    control_kind: 'display',
    label: `${routePattern} 页面内容渲染（${anchorText.slice(0, 48)}）`,
    name: `display_${slug.toLowerCase()}`,
    selector: anchorSel,
  };
}

function classifyPageInteractionProfile(
  visibleControls: ScanControlLike[],
  fileInputs: ScanControlLike[],
  structInfo: StructInfoResult,
  onloadDialogs: OnloadDialogEntry[],
): string {
  const htmlAst = structInfo?.html_ast && typeof structInfo.html_ast === 'object' ? structInfo.html_ast : null;
  const hasOnloadDialogs = Array.isArray(onloadDialogs) && onloadDialogs.length > 0;
  // Anti-Bogus Static Form & Unscripted Fixture Guard (powered by cheerio/parse5 HTML AST)
  if (htmlAst && !htmlAst.has_js_behavior && htmlAst.real_submittable_forms_count === 0 && !hasOnloadDialogs) {
    if (htmlAst.has_native_details && !htmlAst.is_static_form_fixture) {
      return 'static_or_blank';
    }
    if (
      htmlAst.is_static_form_fixture
      || htmlAst.single_link_nav
      || htmlAst.archetype === 'pure_static'
      || htmlAst.archetype === 'static_hidden_content'
      || htmlAst.archetype === 'static_iframe_shell'
    ) {
      return 'static_or_blank';
    }
  }
  const forms = Array.isArray(structInfo?.forms) ? structInfo.forms : [];
  const hasInteractiveForm = forms.some(
    (f) => f.fields.some((fld) => !fld.disabled && !fld.readonly) || Boolean(f.submit_selector),
  );
  if (hasInteractiveForm) return 'form_workflow';
  const interactiveControls = [
    ...(Array.isArray(visibleControls) ? visibleControls : []),
    ...(Array.isArray(fileInputs) ? fileInputs : []),
  ].filter(isBusinessInteractiveControl);
  if (interactiveControls.length > 0 || hasOnloadDialogs) {
    return 'stateful_widget';
  }
  return 'static_or_blank';
}

async function scanSingleUrl(
  context: BrowserContext,
  targetUrl: string,
  discoveryFn: (root: unknown) => unknown,
  { moduleName = '', timeoutMs = 12_000 }: ScanSingleOptions = {},
): Promise<ScanResult> {
  const page = await context.newPage();
  const onloadDialogs: OnloadDialogEntry[] = [];
  page.on('dialog', (dlg: Dialog) => {
    onloadDialogs.push({ type: dlg.type(), message: cleanStr(dlg.message()).slice(0, 160) });
    dlg.accept().catch(() => { /* ignore dialog close error */ });
  });

  try {
    const response = await page.goto(toBrowserLoopbackUrl(targetUrl), {
      waitUntil: 'domcontentloaded',
      timeout: timeoutMs,
    });
    const httpStatus = response ? response.status() : 200;
    const landedUrl = fromBrowserLoopbackUrl(page.url()) || targetUrl;
    if (landedUrl.startsWith('chrome-error://')) {
      return {
        url: targetUrl,
        landed_url: landedUrl,
        http_status: 0,
        ok: false,
        error: 'navigation_error',
      };
    }
    if (httpStatus >= 400) {
      return {
        url: targetUrl,
        landed_url: landedUrl,
        http_status: httpStatus,
        ok: false,
        error: `HTTP ${httpStatus}`,
      };
    }

    // Bounded DOM-stability settle guard (up to 2500ms) when scripts exist so SPAs do not snapshot prematurely as empty
    const hasScripts = await page
      .evaluate(() => {
        const doc = (globalThis as unknown as DomWindowLike).document;
        return (doc.querySelectorAll ? doc.querySelectorAll('script').length : 0) > 0;
      })
      .catch(() => false);
    if (hasScripts) {
      const deadline = Date.now() + 2500;
      let lastSig = '';
      let stableRounds = 0;
      while (Date.now() < deadline) {
        const sig = await page
          .evaluate(() => {
            const doc = (globalThis as unknown as DomWindowLike).document;
            const nodeCount = doc.querySelectorAll ? doc.querySelectorAll('*').length : 0;
            const textLen = (doc.body?.textContent || '').trim().length;
            const hasInteractive = Boolean(doc.querySelector?.('a,input,button,select,textarea,table,img,[role="button"],[role="textbox"]'));
            return `${nodeCount}:${textLen}:${hasInteractive ? 1 : 0}`;
          })
          .catch(() => '');
        if (!sig) break;
        const [rawNodes = '0', rawText = '0', rawInteractive = '0'] = sig.split(':');
        const hasContent = Number(rawText) > 0 || rawInteractive === '1' || Number(rawNodes) > 20;
        if (sig === lastSig) {
          stableRounds += 1;
        } else {
          lastSig = sig;
          stableRounds = 0;
        }
        if (hasContent && stableRounds >= 2) break;
        await page.waitForTimeout(150);
      }
    }

    const rawDisc = (await page
      .evaluate(discoveryFn)
      .catch(() => ({ title: '', visible_controls: [], file_inputs: [], tabs_and_menus: [], dialogs: [], iframes: [], shadow_roots: 0 }))) as RawDiscoveryPayload;
    // Bounded read-only probe for safe dialog/tab triggers while aborting all non-GET/HEAD writes.
    const probedDialogControls: ScanControlLike[] = [];
    const probedDialogs: unknown[] = [];
    const probedTabs: ProbedTabEntry[] = [];
    try {
      const writeBlocker = async (route: { request(): { method(): string }; abort(): Promise<void>; continue(): Promise<void> }): Promise<void> => {
        const method = route.request().method().toUpperCase();
        if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
          await route.abort().catch(() => { /* ignore */ });
          return;
        }
        await route.continue().catch(() => { /* ignore */ });
      };
      await page.route('**/*', writeBlocker);
      try {
        const probeResult = await page.evaluate(async () => {
          const doc = (globalThis as unknown as DomWindowLike).document;
          const dangerRe = /(?:删除|移除|清空|销毁|提交|保存|发布|上架|下架|启用|停用|禁用|归档|审批|通过|驳回|退款|审核|支付|下单|注销|退出|确认删除|delete|remove|destroy|purge|submit|save|publish|unpublish|shelve|unshelve|archive|approve|reject|refund|pay|logout|sign\s*out)/i;
          const openTriggerRe = /(?:新增|新建|创建|添加|编辑|修改|配置|详情|查看|弹窗|抽屉|筛选|new|add|create|edit|config|detail|view|filter|modal|drawer)/i;
          const modalSel = '[role="dialog"], [aria-modal="true"], dialog[open], .ant-modal, .ant-drawer, .el-dialog, .el-drawer';
          const norm = (s: unknown): string => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
          const pickSel = (el: DomElementLike): string => {
            const tid = el.getAttribute('data-testid');
            if (tid) return `[data-testid="${tid}"]`;
            if (el.id) return `#${el.id}`;
            const nm = el.getAttribute('name');
            if (nm) return `${el.tagName.toLowerCase()}[name="${nm}"]`;
            return el.tagName.toLowerCase();
          };
          const buttons = doc.querySelectorAll ? Array.from(doc.querySelectorAll('button, [role="button"], [role="tab"]')) : [];
          const candidates = buttons.filter((el) => {
            const rects = el.getClientRects ? el.getClientRects().length : 1;
            if (!rects) return false;
            const role = (el.getAttribute('role') || '').toLowerCase();
            const label = norm(el.getAttribute('aria-label') || el.textContent || el.getAttribute('title'));
            if (!label || dangerRe.test(label)) return false;
            return role === 'tab' || openTriggerRe.test(label);
          }).slice(0, 6);
          const deepControls: Array<Record<string, unknown>> = [];
          const dialogsFound: Array<Record<string, unknown>> = [];
          const tabsFound: Array<{ label: string; selector: string; body_sample: string }> = [];
          const seenTabs = new Set<string>();
          for (const trig of candidates) {
            const role = (trig.getAttribute('role') || '').toLowerCase();
            const trigLabel = norm(trig.getAttribute('aria-label') || trig.textContent || trig.getAttribute('title'));
            const trigSel = pickSel(trig);
            const before = new Set(doc.querySelectorAll ? Array.from(doc.querySelectorAll(modalSel)) : []);
            try { (trig as unknown as { click?: () => void }).click?.(); } catch { /* ignore */ }
            await new Promise((r) => setTimeout(r, 120));
            const after = doc.querySelectorAll ? Array.from(doc.querySelectorAll(modalSel)) : [];
            const newlyOpened = after.filter((m) => !before.has(m) && (m.getClientRects ? m.getClientRects().length > 0 : true));
            if (role === 'tab' && newlyOpened.length === 0 && trigLabel && !seenTabs.has(trigLabel)) {
              seenTabs.add(trigLabel);
              tabsFound.push({
                label: trigLabel,
                selector: trigSel,
                body_sample: norm(doc.body?.textContent || '').slice(0, 240),
              });
            }
            for (const modal of newlyOpened) {
              const fields = modal.querySelectorAll ? Array.from(modal.querySelectorAll('input, select, textarea, button, [role="button"], [role="textbox"], [role="combobox"], [role="checkbox"]')) : [];
              let count = 0;
              for (const f of fields) {
                if (f.getClientRects && f.getClientRects().length === 0) continue;
                const fl = norm(f.getAttribute('aria-label') || f.getAttribute('placeholder') || f.textContent || f.getAttribute('title'));
                if (!fl && !f.id && !f.getAttribute('name')) continue;
                deepControls.push({
                  tag: f.tagName.toLowerCase(),
                  role: f.getAttribute('role') || (f.tagName === 'INPUT' ? 'textbox' : (f.tagName === 'SELECT' ? 'combobox' : 'button')),
                  label: fl,
                  selector: pickSel(f),
                  in_dialog: true,
                  trigger: trigLabel,
                });
                count += 1;
              }
              if (count > 0) {
                dialogsFound.push({
                  trigger: trigLabel,
                  trigger_selector: trigSel,
                  control_count: count,
                });
              }
              const closeBtn = modal.querySelector?.('[aria-label*="close" i], [aria-label*="关闭"], .ant-modal-close, .el-dialog__headerbtn, .ant-drawer-close');
              if (closeBtn) {
                try { (closeBtn as unknown as { click?: () => void }).click?.(); } catch { /* ignore */ }
              }
            }
          }
          return { deepControls: deepControls.slice(0, 60), dialogsFound, tabsFound: tabsFound.slice(0, 8) };
        }).catch(() => ({ deepControls: [], dialogsFound: [], tabsFound: [] }));
        if (Array.isArray(probeResult.deepControls)) {
          probedDialogControls.push(...(probeResult.deepControls as ScanControlLike[]));
        }
        if (Array.isArray(probeResult.dialogsFound)) {
          probedDialogs.push(...probeResult.dialogsFound);
        }
        if (Array.isArray(probeResult.tabsFound)) {
          for (const t of probeResult.tabsFound) {
            probedTabs.push({
              label: t.label,
              selector: t.selector,
              body_text_hash: t.body_sample ? shortSha256(t.body_sample, 16) : '',
            });
          }
        }
      } finally {
        await page.unroute('**/*', writeBlocker).catch(() => { /* ignore */ });
      }
    } catch { /* passive dialog probe must never abort page scan */ }
    if (probedDialogControls.length > 0) {
      rawDisc.visible_controls = [...(rawDisc.visible_controls || []), ...probedDialogControls];
      rawDisc.dialogs = [...(rawDisc.dialogs || []), ...probedDialogs];
    }
    const structInfo: StructInfoResult = await page
      .evaluate(PAGE_STRUCTURE_INSPECT_FN)
      .catch((): StructInfoResult => ({
        root_tag: 'html',
        empty_document: false,
        baseline_headings: [],
        baseline_button_labels: [],
        forms: [],
        extra_controls: [],
        frames: [],
        display_anchors: {},
        same_origin_links: [],
        external_links: [],
      }));

    const rawHtml = await page.content().catch(() => '');
    const htmlAst = analyzeHtmlAst(rawHtml, landedUrl);
    structInfo.html_ast = htmlAst;
    const rawTitle = cleanStr(rawDisc.title || (await page.title().catch(() => '')));
    const title = looksLikeScriptText(rawTitle) ? '' : rawTitle;
    const routePattern = normalizeRoutePattern(landedUrl);
    const routeSlug = routeSlugForFeature(routePattern);

    // Namespace feature_ids per route so controls across different entry pages never collide on generic names like "Submit"
    const seenSelectors = new Set<string>();
    const mergedVisible: ScanControlLike[] = [];
    for (const ctrl of [...(rawDisc.visible_controls || []), ...(structInfo.extra_controls || [])]) {
      if (!ctrl || typeof ctrl !== 'object') continue;
      const key = `${ctrl.frame_selector || ''}|${(ctrl.shadow_path || []).join('>')}|${ctrl.role || ''}|${ctrl.selector || ''}|${ctrl.label || ''}`;
      if (seenSelectors.has(key)) continue;
      seenSelectors.add(key);
      // Skip pure same-origin navigation links from inflating business control features
      if (!isBusinessInteractiveControl(ctrl)) continue;
      const ctrlSeed = cleanStr(ctrl.name || ctrl.label || ctrl.field || ctrl.role || 'CTRL');
      const scopedFid = ctrl.feature_id
        ? `${routeSlug}_${cleanStr(ctrl.feature_id)}`
        : canonicalizeFeatureId(moduleName || routeSlug, `${routeSlug}_${ctrlSeed}`, routePattern);
      mergedVisible.push({
        ...ctrl,
        feature_id: scopedFid,
      });
    }

    const scopedFiles: ScanControlLike[] = (rawDisc.file_inputs || []).map((fi, idx) => ({
      ...fi,
      feature_id: canonicalizeFeatureId(moduleName || routeSlug, `${routeSlug}_FILE_${fi.name || fi.label || idx + 1}`, routePattern),
    }));

    const profile = classifyPageInteractionProfile(mergedVisible, scopedFiles, structInfo, onloadDialogs);
    if (profile === 'static_or_blank' && mergedVisible.length === 0 && scopedFiles.length === 0) {
      mergedVisible.push(buildDisplaySyntheticControl(routePattern, title, structInfo));
    }

    const riskProfile = derivePageRiskProfile(structInfo, {
      visibleControls: mergedVisible,
      fileInputs: scopedFiles,
      onloadDialogs,
      interactionProfile: profile,
    });
    const pageModule = cleanStr(moduleName) || routePattern.split('/').filter(Boolean)[0] || 'web';
    const fpText = cleanStr(structInfo.body_fingerprint_text || structInfo.body_sample || '');
    const bodyTextHash = fpText
      ? shortSha256(fpText, 16)
      : 'empty';
    const resolvedUrl = fromBrowserLoopbackUrl(structInfo.active_frame_url || '') || landedUrl;
    return {
      ok: true,
      url: landedUrl,
      requested_url: targetUrl,
      resolved_url: resolvedUrl,
      body_text_hash: bodyTextHash,
      body_text_len: Number(structInfo.body_text_len ?? fpText.length),
      route: routePattern,
      http_status: httpStatus,
      title,
      module: pageModule,
      interaction_profile: profile,
      risk_profile: riskProfile,
      onload_dialogs: onloadDialogs,
      struct_info: structInfo,
      ...(probedTabs.length ? { probed_tabs: probedTabs } : {}),
      discovery_page: {
        url: landedUrl,
        title,
        module: pageModule,
        visible_controls: mergedVisible,
        file_inputs: scopedFiles,
        tabs_and_menus: (rawDisc.tabs_and_menus || []).filter(isBusinessInteractiveControl),
        dialogs: rawDisc.dialogs || [],
        iframes: rawDisc.iframes || [],
        shadow_roots: rawDisc.shadow_roots || 0,
        ...(Array.isArray(structInfo.closed_shadow_hosts) && structInfo.closed_shadow_hosts.length > 0
          ? { closed_shadow_hosts: structInfo.closed_shadow_hosts }
          : {}),
      },
    };
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      url: targetUrl,
      landed_url: targetUrl,
      http_status: 0,
      ok: false,
      error: cleanStr(errMsg).slice(0, 180),
    };
  } finally {
    await page.close().catch(() => { /* ignore */ });
  }
}

export function recordDiscoveredEntries(
  projectId: string,
  urls: readonly string[] = [],
  {
    root = workspace(),
    scannedUrls = [],
    externalLinks = [],
    errorResults = [],
    duplicateResults = [],
  }: LedgerOptions = {},
): Record<string, unknown> {
  const cleanPid = cleanStr(projectId);
  if (!cleanPid || (!urls.length && !scannedUrls.length && !externalLinks.length && !errorResults.length && !duplicateResults.length)) {
    return { total: 0, unscanned: 0 };
  }
  init(root);
  let baseOrigin = '';
  try {
    const cfg = projects.config(cleanPid, root) as Record<string, unknown> | null;
    if (cfg?.base_url) baseOrigin = new URL(String(cfg.base_url)).origin;
  } catch { /* project config optional in unit tests */ }
  const checkedAt = new Date().toISOString();

  return withConnection((connection) => transaction(connection, () => {
    const row = connection
      .prepare('SELECT metadata_json FROM inventory_sources WHERE project_id = ? AND source_id = ?')
      .get(cleanPid, 'src-entry-ledger');
    const ledger = parseInventoryJson(row?.metadata_json, { entries: {}, scanned: {}, statuses: {}, external_links: [] }, 'entry-ledger') as EntryLedger;
    const entries: Record<string, string> = ledger.entries && typeof ledger.entries === 'object' ? ledger.entries : {};
    const scanned: Record<string, boolean> = ledger.scanned && typeof ledger.scanned === 'object' ? ledger.scanned : {};
    const statuses: Record<string, EntryStatusRecord> = ledger.statuses && typeof ledger.statuses === 'object' ? ledger.statuses : {};
    const extSet = new Set<string>(Array.isArray(ledger.external_links) ? ledger.external_links.map((u) => String(u || '').trim()).filter(Boolean) : []);

    for (const raw of urls) {
      const parsed = normalizeEntryPath(fromBrowserLoopbackUrl(String(raw || '')), baseOrigin);
      if (!parsed) continue;
      if (!baseOrigin) baseOrigin = parsed.origin;
      entries[parsed.pathname] = parsed.fullUrl;
    }
    for (const raw of scannedUrls) {
      const parsed = normalizeEntryPath(fromBrowserLoopbackUrl(String(raw || '')), baseOrigin);
      if (!parsed) continue;
      if (!baseOrigin) baseOrigin = parsed.origin;
      entries[parsed.pathname] = parsed.fullUrl;
      scanned[parsed.pathname] = true;
      statuses[parsed.pathname] = { status: 'scanned', checked_at: checkedAt };
    }
    for (const dup of duplicateResults) {
      const parsed = normalizeEntryPath(fromBrowserLoopbackUrl(String(dup?.requested_url || '')), baseOrigin);
      if (!parsed) continue;
      if (!baseOrigin) baseOrigin = parsed.origin;
      entries[parsed.pathname] = parsed.fullUrl;
      if (!scanned[parsed.pathname]) {
        statuses[parsed.pathname] = {
          status: 'duplicate',
          duplicate_of: cleanStr(dup?.duplicate_of),
          reason: cleanStr(dup?.reason || 'duplicate_resolved_page'),
          checked_at: checkedAt,
        };
      }
    }
    for (const err of errorResults) {
      const parsed = normalizeEntryPath(fromBrowserLoopbackUrl(String(err?.url || '')), baseOrigin);
      if (!parsed) continue;
      if (!baseOrigin) baseOrigin = parsed.origin;
      entries[parsed.pathname] = parsed.fullUrl;
      if (!scanned[parsed.pathname]) {
        const httpStatus = Number(err?.http_status ?? 0);
        const statusKind: 'error' | 'unreachable' = httpStatus >= 400 ? 'error' : 'unreachable';
        statuses[parsed.pathname] = {
          status: statusKind,
          http_status: httpStatus,
          reason: cleanStr(err?.error || (statusKind === 'error' ? `HTTP ${httpStatus}` : 'unreachable')).slice(0, 180),
          checked_at: checkedAt,
        };
      }
    }
    for (const rawExt of externalLinks) {
      const parsed = normalizeEntryPath(fromBrowserLoopbackUrl(String(rawExt || '')), '');
      if (!parsed) continue;
      if (baseOrigin && sameOriginOrHttpsUpgrade(parsed.origin, baseOrigin)) continue;
      if (extSet.size < 500) extSet.add(parsed.fullUrl);
      statuses[parsed.fullUrl] = {
        status: 'external',
        reason: 'external_origin',
        checked_at: checkedAt,
      };
    }

    const updated = { origin: baseOrigin, entries, scanned, statuses, external_links: [...extSet].sort() };
    connection.prepare(`
      INSERT INTO inventory_sources (
        project_id, source_id, entity_type, entity_id, source_type,
        provenance, confidence, metadata_json, recorded_at
      ) VALUES (?, 'src-entry-ledger', 'project', ?, 'dom', 'entry-ledger', 1.0, ?, datetime('now'))
      ON CONFLICT(project_id, source_id) DO UPDATE SET
        metadata_json = excluded.metadata_json,
        recorded_at = excluded.recorded_at
    `).run(cleanPid, cleanPid, JSON.stringify(updated));

    const allPaths = Object.keys(entries);
    const unscannedPaths = allPaths.filter((p) => !scanned[p] && !statuses[p]);
    const scannedCount = allPaths.filter((p) => Boolean(scanned[p])).length;
    const statusValues = Object.values(statuses);
    return {
      total: allPaths.length,
      scanned: scannedCount,
      scanned_count: scannedCount,
      unscanned: unscannedPaths.length,
      unscanned_count: unscannedPaths.length,
      error_count: statusValues.filter((s) => s?.status === 'error').length,
      unreachable_count: statusValues.filter((s) => s?.status === 'unreachable').length,
      external_count: extSet.size,
      duplicate_count: statusValues.filter((s) => s?.status === 'duplicate').length,
      unscanned_sample: unscannedPaths.slice(0, 15).map((p) => entries[p]),
    };
  }), { root }) as Record<string, unknown>;
}

export function getProjectEntryLedger(
  projectId: string,
  { root = workspace() }: { root?: string } = {},
): Record<string, unknown> {
  const cleanPid = cleanStr(projectId);
  if (!cleanPid) return { entries: {}, scanned: {}, statuses: {}, external_links: [], total: 0, unscanned_urls: [] };
  init(root);
  return withConnection((connection: SqliteConnectionLike) => {
    const row = connection
      .prepare('SELECT metadata_json FROM inventory_sources WHERE project_id = ? AND source_id = ?')
      .get(cleanPid, 'src-entry-ledger');
    const ledger = parseInventoryJson(row?.metadata_json, { entries: {}, scanned: {}, statuses: {}, external_links: [] }, 'entry-ledger') as EntryLedger;
    const entries: Record<string, string> = ledger.entries && typeof ledger.entries === 'object' ? ledger.entries : {};
    const scanned: Record<string, boolean> = ledger.scanned && typeof ledger.scanned === 'object' ? ledger.scanned : {};
    const statuses: Record<string, EntryStatusRecord> = ledger.statuses && typeof ledger.statuses === 'object' ? ledger.statuses : {};
    const externalLinks = Array.isArray(ledger.external_links) ? ledger.external_links : [];
    const allPaths = Object.keys(entries).sort();
    const unscannedUrls = allPaths.filter((p) => !scanned[p] && !statuses[p]).map((p) => entries[p]);
    const statusValues = Object.values(statuses);
    return {
      origin: ledger.origin || '',
      entries,
      scanned,
      statuses,
      external_links: externalLinks,
      total: allPaths.length,
      scanned_count: allPaths.filter((p) => Boolean(scanned[p])).length,
      unscanned_count: unscannedUrls.length,
      error_count: statusValues.filter((s) => s?.status === 'error').length,
      unreachable_count: statusValues.filter((s) => s?.status === 'unreachable').length,
      external_count: externalLinks.length,
      duplicate_count: statusValues.filter((s) => s?.status === 'duplicate').length,
      unscanned_urls: unscannedUrls,
    };
  }, { root }) as Record<string, unknown>;
}

function persistScannedPageProfiles(
  projectId: string,
  okResults: readonly ScanOkResult[],
  { root = workspace() }: { root?: string } = {},
): void {
  if (!okResults.length) return;
  init(root);
  withConnection((connection) => transaction(connection, () => {
    for (const item of okResults) {
      const routePat = normalizeRoutePattern(item.route || item.url);
      const row = connection
        .prepare(
          `SELECT page_id, metadata FROM inventory_pages
           WHERE project_id = ? AND route_pattern = ?
           ORDER BY CASE WHEN node_kind IN ('entry','auth','page') THEN 0 ELSE 1 END, last_seen_at DESC
           LIMIT 1`,
        )
        .get(projectId, routePat);
      if (!row) continue;
      const existing = parseInventoryJson(row.metadata, {}, `page:${String(row.page_id)}:metadata`) as Record<string, unknown>;
      const enriched = {
        ...existing,
        interaction_profile: item.interaction_profile,
        risk_profile: item.risk_profile || null,
        html_ast: item.struct_info?.html_ast || null,
        onload_dialogs: item.onload_dialogs,
        baseline_headings: (item.struct_info?.baseline_headings || []).map((h) => h.text),
        baseline_button_labels: item.struct_info?.baseline_button_labels || [],
        forms: item.struct_info?.forms || [],
        frames: item.struct_info?.frames || [],
        closed_shadow_hosts: item.struct_info?.closed_shadow_hosts || [],
        display_anchors: item.struct_info?.display_anchors || {},
      };
      connection
        .prepare('UPDATE inventory_pages SET metadata = ? WHERE project_id = ? AND page_id = ?')
        .run(JSON.stringify(enriched), projectId, String(row.page_id ?? ''));
    }
  }), { root });
}

export function getPageInventoryProfile(
  projectId: string,
  urlOrRoute: string,
  { root = workspace() }: { root?: string } = {},
): Record<string, unknown> | null {
  const cleanPid = cleanStr(projectId);
  const rawRoute = cleanStr(urlOrRoute);
  if (!cleanPid || !rawRoute) return null;
  const routePattern = normalizeRoutePattern(rawRoute);
  init(root);
  return withConnection((connection: SqliteConnectionLike) => {
    const pageRow = connection
      .prepare(
        `SELECT * FROM inventory_pages
         WHERE project_id = ? AND route_pattern = ?
         ORDER BY CASE WHEN node_kind IN ('entry','auth','page') THEN 0 ELSE 1 END, last_seen_at DESC
         LIMIT 1`,
      )
      .get(cleanPid, routePattern);
    if (!pageRow) return null;
    const metadata = parseInventoryJson(pageRow.metadata, {}, `page:${String(pageRow.page_id)}:metadata`) as Record<string, unknown>;
    const controlRows = connection
      .prepare('SELECT * FROM inventory_controls WHERE project_id = ? AND page_id = ?')
      .all(cleanPid, pageRow.page_id);
    return {
      page_id: pageRow.page_id,
      route_pattern: pageRow.route_pattern,
      sample_url: pageRow.sample_url,
      title: pageRow.title,
      module: pageRow.module,
      interaction_profile: metadata.interaction_profile || null,
      risk_profile: metadata.risk_profile || null,
      html_ast: metadata.html_ast || null,
      baseline_headings: Array.isArray(metadata.baseline_headings) ? metadata.baseline_headings : [],
      baseline_button_labels: Array.isArray(metadata.baseline_button_labels) ? metadata.baseline_button_labels : [],
      forms: Array.isArray(metadata.forms) ? metadata.forms : [],
      frames: Array.isArray(metadata.frames) ? metadata.frames : [],
      closed_shadow_hosts: Array.isArray(metadata.closed_shadow_hosts) ? metadata.closed_shadow_hosts : [],
      onload_dialogs: Array.isArray(metadata.onload_dialogs) ? metadata.onload_dialogs : [],
      display_anchors: metadata.display_anchors || {},
      controls_count: controlRows.length,
      controls: controlRows.map((r) => ({
        control_id: r.control_id,
        feature_id: r.feature_id,
        role: r.role,
        tag: r.tag,
        input_type: r.input_type,
        control_kind: r.control_kind,
        label: r.label,
        name: r.name,
        selector: r.selector,
        in_global_nav: Boolean(r.in_global_nav),
      })),
    };
  }, { root }) as Record<string, unknown> | null;
}

export async function scanUrlsInBrowser(
  projectId: string,
  urls: readonly string[] = [],
  opts: ScanUrlsOptions = {},
): Promise<Record<string, unknown>> {
  const cleanPid = cleanStr(projectId);
  const root = opts.root || workspace();
  let baseUrl = cleanStr(opts.baseUrl);
  let expectedOrigin = '';
  let projectCfg: Record<string, unknown> | null = null;
  try {
    projectCfg = projects.config(cleanPid, root) as Record<string, unknown> | null;
    if (!baseUrl) baseUrl = cleanStr(projectCfg?.base_url);
    if (baseUrl) expectedOrigin = new URL(baseUrl).origin;
  } catch { /* allow standalone project in unit tests */ }

  const uniqueTargets: string[] = [];
  const seenUrls = new Set<string>();
  const droppedErrors: ScanErrorResult[] = [];
  for (const raw of Array.isArray(urls) ? urls : []) {
    const rawStr = cleanStr(raw);
    if (!rawStr) continue;
    const parsed = normalizeEntryPath(rawStr, expectedOrigin || baseUrl);
    if (!parsed) {
      droppedErrors.push({
        url: rawStr,
        landed_url: rawStr,
        http_status: 0,
        ok: false,
        error: expectedOrigin ? `out_of_scope_or_invalid_url (expected origin ${expectedOrigin})` : 'invalid_url',
      });
      continue;
    }
    if (!expectedOrigin) expectedOrigin = parsed.origin;
    if (seenUrls.has(parsed.fullUrl)) continue;
    seenUrls.add(parsed.fullUrl);
    uniqueTargets.push(parsed.fullUrl);
  }
  if (!uniqueTargets.length) {
    const unreachableUrls = droppedErrors.map((e) => ({
      url: e.url,
      http_status: e.http_status,
      error: e.error,
      status: 'unreachable',
    }));
    const ledgerAfterDrop = droppedErrors.length
      ? recordDiscoveredEntries(cleanPid, [], {
          root,
          errorResults: droppedErrors.map((e) => ({ url: e.url, http_status: e.http_status, error: e.error })),
        })
      : getProjectEntryLedger(cleanPid, { root });
    return {
      scanned: [],
      scanned_count: 0,
      errors: droppedErrors,
      unreachable_urls: unreachableUrls,
      ingested: null,
      entry_ledger: ledgerAfterDrop,
    };
  }

  let rawStorageState: Record<string, unknown> | null = null;
  if (opts.storageState && typeof opts.storageState === 'object') {
    rawStorageState = opts.storageState as Record<string, unknown>;
  } else if (typeof opts.storageState === 'string' && existsSync(opts.storageState)) {
    try {
      rawStorageState = JSON.parse(readFileSync(opts.storageState, 'utf8')) as Record<string, unknown>;
    } catch {
      rawStorageState = null;
    }
  } else if (opts.storageState !== false && cleanPid) {
    try {
      const saved = sessions.load(
        cleanPid,
        { platformId: opts.platformId, environmentId: opts.environmentId, accountId: opts.accountId },
        root,
      ) as Record<string, unknown> | null;
      if (saved?.ui && typeof saved.ui === 'object') rawStorageState = saved.ui as Record<string, unknown>;
    } catch {
      rawStorageState = null;
    }
  }

  let cleanStorageState: Record<string, unknown> | undefined = undefined;
  let sessionStorageMap: unknown = null;
  if (rawStorageState && typeof rawStorageState === 'object') {
    const prepared = sessions.cloneStateForOrigin(rawStorageState, uniqueTargets[0]) as Record<string, unknown>;
    if (Object.hasOwn(prepared, '_session_storage')) {
      sessionStorageMap = prepared._session_storage;
      cleanStorageState = Object.fromEntries(Object.entries(prepared).filter(([k]) => k !== '_session_storage'));
    } else {
      cleanStorageState = prepared;
    }
  }

  const ignoreHTTPSErrors = opts.ignoreHTTPSErrors !== undefined
    ? Boolean(opts.ignoreHTTPSErrors)
    : opts.insecureTls !== undefined
      ? Boolean(opts.insecureTls)
      : Boolean(ir.ignore_https_errors(projectCfg || { base_url: baseUrl || uniqueTargets[0] }, uniqueTargets[0]));

  activeScans += 1;
  let context: BrowserContext | null = null;
  try {
    const browser = await acquireScannerBrowser();
    context = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      ignoreHTTPSErrors,
      ...(cleanStorageState
        ? {
          storageState: toBrowserStorageState(cleanStorageState) as Exclude<
            Parameters<typeof browser.newContext>[0],
            undefined
          >['storageState'],
        }
        : {}),
    });
    const mappedSessionStorage = sessionStorageMap
      ? (toBrowserStorageState({ _session_storage: sessionStorageMap }) as Record<string, unknown>)._session_storage
      : null;
    if (mappedSessionStorage && typeof mappedSessionStorage === 'object' && Object.keys(mappedSessionStorage as Record<string, unknown>).length) {
      const payload = JSON.stringify(mappedSessionStorage);
      await context.addInitScript(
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
    await context.addInitScript(CLOSED_SHADOW_INIT_JS);
    const discoveryFn = buildDiscoveryScript();
    const rawConcurrency = Math.min(Math.max(1, Number(opts.concurrency) || 6), 12);
    const timeoutMs = Number(opts.timeoutMs) || 12_000;
    let results: ScanResult[] = [];
    let frontierStats: ReturnType<ExplorationFrontier['getStats']> | null = null;

    if (opts.recursive === true) {
      const maxPagesRaw = Number(opts.maxPages ?? opts.max_pages);
      const maxPages = Number.isInteger(maxPagesRaw) && maxPagesRaw > 0 ? maxPagesRaw : 50;
      const maxDepthRaw = Number(opts.maxDepth ?? opts.max_depth);
      const maxDepth = Number.isInteger(maxDepthRaw) && maxDepthRaw >= 0 ? maxDepthRaw : 4;
      const scopeMode = (opts.scopeMode ?? opts.scope_mode) === 'vertical' ? 'vertical' : 'same_origin';
      const frontier = new ExplorationFrontier({
        origin: expectedOrigin,
        entryUrl: uniqueTargets[0],
        maxDepth,
        maxPages,
        strategy: 'bfs',
        scopeMode,
        collapsePagination: true,
      });
      const pageIdByUrl = new Map<string, string>();
      for (const seed of uniqueTargets) {
        frontier.enqueue({ url: seed, depth: 0 });
      }
      while (!frontier.isEmpty() && !frontier.isBudgetExhausted()) {
        const remaining = frontier.maxPages - frontier.visitedCount;
        const batchSize = Math.min(rawConcurrency, remaining);
        const batch: FrontierEntry[] = [];
        while (batch.length < batchSize) {
          const next = frontier.dequeue();
          if (!next) break;
          batch.push(next);
        }
        if (!batch.length) break;
        const batchResults = await Promise.all(
          batch.map((entry) => scanSingleUrl(context!, entry.url, discoveryFn, {
            moduleName: opts.module || '',
            timeoutMs,
          })),
        );
        for (let i = 0; i < batch.length; i += 1) {
          const entry = batch[i]!;
          const res = batchResults[i]!;
          if (res.ok) {
            const pageId = canonicalizePageId(res.route, res.module);
            const parentId = entry.parentUrl ? (pageIdByUrl.get(entry.parentUrl) || '') : '';
            const nodeKind: NodeKind = isAuthRoutePattern(res.route)
              ? NODE_KINDS.AUTH
              : (entry.depth === 0 ? NODE_KINDS.ENTRY : NODE_KINDS.PAGE);
            const entryActions: EntryAction[] = [{
              action: 'goto',
              locator: res.route || res.url,
              display_name: res.title || res.route || res.url,
              url: res.url,
            }];
            res.discovery_page.node_kind = nodeKind;
            if (parentId && parentId !== pageId) res.discovery_page.parent_page_id = parentId;
            res.discovery_page.entry_actions = entryActions;
            pageIdByUrl.set(entry.url, pageId);
            pageIdByUrl.set(res.url, pageId);
          }
          results.push(res);
          frontier.markVisited({
            url: entry.url,
            trigger: entry.trigger,
            parentFingerprint: entry.parentFingerprint,
            fingerprint: res.ok && res.body_text_hash !== 'empty' ? res.body_text_hash : '',
          });
          if (res.ok) {
            for (const link of res.struct_info?.same_origin_links || []) {
              const normalized = normalizeEntryPath(link, expectedOrigin);
              if (normalized) frontier.enqueue({ url: normalized.fullUrl, depth: entry.depth + 1, parentUrl: entry.url });
            }
          }
        }
      }
      frontierStats = frontier.getStats();
    } else {
      const concurrency = Math.min(rawConcurrency, uniqueTargets.length);
      results = Array.from({ length: uniqueTargets.length });
      let cursor = 0;
      const runWorker = async (): Promise<void> => {
        while (cursor < uniqueTargets.length) {
          const idx = cursor;
          cursor += 1;
          const target = uniqueTargets[idx]!;
          results[idx] = await scanSingleUrl(context!, target, discoveryFn, {
            moduleName: opts.module || '',
            timeoutMs,
          });
        }
      };
      await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
    }

    const rawOkResults = results.filter((r): r is ScanOkResult => Boolean(r?.ok));
    const errResults = [...droppedErrors, ...results.filter((r): r is ScanErrorResult => !r?.ok)];

    // Deduplicate resolved iframe/page targets by (resolved_url, body_text_hash) so aliased submenus cannot inflate coverage
    const okResults: ScanOkResult[] = [];
    const duplicateTargets: Array<Record<string, unknown>> = [];
    const seenTargetSignatures = new Map<string, string>();
    for (const r of rawOkResults) {
      const sig = `${r.resolved_url || r.url}::${r.body_text_hash || 'empty'}`;
      const firstUrl = seenTargetSignatures.get(sig);
      if (firstUrl) {
        duplicateTargets.push({
          requested_url: r.requested_url || r.url,
          resolved_url: r.resolved_url || r.url,
          body_text_hash: r.body_text_hash || 'empty',
          body_text_len: r.body_text_len ?? 0,
          duplicate_of: firstUrl,
          reason: 'duplicate_resolved_page',
        });
        continue;
      }
      seenTargetSignatures.set(sig, r.requested_url || r.url);
      okResults.push(r);
    }

    let ingested: unknown = null;
    if (okResults.length > 0) {
      const discoveryPages: DiscoveryPagePayload[] = [];
      for (const r of okResults) {
        discoveryPages.push(r.discovery_page);
        if (Array.isArray(r.probed_tabs) && r.probed_tabs.length > 0) {
          const parentId = canonicalizePageId(r.route, r.module);
          for (const tab of r.probed_tabs) {
            discoveryPages.push({
              url: r.url,
              title: r.title ? `${r.title} - ${tab.label}` : tab.label,
              module: r.module,
              node_kind: NODE_KINDS.TAB,
              parent_page_id: parentId,
              active_tab: tab.label,
              entry_actions: [{
                action: 'click',
                locator: tab.selector || tab.label,
                display_name: tab.label,
              }],
              visible_controls: [],
              file_inputs: [],
              tabs_and_menus: [],
              dialogs: [],
              iframes: [],
              shadow_roots: 0,
            });
          }
        }
      }
      ingested = ingestDiscovery(
        cleanPid,
        { pages: discoveryPages },
        { source: opts.source || 'dom', module: opts.module || '', root },
      );
      persistScannedPageProfiles(cleanPid, okResults, { root });
    }

    const discoveredSubLinks = okResults.flatMap((r) => r.struct_info?.same_origin_links || []);
    const externalLinks = okResults.flatMap((r) => r.struct_info?.external_links || []);
    const ledgerSummary = recordDiscoveredEntries(cleanPid, discoveredSubLinks, {
      root,
      scannedUrls: okResults.map((r) => r.requested_url || r.url),
      externalLinks,
      errorResults: errResults.map((e) => ({ url: e.url, http_status: e.http_status, error: e.error })),
      duplicateResults: duplicateTargets.map((d) => ({
        requested_url: String(d.requested_url || ''),
        duplicate_of: String(d.duplicate_of || ''),
        reason: String(d.reason || 'duplicate_resolved_page'),
      })),
    });

    const compactPages = okResults.map((r) => ({
      url: r.url,
      route: r.route,
      title: r.title,
      interaction_profile: r.interaction_profile,
      profile: r.interaction_profile,
      ast_archetype: r.struct_info?.html_ast?.archetype || null,
      ast_engine: r.struct_info?.html_ast?.engine || null,
      is_bogus_static_form: Boolean(r.struct_info?.html_ast?.is_static_form_fixture),
      risk_level: r.risk_profile?.risk_level || 'low',
      risk_tags: r.risk_profile?.risk_tags || [],
      required_obligations: r.risk_profile?.required_obligations || [],
      recommended_case_budget: r.risk_profile?.recommended_case_budget || null,
      ...(r.onload_dialogs.length ? { onload_dialogs: r.onload_dialogs } : {}),
      ...(r.struct_info?.frames?.length ? { frames: r.struct_info.frames.slice(0, 4) } : {}),
      ...(r.struct_info?.closed_shadow_hosts?.length ? { closed_shadow_hosts: r.struct_info.closed_shadow_hosts.slice(0, 10) } : {}),
      ...(r.struct_info?.forms?.length
        ? {
            forms: r.struct_info.forms.slice(0, 2).map((f) => ({
              selector: f.form_selector,
              method: f.method,
              submit: f.submit_selector,
              fields: f.fields.slice(0, 10).map((fld) => ({
                selector: fld.selector,
                type: fld.type,
                label: fld.label,
                ...(fld.readonly ? { readonly: true } : {}),
                ...(fld.disabled ? { disabled: true } : {}),
                ...(fld.maxlength ? { maxlength: fld.maxlength } : {}),
                ...(fld.options ? { options: fld.options.slice(0, 6).map((o) => o.label || o.value) } : {}),
              })),
            })),
          }
        : {}),
      controls: r.discovery_page.visible_controls.slice(0, 12).map((c) => ({
        feature_id: c.feature_id,
        role: c.role,
        label: c.label,
        selector: c.selector,
        ...(c.frame_selector ? { frame_selector: c.frame_selector } : {}),
        ...(c.drop_target_selector ? { drop_target_selector: c.drop_target_selector } : {}),
      })),
      ...(r.interaction_profile === 'static_or_blank' ? { display_anchors: r.struct_info?.display_anchors } : {}),
    }));

    const riskSummary = summarizeBatchRiskProfiles(compactPages);
    const uniqueExternalLinks = [...new Set(externalLinks)];
    const unreachableUrls = errResults.map((e) => ({
      url: e.url,
      http_status: e.http_status,
      error: e.error,
      status: e.http_status >= 400 ? 'error' : 'unreachable',
    }));
    return {
      scanned: compactPages,
      scanned_count: okResults.length,
      duplicate_targets: duplicateTargets,
      duplicate_count: duplicateTargets.length,
      risk_summary: riskSummary,
      errors: errResults,
      unreachable_urls: unreachableUrls,
      ...(uniqueExternalLinks.length ? { external_links: uniqueExternalLinks } : {}),
      ingested,
      entry_ledger: ledgerSummary,
      ...(frontierStats ? { frontier_stats: frontierStats } : {}),
    };
  } finally {
    if (context) await context.close().catch(() => { /* ignore */ });
    activeScans = Math.max(0, activeScans - 1);
    touchScannerIdle();
  }
}
