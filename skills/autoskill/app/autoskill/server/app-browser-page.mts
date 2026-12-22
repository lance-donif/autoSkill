import { textOrEmpty } from '../core/text.mts';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import * as browserConfig from '../browser-config.mts';
import * as browserDraft from '../browser-draft.mts';
import { PAGE_PREP_JS } from '../recorder/dom-discover.mts';
import { diffPageLines } from '../page-view.mts';
import { isFile } from '../files.mts';
import * as paths from '../paths.mts';
import * as projects from '../projects.mts';
import * as agent from '../recorder/agent.mts';
import { DIALOG_BLOCKED } from '../recorder/transport.mts';
import * as pageActions from '../recorder/page-actions.mts';
import { AttachedPage } from '../recorder/context.mts';
import { DOM_JS, PageProbe, RecordError, resolveTarget } from '../recorder/session.mts';
import * as sessions from '../sessions.mts';
import { JSONResponse } from './http.mts';
import {
  MAIN_MJS,
  asRecord,
  browserErrorResponse,
  errMessage,
  evalResult,
  originOfParts,
  pageViews,
  pause,
  recentNotices,
  setBoundedMap,
  setPageView,
  toAgentSelector,
  type JsonRecord,
  type LocatorLike,
} from './app-common.mts';

type CaptchaDraftMeta = JsonRecord & {
  draft?: JsonRecord | null;
  preStartUrl?: string;
  projectId?: string | null;
};

type StorageCookie = Parameters<ReturnType<Awaited<ReturnType<typeof chromium.connectOverCDP>>['contexts']>[number]['addCookies']>[0][number];

interface SnapshotQuery {
  full: boolean;
  force: boolean;
  hasSelector: boolean;
  interactive: boolean;
  delta: boolean;
  hasDepth: boolean;
  grep: string | null;
  context: number;
  offset: number | null;
  limit: number | null;
  isPartialSlice: boolean;
}

interface SnapshotSliceOptions {
  grep?: string | null;
  context?: number;
  offset?: number | null;
  limit?: number | null;
}

interface PreparedFrameAction {
  found: {
    context?: unknown;
    locators: LocatorLike[];
    mark?: string;
  };
  execArgs: string[];
}

interface PendingDialog {
  type: string;
  message: string;
}

interface PageTextView {
  url: string;
  lines: string[];
  text: string;
  messages: string[];
}

interface AgentErrorWithHint extends agent.AgentError {
  autoskillHint?: string;
}

interface StorageStateOrigin {
  origin?: string;
  localStorage?: Array<{ name?: string; value?: unknown }>;
}

function asAgentLocator(loc: unknown): LocatorLike | null {
  if (!asRecord(loc)) return null;
  return loc as unknown as LocatorLike;
}

function asRecordList(value: unknown): JsonRecord[] {
  if (!Array.isArray(value)) return [];
  return value.filter(asRecord);
}

export function solveCaptchaIsolated(pngBytes: Buffer, timeout = 20.0): Promise<string> {
  const runTimeoutMs = Math.max(1000, Math.min(Number(timeout), 20.0) * 1000);
  mkdirSync(paths.localPath(), { recursive: true });
  const folder = mkdtempSync(join(paths.localPath(), 'captcha-'));
  const tmpPng = join(folder, 'captcha.png');
  writeFileSync(tmpPng, pngBytes);
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [MAIN_MJS, 'captcha', tmpPng], {
      env: paths.childEnv({ AUTOSKILL_BRIDGE: 'off' }),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, runTimeoutMs);
    timer.unref();
    child.once('error', (err) => {
      clearTimeout(timer);
      rmSync(folder, { recursive: true, force: true });
      rejectPromise(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      rmSync(folder, { recursive: true, force: true });
      if (timedOut) {
        rejectPromise(new Error('验证码识别超时'));
        return;
      }
      const trimmedOut = stdout.trim();
      const trimmedErr = stderr.trim();
      let parsed: unknown = null;
      if (trimmedOut) {
        try { parsed = JSON.parse(trimmedOut); } catch { parsed = null; }
      }
      if (asRecord(parsed)) {
        if (code === 0 && typeof parsed.text === 'string' && parsed.text.trim()) {
          resolvePromise(parsed.text.trim());
          return;
        }
        if (parsed.error) {
          rejectPromise(new Error(String(parsed.error)));
          return;
        }
      }
      if (code === 0 && trimmedOut) {
        const line = (trimmedOut.split(/\r?\n/).pop() ?? '').trim();
        if (line) {
          resolvePromise(line);
          return;
        }
      }
      rejectPromise(new Error((trimmedErr || trimmedOut || `验证码识别失败（退出码 ${code}）`).slice(0, 300)));
    });
  });
}

export function decodeDataUrlPng(value: unknown): Buffer {
  if (typeof value === 'string' && value.startsWith('data:image/') && value.includes(',')) {
    const encoded = value.split(',', 2)[1];
    if (encoded === undefined) return Buffer.alloc(0);
    try { return Buffer.from(encoded, 'base64'); } catch { return Buffer.alloc(0); }
  }
  return Buffer.alloc(0);
}

export function looksLikeCssSelector(target: string): boolean {
  if (!target || target.startsWith('@')) return false;
  return /[#.[\]>:+~=\s]/.test(target) || target.toLowerCase() === 'img' || target.toLowerCase() === 'canvas';
}

export async function screenshotCaptchaTarget(browserSession: string, target: string, timeout: number): Promise<Buffer> {
  mkdirSync(paths.localPath(), { recursive: true });
  const folder = mkdtempSync(join(paths.localPath(), 'captcha-shot-'));
  const tmpPng = join(folder, 'captcha.png');
  try {
    try {
      await agent.callAsync(browserSession, ['screenshot', target, tmpPng], { timeout });
    } catch (error) {
      if (!(error instanceof agent.AgentError)) throw error;
    }
    if (isFile(tmpPng)) return readFileSync(tmpPng);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  return Buffer.alloc(0);
}

export async function captureExplicitCssCaptcha(browserSession: string, selector: string, timeout: number): Promise<[Buffer, boolean]> {
  const inspectJs = `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return JSON.stringify({kind: 'missing'});
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA') return JSON.stringify({kind: 'input'});
    if (tag !== 'IMG' && tag !== 'CANVAS') return JSON.stringify({kind: 'other'});
    try {
      if (tag === 'CANVAS') return JSON.stringify({kind: 'image', dataUrl: el.toDataURL('image/png')});
      const w = el.naturalWidth || el.width || el.clientWidth;
      const h = el.naturalHeight || el.height || el.clientHeight;
      if (!w || !h) return JSON.stringify({kind: 'empty'});
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(el, 0, 0, w, h);
      return JSON.stringify({kind: 'image', dataUrl: c.toDataURL('image/png')});
    } catch (_e) { return JSON.stringify({kind: 'tainted'}); }
  })()`;
  let raw: unknown;
  try {
    raw = evalResult(await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: inspectJs, timeout }));
  } catch (error) {
    if (error instanceof agent.AgentError) return [Buffer.alloc(0), false];
    throw error;
  }
  if (typeof raw === 'string' && raw.startsWith('data:image/')) return [decodeDataUrlPng(raw), false];
  let info: JsonRecord = {};
  if (typeof raw === 'string' && raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (asRecord(parsed)) info = parsed;
    } catch { info = {}; }
  } else if (asRecord(raw)) {
    info = raw;
  }
  if (info.kind === 'input') return [Buffer.alloc(0), true];
  if (info.kind === 'image') {
    const png = decodeDataUrlPng(info.dataUrl);
    if (png.length) return [png, false];
  }
  if (info.kind === 'tainted') return [await screenshotCaptchaTarget(browserSession, selector, timeout), false];
  return [Buffer.alloc(0), false];
}

export const CAPTCHA_DISCOVER_JS = `(() => {
  const kw = /captcha|验证码|code|verify|kaptcha|checkcode|vcode|yzm|authcode|imgcode/i;
  const esc = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
  const cssPath = (el) => {
    if (!el || el.nodeType !== 1) return '';
    if (el.id && document.querySelectorAll('#' + esc(el.id)).length === 1) return '#' + esc(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && parts.length < 6) {
      if (cur.id && document.querySelectorAll('#' + esc(cur.id)).length === 1) { parts.unshift('#' + esc(cur.id)); break; }
      const tag = cur.tagName.toLowerCase();
      let idx = 1;
      let sib = cur.previousElementSibling;
      while (sib) { if (sib.tagName === cur.tagName) idx += 1; sib = sib.previousElementSibling; }
      parts.unshift(tag + ':nth-of-type(' + idx + ')');
      cur = cur.parentElement;
    }
    const sel = parts.join(' > ');
    try { return (sel && document.querySelector(sel) === el) ? sel : ''; } catch (_e) { return ''; }
  };
  const isVisible = (el, minW, minH, maxW, maxH) => {
    const r = el.getBoundingClientRect();
    if (!r || r.width < minW || r.height < minH || r.width > maxW || r.height > maxH) return false;
    const st = window.getComputedStyle(el);
    if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0) return false;
    if (el.tagName === 'IMG' && (!el.complete || el.naturalWidth === 0)) return false;
    return true;
  };
  let captchaInput = null;
  for (const inp of document.querySelectorAll('input')) {
    const t = (inp.type || 'text').toLowerCase();
    if (['hidden', 'submit', 'button', 'checkbox', 'radio', 'password', 'file'].includes(t)) continue;
    if (!isVisible(inp, 30, 14, 600, 120)) continue;
    const labelText = inp.id ? ((document.querySelector('label[for="' + esc(inp.id) + '"]') || {}).textContent || '') : '';
    const text = [inp.placeholder, inp.name, inp.id, inp.className, inp.getAttribute('aria-label'), labelText].join(' ');
    if (kw.test(text)) { captchaInput = inp; break; }
  }
  const nearSet = new Set();
  if (captchaInput) {
    let box = captchaInput.parentElement;
    for (let depth = 0; box && depth < 4; depth += 1, box = box.parentElement) {
      for (const el of box.querySelectorAll('img, canvas')) nearSet.add(el);
      if (nearSet.size > 0) break;
    }
  }
  let best = null;
  let bestScore = 0;
  for (const el of document.querySelectorAll('img, canvas')) {
    if (!isVisible(el, 20, 12, 600, 250)) continue;
    const r = el.getBoundingClientRect();
    const src = el.tagName === 'IMG' ? (el.getAttribute('src') || '') : '';
    const hay = [el.alt, el.title, el.className, el.id, el.getAttribute('name'), el.getAttribute('aria-label'), src].join(' ');
    let score = 0;
    if (kw.test(hay)) score += 100;
    if (nearSet.has(el)) score += 80;
    if (el.tagName === 'CANVAS') score += 40;
    if (el.tagName === 'IMG' && /^(data:image\\/|blob:)/i.test(src)) score += 35;
    const ratio = r.width / Math.max(1, r.height);
    if (ratio >= 1.2 && ratio <= 6.0 && r.width <= 320 && r.height <= 120) score += 20;
    if (score > bestScore) { bestScore = score; best = el; }
  }
  const inputSelector = captchaInput ? cssPath(captchaInput) : '';
  if (!best || bestScore < 35) return JSON.stringify({found: false, inputSelector});
  let dataUrl = '';
  let tainted = false;
  try {
    if (best.tagName === 'CANVAS') {
      dataUrl = best.toDataURL('image/png');
    } else {
      const r = best.getBoundingClientRect();
      const w = best.naturalWidth || best.width || Math.round(r.width);
      const h = best.naturalHeight || best.height || Math.round(r.height);
      if (w > 0 && h > 0) {
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(best, 0, 0, w, h);
        dataUrl = c.toDataURL('image/png');
      }
    }
  } catch (_e) {
    tainted = true;
  }
  return JSON.stringify({found: true, dataUrl, tainted, selector: cssPath(best), inputSelector});
})()`;

export async function autoDiscoverCaptcha(browserSession: string, timeout: number): Promise<[Buffer, string, string]> {
  const raw = evalResult(await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: CAPTCHA_DISCOVER_JS, timeout }));
  if (typeof raw === 'string' && raw.startsWith('data:image/')) return [decodeDataUrlPng(raw), '', ''];
  let info: JsonRecord = {};
  if (typeof raw === 'string' && raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (asRecord(parsed)) info = parsed;
    } catch { info = {}; }
  } else if (asRecord(raw)) {
    info = raw;
  }
  const inputSelector = String(info.inputSelector || '');
  const imgSelector = String(info.selector || '');
  if (!info.found) return [Buffer.alloc(0), inputSelector, ''];
  let pngBytes = decodeDataUrlPng(info.dataUrl);
  if (!pngBytes.length && imgSelector) {
    pngBytes = await screenshotCaptchaTarget(browserSession, imgSelector, timeout);
  }
  return [pngBytes, inputSelector, imgSelector];
}

export async function captureCaptchaImage(
  browserSession: string,
  imgTarget: string,
  inputTarget: string,
  timeout: number,
): Promise<[Buffer, string, string]> {
  const useAuto = !imgTarget || imgTarget.toLowerCase() === 'auto' || (Boolean(inputTarget) && imgTarget === inputTarget);
  let fallbackTarget = '';
  if (!useAuto) {
    if (imgTarget.startsWith('@')) fallbackTarget = imgTarget;
    else if (looksLikeCssSelector(imgTarget)) {
      const [pngBytes, isInput] = await captureExplicitCssCaptcha(browserSession, imgTarget, timeout);
      if (pngBytes.length) return [pngBytes, '', imgTarget];
      if (!isInput) fallbackTarget = imgTarget;
    }
  }
  let pngBytes: Buffer = Buffer.alloc(0);
  let autoInput = '';
  let discoveredImg = '';
  try {
    const discovered = await autoDiscoverCaptcha(browserSession, timeout);
    pngBytes = discovered[0];
    autoInput = discovered[1];
    discoveredImg = discovered[2];
  } catch (error) {
    if (!(error instanceof agent.AgentError) || !fallbackTarget) throw error;
  }
  if (!pngBytes.length && fallbackTarget) {
    pngBytes = await screenshotCaptchaTarget(browserSession, fallbackTarget, timeout);
    discoveredImg = fallbackTarget;
  }
  return [pngBytes, autoInput, discoveredImg];
}

export async function rawBrowserCaptcha(
  browserSession: string,
  args: string[],
  timeout: number,
  options: CaptchaDraftMeta = {},
): Promise<JsonRecord | JSONResponse> {
  const { draft, preStartUrl = '', ...draftMeta } = options;
  if (![1, 2, 3].includes(args.length)) {
    throw new Error('captcha 命令格式：["captcha"]、["captcha", "<图片目标|auto>"] 或 ["captcha", "<图片目标|auto>", "<输入框目标>"]');
  }
  let imgTarget = (args.length >= 2 ? (args[1] ?? '').trim() : '').replace(/^e(\d+)$/, '@e$1');
  let inputTarget = (args.length === 3 ? (args[2] ?? '').trim() : '').replace(/^e(\d+)$/, '@e$1');
  const draftRec = asRecord(draft) ? draft : {};
  const draftRefs = asRecord(draftRec.refs) ? draftRec.refs : {};
  if (args.length === 3 && imgTarget.toLowerCase() === 'auto' && inputTarget.startsWith('@')) {
    const refEntry = asRecord(draftRefs[inputTarget.slice(1)]) ? draftRefs[inputTarget.slice(1)] : null;
    if (String(asRecord(refEntry) ? refEntry.role || '' : '').toLowerCase() === 'img') {
      imgTarget = inputTarget;
      inputTarget = '';
    }
  }
  const stepTimeout = Math.min(timeout, 15.0);
  const projectIdRaw = typeof draftMeta.projectId === 'string' && draftMeta.projectId
    ? draftMeta.projectId
    : (typeof draftRec.project_id === 'string' && draftRec.project_id ? draftRec.project_id : 'default');
  const recCtx = {
    project_id: projectIdRaw,
    refs: draftRefs as Record<string, { role?: string; name?: string; [k: string]: unknown }>,
    context: Array.isArray(draftRec.context) ? draftRec.context : [],
    steps: Array.isArray(draftRec.steps) ? draftRec.steps : [],
  } as Parameters<typeof resolveTarget>[0];
  let explicitImgLocs: LocatorLike[] | null = null;
  let explicitInputLocs: LocatorLike[] | null = null;
  try {
    if (imgTarget && imgTarget.toLowerCase() !== 'auto' && imgTarget !== inputTarget) {
      explicitImgLocs = (await resolveTarget(recCtx, imgTarget, true, { browserSession, useAsync: true })).locators as LocatorLike[];
    }
    if (inputTarget) {
      explicitInputLocs = (await resolveTarget(recCtx, inputTarget, true, { browserSession, useAsync: true })).locators as LocatorLike[];
    }
  } catch (error) {
    if (error instanceof RecordError) {
      return new JSONResponse({ ok: false, code: error.code || 'validation_error', error: error.message, detail: error.message }, { status_code: 400 });
    }
    if (error instanceof agent.AgentError) return browserErrorResponse(error);
    throw error;
  }
  let pngBytes: Buffer;
  let autoInput: string;
  let discoveredImg: string;
  try {
    [pngBytes, autoInput, discoveredImg] = await captureCaptchaImage(browserSession, imgTarget, inputTarget, stepTimeout);
  } catch (error) {
    if (error instanceof agent.AgentError) return browserErrorResponse(error);
    throw error;
  }
  if (!pngBytes.length) {
    const message = `未能截取验证码图片：${imgTarget || 'auto'}`;
    browserDraft.recordBlocker(browserSession, { category: 'captcha_failed', reason: message }, draftMeta as Parameters<typeof browserDraft.recordBlocker>[2]);
    return new JSONResponse({ ok: false, code: 'browser_error', error: message, detail: message }, { status_code: 400 });
  }
  let recognized: string;
  try {
    recognized = await solveCaptchaIsolated(pngBytes, timeout);
  } catch (error) {
    const message = errMessage(error);
    browserDraft.recordBlocker(browserSession, { category: 'captcha_failed', reason: message }, draftMeta as Parameters<typeof browserDraft.recordBlocker>[2]);
    throw error;
  }
  const fillTarget = inputTarget || (args.length === 1 || imgTarget.toLowerCase() === 'auto' || args.length === 3 ? autoInput : '');
  if (fillTarget) {
    try {
      await agent.callAsync(browserSession, ['fill', toAgentSelector(fillTarget), recognized], { timeout: stepTimeout });
    } catch (error) {
      if (error instanceof agent.AgentError) return browserErrorResponse(error);
      throw error;
    }
    const inputLocs: LocatorLike[] = explicitInputLocs
      ?? (await resolveTarget(recCtx, fillTarget, true, { browserSession, useAsync: true })
        .then((f) => f.locators as LocatorLike[])
        .catch(() => [{ by: 'css', value: fillTarget }]));
    const imageLocs: LocatorLike[] | null = explicitImgLocs
      ?? (discoveredImg
        ? await resolveTarget(recCtx, discoveredImg, true, { browserSession, useAsync: true })
          .then((f) => f.locators as LocatorLike[])
          .catch(() => [{ by: 'css', value: discoveredImg }])
        : null);
    if (inputLocs.length && imageLocs?.length) {
      browserDraft.recordRawStep(browserSession, ['captcha'], {
        locators: inputLocs,
        imageLocators: imageLocs,
        startUrl: preStartUrl,
        ...draftMeta,
      } as Parameters<typeof browserDraft.recordRawStep>[2]);
    }
  }
  const updated = browserDraft.readDraft(browserSession);
  const gateInfo = browserDraft.gateOfDraft(updated);
  const data = { text: recognized, ...(fillTarget ? { filled: fillTarget } : {}) };
  return updated.write_ops > 0 && updated.steps.length > 0
    ? { ok: true, data, draft_steps: updated.steps.length, gate: gateInfo.gate, can_stop: gateInfo.can_stop }
    : { ok: true, data };
}

export async function captureOriginState(browserSession: string, timeout: number): Promise<[string, JsonRecord, JsonRecord]> {
  const rawUrl: unknown = await agent.callAsync(browserSession, ['get', 'url'], { timeout });
  const fromUrl = asRecord(rawUrl) ? String(rawUrl.url || '') : (typeof rawUrl === 'string' ? rawUrl : '');
  const [fromOrigin] = originOfParts(fromUrl);
  const storageExpr = 'JSON.stringify({local: Object.fromEntries(Object.entries(localStorage)), session: Object.fromEntries(Object.entries(sessionStorage))})';
  const rawStorage = evalResult(await agent.callAsync(browserSession, ['eval', storageExpr], { timeout }));
  const parsedStorageRaw: unknown = typeof rawStorage === 'string' && rawStorage ? JSON.parse(rawStorage) : {};
  const parsedStorage = asRecord(parsedStorageRaw) ? parsedStorageRaw : {};
  const localA: JsonRecord = asRecord(parsedStorage.local) ? parsedStorage.local : {};
  const sessionA: JsonRecord = asRecord(parsedStorage.session) ? parsedStorage.session : {};
  let rawState: JsonRecord = { cookies: [], origins: [] };
  mkdirSync(paths.localPath(), { recursive: true });
  const folder = mkdtempSync(join(paths.localPath(), 'auth-state-'));
  try {
    const tmpState = join(folder, 'state.json');
    await agent.callAsync(browserSession, ['state', 'save', tmpState], { timeout });
    if (isFile(tmpState)) {
      const loaded: unknown = JSON.parse(readFileSync(tmpState, 'utf8'));
      if (asRecord(loaded)) rawState = loaded;
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  if (fromOrigin && Object.keys(localA).length) {
    const origins: StorageStateOrigin[] = Array.isArray(rawState.origins)
      ? rawState.origins.filter(asRecord) as StorageStateOrigin[]
      : [];
    const existingA = origins.find((o) => o.origin === fromOrigin);
    if (!existingA) {
      origins.push({
        origin: fromOrigin,
        localStorage: Object.entries(localA).map(([k, v]) => ({ name: String(k), value: String(v) })),
      });
    } else {
      const ls = Array.isArray(existingA.localStorage) ? existingA.localStorage : [];
      const seen = new Set(ls.filter(asRecord).map((i) => i.name));
      for (const [k, v] of Object.entries(localA)) {
        if (!seen.has(String(k))) ls.push({ name: String(k), value: String(v) });
      }
      existingA.localStorage = ls;
    }
    rawState.origins = origins;
  }
  return [fromOrigin, rawState, sessionA];
}

export async function injectCdpCookies(browserSession: string, cookies: StorageCookie[], timeout: number): Promise<void> {
  if (!cookies.length) return;
  const cdpInfo: unknown = (await agent.callAsync(browserSession, ['get', 'cdp-url'], { timeout })) || {};
  const cdpUrl = asRecord(cdpInfo) && typeof cdpInfo.cdpUrl === 'string' ? cdpInfo.cdpUrl : null;
  if (!cdpUrl) return;
  const browser = await chromium.connectOverCDP(cdpUrl);
  try {
    const contexts = browser.contexts();
    const firstContext = contexts[0];
    if (firstContext) await firstContext.addCookies(cookies);
  } finally {
    await browser.close();
  }
}

export function originLocalStorage(state: JsonRecord, origin: string): Record<string, string> {
  const result: Record<string, string> = {};
  const origins = Array.isArray(state.origins) ? state.origins : [];
  for (const entry of origins) {
    if (asRecord(entry) && entry.origin === origin) {
      const items = Array.isArray(entry.localStorage) ? entry.localStorage : [];
      for (const item of items) {
        if (asRecord(item) && typeof item.name === 'string') result[item.name] = textOrEmpty(item.value);
      }
    }
  }
  return result;
}

export async function rawBrowserAuthTransfer(
  browserSession: string,
  args: string[],
  timeout: number,
  options: CaptchaDraftMeta = {},
): Promise<JsonRecord | JSONResponse> {
  const { projectId = null, ...draftMeta } = options;
  if (args.length !== 2) throw new Error('auth-transfer 命令格式：["auth-transfer", "<目标地址B>"]');
  const targetUrl = (args[1] ?? '').trim();
  const [targetOrigin, targetHost] = originOfParts(targetUrl);
  if (!targetOrigin) throw new Error('auth-transfer 目标地址必须以 http:// 或 https:// 开头');
  let fromOrigin: string;
  let targetCookies: JsonRecord[];
  let targetLocal: Record<string, string>;
  let targetSession: JsonRecord;
  let finalUrl: string;
  let finalTitle: string;
  try {
    let rawState: JsonRecord;
    let sessionA: JsonRecord;
    [fromOrigin, rawState, sessionA] = await captureOriginState(browserSession, timeout);
    const clonedState = sessions.cloneStateForOrigin(rawState, targetUrl, { sessionStorage: sessionA } as unknown as Parameters<typeof sessions.cloneStateForOrigin>[2]) as JsonRecord;
    targetCookies = asRecordList(clonedState.cookies).filter(
      (c) => String(c.domain || '').replace(/^\./, '').toLowerCase() === targetHost.toLowerCase(),
    );
    await injectCdpCookies(browserSession, targetCookies as unknown as StorageCookie[], timeout);
    await agent.callAsync(browserSession, ['open', targetUrl], { timeout });
    targetLocal = originLocalStorage(clonedState, targetOrigin);
    const sessionStorageMap = asRecord(clonedState._session_storage) ? clonedState._session_storage : {};
    targetSession = asRecord(sessionStorageMap[targetOrigin]) ? sessionStorageMap[targetOrigin] : {};
    if (Object.keys(targetLocal).length || Object.keys(targetSession).length) {
      const injectScript = `(() => {
        const ls = ${JSON.stringify(targetLocal)};
        const ss = ${JSON.stringify(targetSession)};
        for (const [k, v] of Object.entries(ls)) window.localStorage.setItem(k, String(v));
        for (const [k, v] of Object.entries(ss)) window.sessionStorage.setItem(k, String(v));
        return true;
      })()`;
      await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: injectScript, timeout });
    }
    await agent.callAsync(browserSession, ['reload'], { timeout });
    const finalUrlRaw: unknown = await agent.callAsync(browserSession, ['get', 'url'], { check: false, timeout: 15 });
    const finalTitleRaw: unknown = await agent.callAsync(browserSession, ['get', 'title'], { check: false, timeout: 15 });
    finalUrl = asRecord(finalUrlRaw) ? String(finalUrlRaw.url || targetUrl) : (typeof finalUrlRaw === 'string' && finalUrlRaw ? finalUrlRaw : targetUrl);
    finalTitle = asRecord(finalTitleRaw) ? String(finalTitleRaw.title || '') : (typeof finalTitleRaw === 'string' ? finalTitleRaw : '');
    if (projectId) {
      let scopeOpts: Record<string, string> = {};
      try {
        const infoRaw: unknown = projects.getProject(projectId);
        const info = asRecord(infoRaw) ? infoRaw : {};
        const env = asRecord(info.environment) ? info.environment : {};
        const acc = asRecord(info.account) ? info.account : {};
        const platformId = String(acc.platform_id || env.platform_id || '');
        const envId = String(env.id || '');
        const accId = String(acc.id || '');
        if (platformId || envId || accId) {
          scopeOpts = { platformId, environmentId: envId, accountId: accId };
        }
      } catch {
        // Fall back to project-level session scope when project metadata is unavailable.
      }
      sessions.save(projectId, clonedState as unknown as Parameters<typeof sessions.save>[1], null, scopeOpts as unknown as Parameters<typeof sessions.save>[3]);
    }
    browserDraft.recordRawStep(browserSession, ['goto', finalUrl || targetUrl], {
      ...draftMeta,
      ...(projectId ? { projectId } : {}),
    } as Parameters<typeof browserDraft.recordRawStep>[2]);
  } catch (error) {
    if (error instanceof agent.AgentError) return browserErrorResponse(error);
    throw error;
  }
  return {
    ok: true,
    data: {
      from_origin: fromOrigin,
      to_origin: targetOrigin,
      url: finalUrl,
      requested_url: targetUrl,
      target_reached: finalUrl.replace(/\/+$/, '') === targetUrl.replace(/\/+$/, ''),
      next: '用 snapshot -c 核对目标业务页和权限；注入完成不代表登录成功，不反复注入或重开浏览器。',
      title: finalTitle,
      cookies_copied: targetCookies.length,
      local_storage_keys: Object.keys(targetLocal).sort(),
      session_storage_keys: Object.keys(targetSession).sort(),
    },
  };
}

export function sameSnapshotViewUrl(urlA: unknown, urlB: unknown): boolean {
  const norm = (u: unknown) => browserConfig.fromBrowserLoopbackUrl(String(u || '').trim()).replace(/\/+$/, '');
  return norm(urlA) === norm(urlB);
}

export function normalizeSnapshotText(text: string): string {
  return text.replace(/\r\n?/g, '\n').split('\n').map((line) => line.replace(/[ \t]+$/g, '')).join('\n').trim();
}

export function snapshotShortHash(normalizedText: string): string {
  return createHash('sha256').update(normalizedText, 'utf8').digest('hex').slice(0, 12);
}

export function countVisibleSnapshotRefs(text: string): number {
  const matches = text.match(/\[ref=e\d+\]/g);
  return matches ? matches.length : 0;
}

export function parseRawSnapshotQuery(args: string[]): SnapshotQuery {
  let full = false;
  let force = false;
  let hasSelector = false;
  let interactive = false;
  let delta = false;
  let hasDepth = false;
  let grep: string | null = null;
  let context = 0;
  let offset: number | null = null;
  let limit: number | null = null;
  const rest = args.slice(1);
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i] ?? '';
    if (tok === '--full') {
      full = true;
    } else if (tok === '--force') {
      force = true;
    } else if (tok === '-s' || tok === '--selector' || tok.startsWith('--selector=')) {
      hasSelector = true;
      if (tok === '-s' || tok === '--selector') i += 1;
    } else if (tok === '-i' || tok === '--interactive') {
      interactive = true;
    } else if (tok === '--delta') {
      delta = true;
    } else if (tok === '-d' || tok === '--depth' || tok.startsWith('--depth=')) {
      hasDepth = true;
      if (tok === '-d' || tok === '--depth') i += 1;
    } else if (tok === '--grep') {
      if (i + 1 >= rest.length) throw new Error('--grep 需要提供匹配词');
      grep = String(rest[++i]);
      if (!grep.trim()) throw new Error('--grep 匹配词不能为空');
    } else if (tok.startsWith('--grep=')) {
      grep = tok.slice('--grep='.length);
      if (!grep.trim()) throw new Error('--grep 匹配词不能为空');
    } else if (tok === '--context' || tok === '-C') {
      if (i + 1 >= rest.length) throw new Error(`${tok} 需要提供非负整数行数`);
      const n = Number.parseInt(rest[++i] ?? '', 10);
      if (!Number.isInteger(n) || n < 0) throw new Error(`${tok} 参数必须是非负整数`);
      context = n;
    } else if (tok.startsWith('--context=')) {
      const n = Number.parseInt(tok.slice('--context='.length), 10);
      if (!Number.isInteger(n) || n < 0) throw new Error('--context 参数必须是非负整数');
      context = n;
    } else if (tok === '--offset') {
      if (i + 1 >= rest.length) throw new Error('--offset 需要提供非负整数偏移');
      const n = Number.parseInt(rest[++i] ?? '', 10);
      if (!Number.isInteger(n) || n < 0) throw new Error('--offset 参数必须是非负整数');
      offset = n;
    } else if (tok.startsWith('--offset=')) {
      const n = Number.parseInt(tok.slice('--offset='.length), 10);
      if (!Number.isInteger(n) || n < 0) throw new Error('--offset 参数必须是非负整数');
      offset = n;
    } else if (tok === '--limit') {
      if (i + 1 >= rest.length) throw new Error('--limit 需要提供正整数行数');
      const n = Number.parseInt(rest[++i] ?? '', 10);
      if (!Number.isInteger(n) || n < 1) throw new Error('--limit 参数必须是正整数');
      limit = n;
    } else if (tok.startsWith('--limit=')) {
      const n = Number.parseInt(tok.slice('--limit='.length), 10);
      if (!Number.isInteger(n) || n < 1) throw new Error('--limit 参数必须是正整数');
      limit = n;
    }
  }
  const hasSliceOrGrep = grep !== null || offset !== null || limit !== null;
  const isPartialSlice = !hasSelector && !interactive && !hasDepth && hasSliceOrGrep;
  return { full, force, hasSelector, interactive, delta, hasDepth, grep, context, offset, limit, isPartialSlice };
}

export function fallbackFilterSnapshotText(fullText: unknown, options: SnapshotSliceOptions = {}): JsonRecord {
  const { grep = null, context = 0, offset = null, limit = null } = options;
  const text = typeof fullText === 'string' ? fullText : '';
  const allLines = text.length > 0 ? text.split('\n') : [];
  const rawGrep = typeof grep === 'string' ? grep.trim() : '';
  const hasGrep = rawGrep.length > 0;
  const hasSlice = (offset !== null && offset !== undefined) || (limit !== null && limit !== undefined);
  let working = allLines;
  const meta: JsonRecord = { partial: true, full: false, total_lines: allLines.length };
  if (hasGrep) {
    const terms = rawGrep.toLowerCase().split(/\s+/).filter(Boolean);
    const hits: number[] = [];
    for (let i = 0; i < allLines.length; i += 1) {
      const line = allLines[i] ?? '';
      const lower = line.toLowerCase();
      if (terms.every((t) => lower.includes(t))) hits.push(i);
    }
    const ctx = Math.max(0, Number.parseInt(String(context ?? 0), 10) || 0);
    const mask = new Uint8Array(allLines.length);
    for (const hit of hits) {
      const lo = Math.max(0, hit - ctx);
      const hi = Math.min(allLines.length - 1, hit + ctx);
      for (let k = lo; k <= hi; k += 1) {
        mask[k] = 1;
      }
    }
    working = allLines.filter((_, idx) => mask[idx] === 1);
    meta.matched_count = hits.length;
    meta.grep = rawGrep;
  }
  if (hasSlice) {
    const total = working.length;
    const start = Math.max(0, Number(offset) || 0);
    const count = Number(limit) > 0 ? Number(limit) : 50;
    working = working.slice(start, start + count);
    const hasMore = start + count < total;
    meta.offset = start;
    meta.limit = count;
    meta.has_more = hasMore;
    meta.next_offset = hasMore ? start + count : null;
  }
  return { snapshot: working.join('\n'), ...meta };
}

export function sliceSnapshotInMemory(fullText: string, snapQuery: SnapshotQuery): JsonRecord {
  const opts = {
    grep: snapQuery.grep,
    context: snapQuery.context,
    offset: snapQuery.offset,
    limit: snapQuery.limit,
  };
  if (typeof pageActions.filterSnapshotLines === 'function') {
    const out: unknown = pageActions.filterSnapshotLines(fullText, opts);
    if (asRecord(out) && typeof out.snapshot === 'string') {
      return { ...out, partial: true, full: false };
    }
  }
  return fallbackFilterSnapshotText(fullText, opts);
}

/** The selector of the element a deep target resolved to, wherever its recorded paths point. */
export function hitCss(found: { mark?: string } | null | undefined): string {
  return found?.mark ? `[data-autoskill-hit="${found.mark}"]` : '';
}

/** Hover or click an element marked inside a same-origin iframe with the real mouse, at its place in the top viewport. */
export async function pointInFrame(browserSession: string, mark: string, op: string): Promise<JsonRecord> {
  const script = `JSON.stringify((() => {
    const frame = document.querySelector('[data-autoskill-frame="${mark}"]');
    const el = frame?.contentDocument?.querySelector('[data-autoskill-hit="${mark}"]');
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const outer = frame.getBoundingClientRect();
    const inner = el.getBoundingClientRect();
    return { x: outer.left + frame.clientLeft + inner.left + inner.width / 2, y: outer.top + frame.clientTop + inner.top + inner.height / 2 };
  })())`;
  const res = await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: script, timeout: 10 });
  const raw = asRecord(res) ? res.result : undefined;
  const pointRaw: unknown = typeof raw === 'string' && raw !== 'null' ? JSON.parse(raw) : null;
  const point = asRecord(pointRaw) && typeof pointRaw.x === 'number' && typeof pointRaw.y === 'number'
    ? { x: pointRaw.x, y: pointRaw.y }
    : null;
  if (!point) throw new agent.AgentError('iframe 里的这个元素已经不在页面上：先 ["snapshot"] 再操作');
  await agent.callAsync(browserSession, ['mouse', 'move', String(Math.round(point.x)), String(Math.round(point.y))], { timeout: 10 });
  if (op === 'hover') return { hovered: true };
  await agent.callAsync(browserSession, ['mouse', 'down'], { timeout: 10 });
  await agent.callAsync(browserSession, ['mouse', 'up'], { timeout: 10 });
  return { clicked: true };
}

export const FRAME_ACT_DONE: Record<string, string> = {
  click: 'clicked', dblclick: 'clicked', hover: 'hovered', focus: 'focused', scrollintoview: 'scrolled',
  fill: 'filled', type: 'typed', select: 'selected', check: 'checked', uncheck: 'unchecked',
  press: 'pressed', upload: 'uploaded',
};

/**
 * Act on an element two iframes down, where neither a native selector nor a native ref reaches. A click or hover goes to
 * the element's place in the top viewport with the real mouse, as a user's would; other input goes through the attached page.
 */
export async function actInFrame(browserSession: string, prepared: PreparedFrameAction, op: string): Promise<JsonRecord> {
  const { found, execArgs } = prepared;
  const rec = { context: found.context } as unknown as Parameters<typeof AttachedPage.open>[1];
  const locator = found.locators[0];
  try {
    if (op === 'click' || op === 'hover') {
      const point = await AttachedPage.open(
        browserSession,
        rec,
        (attached) => attached.point(locator as unknown as Parameters<typeof attached.point>[0]),
        { useAsync: true },
      );
      const pt = asRecord(point) && typeof point.x === 'number' && typeof point.y === 'number' ? { x: point.x, y: point.y } : null;
      if (!pt) throw new agent.AgentError('iframe 里的这个元素现在不可见，点不到');
      await agent.callAsync(browserSession, ['mouse', 'move', String(Math.round(pt.x)), String(Math.round(pt.y))], { timeout: 10 });
      if (op === 'click') {
        await agent.callAsync(browserSession, ['mouse', 'down'], { timeout: 10 });
        await agent.callAsync(browserSession, ['mouse', 'up'], { timeout: 10 });
      }
    } else {
      const takesList = op === 'upload' || (op === 'select' && execArgs.length > 3);
      const value = takesList ? execArgs.slice(2) : (execArgs.length > 2 ? (execArgs[2] ?? null) : null);
      const actOp = op === 'scrollintoview' ? 'scrollIntoViewIfNeeded' : op;
      await AttachedPage.open(
        browserSession,
        rec,
        (attached) => attached.act(locator as unknown as Parameters<typeof attached.act>[0], actOp, value),
        { useAsync: true },
      );
    }
  } catch (error) {
    if (error instanceof agent.AgentError) throw error;
    const failure = new agent.AgentError(`iframe 里的这一步没有做成：${errMessage(error).split(/\r?\n/)[0]}`) as AgentErrorWithHint;
    failure.autoskillHint = '；先 ["snapshot"] 看这个 iframe 现在的内容，再用里面的 @编号 操作，保持原会话，不关闭重开浏览器。';
    throw failure;
  }
  return { [FRAME_ACT_DONE[op] ?? 'done']: execArgs[1] };
}

/** The selector Playwright can use for a described element. */
export function locatorCss(locators: unknown): string {
  const direct = Array.isArray(locators)
    ? locators.map(asAgentLocator).find((item) => item?.by === 'testid' || item?.by === 'id' || item?.by === 'css')
    : null;
  if (!direct) return '';
  if (direct.by === 'testid') return `[data-testid=${JSON.stringify(direct.value)}]`;
  return direct.by === 'id' ? `#${direct.value}` : String(direct.value ?? '');
}

export async function evalPageJson(browserSession: string, expression: string): Promise<unknown> {
  const out = await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: `JSON.stringify(${expression})`, check: false, timeout: 8 }).catch(() => null);
  const res = asRecord(out) ? out.result : undefined;
  try { return typeof res === 'string' ? JSON.parse(res) : null; } catch { return null; }
}

export function readOpenLayer(browserSession: string): Promise<unknown> {
  return evalPageJson(browserSession, `(() => { const top = (${DOM_JS})().layer(); return top && { title: top.title, selector: top.selector }; })()`);
}

/** Why a click was refused as covered, and what a user's click would have hit instead. */
export function probeCoveredTarget(browserSession: string, locators: unknown): Promise<unknown> {
  const mark = `c${Date.now().toString(36)}`;
  return evalPageJson(browserSession, `(() => { const dom = (${DOM_JS})(); for (const locator of ${JSON.stringify(locators)}) {
    if (dom.find(locator)[locator.nth ?? 0]) return dom.cover({ locator, xpathOnly: true, mark: ${JSON.stringify(mark)} }); } return null; })()`);
}

// Per browser session: the notices the page showed since the last action that could have raised them.
export async function drainPageFeed(browserSession: string): Promise<string[]> {
  const out = await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: PAGE_PREP_JS, check: false, timeout: 5 }).catch(() => null);
  const res = asRecord(out) ? out.result : undefined;
  const notices = Array.isArray(res) ? res.filter((item): item is string => typeof item === 'string') : [];
  if (notices.length) setBoundedMap(recentNotices, browserSession, [...(recentNotices.get(browserSession) ?? []), ...notices].slice(-20));
  return notices;
}

/**
 * A text the model expects but could not pin to an element: checks transient page notices raised after the last action,
 * or reports whether the expected text exists elsewhere on the page as a diagnostic hint ONLY.
 * Never silently downgrades a missing/detached scoped target selector into a passing whole-page body assertion.
 */
export async function pageLevelContains(browserSession: string, outcome: JsonRecord): Promise<JsonRecord | null> {
  const expected = textOrEmpty(outcome.expected);
  if (!expected.trim()) return null;
  await drainPageFeed(browserSession);
  const notice = (recentNotices.get(browserSession) ?? []).find((text) => text.includes(expected));
  if (notice) return { actual: notice, note: '这条提示已经消失，按动作完成时页面出现过的提示判定通过' };
  const actual = outcome.actual === null || outcome.actual === undefined ? '' : String(outcome.actual);
  const pageText = await new PageProbe({ deep: true }, null, { browserSession, useAsync: true }).read({ by: 'css', value: 'body' }, 'text').catch(() => null);
  const onPage = typeof pageText === 'string' && pageText.includes(expected);
  if (onPage && (!actual.trim() || /^(未找到元素|读取失败)/.test(actual))) {
    return {
      failed: true,
      elsewhere: true,
      note: '指定的元素缺失或已脱离页面，禁止自动降级为整页 body 文本断言通过；文字虽在页面其他位置，但请用 ["snapshot"] 重新定位目标元素后再断言。',
    };
  }
  return { failed: true, elsewhere: onPage };
}

/**
 * Playwright's snapshot opens one level of iframes. A dialog that hosts its form in a second iframe (a Layui type-2 layer
 * inside a tab page that is itself an iframe) shows up as a bare "Iframe" line: nothing in it can be seen, and nothing in it
 * has a ref. Those frames are read from the page here and appended to the snapshot, each control with a ref of its own that
 * carries its frame path, so the model can act on it and the step is recorded with frame_enter steps for both levels.
 */
export const NESTED_FRAMES_JS = String.raw`JSON.stringify((() => {
  const make = ${DOM_JS};
  const shown = (el) => el.getClientRects().length > 0;
  const tidy = (text, max) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const SKIP = /^(HTML|HEAD|BODY|SCRIPT|STYLE|NOSCRIPT|TEMPLATE|IFRAME|FRAME|OPTION)$/;
  const CONTROL = /^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/;
  const ownText = (el) => Array.from(el.childNodes).some((node) => node.nodeType === 3 && node.nodeValue.trim());
  const read = (doc) => {
    const dom = make(doc);
    const rows = [];
    let examined = 0;
    let lastControl = null;
    for (const el of doc.body.querySelectorAll('*')) {
      if (rows.length >= 60 || examined >= 400) break;
      if (SKIP.test(el.tagName) || !shown(el)) continue;
      const control = CONTROL.test(el.tagName) || el.hasAttribute('role') || el.isContentEditable;
      if (!control && !ownText(el)) continue;
      // The caption inside a button or link is that control, not a second line.
      if (!control && lastControl && lastControl.contains(el)) continue;
      examined += 1;
      let item = null;
      try { item = dom.describe(el); } catch { item = null; }
      if (!item) continue;
      const name = tidy(item.name || el.textContent, 60);
      const active = item.editable || item.checkable || el.tagName === 'SELECT' || /^(button|link|combobox|slider|tab|switch|menuitem|option)$/.test(item.role || '');
      if (!active && (!name || /^[*:：·•|/-]+$/.test(name))) continue;
      let locators = [];
      try { locators = dom.xpathLocators(el); } catch { locators = []; }
      if (!locators.length) continue;
      if (active) lastControl = el;
      const row = { role: item.role || (item.editable ? 'textbox' : 'text'), name, locators };
      if (item.checkable) row.checked = Boolean(dom.checkedState(el));
      if (el.tagName === 'SELECT') row.value = tidy(el.selectedOptions[0] ? el.selectedOptions[0].textContent : '', 60);
      else if (item.editable && !item.secret && typeof el.value === 'string') row.value = tidy(el.value, 60);
      rows.push(row);
    }
    return rows;
  };
  const out = [];
  let loading = false;
  // A frame element that names a document starts out on an empty one that already reports itself complete.
  const unfinished = (frame, doc) => {
    const src = (frame.getAttribute('src') || '').trim();
    return !doc.body || doc.readyState !== 'complete' || (doc.location.href === 'about:blank' && Boolean(src) && !/^(about:|javascript:)/i.test(src));
  };
  const isFramesetTop = Boolean(document.querySelector('frameset'));
  for (const outer of document.querySelectorAll('iframe,frame')) {
    if (!shown(outer)) continue;
    let mid = null;
    try { mid = outer.contentDocument; } catch { mid = null; }
    if (!mid) continue;
    if (unfinished(outer, mid)) { loading = true; continue; }
    if (!mid.body) continue;
    let outerPath = null;
    const innerFrames = Array.from(mid.querySelectorAll('iframe,frame'));
    if (isFramesetTop && innerFrames.length === 0) {
      outerPath = make(document).xpathLocators(outer);
      if (outerPath.length) {
        const outerRows = read(mid);
        if (outerRows.length) {
          const src = tidy((outer.getAttribute('src') || '').split(/[?#]/)[0] || outer.getAttribute('name') || outer.id, 60);
          out.push({ src, path: [{ kind: 'frame', locators: outerPath }], rows: outerRows });
          if (out.length >= 6) return { frames: out, loading };
        }
      }
      continue;
    }
    for (const inner of innerFrames) {
      if (!shown(inner)) continue;
      let doc = null;
      try { doc = inner.contentDocument; } catch { doc = null; }
      if (!doc) continue;
      if (unfinished(inner, doc)) { loading = true; continue; }
      if (!outerPath) outerPath = make(document).xpathLocators(outer);
      const innerPath = make(mid).xpathLocators(inner);
      if (!outerPath.length || !innerPath.length) continue;
      const rows = read(doc);
      if (!rows.length) continue;
      const src = tidy((inner.getAttribute('src') || '').split(/[?#]/)[0] || inner.getAttribute('name') || inner.id, 60);
      out.push({ src, path: [{ kind: 'frame', locators: outerPath }, { kind: 'frame', locators: innerPath }], rows });
      if (out.length >= 4) return { frames: out, loading };
    }
  }
  return { frames: out, loading };
})())`;
// Refs handed out here start far above anything Playwright counts up to, and stay the same for the same control.
export const NESTED_REF_BASE = 900000;
export const nestedRefIds = new Map<string, Map<string, number>>();

export function nestedRefKey(browserSession: string, signature: string): string {
  if (!nestedRefIds.has(browserSession) && nestedRefIds.size >= 50) nestedRefIds.clear();
  let ids = nestedRefIds.get(browserSession);
  if (!ids || ids.size >= 5000) {
    ids = new Map<string, number>();
    nestedRefIds.set(browserSession, ids);
  }
  if (!ids.has(signature)) ids.set(signature, NESTED_REF_BASE + ids.size + 1);
  return `e${ids.get(signature)}`;
}

/** True when the snapshot lists an iframe with nothing under it. */
export function hasUnopenedFrame(text: string): boolean {
  if (!text?.trim()) return true;
  const indent = (line: string) => line.length - line.trimStart().length;
  const lines = text.split('\n');
  return lines.some((line, index) => {
    if (!/^\s*-\s*(?:Iframe|Frame)\b/i.test(line)) return false;
    const next = lines[index + 1];
    return !(next !== undefined && indent(next) > indent(line));
  });
}

export async function appendNestedFrames(browserSession: string, snap: JsonRecord): Promise<void> {
  if (typeof snap.snapshot !== 'string' || !hasUnopenedFrame(snap.snapshot)) return;
  let report: JsonRecord | null = null;
  // A dialog's form iframe is still loading right after the click that opened it: give it a moment before reading it.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const out = await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: NESTED_FRAMES_JS, check: false, timeout: 8 }).catch(() => null);
    const res = asRecord(out) ? out.result : undefined;
    try {
      const parsed: unknown = typeof res === 'string' ? JSON.parse(res) : null;
      report = asRecord(parsed) ? parsed : null;
    } catch { report = null; }
    if (!report?.loading) break;
    await pause(500);
  }
  const frames = report?.frames;
  if (!Array.isArray(frames) || !frames.length) return;
  const refs: JsonRecord = asRecord(snap.refs) ? { ...snap.refs } : {};
  const lines: string[] = [];
  const quote = (text: unknown) => textOrEmpty(text).replace(/"/g, "'");
  for (const frame of frames) {
    if (!asRecord(frame) || !Array.isArray(frame.path) || !Array.isArray(frame.rows)) continue;
    const trail = frame.path.map((segment: unknown) => {
      const seg = asRecord(segment) ? segment : null;
      const locs = seg && Array.isArray(seg.locators) ? seg.locators : null;
      const first = locs && asRecord(locs[0]) ? locs[0] : null;
      return first?.value ?? '';
    });
    lines.push(`- Iframe "${quote(frame.src) || '二级 iframe'}" (第二层 iframe 里的内容，用这里的 @编号 操作):`);
    for (const row of frame.rows) {
      if (!asRecord(row) || !Array.isArray(row.locators) || !row.locators.length) continue;
      const firstLoc = asRecord(row.locators[0]) ? row.locators[0] : {};
      const key = nestedRefKey(browserSession, JSON.stringify([trail, firstLoc.value]));
      refs[key] = { role: row.role, name: row.name, locators: row.locators, context: frame.path };
      const state = typeof row.checked === 'boolean' ? `checked=${row.checked}, ` : '';
      lines.push(`  - ${row.role} "${quote(row.name)}" [${state}ref=${key}]${row.value ? `: ${row.value}` : ''}`);
    }
  }
  if (!lines.length) return;
  snap.snapshot = `${snap.snapshot.replace(/\n+$/, '')}\n${lines.join('\n')}`;
  snap.refs = refs;
}

export async function readPageText(browserSession: string, draftMeta: JsonRecord = {}): Promise<PageTextView | null> {
  const messages = await drainPageFeed(browserSession);
  const snap: unknown = await agent.callAsync(browserSession, ['snapshot', '-c'], { check: false, timeout: 15 }).catch(() => null);
  if (!asRecord(snap) || typeof snap.snapshot !== 'string') return null;
  await appendNestedFrames(browserSession, snap);
  browserDraft.updateRefs(browserSession, snap, ['snapshot', '-c'], { silent: true, ...draftMeta });
  return {
    url: typeof snap.origin === 'string' ? snap.origin : '',
    lines: snap.snapshot.split('\n'),
    text: snap.snapshot,
    messages,
  };
}

/**
 * A native dialog (alert / confirm / prompt / "leave site?") pauses the page: nothing can be read or clicked until it is answered.
 * One-button alerts and the leave-site question are answered here the way replay answers them; a real choice goes to the model.
 */
export async function settleNativeDialogs(browserSession: string): Promise<{ notices: string[]; pending: PendingDialog | null }> {
  const notices: string[] = [];
  for (let round = 0; round < 3; round += 1) {
    const state: unknown = await agent.callAsync(browserSession, ['dialog', 'status'], { check: false, timeout: 5 }).catch(() => null);
    if (!asRecord(state) || state.hasDialog !== true) return { notices, pending: null };
    const message = textOrEmpty(state.message).trim();
    if (state.type !== 'alert' && state.type !== 'beforeunload') return { notices, pending: { type: String(state.type), message } };
    await agent.callAsync(browserSession, ['dialog', 'accept'], { check: false, timeout: 5 }).catch(() => null);
    notices.push(state.type === 'alert'
      ? `浏览器提示框「${message}」已自动点确定`
      : '浏览器询问“离开此网站？系统可能不会保存您所做的更改”，已自动选择离开');
    await pause(300);
  }
  return { notices, pending: null };
}

// Asks the page whether leaving would be questioned and, only then, starts leaving from inside it. The delay lets this eval
// answer first: an eval still open when the question appears is held for 30 s.
export const LEAVE_GUARD_JS = `(() => { const probe = document.createEvent('BeforeUnloadEvent'); probe.initEvent('beforeunload', false, true);
  window.dispatchEvent(probe); if (!probe.defaultPrevented && !probe.returnValue) return false;
  setTimeout(() => { location.href = 'about:blank'; }, 400); return true; })()`;

export async function leaveGuardedPage(browserSession: string): Promise<string[]> {
  const out = await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: LEAVE_GUARD_JS, check: false, timeout: 5 }).catch(() => null);
  const res = asRecord(out) ? out.result : undefined;
  if (res !== true) return [];
  await pause(700);
  return (await settleNativeDialogs(browserSession)).notices;
}

/** True when the failure was a dialog that needed no choice and is now answered; one that needs a choice is named on the error. */
export async function clearedBlockingDialog(browserSession: string, error: unknown, notices: string[]): Promise<boolean> {
  if (!(error instanceof agent.AgentError) || error.message !== DIALOG_BLOCKED) return false;
  const settled = await settleNativeDialogs(browserSession);
  notices.push(...settled.notices);
  if (settled.pending) (error as AgentErrorWithHint).autoskillHint = `；${pendingDialogText(settled.pending)}`;
  return !settled.pending && settled.notices.length > 0;
}

export function pendingDialogText(pending: PendingDialog): string {
  const answer = pending.type === 'prompt'
    ? '["dialog","accept","要输入的文字"] 输入并确定，["dialog","dismiss"] 取消'
    : '["dialog","accept"] 点确定，["dialog","dismiss"] 点取消';
  return `浏览器确认框「${pending.message}」正挡着页面：${answer}；处理之前别的操作都做不了`;
}

/** What the action just did to the page: changed lines with usable refs, a new URL, and any toast shown meanwhile. */
export async function observePageChange(
  browserSession: string,
  op: string,
  draftMeta: JsonRecord = {},
  dialogOpened = false,
  opts: { skipObserveChange?: boolean } | null = null,
): Promise<JsonRecord> {
  const skipObserveChange = Boolean(opts?.skipObserveChange);
  const known = pageViews.get(browserSession);
  let notices: string[] = [];
  if (dialogOpened) {
    const settled = await settleNativeDialogs(browserSession);
    if (settled.pending) return { dialog: pendingDialogText(settled.pending), ...(settled.notices.length ? { messages: settled.notices } : {}) };
    notices = settled.notices;
  }
  if (skipObserveChange) {
    return notices.length ? { messages: notices } : {};
  }
  await pause(400);
  let view = await readPageText(browserSession, draftMeta);
  if (!view) {
    // The page cannot be read while a dialog raised a moment after the action is open.
    const settled = await settleNativeDialogs(browserSession);
    notices = [...notices, ...settled.notices];
    if (settled.pending) return { dialog: pendingDialogText(settled.pending), ...(notices.length ? { messages: notices } : {}) };
    if (settled.notices.length) {
      await pause(400);
      view = await readPageText(browserSession, draftMeta);
    }
  }
  if (!view) return notices.length ? { messages: notices } : {};
  view.messages = [...notices, ...view.messages];
  const currentView = view;
  const diff = () => (known && known.url === currentView.url ? diffPageLines(known.lines as string[], currentView.lines) : null);
  let rows = diff();
  // An effect that arrives with a slow response would read as "nothing happened": look once more before saying so.
  if (rows && !rows.length && !view.messages.length && ['click', 'dblclick', 'press'].includes(op)) {
    await pause(700);
    const again = await readPageText(browserSession, draftMeta);
    if (again) {
      view = again;
      rows = diff();
    }
  }
  setPageView(browserSession, { url: view.url, lines: view.lines, text: view.text, seen: known?.seen ?? null });
  return {
    ...(known ? { changes: rows ?? '已进入新页面，用 ["snapshot"] 查看' } : {}),
    ...(known && known.url !== view.url ? { url: view.url } : {}),
    ...(view.messages.length ? { messages: view.messages } : {}),
  };
}

export async function fallbackDomToggleClick(
  browserSession: string,
  prepared: { found?: { locators?: unknown } } | null | undefined,
  op: string,
): Promise<JsonRecord | null> {
  const locs = prepared?.found?.locators;
  if (!Array.isArray(locs) || !locs.length) return null;
  const script = `(() => {
    const dom = (${DOM_JS})();
    const candidates = ${JSON.stringify(locs)};
    let el = null;
    for (const loc of candidates) {
      const hit = dom.find(loc)[loc.nth ?? 0];
      if (hit) { el = hit; break; }
    }
    if (!el) return { ok: false };
    const isNativeToggle = el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
    const isRoleToggle = ['checkbox', 'radio', 'switch'].includes(el.getAttribute('role') || '');
    if (!isNativeToggle && !isRoleToggle) return { ok: false };
    const doc = el.ownerDocument || document;
    const labelEl = (el.id && doc.querySelector('label[for="' + CSS.escape(el.id) + '"]'))
      || el.closest('label, .ant-checkbox-wrapper, .el-checkbox, .ant-radio-wrapper, .el-radio, [role="checkbox"], [role="switch"]');
    if (labelEl && labelEl !== el) {
      labelEl.click();
      return { ok: true, via: 'label_wrapper' };
    }
    const actionOp = ${JSON.stringify(op)};
    if (isNativeToggle) {
      if (actionOp === 'check' && el.checked) return { ok: true, via: 'already_checked' };
      if (actionOp === 'uncheck' && !el.checked) return { ok: true, via: 'already_unchecked' };
      el.click();
      if (actionOp === 'check' && !el.checked) {
        el.checked = true;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (actionOp === 'uncheck' && el.checked) {
        el.checked = false;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return { ok: true, via: 'dom_toggle' };
    }
    el.click();
    return { ok: true, via: 'role_toggle' };
  })()`;
  const out = await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: script, check: false, timeout: 8 }).catch(() => null);
  const res = asRecord(out) ? out.result : undefined;
  return asRecord(res) && res.ok ? res : null;
}
