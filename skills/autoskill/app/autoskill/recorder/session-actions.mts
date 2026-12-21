// Browser action dispatch (tabs, context/frames, targeted actions, captcha, uploads, screenshots).
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import * as browserConfig from '../browser-config.mts';
import { sleepMs } from '../core/async.mts';
import { splitChainedShadowTarget } from '../core/target-semantics.mts';
import {
  APPLY_PAGE_GUARD_DISMISS_FN,
  DETECT_RELOGIN_GUARD_FN,
  resolveEffectivePageGuards,
  type PageGuardApplied,
} from '../page-guards.mts';
import * as projects from '../projects.mts';
import * as ir from '../replay/ir.mts';
import * as ui from '../replay/ui.mts';
import * as agent from './agent.mts';
import { AttachedPage, ElementLookupError } from './context.mts';
import { capStringResult } from './page-actions.mts';
import * as screenshots from './screenshots.mts';
import { PageProbe, parseSpec, resolveTarget, normalizeRefToken } from './session-locators.mts';
import { dispatch, observeTabs, openUrl, snapshot, waitReady } from './session-snapshot.mts';
import {
  DOM_JS,
  MEDIA_OR_STRUCTURED_TAGS,
  RecordError,
  TARGETED,
  activeTabUrl,
  after,
  checkDirectNavigation,
  checkPageScope,
  errorMessage,
  errorName,
  errorOccludedBy,
  identity,
  isRecord,
  plainSecretRef,
  recordStep,
  relative,
  saveRec,
  secretValue,
  sessionName,
  type BrowserReply,
  type BoundingBox,
  type ContextSegment,
  type JsonRecord,
  type LocatorDef,
  type ProjectConfig,
  type RecordingState,
  type RecordingStep,
  type ResolvedTarget,
  type TabChange,
  type TargetSpec,
} from './session-state.mts';

interface ElementHandleLike {
  dispose(): Promise<void>;
  evaluate<R>(fn: (el: JsonRecord) => R): Promise<R>;
  innerHTML(): Promise<string>;
  boundingBox(): Promise<BoundingBox | null>;
  isEnabled(): Promise<boolean>;
  isEditable(): Promise<boolean>;
  scrollIntoViewIfNeeded(): Promise<void>;
  setInputFiles(files: string[]): Promise<void>;
  screenshot(opts: JsonRecord): Promise<unknown>;
}

interface AttachedActionPage {
  act(locator: LocatorDef, command: string, value: string | null): Promise<unknown>;
  target(spec: TargetSpec): Promise<JsonRecord | null>;
  read(locator: LocatorDef, what: string, arg?: unknown): Promise<unknown>;
  element(locator: LocatorDef, arg?: unknown, opts?: JsonRecord): Promise<ElementHandleLike>;
  image(locator: LocatorDef): Promise<Buffer>;
  root(): Promise<{ evaluate<R, A>(fn: unknown, arg?: A): Promise<R>; dispose(): Promise<void> }>;
  evaluate<R>(fn: (root: JsonRecord) => R): Promise<R>;
}

export function fitWindow(): void {
  if (browserConfig.headed()) return;
  try {
    agent.call(sessionName(), ['set', 'viewport', '1920', '1080'], { check: false });
  } catch { /* Small viewport is non-fatal. */ }
}

const AUTO_CAPTCHA_JS = `(() => {
  const kw = /captcha|验证码|code|verify|kaptcha|checkcode|vcode|yzm|authcode|imgcode/i;
  const esc = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
  const cssPath = (el) => {
    if (!el || el.nodeType !== 1) return '';
    if (el.id && document.querySelectorAll('#' + esc(el.id)).length === 1) return '#' + esc(el.id);
    const tid = el.getAttribute('data-testid');
    if (tid && document.querySelectorAll('[data-testid="' + esc(tid) + '"]').length === 1) return '[data-testid="' + tid.replace(/"/g, '\\"') + '"]';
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
  const isVis = (el, minW, minH, maxW, maxH) => {
    const r = el.getBoundingClientRect();
    if (!r || r.width < minW || r.height < minH || r.width > maxW || r.height > maxH) return false;
    const st = window.getComputedStyle(el);
    if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0) return false;
    if (el.tagName === 'IMG' && (!el.complete || (el.naturalWidth === 0 && r.width === 0))) return false;
    return true;
  };
  let captchaInput = null;
  for (const inp of document.querySelectorAll('input')) {
    const t = (inp.type || 'text').toLowerCase();
    if (['hidden', 'submit', 'button', 'checkbox', 'radio', 'password', 'file'].includes(t)) continue;
    if (!isVis(inp, 30, 14, 600, 120)) continue;
    const labelText = inp.id ? ((document.querySelector('label[for="' + esc(inp.id) + '"]') || {}).textContent || '') : '';
    const text = [inp.placeholder, inp.name, inp.id, inp.className, inp.getAttribute('aria-label'), inp.getAttribute('data-testid'), labelText].join(' ');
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
    if (!isVis(el, 20, 12, 600, 250)) continue;
    const r = el.getBoundingClientRect();
    const src = el.tagName === 'IMG' ? (el.getAttribute('src') || '') : '';
    const hay = [el.alt, el.title, el.className, el.id, el.getAttribute('name'), el.getAttribute('aria-label'), el.getAttribute('data-testid'), src].join(' ');
    let score = (kw.test(hay) ? 100 : 0) + (nearSet.has(el) ? 80 : 0) + (el.tagName === 'CANVAS' ? 40 : 0);
    if (el.tagName === 'IMG' && (src.startsWith('data:image/') || src.startsWith('blob:'))) score += 35;
    const ratio = r.width / Math.max(1, r.height);
    if (ratio >= 1.2 && ratio <= 6.0 && r.width <= 320 && r.height <= 120) score += 20;
    if (score > bestScore) { bestScore = score; best = el; }
  }
  return JSON.stringify({
    imageSelector: best && bestScore >= 35 ? cssPath(best) : '',
    inputSelector: captchaInput ? cssPath(captchaInput) : '',
  });
})()`;

function discoverCaptchaSelectors(): { imageSelector: string; inputSelector: string } {
  const raw = (agent.call(sessionName(), ['eval', '--stdin'], { stdinText: AUTO_CAPTCHA_JS, check: false, timeout: 10 }) as BrowserReply | null)?.result;
  if (typeof raw !== 'string' || !raw) return { imageSelector: '', inputSelector: '' };
  try {
    const parsed = JSON.parse(raw) as unknown;
    const rec = isRecord(parsed) ? parsed : {};
    return {
      imageSelector: String(rec.imageSelector || ''),
      inputSelector: String(rec.inputSelector || ''),
    };
  } catch {
    return { imageSelector: '', inputSelector: '' };
  }
}

async function elementPng(locator: LocatorDef, rec: RecordingState | null = null): Promise<Buffer> {
  if (rec?.context?.length) {
    return await (AttachedPage.open(sessionName(), rec, (attached: AttachedActionPage) => attached.image(locator)) as Promise<Buffer>);
  }
  const script = `(() => { const el = (${DOM_JS})().find(${JSON.stringify(locator)})[${locator.nth ?? 0}];`
    + "if (!el) return ''; if (el.tagName === 'CANVAS') return el.toDataURL('image/png');"
    + "const r = el.getBoundingClientRect(); const w = el.naturalWidth || el.width || Math.round(r.width); const h = el.naturalHeight || el.height || Math.round(r.height);"
    + "const c = document.createElement('canvas'); c.width = w; c.height = h;"
    + "c.getContext('2d').drawImage(el, 0, 0, c.width, c.height); return c.toDataURL('image/png'); })()";
  const result = (agent.call(sessionName(), ['eval', '--stdin'], { stdinText: script, check: false }) as BrowserReply | null)?.result;
  if (typeof result === 'string' && result.startsWith('data:image/png;base64,')) {
    const payload = result.split(',', 2)[1] ?? '';
    return Buffer.from(payload, 'base64');
  }
  try {
    return await (AttachedPage.open(sessionName(), rec, (attached: AttachedActionPage) => attached.image(locator)) as Promise<Buffer>);
  } catch {
    throw new RecordError('读不到验证码图片的像素（目标不是图片或画布，或图片来自其他站点）；这一次请用户手动输入验证码');
  }
}

function isPageGuardApplied(value: unknown): value is PageGuardApplied {
  return isRecord(value)
    && (value.kind === 'page_guard_dismiss' || value.kind === 'page_guard_notice' || value.kind === 'page_guard_relogin')
    && typeof value.guard_id === 'string'
    && typeof value.label === 'string'
    && typeof value.action === 'string'
    && (value.phase === 'on_open' || value.phase === 'on_occluded' || value.phase === 'session_check')
    && typeof value.url === 'string';
}

export async function applyRecorderPageGuards(
  config: ProjectConfig | null | undefined,
  {
    skipToken = '',
    includeGenericNotice = false,
    phase = 'on_open',
    url = '',
  }: {
    skipToken?: string;
    includeGenericNotice?: boolean;
    phase?: 'on_open' | 'on_occluded';
    url?: string;
  } = {},
): Promise<PageGuardApplied[]> {
  const rules = resolveEffectivePageGuards(config).filter(
    (rule) => rule.kind === 'dismiss_modal' && (rule.trigger === 'both' || rule.trigger === phase),
  );
  if (!rules.length && !includeGenericNotice) return [];
  const skipHints: string[] = [];
  const rawSkip = String(skipToken || '').trim();
  if (rawSkip) {
    const eq = rawSkip.indexOf('=');
    skipHints.push(eq >= 0 ? rawSkip.slice(eq + 1).trim() : rawSkip);
  }
  const script = `(${APPLY_PAGE_GUARD_DISMISS_FN.toString()})(${JSON.stringify({ rules, skipHints, includeGenericNotice, phase, url })})`;
  const applied: PageGuardApplied[] = [];
  for (let pass = 0; pass < 2; pass += 1) {
    const out = (agent.call(sessionName(), ['eval', '--stdin'], { stdinText: script, check: false, timeout: 5 }) as BrowserReply | null)?.result;
    if (!Array.isArray(out)) break;
    const batch = out.filter(isPageGuardApplied);
    if (!batch.length) break;
    applied.push(...batch);
    if (pass === 0) await sleepMs(100);
  }
  return applied;
}

export function detectRecorderReloginGuard(
  config: ProjectConfig | null | undefined,
  url = '',
): PageGuardApplied | null {
  const rules = resolveEffectivePageGuards(config).filter((rule) => rule.kind === 'relogin');
  if (!rules.length) return null;
  const script = `(${DETECT_RELOGIN_GUARD_FN.toString()})(${JSON.stringify({ rules, url })})`;
  const out = (agent.call(sessionName(), ['eval', '--stdin'], { stdinText: script, check: false, timeout: 5 }) as BrowserReply | null)?.result;
  return isPageGuardApplied(out) && out.kind === 'page_guard_relogin' ? out : null;
}

export async function settlePostLoginModals(skipToken = ''): Promise<number> {
  const applied = await applyRecorderPageGuards(null, {
    skipToken,
    includeGenericNotice: true,
    phase: 'on_open',
  });
  return applied.length;
}

export const richTarget = (token: string): boolean => ['xpath', 'css', 'testid', 'text', 'label', 'placeholder', 'role'].includes(token.split('=', 1)[0] ?? '');

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

function stripAnsi(text: string): string {
  return String(text || '').replace(ANSI_ESCAPE_RE, '');
}

function resolveChainedShadowTarget(
  rec: RecordingState,
  rawToken: string,
): { effectiveRec: RecordingState; leafToken: string } | null {
  const split = splitChainedShadowTarget(rawToken);
  if (!split) return null;
  const hostSegments: ContextSegment[] = split.hostSelectors.map((cssVal) => ({
    kind: 'shadow',
    locators: [{ by: 'css', value: cssVal }],
  }));
  return {
    effectiveRec: { ...rec, context: [...(rec.context ?? []), ...hostSegments] },
    leafToken: split.leafToken,
  };
}

async function performScopedUpload(rec: RecordingState, uploadLocator: LocatorDef, resolvedFiles: string[]): Promise<TabChange | null> {
  const active = rec.active_tab;
  try {
    await (AttachedPage.open(sessionName(), rec, async (attached: AttachedActionPage) => {
      const node = await attached.element(uploadLocator);
      try {
        await node.setInputFiles(resolvedFiles);
      } catch (err: unknown) {
        const msg = stripAnsi(errorMessage(err));
        if (/not an HTMLInputElement|not an <input>/i.test(msg)) {
          const meta = await node.evaluate((el) => {
            const doc = el.ownerDocument as JsonRecord | undefined;
            return {
              localName: String(el.localName || el.tagName || '').toLowerCase(),
              type: String((el as { type?: unknown }).type ?? ''),
              namespaceURI: String(el.namespaceURI ?? ''),
              contentType: String(doc?.contentType ?? ''),
            };
          }).catch(() => null);
          throw new RecordError(
            `上传目标不是 HTMLInputElement（tag=${meta?.localName || 'unknown'}, contentType=${meta?.contentType || 'unknown'}；XHTML 需保留 xmlns="http://www.w3.org/1999/xhtml" 且目标须为 <input type="file">）：${msg}`,
            { code: 'validation_error' },
          );
        }
        throw err;
      } finally {
        await node.dispose();
      }
    }) as Promise<void>);
  } catch (err: unknown) {
    if (err instanceof RecordError) throw err;
    throw new RecordError(`执行 upload 失败：${stripAnsi(errorMessage(err)).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2).join('；')}`);
  }
  const change = await observeTabs(rec);
  const activeId = active && rec.tab_map ? rec.tab_map[active] : undefined;
  return activeId && change?.closed.includes(activeId) ? change : null;
}

async function tryDismissOccludedGuard(
  rec: RecordingState,
  {
    config = null,
    skipToken = '',
    url = '',
    captureMeta = null,
  }: {
    config?: ProjectConfig | null;
    skipToken?: string;
    url?: string;
    captureMeta?: JsonRecord | null;
  },
): Promise<boolean> {
  let effectiveConfig = config;
  if (!effectiveConfig && rec.project_id) {
    try {
      effectiveConfig = projects.config(rec.project_id) as ProjectConfig;
    } catch {
      effectiveConfig = null;
    }
  }
  const hasOccludedGuard = resolveEffectivePageGuards(effectiveConfig).some(
    (rule) => rule.kind === 'dismiss_modal' && (rule.trigger === 'both' || rule.trigger === 'on_occluded'),
  );
  if (!hasOccludedGuard) return false;
  const applied = await applyRecorderPageGuards(effectiveConfig, {
    skipToken,
    includeGenericNotice: false,
    phase: 'on_occluded',
    url: url || activeTabUrl(rec),
  });
  if (!applied.length) return false;
  if (captureMeta) {
    const prev = Array.isArray(captureMeta.guards_applied) ? captureMeta.guards_applied : [];
    captureMeta.guards_applied = [...prev, ...applied];
  }
  return true;
}

async function scopedAct(
  rec: RecordingState,
  command: string,
  locator: LocatorDef,
  value: string | null = null,
  {
    captureMeta = null,
    config = null,
    skipToken = '',
    url = '',
    retriedGuard = false,
  }: {
    captureMeta?: JsonRecord | null;
    config?: ProjectConfig | null;
    skipToken?: string;
    url?: string;
    retriedGuard?: boolean;
  } = {},
): Promise<TabChange | null> {
  const active = rec.active_tab;
  try {
    const actMeta = await (AttachedPage.open(sessionName(), rec, (attached: AttachedActionPage) => attached.act(locator, command, value)) as Promise<unknown>);
    if (captureMeta && actMeta && typeof actMeta === 'object') {
      captureMeta.state_diff = actMeta;
    }
    return null;
  } catch (error: unknown) {
    if (error instanceof ui.StepError) throw error;
    const change = await observeTabs(rec);
    const activeId = active && rec.tab_map ? rec.tab_map[active] : undefined;
    if (activeId && change?.closed.includes(activeId)) return change;
    const msg = stripAnsi(errorMessage(error));
    const summary = msg.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2).join('；') || errorName(error) || 'Error';
    const lowered = msg.toLowerCase();
    const occBy = errorOccludedBy(error);
    const occSuffix = occBy ? `（遮挡元素：${occBy}）` : '';
    if (lowered.includes('intercepts pointer events') || lowered.includes('subtree intercepts')) {
      const occludedError = new RecordError(`元素被遮挡${occSuffix}，无法执行 ${command}（可先滚动页面或关闭遮挡弹窗）：${summary}`, {
        details: occBy ? { occluded_by: occBy } : {},
      });
      if (!retriedGuard && await tryDismissOccludedGuard(rec, { config, skipToken, url, captureMeta })) {
        try {
          return await scopedAct(rec, command, locator, value, {
            captureMeta,
            config,
            skipToken,
            url,
            retriedGuard: true,
          });
        } catch {
          throw occludedError;
        }
      }
      throw occludedError;
    }
    throw new RecordError(`执行 ${command} 失败${occSuffix}：${summary}`, {
      details: occBy ? { occluded_by: occBy } : {},
    });
  }
}

export async function tabCommand(rec: RecordingState, rest: string[]): Promise<JsonRecord> {
  const tabMap = rec.tab_map ?? {};
  const activeKey = rec.active_tab ?? '';
  if (!rest.length || (rest.length === 1 && rest[0] === 'list')) {
    saveRec(rec);
    return { tabs: rec.tab_info, tab: tabMap[activeKey] };
  }
  const op = rest[0] ?? '';
  const live = Object.fromEntries((rec.live_tabs ?? []).map((t) => [tabMap[t] ?? t, t]));
  let step: RecordingStep;
  if (op === 'new' && rest.length <= 2) {
    const config = projects.config(rec.project_id) as ProjectConfig;
    const url = rest.length === 2 ? String(ir.absolute_url(rest[1] ?? '', config.base_url)) : 'about:blank';
    if (rec.approved_entry && url !== 'about:blank') checkDirectNavigation(rec, url);
    ir.check_origin(url, config.allowed_origins);
    agent.call(sessionName(), ['tab', 'new', 'about:blank']);
    await observeTabs(rec);
    const tab = (rec.tab_map ?? {})[rec.active_tab ?? ''];
    if (url !== 'about:blank') await openUrl(url, Number(config.page_load_seconds ?? 90));
    step = { action: 'tab_new', tab, url: relative(url, config.base_url) };
    const change = await observeTabs(rec);
    if (change) step.tabs = change;
  } else {
    const closing = op === 'close';
    const tab = closing ? (rest.length === 2 ? (rest[1] ?? '') : (tabMap[activeKey] ?? '')) : op;
    if ((closing && rest.length > 2) || (!closing && rest.length !== 1) || !/^t[1-9][0-9]*$/.test(tab)) {
      throw new RecordError('用法：browser tab list / tab new [地址] / tab t1 / tab close [t1]');
    }
    const nativeId = live[tab];
    if (!Object.hasOwn(live, tab) || !nativeId) throw new RecordError(`标签页 ${tab} 不存在或已关闭；运行 browser tab list 查看当前页面`);
    if (closing && Object.keys(live).length === 1) throw new RecordError('不能关闭最后一个标签页；请结束或取消录制');
    agent.call(sessionName(), ['tab', ...(closing ? ['close'] : []), nativeId]);
    await observeTabs(rec);
    step = { action: closing ? 'tab_close' : 'tab_switch', tab };
    if (closing) step.active = (rec.tab_map ?? {})[rec.active_tab ?? ''];
  }
  const result = recordStep(rec, step);
  rec.refs = {};
  Reflect.deleteProperty(rec, 'exposed_refs');
  result.snapshot = await snapshot(rec);
  result.tabs = rec.tab_info;
  saveRec(rec);
  return after(rec, result);
}

export async function contextCommand(rec: RecordingState, command: string, rest: string[]): Promise<JsonRecord> {
  let path: ContextSegment[] = structuredClone(rec.context ?? []);
  const first = rest[0] ?? '';
  if (command === 'context') {
    if (rest.length > 1 || (rest.length && !['show', 'parent', 'top'].includes(first))) {
      throw new RecordError('用法：browser context show / parent / top');
    }
    if (first === 'top') path = [];
    else if (first === 'parent') path = path.slice(0, -1);
  } else if (command === 'frame' && (rest.length === 0 || (rest.length === 1 && (/^\d+$/.test(first) || ['active', 'visible'].includes(first.toLowerCase()))))) {
    const token = rest.length === 0 ? 'active' : first.toLowerCase();
    const indexArg = /^\d+$/.test(token) ? Number.parseInt(token, 10) : null;
    const picked = await (AttachedPage.open(sessionName(), rec, async (attached: AttachedActionPage) => {
      const rootHandle = await attached.root();
      try {
        return await rootHandle.evaluate<{ error?: string; locators?: LocatorDef[]; frameUrl?: string }, [number | null]>(
          new Function('root', '[idxArg]', `
            const dom = (${DOM_JS})(root);
            const doc = root.ownerDocument || root;
            const win = doc.defaultView || window;
            const allFrames = Array.from(root.querySelectorAll('iframe,frame'));
            const isVis = (el) => {
              if (!el.getClientRects().length) return false;
              const r = el.getBoundingClientRect();
              if (r.width <= 4 || r.height <= 4) return false;
              const st = win.getComputedStyle(el);
              return st.display !== 'none' && st.visibility !== 'hidden' && Number.parseFloat(st.opacity || '1') > 0;
            };
            const visFrames = allFrames.filter(isVis);
            const activeTabFrames = visFrames.filter((el) => Boolean(el.closest('.layui-show,.el-tab-pane,.ant-tabs-tabpane-active,.tab-pane.active,.is-active,.active')));
            const orderedVis = activeTabFrames.length && (idxArg === null || idxArg <= 1)
              ? [...activeTabFrames, ...visFrames.filter((el) => !activeTabFrames.includes(el))]
              : visFrames;
            const wantIdx = idxArg === null || idxArg <= 1 ? 0 : idxArg - 1;
            const chosen = orderedVis[wantIdx] ?? (orderedVis.length === 0 ? allFrames[wantIdx] : null);
            if (!chosen) {
              return { error: allFrames.length === 0 ? '当前页面没有 iframe' : '未找到第 ' + (wantIdx + 1) + ' 个可见 iframe（当前可见 ' + orderedVis.length + ' 个，总计 ' + allFrames.length + ' 个）' };
            }
            const desc = dom.describe(chosen);
            let frameUrl = '';
            try { frameUrl = chosen.contentWindow?.location?.href || chosen.getAttribute('src') || ''; } catch { frameUrl = chosen.getAttribute('src') || ''; }
            return { locators: desc.locators, frameUrl };
          `),
          [indexArg],
        );
      } finally {
        await rootHandle.dispose();
      }
    }) as Promise<{ error?: string; locators?: LocatorDef[]; frameUrl?: string } | null>);
    if (picked?.error || !picked?.locators?.length) {
      throw new RecordError(picked?.error || '当前页面未找到可用 iframe', { code: 'locator_not_found' });
    }
    const cleanFrameUrl = String(browserConfig.fromBrowserLoopbackUrl(String(picked.frameUrl || '')));
    path.push({
      kind: 'frame',
      locators: picked.locators,
      ...(/^https?:\/\//i.test(cleanFrameUrl) ? { frame_url: cleanFrameUrl } : {}),
    });
  } else {
    if (rest.length !== 1) throw new RecordError(`用法：browser ${command} <目标>，例如 browser ${command} '#container'`);
    const found = await resolveTarget(rec, first, true);
    path.push({ kind: command, locators: found.locators });
  }
  await AttachedPage.open(sessionName(), { ...rec, context: path }, async (attached: AttachedActionPage) => {
    const rootHandle = await attached.root();
    try {
      const lastSeg = path.at(-1);
      if (lastSeg?.kind === 'frame' && !lastSeg.frame_url) {
        const docUrl = await rootHandle.evaluate<string, undefined>(
          (r: JsonRecord) => String(((r.ownerDocument || r) as JsonRecord | undefined)?.URL || ''),
        ).catch(() => '');
        const cleanUrl = String(browserConfig.fromBrowserLoopbackUrl(docUrl));
        if (/^https?:\/\//i.test(cleanUrl)) lastSeg.frame_url = cleanUrl;
      }
    } finally {
      await rootHandle.dispose();
    }
  });
  if (JSON.stringify(path) !== JSON.stringify(rec.context ?? [])) Reflect.deleteProperty(rec, 'last_probe');
  rec.context = path;
  rec.refs = {};
  Reflect.deleteProperty(rec, 'exposed_refs');
  const tree = await snapshot(rec);
  saveRec(rec);
  return { context: path, snapshot: tree, note: '后续操作和断言使用此定位上下文；browser context top 返回主文档' };
}

export async function scopedRead(rec: RecordingState, command: string, rest: string[]): Promise<JsonRecord> {
  let what: string;
  let tgt: string;
  if (command === 'get' || command === 'is') {
    if (rest.length < 2) throw new RecordError(`用法：browser ${command} <属性> <目标>`);
    what = rest[0] ?? '';
    tgt = rest[1] ?? '';
  } else {
    if (rest.length !== 1) throw new RecordError(`用法：browser ${command} <目标>`);
    what = command;
    tgt = rest[0] ?? '';
  }
  const chained = resolveChainedShadowTarget(rec, tgt);
  const effectiveRec = chained ? chained.effectiveRec : rec;
  const effectiveTarget = chained ? chained.leafToken : tgt;
  const spec = await parseSpec(effectiveRec, effectiveTarget, true);
  return await (AttachedPage.open(sessionName(), effectiveRec, async (attached: AttachedActionPage) => {
    let locator = spec.locator;
    if (!locator) {
      const found = await attached.target(spec);
      const locators = Array.isArray(found?.locators) ? (found.locators as LocatorDef[]) : [];
      if (!locators[0]) throw new RecordError(`当前定位上下文中找不到目标：${tgt}`);
      locator = locators[0];
    }
    if (command === 'get' && ['text', 'value', 'count', 'attribute', 'attr'].includes(what)) {
      const attribute = rest.length > 2 ? (rest[2] ?? null) : null;
      if ((what === 'attribute' || what === 'attr') && !attribute) throw new RecordError('get attr 需要属性名');
      const value = await attached.read(locator, what === 'attr' ? 'attribute' : what, attribute);
      return what === 'text' ? (capStringResult(what, value) as JsonRecord) : { [what]: value };
    }
    if (command === 'is' && (what === 'visible' || what === 'checked')) {
      return { [what]: Boolean(await attached.read(locator, what)) };
    }
    if (command === 'wait') {
      const outcome = await (ui.check(
        new PageProbe(rec, attached as never) as unknown as Parameters<typeof ui.check>[0],
        { assertion: 'visible', locators: [locator], context: rec.context ?? [] } as unknown as Parameters<typeof ui.check>[1],
        20,
      ) as Promise<{ passed?: boolean }>);
      if (!outcome.passed) throw new RecordError(`等待当前上下文中的目标出现超时：${tgt}`);
      return { visible: true };
    }
    const node = await attached.element(locator);
    try {
      if (command === 'get' && what === 'html') return capStringResult('html', await node.innerHTML()) as JsonRecord;
      if (command === 'get' && what === 'box') return { box: await node.boundingBox() };
      if (command === 'is' && what === 'enabled') return { enabled: await node.isEnabled() };
      if (command === 'is' && what === 'editable') return { editable: await node.isEditable() };
      if (command === 'scrollintoview') {
        await node.scrollIntoViewIfNeeded();
        return { scrolled: true };
      }
      throw new RecordError('当前上下文不支持这个读取参数；请使用 get text/value/count/attr/html/box 或 is visible/checked/enabled/editable');
    } finally {
      await node.dispose();
    }
  }) as Promise<JsonRecord>);
}

async function targetedStep(
  rec: RecordingState,
  command: string,
  rest: string[],
  argv: string[],
): Promise<[RecordingStep, TabChange | null, JsonRecord | null]> {
  if (!rest.length) throw new RecordError(`${command} 需要目标，例如 @e3`);
  const target = normalizeRefToken(rec, rest[0] ?? '');
  const chained = resolveChainedShadowTarget(rec, target);
  const effectiveRec = chained ? chained.effectiveRec : rec;
  const effectiveTarget = chained ? chained.leafToken : target;
  if (rec.used_login && !rec.as_login && rec.steps.length === 0 && (command === 'click' || command === 'dblclick') && !effectiveRec.context?.length) {
    await settlePostLoginModals(effectiveTarget);
  }
  const found = await resolveTarget(effectiveRec, effectiveTarget, true, { preferTop: true });
  const actionContext = found.context?.length
    ? [...(effectiveRec.context ?? []), ...found.context]
    : (effectiveRec.context ?? []);
  const actionRec = actionContext.length ? { ...effectiveRec, context: actionContext } : effectiveRec;
  const what = `${found.role || found.tag}「${found.name ?? ''}」`;
  if ((command === 'fill' || command === 'type') && !found.editable) {
    throw new RecordError(`${target} 是 ${what}，不能输入文字；编号可能来自旧的 snapshot，请用最近一次返回的 snapshot 重新确认`);
  }
  if (command === 'select' && found.tag !== 'select') {
    throw new RecordError(`${target} 是 ${what}，不是下拉框；自定义下拉请用 click 打开后再 click 选项`);
  }
  if ((command === 'check' || command === 'uncheck') && !found.checkable) {
    throw new RecordError(`${target} 是 ${what}，不是复选框或单选框；请用最近一次返回的 snapshot 重新确认`);
  }
  const step: RecordingStep = { action: command, locators: found.locators };
  if (actionContext.length > 0) step.context = structuredClone(actionContext);
  let send = [...argv];
  if (effectiveTarget !== rest[0] && send.length > 1) send[1] = effectiveTarget;
  if (command === 'fill' || command === 'type' || command === 'select') {
    if (rest.length < 2) throw new RecordError(`${command} 需要内容`);
    const [typed, recordedVal] = secretValue(rec, plainSecretRef(rest[1] ?? ''), false);
    step.value = recordedVal;
    send = [command, effectiveTarget, typed];
  }
  const locator = found.locators[0];
  if (!locator) throw new RecordError(`目标 ${target} 缺少可用定位器`, { code: 'locator_not_found' });
  if (rec.approved_entry && (command === 'click' || command === 'dblclick')) {
    const destination = typeof found.href === 'string'
      ? found.href
      : await (AttachedPage.open(sessionName(), actionRec, async (attached: AttachedActionPage) => {
        const node = await attached.element(locator);
        try {
          return await node.evaluate((el) => {
            const closest = el.closest as (sel: string) => JsonRecord | null;
            return String(closest.call(el, 'a[href]')?.href || '');
          });
        } finally {
          await node.dispose();
        }
      }) as Promise<string>);
    if (destination && !/^javascript:/i.test(destination.trim())) checkPageScope(rec, destination);
  }
  let earlyChange: TabChange | null;
  const captureMeta: JsonRecord = {};
  if (actionContext.length > 0 || richTarget(effectiveTarget) || locator.unique) {
    earlyChange = await scopedAct(
      actionRec,
      command,
      locator,
      send.length > 2 ? (send[2] ?? null) : null,
      { captureMeta, skipToken: effectiveTarget, url: activeTabUrl(actionRec) },
    );
  } else {
    try {
      earlyChange = await dispatch(rec, send, { captureMeta });
    } catch (error: unknown) {
      if (error instanceof agent.AgentError) {
        const lowered = error.message.toLowerCase();
        if (lowered.includes('outside the viewport')) {
          agent.call(sessionName(), ['scrollintoview', effectiveTarget], { check: false });
          earlyChange = await dispatch(rec, send, { captureMeta });
        } else if (
          (lowered.includes('intercepts pointer events') || lowered.includes('subtree intercepts'))
          && await tryDismissOccludedGuard(rec, { skipToken: effectiveTarget, url: activeTabUrl(rec), captureMeta })
        ) {
          try {
            earlyChange = await dispatch(rec, send, { captureMeta });
          } catch {
            throw new RecordError(stripAnsi(error.message), { code: error.code });
          }
        } else {
          throw new RecordError(stripAnsi(error.message), { code: error.code });
        }
      } else {
        throw error;
      }
    }
  }
  const stateDiff = isRecord(captureMeta.state_diff) ? captureMeta.state_diff : null;
  if (stateDiff && Array.isArray(stateDiff.resolved_locators) && stateDiff.resolved_locators.length > 0) {
    step.locators = stateDiff.resolved_locators as LocatorDef[];
  }
  const guardsApplied = Array.isArray(captureMeta.guards_applied) && captureMeta.guards_applied.length > 0
    ? captureMeta.guards_applied
    : null;
  const publicDiff = stateDiff || guardsApplied
    ? {
        ...(stateDiff ? Object.fromEntries(Object.entries(stateDiff).filter(([k]) => k !== 'resolved_locators')) : {}),
        ...(guardsApplied ? { guards_applied: guardsApplied } : {}),
      }
    : null;
  return [step, earlyChange, publicDiff];
}

async function resolveCaptchaTargets(
  rec: RecordingState,
  rest: string[],
): Promise<{ picture: ResolvedTarget; field: ResolvedTarget; inputArg: string }> {
  if (rest.length > 2) {
    throw new RecordError('captcha 用法：autoskill browser captcha [图片目标|auto] [输入框目标|auto]');
  }
  let imgArg = rest[0] ?? 'auto';
  let inputArg = rest[1] ?? 'auto';
  if (rest.length === 1 && String(rest[0]).toLowerCase() !== 'auto') {
    const first = rest[0] ?? '';
    const probe = await resolveTarget(rec, first, true);
    if (probe.editable) {
      imgArg = 'auto';
      inputArg = first;
    } else {
      imgArg = first;
      inputArg = 'auto';
    }
  }
  const wantAutoImg = String(imgArg).toLowerCase() === 'auto';
  const wantAutoInput = String(inputArg).toLowerCase() === 'auto';
  const discovered = wantAutoImg || wantAutoInput ? discoverCaptchaSelectors() : { imageSelector: '', inputSelector: '' };
  if (wantAutoImg) {
    if (!discovered.imageSelector) {
      throw new RecordError('页面上未能自动定位到验证码图片；请先运行 snapshot 确认并显式传入图片 @编号');
    }
    imgArg = `css=${discovered.imageSelector}`;
  }
  if (wantAutoInput) {
    if (!discovered.inputSelector) {
      throw new RecordError('页面上未能自动定位到验证码输入框；请先运行 snapshot 确认并显式传入输入框 @编号');
    }
    inputArg = `css=${discovered.inputSelector}`;
  }
  const picture = await resolveTarget(rec, imgArg, true);
  const field = await resolveTarget(rec, inputArg, true);
  return { picture, field, inputArg };
}

async function executeCaptchaStep(
  rec: RecordingState,
  rest: string[],
): Promise<[RecordingStep, TabChange | null, string]> {
  const captcha = await import('../captcha.mts');
  const { picture, field, inputArg } = await resolveCaptchaTargets(rec, rest);
  const picLoc = picture.locators[0];
  const fieldLoc = field.locators[0];
  if (!picLoc || !fieldLoc) throw new RecordError('验证码图片或输入框定位器缺失', { code: 'locator_not_found' });
  const pictureContext = picture.context?.length
    ? [...(rec.context ?? []), ...picture.context]
    : (rec.context ?? []);
  const pictureRec = pictureContext.length ? { ...rec, context: pictureContext } : rec;
  const fieldContext = field.context?.length
    ? [...(rec.context ?? []), ...field.context]
    : (rec.context ?? []);
  const fieldRec = fieldContext.length ? { ...rec, context: fieldContext } : rec;
  const recognized = String(await captcha.solve(await elementPng(picLoc, pictureRec)));
  const useScoped = Boolean(fieldContext.length > 0 || richTarget(inputArg) || !String(inputArg).startsWith('@'));
  const earlyChange = useScoped
    ? await scopedAct(fieldRec, 'fill', fieldLoc, recognized)
    : await dispatch(rec, ['fill', inputArg, recognized]);
  const step: RecordingStep = { action: 'captcha', locators: field.locators, image: picture.locators };
  if (fieldContext.length > 0) step.context = structuredClone(fieldContext);
  return [step, earlyChange, recognized];
}

export async function browserAction(
  rec: RecordingState,
  command: string,
  rest: string[],
  argv: string[],
  config: ProjectConfig,
): Promise<[RecordingStep | null, TabChange | null, unknown]> {
  let earlyChange: TabChange | null = null;
  let recognized: unknown = null;
  let step: RecordingStep;
  if (command === 'open') {
    if (!rest.length) throw new RecordError('open 需要地址');
    const url = String(ir.absolute_url(rest[0] ?? '', config.base_url));
    checkDirectNavigation(rec, url);
    ir.check_origin(url, config.allowed_origins);
    await openUrl(url, Number(config.page_load_seconds ?? 90));
    rec.context = [];
    rec.refs = {};
    Reflect.deleteProperty(rec, 'exposed_refs');
    step = { action: 'goto', url: relative(url, config.base_url) };
  } else if (command === 'reload') {
    agent.call(sessionName(), ['reload'], { timeout: 90 });
    await waitReady(Number(config.page_load_seconds ?? 90));
    rec.refs = {};
    Reflect.deleteProperty(rec, 'exposed_refs');
    step = { action: 'reload' };
  } else if (command === 'press') {
    const key = rest[0] ?? '';
    if (rest.length !== 1 || key.startsWith('@')) {
      throw new RecordError('press 只接受一个按键名，例如 browser press Enter；先点击或填入目标以设置焦点');
    }
    let focusHint: unknown = null;
    if (rec.context?.length) {
      try {
        focusHint = await (AttachedPage.open(sessionName(), rec, async (attached: AttachedActionPage) => {
          const rootHandle = await attached.root();
          try {
            return await rootHandle.evaluate<unknown, undefined>(
              new Function('root', `return (${DOM_JS})(root).focusHint();`),
            );
          } finally {
            await rootHandle.dispose();
          }
        }) as Promise<unknown>);
      } catch {
        focusHint = null;
      }
    } else {
      try {
        const observation = agent.call(sessionName(), ['eval', '--stdin'], { stdinText: `(${DOM_JS})().focusHint()`, check: false, timeout: 2 }) as BrowserReply | null;
        focusHint = observation?.result ?? null;
      } catch {
        focusHint = null;
      }
    }
    earlyChange = await dispatch(rec, ['press', key]);
    step = { action: 'press', key, key_target: 'active' };
    if (focusHint) step.focus_hint = focusHint;
  } else if (command === 'captcha') {
    [step, earlyChange, recognized] = await executeCaptchaStep(rec, rest);
  } else if (command === 'upload') {
    if (rest.length < 2) throw new RecordError('upload 需要目标与文件路径，例如 autoskill browser upload @e4 ./fixture.png');
    const targetArg = rest[0] ?? '';
    const resolvedFiles = rest.slice(1).map((filePath) => {
      if (!ir.is_safe_upload_path(filePath)) throw new RecordError(`禁止上传敏感路径：${filePath}`);
      const abs = resolve(filePath);
      if (!existsSync(abs)) throw new RecordError(`上传文件不存在：${abs}`);
      return abs;
    });
    const chained = resolveChainedShadowTarget(rec, targetArg);
    const effectiveRec = chained ? chained.effectiveRec : rec;
    const effectiveTarget = chained ? chained.leafToken : targetArg;
    const field = await resolveTarget(effectiveRec, effectiveTarget, true);
    const uploadContext = field.context?.length
      ? [...(effectiveRec.context ?? []), ...field.context]
      : (effectiveRec.context ?? []);
    const uploadRec = uploadContext.length ? { ...effectiveRec, context: uploadContext } : effectiveRec;
    const uploadLocator = field.locators[0];
    if (uploadContext.length > 0 || richTarget(effectiveTarget) || uploadLocator?.unique) {
      if (!uploadLocator) throw new RecordError(`目标 ${targetArg} 缺少可用定位器`, { code: 'locator_not_found' });
      earlyChange = await performScopedUpload(uploadRec, uploadLocator, resolvedFiles);
    } else {
      try {
        earlyChange = await dispatch(rec, ['upload', effectiveTarget, ...resolvedFiles]);
      } catch (err: unknown) {
        const msg = stripAnsi(errorMessage(err));
        if (uploadLocator && /not an HTMLInputElement|not an <input>/i.test(msg)) {
          earlyChange = await performScopedUpload(uploadRec, uploadLocator, resolvedFiles);
        } else if (err instanceof agent.AgentError) {
          throw new RecordError(msg, { code: err.code });
        } else {
          throw err;
        }
      }
    }
    step = { action: 'upload', locators: field.locators, files: resolvedFiles };
    if (uploadContext.length > 0) step.context = structuredClone(uploadContext);
  } else if (command === 'dialog') {
    const response = String(rest[0] || '').toLowerCase();
    if (!['accept', 'dismiss'].includes(response)) {
      throw new RecordError('dialog 只接受 accept [提示文字] 或 dismiss，例如 autoskill browser dialog accept');
    }
    const promptText = response === 'accept' && rest.length > 1 ? rest.slice(1).join(' ') : null;
    agent.call(sessionName(), argv, { check: false });
    step = { action: 'dialog', response, ...(promptText !== null ? { prompt_text: promptText } : {}) };
  } else if (TARGETED.has(command)) {
    [step, earlyChange, recognized] = await targetedStep(rec, command, rest, argv);
  } else if (command === 'eval') {
    throw new RecordError('录制不支持直接 eval；请使用 browser get text/value/attr/html <目标>、browser probe <短语> 或 browser links');
  } else {
    return [null, null, null];
  }
  return [step, earlyChange, recognized];
}

export function currentDoc(rec: RecordingState): JsonRecord | Promise<JsonRecord> {
  const tab = identity(rec).tab;
  if (!rec.context?.length) return { url: activeTabUrl(rec) || '', is_main_frame: true, scope: 'document', tab };
  return AttachedPage.open(sessionName(), rec, async (attached: AttachedActionPage) => {
    const doc = await attached.evaluate((root) => {
      const d = (root.ownerDocument || root) as JsonRecord;
      const dv = d.defaultView as JsonRecord | null | undefined;
      return { url: d.URL, title: d.title, is_main_frame: dv === dv?.top, scope: root.nodeType === 11 ? 'shadow' : 'document' };
    });
    return { ...doc, tab };
  }) as Promise<JsonRecord>;
}

export async function captureScreenshot(rec: RecordingState, args: string[]): Promise<JsonRecord> {
  const captureElement = async (
    selector: string,
    filePath: string,
    settings: JsonRecord,
    nativeCapture: (() => unknown) | null = null,
  ): Promise<JsonRecord> => {
    try {
      return await (AttachedPage.open(sessionName(), rec, async (attached: AttachedActionPage) => {
        const spec = await parseSpec(rec, selector, true);
        let locator = spec.locator;
        if (!locator) {
          const found = await attached.target(spec);
          const locators = Array.isArray(found?.locators) ? (found.locators as LocatorDef[]) : [];
          if (!locators.length) throw new screenshots.ScreenshotError('screenshot_target_not_found', '当前上下文中找不到截图目标');
          locator = locators[0];
        }
        if (!locator) throw new screenshots.ScreenshotError('screenshot_target_not_found', '当前上下文中找不到截图目标');
        const node = await attached.element(locator, null, { unique: true });
        try {
          const preMeta = await node.evaluate((el) => {
            const doc = el.ownerDocument as JsonRecord | undefined;
            const win = doc?.defaultView as JsonRecord | undefined;
            const rootNode = (el.getRootNode as (() => JsonRecord | undefined) | undefined)?.();
            return {
              tag: String(el.tagName || '').toLowerCase(),
              viewport_h: Number(win?.innerHeight) || 1080,
              doc: { url: String(doc?.URL || ''), is_main_frame: win === win?.top, scope: rootNode?.nodeType === 11 ? 'shadow' : 'document' },
            };
          });
          const preBox = await node.boundingBox();
          if (!preBox) throw new screenshots.ScreenshotError('screenshot_target_changed', '截图目标已变化，请重新定位');
          if (preMeta.tag === 'body' || preMeta.tag === 'html') {
            throw new screenshots.ScreenshotError(
              'screenshot_whole_page_selector',
              '元素截图目标不能是 body 或 html；请传入具体图表或区域选择器（可参考 probe 返回的 diagram_selectors），截取当前视口请省略选择器，整页长图请传 --full',
              { tag: preMeta.tag, element_box: preBox, doc: preMeta.doc },
            );
          }
          const maxWrapperHeight = Math.max((preMeta.viewport_h || 1080) * 3, 3240);
          if (!MEDIA_OR_STRUCTURED_TAGS.has(preMeta.tag) && preBox.height > maxWrapperHeight) {
            throw new screenshots.ScreenshotError(
              'screenshot_container_oversized',
              `元素截图目标 <${preMeta.tag}> 高度过大（${Math.round(preBox.width)}x${Math.round(preBox.height)}），疑似误截整篇文章容器；请改用具体图表或局部区块选择器（可参考 probe 返回的 diagram_selectors）`,
              { tag: preMeta.tag, element_box: preBox, max_height: maxWrapperHeight, doc: preMeta.doc },
            );
          }
          let reply: JsonRecord;
          let pixelRatio = 1;
          if (nativeCapture === null) {
            await node.screenshot({ path: filePath, scale: 'css', ...settings });
            reply = { path: filePath };
          } else {
            const rawReply = nativeCapture();
            if (!isRecord(rawReply) || rawReply.changed === false) return (rawReply ?? {}) as JsonRecord;
            reply = rawReply;
            pixelRatio = await node.evaluate((el) => Number(((el.ownerDocument as JsonRecord).defaultView as JsonRecord).devicePixelRatio) || 1);
          }
          const meta = await node.evaluate((el) => {
            const doc = el.ownerDocument as JsonRecord;
            const win = doc.defaultView as JsonRecord;
            const rect = (el.getBoundingClientRect as () => { left: number; top: number; right: number; bottom: number })();
            let [left, top, right, bottom] = [rect.left, rect.top, rect.right, rect.bottom];
            let clipped = false;
            let ancestor: string | null = null;
            const nextCur = (nodeObj: JsonRecord): JsonRecord | null => {
              const parent = nodeObj.parentElement as JsonRecord | null | undefined;
              if (parent) return parent;
              const rootN = (nodeObj.getRootNode as (() => JsonRecord | undefined) | undefined)?.();
              return (rootN?.host as JsonRecord | null | undefined) ?? null;
            };
            let cur = nextCur(el);
            const getStyle = win.getComputedStyle as (n: JsonRecord) => JsonRecord;
            while (cur && cur.nodeType === 1 && cur !== doc.documentElement && cur !== doc.body) {
              const style = getStyle(cur);
              const overflow = String(style.overflow || 'visible');
              const cx = ['hidden', 'scroll', 'auto', 'clip'].includes(String(style.overflowX || overflow));
              const cy = ['hidden', 'scroll', 'auto', 'clip'].includes(String(style.overflowY || overflow));
              if (cx || cy) {
                const cr = (cur.getBoundingClientRect as () => { left: number; top: number; width: number; height: number })();
                const cw = Number(cur.clientWidth) || cr.width;
                const ch = Number(cur.clientHeight) || cr.height;
                const [nl, nr] = cx ? [Math.max(left, cr.left), Math.min(right, cr.left + cw)] : [left, right];
                const [nt, nb] = cy ? [Math.max(top, cr.top), Math.min(bottom, cr.top + ch)] : [top, bottom];
                if ((nr - nl) < (right - left) - 1 || (nb - nt) < (bottom - top) - 1) {
                  clipped = true;
                  if (!ancestor) ancestor = cur.id ? '#' + String(cur.id) : String(cur.tagName).toLowerCase();
                }
                [left, right, top, bottom] = [nl, nr, nt, nb];
              }
              cur = nextCur(cur);
            }
            const rootNode = (el.getRootNode as (() => JsonRecord | undefined) | undefined)?.();
            return {
              doc: { url: String(doc.URL), is_main_frame: win === win.top, scope: rootNode?.nodeType === 11 ? 'shadow' : 'document' },
              scroll_clip: {
                clipped, ancestor,
                clipped_box: { width: Math.max(0, Math.round((right - left) * 100) / 100), height: Math.max(0, Math.round((bottom - top) * 100) / 100) },
              },
            };
          });
          const box = await node.boundingBox();
          if (!box) throw new screenshots.ScreenshotError('screenshot_target_changed', '截图目标已变化，请重新定位');
          return { ...reply, element_box: box, pixel_ratio: pixelRatio, scroll_clip: meta.scroll_clip, doc: { ...meta.doc, tab: identity(rec).tab } };
        } finally {
          await node.dispose();
        }
      }) as Promise<JsonRecord>);
    } catch (error: unknown) {
      if (error instanceof screenshots.ScreenshotError) throw error;
      if (error instanceof ElementLookupError) {
        const reason = String((error as unknown as JsonRecord).reason ?? 'unknown');
        throw new screenshots.ScreenshotError(`screenshot_${reason}`, errorMessage(error));
      }
      if (error instanceof ui.StepError && rec.context?.length) {
        throw new screenshots.ScreenshotError(
          'context_stale',
          `${error.message}；当前定位上下文可能已失效，请运行 browser context top 或 browser context parent 后重新 browser snapshot`,
          { recovery: 'browser context top', alternative: 'browser context parent' },
        );
      }
      throw new screenshots.ScreenshotError('screenshot_element_error', '无法在当前文档截取元素，请重新核对定位', {
        reason: errorMessage(error).split(/\r?\n/)[0],
      });
    }
  };
  const proof = await (screenshots.capture(sessionName(), args, {
    element: captureElement as unknown as NonNullable<Parameters<typeof screenshots.capture>[2]>['element'],
    scoped: Boolean(rec.context?.length),
    pageDoc: { url: activeTabUrl(rec) || '', is_main_frame: true, scope: 'document', tab: identity(rec).tab },
  }) as Promise<JsonRecord>);
  if (isRecord(proof) && typeof proof.sha256 === 'string' && proof.sha256) {
    const prevSha = rec.last_screenshot?.sha256 || null;
    const duplicateOfPrevious = Boolean(prevSha && prevSha === proof.sha256);
    const proofDoc = isRecord(proof.doc) ? proof.doc : {};
    const proofDocUrl = typeof proofDoc.url === 'string' ? proofDoc.url : '';
    const frameUrl = rec.context?.length ? proofDocUrl : '';
    rec.last_screenshot = {
      sha256: proof.sha256,
      url: activeTabUrl(rec) || proofDocUrl,
      frame_url: frameUrl,
    };
    saveRec(rec);
    return {
      ...proof,
      duplicate_of_previous: duplicateOfPrevious,
      ...(duplicateOfPrevious ? { warning: 'duplicate_screenshot', warning_hint: '本次截图与上一次截图 SHA-256 完全一致，请确认页面/iframe 是否已刷新或切换成功' } : {}),
    };
  }
  return proof;
}
