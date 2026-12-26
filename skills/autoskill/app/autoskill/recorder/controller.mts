// Own one Playwright context across CLI invocations. Only the local recorder knows this pipe.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type BrowserContext, type ConsoleMessage, type Dialog, type Download, type Page, type Request, type Response } from 'playwright-core';
import { DIALOG_BLOCKED } from './transport.mts';
import {
  fromBrowserLoopbackUrl,
  isManagedLoopbackBlocked,
  missingChromeMessage,
  QUIET_CHROME_ARGS,
  toBrowserLoopbackUrl,
  toBrowserStorageState,
} from '../browser-config.mts';
import * as browserTemp from '../browser-temp.mts';
import { classifyActionSafety } from '../exploration/safety.mts';
import { recordExplorationTransition } from '../exploration/transition.mts';
import { withNamedLock } from '../locking.mts';
import { browserControl } from '../paths.mts';
import * as sessions from '../sessions.mts';
import { CLOSED_SHADOW_INIT_JS } from './dom-discover.mts';
import { perform } from './page-actions.mts';

interface DiagResponseEntry {
  url: string;
  status: number;
  contentType: string;
  contentLength: string | null;
  resourceType: string;
  frameUrl: string;
  ts: number;
}

interface DiagFailedEntry {
  url: string;
  method: string;
  resourceType: string;
  errorText: string;
  frameUrl: string;
  ts: number;
}

interface DiagDownloadEntry {
  url: string;
  suggestedFilename: string;
  ts: number;
}

interface DiagErrorEntry {
  kind: string;
  message: string;
  ts: number;
}

interface DiagBuffer {
  responses: DiagResponseEntry[];
  failed: DiagFailedEntry[];
  downloads: DiagDownloadEntry[];
  errors: DiagErrorEntry[];
  responsesSeq: number;
  responsesDropped: number;
  downloadsSeq: number;
  downloadsDropped: number;
}

interface SafetyDecision {
  allowed: boolean;
  level?: string;
  category?: string;
  reason?: string;
  [key: string]: unknown;
}

interface ExplorationConfig {
  safety?: boolean | Record<string, unknown>;
  recordTransitions?: boolean;
  kind?: string;
  label?: string;
  action?: Record<string, unknown>;
}

interface LaunchConfig {
  executablePath?: string;
  stateFile?: string | null;
  headed?: boolean;
  ignoreHTTPSErrors?: boolean;
  origin?: string | null;
  timeout_seconds?: number;
  timeoutSeconds?: number;
}

interface ControllerRequest {
  args: string[];
  stdinText?: string | null;
  deadline: number;
  authToken?: string;
  launch?: LaunchConfig;
  timeout_seconds?: number;
  timeoutSeconds?: number;
  exploration?: ExplorationConfig;
}

interface ControllerState {
  tabs: Map<Page, Promise<string | null>>;
  diag: WeakMap<Page, DiagBuffer>;
  dialog: Dialog | null;
  dialogs: Dialog[];
  explorationTransitions: Record<string, unknown>[];
  origin: string | null;
  timeoutMs: number;
  context?: BrowserContext;
  page?: Page;
  cdpUrl?: string;
  lastSnapshot?: string;
  getDiag?: (opts?: { recent?: number | string }) => Promise<Record<string, unknown>>;
}

interface DialogSummary {
  type: string;
  message: string;
}

const [, , session, endpoint] = process.argv;
const key = session ? join(browserControl(), session) : '';
const DIAG_RING_LIMIT = 100;
const TRANSITIONS_RING_LIMIT = 200;
const MAX_DIALOG_MESSAGE_CHARS = 500;
const DIALOG_CLOSE_TIMEOUT_MS = 1000;
const EDITABILITY_FAIL_FAST_MS = 2200;
const EDITABILITY_POLL_MS = 200;
const ANSI_ESCAPE_RE = /\u001B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const DISABLED_CHECK_OPS = new Set(['click', 'dblclick', 'check', 'uncheck', 'select', 'fill', 'type']);
const READONLY_CHECK_OPS = new Set(['fill', 'type']);

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

function resolveActionLocator(page: Page, rawToken: string) {
  const token = rawToken.trim();
  if (!token) return null;
  if (/^@(?:f\d+)?e\d+$/.test(token)) return page.locator('aria-ref=' + token.slice(1));
  if (token.startsWith('testid=')) return page.getByTestId(token.slice(7));
  if (token.startsWith('label=')) return page.getByLabel(token.slice(6));
  if (token.startsWith('placeholder=')) return page.getByPlaceholder(token.slice(12));
  return page.locator(token);
}

async function probeDisabledOrReadonly(controllerState: ControllerState, request: ControllerRequest): Promise<void> {
  const op = request.args[0] ?? '';
  const target = request.args[1] ?? '';
  const page = controllerState.page;
  if (!page || !target || !DISABLED_CHECK_OPS.has(op)) return;
  const loc = resolveActionLocator(page, target);
  if (!loc) return;
  const checkReadonly = READONLY_CHECK_OPS.has(op);
  const deadline = Date.now() + EDITABILITY_FAIL_FAST_MS;
  while (true) {
    if (controllerState.dialogs.length > 0 || page.isClosed?.()) return;
    let info: { disabled: boolean; readonly: boolean } | null = null;
    try {
      if (await loc.count() !== 1) return;
      info = await loc.first().evaluate((rawEl, checkRo) => {
        const el = rawEl as unknown as {
          tagName?: string;
          disabled?: boolean;
          readOnly?: boolean;
          matches?: (sel: string) => boolean;
          closest?: (sel: string) => unknown;
          getAttribute?: (name: string) => string | null;
        };
        const tag = String(el.tagName || '').toLowerCase();
        const isDisabled = Boolean(el.disabled)
          || Boolean(el.matches?.(':disabled'))
          || el.getAttribute?.('aria-disabled') === 'true'
          || Boolean(el.closest?.('fieldset[disabled]'));
        const ariaRo = el.getAttribute?.('aria-readonly') === 'true';
        const isReadonly = Boolean(checkRo) && (
          ariaRo
          || ((tag === 'input' || tag === 'textarea') && (Boolean(el.readOnly) || el.getAttribute?.('readonly') !== null))
        );
        return { disabled: isDisabled, readonly: isReadonly };
      }, checkReadonly, { timeout: 600 });
    } catch {
      // Element absent, detached, or non-standard locator; let perform() handle normally.
      return;
    }
    if (!info || (!info.disabled && !info.readonly)) return;
    if (Date.now() >= deadline) {
      if (info.disabled) {
        throw new Error(`目标元素处于禁用状态（disabled），无法执行 ${op} 操作：${target}`);
      }
      throw new Error(`目标元素处于只读状态（readonly），无法执行 ${op} 操作：${target}`);
    }
    await delay(EDITABILITY_POLL_MS);
  }
}

async function uploadXhtmlFilesViaCdp(context: BrowserContext, page: Page, target: string, files: string[]): Promise<boolean> {
  const loc = resolveActionLocator(page, target);
  if (!loc || !files.length) return false;
  const node = await loc.first().elementHandle({ timeout: 2000 }).catch(() => null);
  if (!node) return false;
  try {
    const isFileInput = await node.evaluate((el) => {
      const elem = el as {
        tagName?: string;
        namespaceURI?: string | null;
        getAttribute?: (name: string) => string | null;
      } | null;
      if (!elem) return false;
      const isInput = String(elem.tagName || '').toLowerCase() === 'input';
      const isHtmlNs = !elem.namespaceURI || elem.namespaceURI === 'http://www.w3.org/1999/xhtml';
      return isInput && isHtmlNs && String(elem.getAttribute?.('type') || '').toLowerCase() === 'file';
    }).catch(() => false);
    if (!isFileInput) return false;
    const tempKey = `__autoskillUploadEl_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const tagged = await node.evaluate((el, key) => {
      const topWin = (el as { ownerDocument?: { defaultView?: { top?: Record<string, unknown> | null } | null } }).ownerDocument?.defaultView?.top;
      if (!topWin) return false;
      topWin[key] = el;
      return true;
    }, tempKey).catch(() => false);
    if (tagged) {
      let cdp: Awaited<ReturnType<BrowserContext['newCDPSession']>> | null = null;
      try {
        cdp = await context.newCDPSession(page);
        const evalRes = await cdp.send('Runtime.evaluate', { expression: `globalThis[${JSON.stringify(tempKey)}]` });
        const objectId = evalRes.result?.objectId;
        if (objectId) {
          await cdp.send('DOM.setFileInputFiles', { files, objectId });
          return true;
        }
      } catch {
        // Fall through to DataTransfer fallback.
      } finally {
        await page.evaluate((key) => {
          delete (globalThis as Record<string, unknown>)[key];
        }, tempKey).catch(() => undefined);
        await cdp?.detach().catch(() => undefined);
      }
    }
    const payloads = files.map((filePath) => ({
      name: basename(filePath),
      bytes: Array.from(readFileSync(filePath)),
    }));
    await node.evaluate((el, items) => {
      interface DtLike {
        items: { add(file: unknown): void };
        files: unknown;
      }
      const g = globalThis as unknown as {
        DataTransfer: new () => DtLike;
        File: new (parts: Uint8Array[], name: string) => unknown;
        Event: new (type: string, init?: { bubbles?: boolean }) => unknown;
      };
      const input = el as unknown as {
        files: unknown;
        dispatchEvent: (ev: unknown) => boolean;
      };
      const dt = new g.DataTransfer();
      for (const item of items) {
        dt.items.add(new g.File([new Uint8Array(item.bytes)], item.name));
      }
      input.files = dt.files;
      input.dispatchEvent(new g.Event('input', { bubbles: true }));
      input.dispatchEvent(new g.Event('change', { bubbles: true }));
    }, payloads);
    return true;
  } finally {
    await node.dispose().catch(() => undefined);
  }
}
const state: ControllerState = {
  tabs: new Map(),
  diag: new WeakMap(),
  dialog: null,
  dialogs: [],
  explorationTransitions: [],
  origin: null,
  timeoutMs: 0,
};
state.getDiag = (opts) => getDiag(state, opts);

function describeDialog(dialog: Dialog): DialogSummary {
  return {
    type: String(dialog.type?.() || 'dialog'),
    message: String(dialog.message?.() || '').slice(0, MAX_DIALOG_MESSAGE_CHARS),
  };
}

function syncDialogHead(controllerState: Partial<ControllerState>): Dialog | null {
  if (Array.isArray(controllerState.dialogs)) {
    controllerState.dialog = controllerState.dialogs[0] ?? null;
  }
  return controllerState.dialog ?? null;
}

function enqueueDialog(controllerState: ControllerState, dialog: Dialog): void {
  if (!controllerState.dialogs.includes(dialog)) {
    controllerState.dialogs.push(dialog);
  }
  syncDialogHead(controllerState);
}

function removeDialog(controllerState: ControllerState, dialog: Dialog): void {
  const idx = controllerState.dialogs.indexOf(dialog);
  if (idx !== -1) controllerState.dialogs.splice(idx, 1);
  syncDialogHead(controllerState);
}

function dialogBelongsToClosedPage(controllerState: Partial<ControllerState>, dialog: Dialog): boolean {
  if (typeof dialog.page === 'function') {
    const owner = dialog.page();
    if (owner) return Boolean(owner.isClosed?.());
  }
  return Boolean(controllerState.page?.isClosed?.());
}

function pruneClosedDialogs(controllerState: Partial<ControllerState>): Dialog | null {
  if (Array.isArray(controllerState.dialogs) && controllerState.dialogs.length > 0) {
    controllerState.dialogs = controllerState.dialogs.filter((d) => Boolean(d) && !dialogBelongsToClosedPage(controllerState, d));
  } else if (!Array.isArray(controllerState.dialogs) && controllerState.dialog && dialogBelongsToClosedPage(controllerState, controllerState.dialog)) {
    controllerState.dialog = null;
  }
  return syncDialogHead(controllerState);
}

function clearPageDialogs(controllerState: ControllerState, page: Page): void {
  controllerState.dialogs = controllerState.dialogs.filter((d) => {
    if (typeof d.page === 'function') {
      const owner = d.page();
      if (owner) return owner !== page;
    }
    return page !== controllerState.page;
  });
  syncDialogHead(controllerState);
}

async function dismissPendingDialogs(controllerState: ControllerState, timeoutMs = DIALOG_CLOSE_TIMEOUT_MS): Promise<void> {
  const pending = controllerState.dialogs.splice(0, controllerState.dialogs.length);
  if (controllerState.dialog && !pending.includes(controllerState.dialog)) {
    pending.unshift(controllerState.dialog);
  }
  controllerState.dialog = null;
  if (!pending.length) return;
  await Promise.race([
    Promise.allSettled(
      pending.map((d) => Promise.resolve()
        .then(() => (d.type?.() === 'beforeunload' ? d.accept() : d.dismiss()))
        .catch(() => undefined)),
    ),
    delay(timeoutMs),
  ]);
}

function pushRing<T>(list: T[], item: T, limit = DIAG_RING_LIMIT): number {
  list.push(item);
  if (list.length > limit) {
    const dropped = list.length - limit;
    list.splice(0, dropped);
    return dropped;
  }
  return 0;
}

export function attachPageDiag(controllerState: Partial<ControllerState> & { diag?: WeakMap<Page, DiagBuffer> }, page: Page): DiagBuffer {
  if (!controllerState.diag) controllerState.diag = new WeakMap();
  const existing = controllerState.diag.get(page);
  if (existing) return existing;
  const buf: DiagBuffer = {
    responses: [],
    failed: [],
    downloads: [],
    errors: [],
    responsesSeq: 0,
    responsesDropped: 0,
    downloadsSeq: 0,
    downloadsDropped: 0,
  };
  controllerState.diag.set(page, buf);
  page.on('response', (res: Response) => {
    try {
      const hdrs = typeof res.headers === 'function' ? (res.headers() || {}) : {};
      const req = typeof res.request === 'function' ? res.request() : null;
      const frame = typeof res.frame === 'function' ? res.frame() : null;
      const dropped = pushRing(buf.responses, {
        url: fromBrowserLoopbackUrl(res.url?.() || ''),
        status: Number(res.status?.() ?? 0),
        contentType: String(hdrs['content-type'] || ''),
        contentLength: hdrs['content-length'] ?? null,
        resourceType: String(req?.resourceType?.() || ''),
        frameUrl: fromBrowserLoopbackUrl(frame?.url?.() || ''),
        ts: Date.now(),
      });
      buf.responsesDropped += dropped;
      buf.responsesSeq += 1;
    } catch { /* ignore listener errors */ }
  });
  page.on('requestfailed', (req: Request) => {
    try {
      const frame = typeof req.frame === 'function' ? req.frame() : null;
      pushRing(buf.failed, {
        url: fromBrowserLoopbackUrl(req.url?.() || ''),
        method: String(req.method?.() || 'GET'),
        resourceType: String(req.resourceType?.() || ''),
        errorText: String(req.failure?.()?.errorText || 'failed'),
        frameUrl: fromBrowserLoopbackUrl(frame?.url?.() || ''),
        ts: Date.now(),
      });
    } catch { /* ignore listener errors */ }
  });
  page.on('download', (dl: Download) => {
    try {
      const dropped = pushRing(buf.downloads, {
        url: fromBrowserLoopbackUrl(dl.url?.() || ''),
        suggestedFilename: String(dl.suggestedFilename?.() || ''),
        ts: Date.now(),
      });
      buf.downloadsDropped += dropped;
      buf.downloadsSeq += 1;
    } catch { /* ignore listener errors */ }
  });
  page.on('pageerror', (err: Error) => {
    pushRing(buf.errors, {
      kind: 'pageerror',
      message: String(err?.message || err).slice(0, 300),
      ts: Date.now(),
    });
  });
  page.on('console', (msg: ConsoleMessage) => {
    try {
      if (msg?.type?.() === 'error') {
        pushRing(buf.errors, {
          kind: 'console_error',
          message: String(msg.text?.() || '').slice(0, 300),
          ts: Date.now(),
        });
      }
    } catch { /* ignore listener errors */ }
  });
  return buf;
}

export async function getDiag(controllerState: Partial<ControllerState>, { recent = 20 }: { recent?: number | string } = {}): Promise<Record<string, unknown>> {
  const page = controllerState?.page;
  const limit = Math.max(1, Math.min(DIAG_RING_LIMIT, Number.parseInt(String(recent ?? 20), 10) || 20));
  const buf: DiagBuffer = (page && controllerState?.diag?.get(page)) || {
    responses: [],
    failed: [],
    downloads: [],
    errors: [],
    responsesSeq: 0,
    responsesDropped: 0,
    downloadsSeq: 0,
    downloadsDropped: 0,
  };
  const recentResponses = buf.responses.slice(-limit);
  const anomalies: Array<Record<string, unknown>> = [];
  for (const r of buf.responses) {
    const isRedirectOrNoContent = r.status === 204 || (r.status >= 300 && r.status < 400);
    const mime = (String(r.contentType || '').toLowerCase().split(';', 1)[0] ?? '').trim();
    const isDocOrFrame = r.resourceType === 'document' || r.resourceType === 'iframe';
    const isZero = !isRedirectOrNoContent && r.contentLength !== null && String(r.contentLength).trim() === '0';
    const isNonHtmlDoc = !isRedirectOrNoContent && isDocOrFrame && Boolean(mime)
      && !['text/html', 'application/xhtml+xml', 'text/plain', 'image/svg+xml', 'application/pdf', 'application/xml', 'text/xml'].includes(mime);
    if (r.status >= 400 || (isDocOrFrame && (isZero || isNonHtmlDoc))) {
      anomalies.push({
        kind: r.status >= 400 ? 'http_error' : (isNonHtmlDoc ? 'non_html_document' : 'zero_byte_document'),
        ...r,
      });
    }
  }
  for (const f of buf.failed) {
    anomalies.push({ kind: 'request_failed', ...f });
  }
  pruneClosedDialogs(controllerState);
  const hasDialogQueue = Array.isArray(controllerState?.dialogs);
  const dialogQueue = hasDialogQueue
    ? controllerState.dialogs!.filter((d) => Boolean(d))
    : (controllerState?.dialog ? [controllerState.dialog] : []);
  const headDialog = dialogQueue[0] ?? controllerState?.dialog ?? null;
  const activeDialog = headDialog ? describeDialog(headDialog) : null;
  const frames: Array<Record<string, unknown>> = [];
  if (page && typeof page.frames === 'function') {
    const main = typeof page.mainFrame === 'function' ? page.mainFrame() : null;
    for (const frame of page.frames()) {
      const fUrl = fromBrowserLoopbackUrl(frame.url?.() || '');
      let bodyTextLen: number | null = null;
      let readyState = '';
      let hasVisualChildren = false;
      if (!activeDialog) {
        try {
          const info = await frame.evaluate(() => {
            const doc = (globalThis as unknown as {
              document: {
                body?: { innerText?: string; querySelector: (s: string) => unknown } | null;
                readyState?: string;
              };
            }).document;
            const text = (doc.body?.innerText || '').trim();
            const visual = Boolean(doc.body?.querySelector('iframe,frame,canvas,svg,img,input,table,video'));
            return { len: text.length, readyState: doc.readyState || '', visual };
          });
          bodyTextLen = info.len;
          readyState = info.readyState;
          hasVisualChildren = Boolean(info.visual);
        } catch {
          bodyTextLen = null;
        }
      }
      const isAboutBlank = !fUrl || fUrl === 'about:blank';
      frames.push({
        url: fUrl,
        name: String(frame.name?.() || ''),
        isMain: frame === main,
        readyState,
        bodyTextLen,
        blank: !activeDialog && bodyTextLen === 0 && !hasVisualChildren && !isAboutBlank,
      });
    }
  }
  return {
    recent_responses: recentResponses,
    anomalies: anomalies.slice(-limit),
    downloads: buf.downloads.slice(-limit),
    errors: buf.errors.slice(-limit),
    frames,
    ...(activeDialog ? { active_dialog: activeDialog } : {}),
    ...(hasDialogQueue && dialogQueue.length > 0
      ? {
          pending_dialog_count: dialogQueue.length,
          pending_dialogs: dialogQueue.map((d) => describeDialog(d)),
        }
      : {}),
  };
}

let profile: string | undefined;
let stopping = false;
let idle: NodeJS.Timeout | undefined;
let queue: Promise<void> = Promise.resolve();
let server: Server | null = null;

const MUTATING_CONTROLLER_OPS = new Set(['upload', 'fill', 'type', 'select', 'check', 'uncheck', 'drag']);

export function evaluateExplorationGuard(
  request: Partial<ControllerRequest> | null | undefined,
  controllerState: Partial<ControllerState> = {},
): SafetyDecision {
  const exploration = request?.exploration;
  const safety = exploration?.safety;
  if (!safety) return { allowed: true, level: 'safe', category: 'safe', reason: '' };
  const safetyConfig: Record<string, unknown> = safety === true ? { mode: 'passive' } : safety;
  if (safetyConfig.enabled === false) return { allowed: true, level: 'safe', category: 'safe', reason: '' };

  const currentUrl = fromBrowserLoopbackUrl(controllerState.page?.url?.() || '');
  let origin = '';
  if (typeof safetyConfig.origin === 'string' && safetyConfig.origin) {
    origin = safetyConfig.origin;
  } else if (currentUrl) {
    try {
      const parsed = new URL(currentUrl).origin;
      origin = parsed === 'null' ? '' : parsed;
    } catch {
      origin = '';
    }
  }
  const [op = '', targetArg] = Array.isArray(request?.args) ? request.args : [];
  const act = exploration.action ?? {};

  const action = {
    name: String(act.name || exploration.label || '').trim(),
    role: String(act.role || '').trim(),
    href: ['open', 'navigate', 'goto'].includes(op) ? String(targetArg || '') : String(act.href || ''),
    method: MUTATING_CONTROLLER_OPS.has(op) ? 'POST' : String(act.method || ''),
    type: op === 'upload' ? 'file' : String(act.type || ''),
    download: Boolean(act.download),
    target: String(act.target || ''),
  };

  return classifyActionSafety(action, { ...safetyConfig, origin }) as unknown as SafetyDecision;
}

export function recordControllerTransition(
  controllerState: Partial<ControllerState>,
  request: Partial<ControllerRequest>,
  beforeUrl: string,
  afterUrl: string,
  blockedDecision: SafetyDecision | null = null,
) {
  if (!request?.exploration?.recordTransitions && !blockedDecision) return null;
  if (!Array.isArray(controllerState.explorationTransitions)) {
    controllerState.explorationTransitions = [];
  }
  const [op = '', targetArg] = Array.isArray(request.args) ? request.args : [];
  const action = request.exploration?.action || {};
  const blocked = Boolean(blockedDecision && !blockedDecision.allowed);
  const transition = recordExplorationTransition(
    controllerState.explorationTransitions as unknown as Parameters<typeof recordExplorationTransition>[0],
    {
    fromUrl: fromBrowserLoopbackUrl(beforeUrl || ''),
    toUrl: fromBrowserLoopbackUrl(afterUrl || beforeUrl || ''),
    kind: request.exploration?.kind,
    trigger: {
      name: String(action.name || request.exploration?.label || op || '').trim(),
      role: String(action.role || '').trim(),
      href: ['open', 'navigate', 'goto'].includes(op) ? String(targetArg || '') : String(action.href || ''),
      ref: String(action.ref || (typeof targetArg === 'string' && targetArg.startsWith('@e') ? targetArg : '')),
    },
    blocked,
    reason: blocked ? (blockedDecision?.reason ?? '') : '',
  });
  if (controllerState.explorationTransitions.length > TRANSITIONS_RING_LIMIT) {
    controllerState.explorationTransitions.splice(0, controllerState.explorationTransitions.length - TRANSITIONS_RING_LIMIT);
  }
  return transition;
}

export async function applyStorageStateToContext(
  context: BrowserContext | null | undefined,
  stateInput: string | Record<string, unknown> | null | undefined,
  { targetUrl = '' }: { targetUrl?: string } = {},
): Promise<void> {
  if (!context || !stateInput) return;
  let parsed: Record<string, unknown> | null = null;
  if (typeof stateInput === 'string') {
    if (!existsSync(stateInput)) return;
    parsed = JSON.parse(readFileSync(stateInput, 'utf8')) as Record<string, unknown>;
  } else if (typeof stateInput === 'object') {
    parsed = stateInput;
  }
  if (!parsed || typeof parsed !== 'object') return;
  const prepared = (typeof targetUrl === 'string' && /^https?:\/\//i.test(targetUrl)
    ? sessions.cloneStateForOrigin(parsed, targetUrl)
    : parsed) as Record<string, unknown>;
  let sessionStorageMap: unknown = null;
  let cleanState: Record<string, unknown> = prepared;
  if (Object.hasOwn(prepared, '_session_storage')) {
    sessionStorageMap = prepared._session_storage;
    cleanState = Object.fromEntries(Object.entries(prepared).filter(([k]) => k !== '_session_storage'));
  }
  await context.setStorageState(
    (isManagedLoopbackBlocked() ? toBrowserStorageState(cleanState) : cleanState) as Parameters<BrowserContext['setStorageState']>[0],
  );
  const mappedSessionStorage = sessionStorageMap
    ? (isManagedLoopbackBlocked()
      ? (toBrowserStorageState({ _session_storage: sessionStorageMap }) as Record<string, unknown>)._session_storage
      : sessionStorageMap)
    : null;
  if (mappedSessionStorage && typeof mappedSessionStorage === 'object' && Object.keys(mappedSessionStorage).length) {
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
}

export function resolveActionTimeoutMs(request: Partial<ControllerRequest> | null | undefined, stateTimeoutMs = 0, nowMs = Date.now()): number {
  const remaining = Math.max(1, Number(request?.deadline || nowMs) - nowMs - 200);
  const explicitSeconds = Number(
    request?.timeout_seconds
      ?? request?.timeoutSeconds
      ?? request?.launch?.timeout_seconds
      ?? request?.launch?.timeoutSeconds
      ?? 0,
  );
  const configuredMs = Number.isFinite(explicitSeconds) && explicitSeconds > 0
    ? Math.round(explicitSeconds * 1000)
    : (Number.isFinite(stateTimeoutMs) && stateTimeoutMs > 0 ? Math.round(stateTimeoutMs) : 0);
  return configuredMs > 0 ? Math.min(remaining, configuredMs) : remaining;
}

async function launch({ executablePath, stateFile, headed, ignoreHTTPSErrors, origin, timeout_seconds, timeoutSeconds }: LaunchConfig): Promise<void> {
  if (!executablePath) throw new Error(missingChromeMessage());
  const env: NodeJS.ProcessEnv = { ...process.env };
  browserTemp.prepare(env, key as unknown as undefined);
  profile = mkdtempSync(join(tmpdir(), 'autoskill-pw-'));
  state.origin = origin || null;
  const parsedTimeoutSec = Number(timeout_seconds ?? timeoutSeconds ?? 0);
  state.timeoutMs = Number.isFinite(parsedTimeoutSec) && parsedTimeoutSec > 0 ? Math.round(parsedTimeoutSec * 1000) : 0;
  const context = await chromium.launchPersistentContext(profile, {
    executablePath, env, headless: !headed, ignoreHTTPSErrors,
    viewport: headed ? null : { width: 1920, height: 1080 },
    args: [...QUIET_CHROME_ARGS, '--remote-debugging-port=0', ...(headed ? ['--start-maximized'] : [])],
  });
  try {
  if (typeof context.addInitScript === 'function') {
    await context.addInitScript(CLOSED_SHADOW_INIT_JS).catch(() => undefined);
  }
  let activePortRaw = '';
  for (let attempt = 0; attempt < 15; attempt += 1) {
    try {
      activePortRaw = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim();
      if (activePortRaw) break;
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : '';
      if (attempt === 14 || !['EBUSY', 'ENOENT', 'EPERM'].includes(code)) throw err;
    }
    await delay(40);
  }
  const [port = '', path = ''] = activePortRaw.split(/\r?\n/);
  state.cdpUrl = 'ws://127.0.0.1:' + port + path;
  if (origin) {
    let allowedUrl: URL | null = null;
    try {
      allowedUrl = new URL(toBrowserLoopbackUrl(origin));
    } catch {
      allowedUrl = null;
    }
    if (allowedUrl && (allowedUrl.protocol === 'http:' || allowedUrl.protocol === 'https:')) {
      const allowedOrigins = new Set([allowedUrl.origin]);
      if (allowedUrl.protocol === 'http:' && !allowedUrl.port) {
        allowedOrigins.add(`https://${allowedUrl.hostname}`);
      }
      await context.route('**/*', (route) => {
        const request = route.request();
        if (request.isNavigationRequest() && !request.frame().parentFrame()) {
          const rawUrl = request.url();
          if (/^(?:about:|data:|blob:)/i.test(rawUrl)) return route.continue();
          let reqOrigin = '';
          try {
            reqOrigin = new URL(rawUrl).origin;
          } catch {
            return route.abort();
          }
          if (!reqOrigin || reqOrigin === 'null' || !allowedOrigins.has(reqOrigin)) return route.abort();
        }
        return route.continue();
      });
    }
  }
  if (stateFile) {
    await applyStorageStateToContext(context, stateFile, { targetUrl: origin || '' });
  }
  function track(page: Page): void {
    state.page = page;
    attachPageDiag(state, page);
    state.tabs.set(page, (async () => {
      const cdp = await context.newCDPSession(page);
      try { return (await cdp.send('Target.getTargetInfo')).targetInfo.targetId; }
      finally { await cdp.detach(); }
    })().catch(() => null));
    page.on('crash', () => {
      const buf = state.diag.get(page);
      if (buf) {
        pushRing(buf.errors, {
          kind: 'page_crash',
          message: `页面标签页崩溃（${fromBrowserLoopbackUrl(page.url?.() || '') || 'unknown'}）`,
          ts: Date.now(),
        });
      }
      if (page === state.page) {
        clearPageDialogs(state, page);
        const alive = context.pages().filter((p) => p !== page && !p.isClosed());
        state.page = alive.at(-1);
      } else {
        clearPageDialogs(state, page);
      }
    });
    page.on('close', () => {
      state.tabs.delete(page);
      clearPageDialogs(state, page);
      if (page === state.page) {
        state.page = context.pages().at(-1);
      }
    });
  }
  for (const page of context.pages()) {
    track(page);
  }
  context.on('page', track);
  context.on('dialog', (dialog) => { enqueueDialog(state, dialog); });
  context.on('close', () => { if (!stopping) void stop(); });
  state.context = context;
  } catch (err) {
    state.context = undefined;
    await context.close().catch(() => undefined);
    throw err;
  }
}

async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  clearTimeout(idle);
  server?.close();
  try {
    await dismissPendingDialogs(state);
    await state.context?.close();
  } finally {
    withNamedLock('browser-controller', session ?? '', () => {
      try {
        if (Number(readFileSync(key + '.pid')) !== process.pid) return;
        for (const ending of ['.pid', '.owner.json']) {
          rmSync(key + ending, { force: true });
        }
      } catch { /* controller already unregistered */ }
    });
    browserTemp.release(browserTemp.location(key));
    if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function execute(request: ControllerRequest): Promise<unknown> {
  if (request.args[0] === 'close') {
    await stop();
    return {};
  }
  if (request.args[0] === 'exploration' && request.args[1] === 'transitions') {
    return { transitions: state.explorationTransitions.slice(-TRANSITIONS_RING_LIMIT) };
  }
  if (stopping || Date.now() >= request.deadline) throw new Error('浏览器命令已过期');
  if (!state.context) await launch(request.launch ?? {});
  const context = state.context!;
  const actionTimeoutMs = resolveActionTimeoutMs(request, state.timeoutMs);
  context.setDefaultTimeout(actionTimeoutMs);
  context.setDefaultNavigationTimeout(actionTimeoutMs);
  const beforeUrl = fromBrowserLoopbackUrl(state.page?.url() || '');
  const safetyDecision = evaluateExplorationGuard(request, state);
  if (!safetyDecision.allowed) {
    recordControllerTransition(state, request, beforeUrl, beforeUrl, safetyDecision);
    throw new Error(safetyDecision.reason || '操作被安全策略拦截');
  }
  const activeDialog = pruneClosedDialogs(state);
  const op = request.args[0] ?? '';
  if (op === 'diag') return getDiag(state, { recent: request.args[1] ?? 20 });
  if (op === 'dialog') {
    const [sub = '', textArg] = request.args.slice(1);
    if (sub === 'status') {
      return activeDialog
        ? {
            hasDialog: true,
            ...describeDialog(activeDialog),
            pending_count: state.dialogs.length,
            pending_dialogs: state.dialogs.map((d) => describeDialog(d)),
          }
        : { hasDialog: false, pending_count: 0 };
    }
    if (sub !== 'accept' && sub !== 'dismiss') {
      throw new Error(`不支持的 dialog 子命令：${sub || '(empty)'}（仅支持 status、accept、dismiss）`);
    }
    if (!activeDialog) throw new Error('当前没有浏览器对话框');
    try {
      const result = await (sub === 'accept'
        ? (textArg !== undefined
            ? activeDialog.accept(textArg)
            : (activeDialog.type() === 'prompt' ? activeDialog.accept(activeDialog.defaultValue()) : activeDialog.accept()))
        : activeDialog.dismiss());
      removeDialog(state, activeDialog);
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/No dialog is showing|Target page, context or browser has been closed|already handled/i.test(msg)) {
        removeDialog(state, activeDialog);
        throw new Error('当前原生对话框已关闭或已被处理（请重新触发对话框后再执行 accept/dismiss）');
      }
      throw error;
    }
  }
  if (activeDialog) {
    // Allow read-only session/URL inspection so diagnostics, syncTabs, and cancel stay unblocked.
    if (op === 'tab' && (!request.args[1] || request.args[1] === 'list')) {
      return {
        tabs: await Promise.all([...state.tabs].map(async ([tabPage, id], index) => ({
          index,
          tabId: await id,
          targetId: await id,
          title: '',
          url: fromBrowserLoopbackUrl(tabPage.url()),
          active: state.page === tabPage,
        }))),
        active_dialog: describeDialog(activeDialog),
        pending_dialog_count: state.dialogs.length,
      };
    }
    if (op === 'get' && request.args[1] === 'url') {
      return {
        url: fromBrowserLoopbackUrl(state.page?.url() || ''),
        active_dialog: describeDialog(activeDialog),
        pending_dialog_count: state.dialogs.length,
      };
    }
    throw new Error(DIALOG_BLOCKED);
  }
  const actionState = state as unknown as Parameters<typeof perform>[0];
  await probeDisabledOrReadonly(state, request);
  let notify: (dialog?: Dialog) => void = () => undefined;
  let dialogWon = false;
  const opened = new Promise<Record<string, unknown>>((resolve) => {
    notify = (dialog?: Dialog) => {
      dialogWon = true;
      if (dialog) enqueueDialog(state, dialog);
      const head = state.dialogs[0] ?? dialog ?? null;
      resolve({
        hasDialog: true,
        ...(head ? describeDialog(head) : {}),
        pending_dialog_count: state.dialogs.length,
      });
    };
  });
  context.once('dialog', notify);
  try {
    const actionPromise = perform(actionState, request).catch(async (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (op === 'upload' && state.page && /Node is not an HTMLInputElement/i.test(msg)) {
        const uploaded = await uploadXhtmlFilesViaCdp(context, state.page, request.args[1] ?? '', request.args.slice(2));
        if (uploaded) return {};
      }
      throw err;
    });
    actionPromise.catch((err: unknown) => {
      if (!dialogWon) return;
      const page = state.page;
      const buf = page ? state.diag.get(page) : undefined;
      const msg = stripAnsi(err instanceof Error ? err.message : String(err));
      if (buf && !/Target page, context or browser has been closed|No dialog is showing|already handled/i.test(msg)) {
        pushRing(buf.errors, { kind: 'post_dialog_action_error', message: msg.slice(0, 300), ts: Date.now() });
      }
    });
    const result = await Promise.race([actionPromise, opened]);
    const afterUrl = fromBrowserLoopbackUrl(state.page?.url() || '');
    const transition = recordControllerTransition(state, request, beforeUrl, afterUrl);
    if (transition && result && typeof result === 'object') {
      return { ...(result as Record<string, unknown>), explorationTransition: transition };
    }
    return result;
  } finally { context.off('dialog', notify); }
}

function resetIdle(): void {
  clearTimeout(idle);
  if (!stopping) idle = setTimeout(() => { void stop(); }, 30 * 60 * 1000);
}

function verifyAuthToken(provided: unknown, expected: string): boolean {
  if (!expected) return true;
  if (typeof provided !== 'string' || !provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function writeOwnerFile(file: string, data: Record<string, unknown>): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') {
    try { chmodSync(tmp, 0o600); } catch { /* ignore */ }
  }
  renameSync(tmp, file);
}

function readOwnerFile(file: string): Record<string, unknown> {
  try {
    const val: unknown = JSON.parse(readFileSync(file, 'utf-8'));
    return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
  } catch { return {}; }
}

if (session && endpoint) {
  const isTcpEndpoint = endpoint.startsWith('tcp://');
  const ipcToken = isTcpEndpoint ? (process.env.AUTOSKILL_IPC_TOKEN || randomBytes(32).toString('hex')) : '';
  const ipcServer = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (part) => {
      buffer += part;
      if (!buffer.endsWith('\n')) return;
      socket.pause();
      queue = queue.then(async () => {
        if (socket.destroyed) return;
        clearTimeout(idle);
        try {
          const request = JSON.parse(buffer) as ControllerRequest;
          if (isTcpEndpoint && !verifyAuthToken(request?.authToken, ipcToken)) {
            socket.end(JSON.stringify({ error: '未经授权的录制器 IPC 请求' }));
            return;
          }
          if (request && typeof request === 'object' && 'authToken' in request) {
            delete request.authToken;
          }
          socket.end(JSON.stringify({ data: await execute(request) ?? {} }));
        } catch (error) {
          const message = stripAnsi(error instanceof Error ? error.message : String(error));
          const isBrowserCrashed = /Browser closed|browser has been closed|Connection closed|ECONNRESET|Target page, context or browser has been closed/i.test(message)
            || (error instanceof Error && error.name === 'TargetClosedError');
          if (isBrowserCrashed) {
            state.context = undefined;
            await stop();
            socket.end(JSON.stringify({ error: message.slice(0, 1500), code: 'browser_crashed' }));
            return;
          }
          if (!state.context) await stop();
          const code = message === DIALOG_BLOCKED ? 'dialog_blocked' : undefined;
          socket.end(JSON.stringify({ error: message.slice(0, 1500), ...(code ? { code } : {}) }));
        } finally { resetIdle(); }
      }).catch(() => { socket.destroy(); });
    });
  });
  server = ipcServer;
  ipcServer.on('error', () => {
    void stop().catch(() => undefined).finally(() => process.exit(1));
  });
  const parsedTcp = isTcpEndpoint ? new URL(endpoint) : null;
  const tcpHost = parsedTcp?.hostname || '127.0.0.1';
  const tcpPort = parsedTcp ? Number(parsedTcp.port) : 0;
  const onListening = (): void => {
    if (isTcpEndpoint) {
      const addr = ipcServer.address();
      if (addr && typeof addr === 'object' && addr.port) {
        const boundEndpoint = `tcp://${tcpHost}:${addr.port}`;
        const ownerFile = key + '.owner.json';
        writeOwnerFile(ownerFile, { ...readOwnerFile(ownerFile), endpoint: boundEndpoint, token: ipcToken });
      }
    } else if (process.platform !== 'win32') {
      chmodSync(endpoint, 0o600);
    }
    resetIdle();
  };
  if (isTcpEndpoint) {
    ipcServer.listen(Number.isInteger(tcpPort) && tcpPort >= 0 ? tcpPort : 0, tcpHost, onListening);
  } else {
    ipcServer.listen(endpoint, onListening);
  }
  process.once('SIGTERM', () => { void stop(); });
}
