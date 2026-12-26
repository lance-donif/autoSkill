// Target/locator resolution (including same-origin and nested iframes) and PageProbe read adapter.
import * as browserConfig from '../browser-config.mts';
import * as browserDraft from '../browser-draft.mts';
import { sleepMs } from '../core/async.mts';
import { AT_REF_RE, normalizeBareRefToken } from '../core/target-semantics.mts';
import * as ui from '../replay/ui.mts';
import * as agent from './agent.mts';
import { AttachedPage } from './context.mts';
import {
  DOM_JS,
  ROLE_SHORTHANDS,
  RecordError,
  activeTabUrl,
  callBrowser,
  isRecord,
  sessionName,
  type BrowserReply,
  type ContextSegment,
  type LocatorDef,
  type RecordingState,
  type ResolvedTarget,
  type TargetSpec,
} from './session-state.mts';

interface AttachedLocatorPage {
  target(spec: TargetSpec): Promise<ResolvedTarget | Record<string, unknown> | null>;
  deepTarget(spec: TargetSpec): Promise<ResolvedTarget | Record<string, unknown> | null>;
  read(locator: LocatorDef, what: string, arg: unknown, context?: ContextSegment[]): Promise<unknown>;
  deepPageText(): Promise<string | null>;
}

// The target in the top document or, failing that, inside a visible same-origin iframe plus the frame path.
function deepTargetScript(spec: TargetSpec, { xpathOnly = true }: { xpathOnly?: boolean } = {}): string {
  const mark = `h${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  const { isFrameRef: _ignoredFrameRef, ...cleanSpec } = spec ?? {};
  return `JSON.stringify((() => {
    const make = ${DOM_JS};
    const isVisibleFrame = (frame) => {
      try {
        if (!frame.contentDocument || frame.getClientRects().length === 0) return false;
        const st = (frame.ownerDocument?.defaultView || window).getComputedStyle(frame);
        return Boolean(st && st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity || '1') > 0);
      } catch { return false; }
    };
    const frames = (doc) => {
      const list = Array.from(doc.querySelectorAll('iframe,frame')).filter(isVisibleFrame);
      list.sort((a, b) => Number(Boolean(b.closest?.('.layui-show,.active,.is-active'))) - Number(Boolean(a.closest?.('.layui-show,.active,.is-active'))));
      return list;
    };
    const shift = (specObj, frame) => {
      if (!specObj.ref?.box) return specObj;
      const rect = frame.getBoundingClientRect();
      return { ...specObj, ref: { ...specObj.ref, box: { ...specObj.ref.box, x: specObj.ref.box.x - rect.left - frame.clientLeft, y: specObj.ref.box.y - rect.top - frame.clientTop } } };
    };
    const frameLocators = (dom, frame) => {
      const out = [];
      const seen = new Set();
      const push = (loc) => {
        if (!loc || !loc.by) return;
        const sig = JSON.stringify(loc);
        if (seen.has(sig)) return;
        seen.add(sig);
        out.push(loc);
      };
      const rawSrc = String(frame.getAttribute('src') || '').trim();
      const rawPath = rawSrc ? rawSrc.split(/[?#]/)[0] : '';
      let absPath = '';
      if (rawSrc) {
        try { absPath = new URL(rawSrc, frame.ownerDocument?.URL || location.href).pathname; } catch { absPath = rawPath; }
      }
      // Match the literal DOM src attribute first so relative src="formPage.html" never falls back after waiting on an absolute pathname selector.
      if (rawPath && rawPath !== '/' && rawPath.length > 2) {
        push({ by: 'css', value: 'iframe[src*=' + JSON.stringify(rawPath) + ']' });
      }
      if (absPath && absPath !== '/' && absPath.length > 2 && absPath !== rawPath) {
        push({ by: 'css', value: 'iframe[src*=' + JSON.stringify(absPath) + ']' });
      }
      const xpaths = typeof dom.xpathLocators === 'function' ? dom.xpathLocators(frame) : [];
      for (const xp of xpaths) push(xp);
      return out.length ? out : [{ by: 'css', value: 'iframe' }];
    };
    const resolve = (doc, specObj, depth) => {
      const dom = make(doc);
      const open = frames(doc);
      const box = specObj.ref?.box;
      const under = box ? doc.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) : null;
      const host = under && open.includes(under) ? under : null;
      let item = null;
      if (!host) {
        try { item = dom.target(specObj); } catch (error) { if (depth === 0) throw error; }
      }
      if (item && !/^i?frame$/i.test(item.tag)) return { context: [], ...item };
      if (depth < 2) {
        for (const frame of host ? [host] : open) {
          const inner = resolve(frame.contentDocument, shift(specObj, frame), depth + 1);
          if (!inner) continue;
          for (const old of doc.querySelectorAll('[data-autoskill-frame]')) old.removeAttribute('data-autoskill-frame');
          frame.setAttribute('data-autoskill-frame', specObj.mark);
          const frameUrl = String(frame.contentDocument?.URL || frame.getAttribute('src') || '');
          return {
            ...inner,
            context: [{ kind: 'frame', locators: frameLocators(dom, frame), ...(frameUrl ? { frame_url: frameUrl } : {}) }, ...inner.context],
          };
        }
      }
      return item ? { context: [], ...item } : null;
    };
    return resolve(document, ${JSON.stringify({ ...cleanSpec, ...(xpathOnly ? { xpathOnly: true } : {}), mark })}, 0);
  })())`;
}

export interface CallTargetOptions {
  browserSession?: string | null;
  useAsync?: boolean;
}

export async function describeSpec(
  spec: TargetSpec | null,
  rec: RecordingState | null = null,
  { browserSession = null, useAsync = false }: CallTargetOptions = {},
): Promise<ResolvedTarget | null> {
  const sess = browserSession || sessionName();
  if (spec?.framePath?.length) {
    // The element is looked up in the frame its ref was read from, never in a namesake higher up.
    const { framePath, preferTop: _preferTop, isFrameRef: _isFrameRef, ...plain } = spec;
    try {
      const item = await (AttachedPage.open(
        sess,
        { ...rec, context: framePath },
        (attached) => attached.target({ ...plain, xpathOnly: Boolean(rec?.deep) }),
        { useAsync },
      ) as Promise<ResolvedTarget | null>);
      return item ? { ...item, context: structuredClone(framePath) } : null;
    } catch (error: unknown) {
      if (error instanceof ui.StepError) return null;
      throw error;
    }
  }
  if (rec?.context?.length && spec) {
    return await (AttachedPage.open(sess, rec, (attached) => attached.target(spec), { useAsync }) as Promise<ResolvedTarget | null>);
  }
  const isFrameRef = Boolean(spec?.isFrameRef);
  const { isFrameRef: _droppedFrameRef, ...plainSpec } = spec ?? {};
  const script = (rec?.deep || isFrameRef)
    ? deepTargetScript(plainSpec, { xpathOnly: Boolean(rec?.deep) })
    : `JSON.stringify((${DOM_JS})().target(${JSON.stringify(plainSpec)}))`;
  const result = (await callBrowser(sess, ['eval', '--stdin'], { stdinText: script, timeout: 15 }, { useAsync }))?.result;
  let parsed = typeof result === 'string' && result !== 'null' ? (JSON.parse(result) as ResolvedTarget | null) : null;
  if (!rec?.deep && !isFrameRef && !parsed) {
    // Recording/replay symmetry: check active visible child iframes even when rec.deep is unset.
    const childResult = (await callBrowser(sess, ['eval', '--stdin'], { stdinText: deepTargetScript(plainSpec, { xpathOnly: false }), timeout: 15 }, { useAsync }))?.result;
    const childParsed = typeof childResult === 'string' && childResult !== 'null' ? (JSON.parse(childResult) as ResolvedTarget | null) : null;
    if (childParsed) parsed = childParsed;
  }
  if (!parsed || ((rec?.deep || isFrameRef) && /^i?frame$/i.test(parsed.tag || ''))) {
    try {
      const deep = await (AttachedPage.open(
        sess,
        rec,
        (attached) => attached.deepTarget({ ...plainSpec, xpathOnly: Boolean(rec?.deep) } as unknown as Parameters<typeof attached.deepTarget>[0]),
        { useAsync },
      ) as Promise<ResolvedTarget | null>);
      if (deep) return deep;
    } catch { /* Degrade gracefully when CDP attach is unavailable. */ }
  }
  return parsed;
}

function isUniqueRef(rec: RecordingState, token: string): boolean {
  if (!token.startsWith('@')) return false;
  const ref = rec.refs?.[token.slice(1)];
  if (!ref || Object.hasOwn(ref, 'locators') || !ref.role || !ref.name) return false;
  let matches = 0;
  for (const item of Object.values(rec.refs ?? {})) {
    if (item && item.role === ref.role && item.name === ref.name && ++matches > 1) return false;
  }
  return matches === 1;
}

export async function parseSpec(
  rec: RecordingState,
  token: string,
  rich = false,
  { fetchBox = true, browserSession = null, useAsync = false }: { fetchBox?: boolean; browserSession?: string | null; useAsync?: boolean } = {},
): Promise<TargetSpec> {
  if (token.startsWith('css=') && />>\s*nth\s*=\s*-?\d+\s*$/.test(token)) {
    throw new RecordError('css= 只接受原生 CSS，不能追加 >> nth。请用 snapshot 重新获取目标 @编号或用唯一属性定位。', { code: 'validation_error' });
  }
  if (token.startsWith('@')) {
    const ref = rec.refs?.[token.slice(1)];
    if (!ref) throw new RecordError(`引用 ${token} 已失效；先运行 snapshot 更新引用后再操作`, { code: 'stale_ref' });
    if (Object.hasOwn(ref, 'locators')) {
      const locators = ref.locators ?? [];
      // A ref read out of a nested iframe names its own frames even when rec.deep is unset.
      if (!rec.context?.length && ref.context?.length && ref.context.every((segment) => segment?.kind === 'frame')) {
        return { locator: locators[0], framePath: ref.context };
      }
      if (JSON.stringify(ref.context ?? []) !== JSON.stringify(rec.context ?? [])) {
        throw new RecordError(`引用 ${token} 来自其他定位上下文；请重新运行 snapshot`, { code: 'stale_ref' });
      }
      return { locator: locators[0] };
    }
    const sess = browserSession || sessionName();
    const reply = fetchBox ? await callBrowser(sess, ['get', 'box', token], { check: false, timeout: 10 }, { useAsync }) : null;
    const box = reply?.box ?? null;
    if (fetchBox && ![box?.x, box?.y, box?.width, box?.height].every(Number.isFinite)) {
      throw new RecordError(`引用 ${token} 无有效位置，先刷新快照并确认元素可见`, { code: 'stale_ref' });
    }
    const isFrameRef = /^@f\d+e\d+$/i.test(token);
    return {
      ref: { role: ref.role, name: ref.name, box, ...(fetchBox ? {} : { strictBox: true }) },
      ...(isFrameRef ? { isFrameRef: true } : {}),
    };
  }
  if (rich) {
    const eqIdx = token.indexOf('=');
    const kind = eqIdx === -1 ? token : token.slice(0, eqIdx);
    const value = eqIdx === -1 ? '' : token.slice(eqIdx + 1);
    if (['testid', 'text', 'label', 'placeholder', 'xpath', 'css'].includes(kind) && value) return { locator: { by: kind, value } };
    if (ROLE_SHORTHANDS.has(kind) && value) return { locator: { by: 'role', role: kind, name: value } };
    if (kind === 'role' && value) {
      const bracket = /^([A-Za-z][A-Za-z0-9_-]*)\s*\[\s*name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*?))(?:\s+[is])?\s*\](?:\[.*\])?$/i.exec(value.trim());
      if (bracket) {
        const role = (bracket[1] ?? '').trim();
        const name = (bracket[2] ?? bracket[3] ?? bracket[4] ?? '').trim() || null;
        return { locator: { by: 'role', role, name } };
      }
      const colonIdx = value.indexOf(':');
      const role = colonIdx === -1 ? value : value.slice(0, colonIdx);
      const name = colonIdx === -1 ? null : (value.slice(colonIdx + 1) || null);
      return { locator: { by: 'role', role, name } };
    }
    const trimmedToken = token.trim();
    const hasNonAscii = [...trimmedToken].some((ch) => ch.charCodeAt(0) > 127);
    if (trimmedToken && hasNonAscii && !/[#[\]>~*]|^[.:]|:(?:nth|first|last|not|has|is|where)\b/i.test(trimmedToken)) {
      return { locator: { by: 'text', value: trimmedToken } };
    }
  }
  const trimmedRaw = String(token || '').trim();
  if (trimmedRaw.startsWith('//') || trimmedRaw.startsWith('.//')) return { locator: { by: 'xpath', value: trimmedRaw } };
  return { locator: { by: 'css', value: token } };
}

export function asTarget(locator: LocatorDef): string {
  if (locator.by === 'css') return locator.value ?? '';
  if (locator.by === 'role') return `role=${locator.role ?? ''}:${locator.name || ''}`;
  return `${locator.by}=${locator.value ?? ''}`;
}

// text= the way a model copies it from a snapshot: the accessible name carries a required mark or colon the element's own text lacks.
async function looseTextTarget(rec: RecordingState, token: string, callOpts: CallTargetOptions): Promise<ResolvedTarget | null> {
  const wanted = token.slice(5).trim();
  const bare = wanted.replace(/\s*[*:：]\s*$/, '').trim();
  if (!bare) return null;
  if (bare !== wanted) {
    const exact = await describeSpec({ locator: { by: 'text', value: bare }, preferTop: true }, rec, callOpts);
    if (exact?.locators?.length) return exact;
  }
  const literal = bare.includes('"') ? "'" + bare + "'" : '"' + bare + '"';
  if (bare.includes('"') && bare.includes("'")) return null;
  const holds = 'contains(normalize-space(.), ' + literal + ')';
  const value = '//*[not(self::script or self::style) and ' + holds + ' and not(.//*[' + holds + '])]';
  return await describeSpec({ locator: { by: 'xpath', value }, only: true }, rec, callOpts);
}

export function normalizeRefToken(rec: RecordingState | null | undefined, token: string): string {
  return String(normalizeBareRefToken(rec?.refs, token));
}

export interface ResolveTargetOptions extends CallTargetOptions {
  preferTop?: boolean;
  currentUrl?: string;
}

export async function resolveTarget(
  rec: RecordingState,
  rawToken: string,
  rich = false,
  { browserSession = null, useAsync = false, preferTop = false, currentUrl = '' }: ResolveTargetOptions = {},
): Promise<ResolvedTarget> {
  const token = normalizeRefToken(rec, rawToken);
  if (AT_REF_RE.test(String(token || '').trim())) {
    const liveUrl = currentUrl || activeTabUrl(rec) || '';
    if (browserSession && browserDraft.hasDraft(browserSession)) {
      browserDraft.validateActionRef(browserSession, token, { currentUrl: liveUrl });
    }
    browserDraft.validateActionRef(rec, token, { currentUrl: liveUrl });
  }
  const callOpts: CallTargetOptions = { browserSession, useAsync };
  let spec: TargetSpec;
  let found: ResolvedTarget | null;
  let loose = false;
  if (token.startsWith('@') && isUniqueRef(rec, token)) {
    spec = await parseSpec(rec, token, rich, { fetchBox: false, ...callOpts });
    found = await describeSpec(spec, rec, callOpts);
    if (!found?.locators?.length) {
      spec = await parseSpec(rec, token, rich, { fetchBox: true, ...callOpts });
      found = await describeSpec(spec, rec, callOpts);
    }
  } else {
    spec = await parseSpec(rec, token, rich, callOpts);
    if (preferTop && spec.locator) spec.preferTop = true;
    found = await describeSpec(spec, rec, callOpts);
    // Only re-read the DOM before an action. Snapshot references must never be retried.
    if (!found && preferTop && useAsync && token.startsWith('css=')) {
      const deadline = performance.now() + 2500;
      while (!found && performance.now() < deadline) {
        await sleepMs(150);
        found = await describeSpec(spec, rec, callOpts);
      }
    }
    if (!found?.locators?.length && preferTop && token.startsWith('text=')) {
      found = await looseTextTarget(rec, token, callOpts);
      loose = Boolean(found?.locators?.length);
    }
  }
  if (!found?.locators?.length) {
    if (token.startsWith('@')) {
      throw new RecordError(`引用 ${token} 已失效或元素已不在当前页面；请先重新运行 snapshot 获取最新 @编号`, { code: 'stale_ref' });
    }
    let hint = preferTop ? '先 ["snapshot"] 找到它的 @编号，或改用 css= / xpath= 定位' : '先运行 autoskill browser snapshot --all 找到它的 @编号，或改用 CSS / xpath= 定位';
    if (token.startsWith('text=')) hint = `text= 要求与元素的完整文字完全一致（不是包含）；${hint}`;
    else if (token.startsWith('testid=')) hint = `页面上没有 data-testid 为这个值的元素；${hint}`;
    throw new RecordError(`页面上找不到 ${token}；${hint}`, { code: 'locator_not_found' });
  }
  const explicit = !token.startsWith('@') && !loose ? spec.locator ?? null : null;
  // Deep targets carry only paths verified against the resolved element; the model's own path is not re-added unverified.
  if (explicit && explicit.by === 'xpath' && !rec?.deep) {
    const eq = (a: LocatorDef, b: LocatorDef): boolean => JSON.stringify(a) === JSON.stringify(b);
    found.locators = [explicit, ...found.locators.filter((loc) => !eq(loc, explicit))];
  }
  return found;
}

const PAGE_TEXT_JS = `JSON.stringify((() => {
  const parts = [];
  let blocked = false;
  const walk = (doc, depth) => {
    if (!doc || !doc.body) return;
    parts.push(doc.body.innerText || '');
    if (depth >= 2) return;
    for (const frame of doc.querySelectorAll('iframe,frame')) {
      let inner = null;
      try { inner = frame.contentDocument; } catch { inner = null; }
      if (inner) walk(inner, depth + 1);
      else if (frame.getClientRects().length > 0) blocked = true;
    }
  };
  walk(document, 0);
  return { text: parts.join('\\n'), blocked };
})())`;

// One reading inside same-origin frames, following the recorded frame path from the top document.
function scopedReadScript(locator: LocatorDef, what: string, arg: unknown, context: ContextSegment[]): string {
  return `JSON.stringify((() => {
    const make = ${DOM_JS};
    let doc = document;
    for (const segment of ${JSON.stringify(context)}) {
      const dom = make(doc);
      let host = null;
      for (const candidate of segment.locators) {
        try { host = dom.find(candidate)[candidate.nth || 0] || null; } catch { host = null; }
        if (host) break;
      }
      let inner = null;
      try { inner = segment.kind === 'shadow' ? host?.shadowRoot : host?.contentDocument; } catch { inner = null; }
      if (!inner) return null;
      doc = inner;
    }
    return make(doc).read(${JSON.stringify(locator)}, ${JSON.stringify(what)}, ${JSON.stringify(arg)});
  })())`;
}

function visibleChildFrameReadScript(locator: LocatorDef, what: string, arg: unknown): string {
  return `JSON.stringify((() => {
    const make = ${DOM_JS};
    let blocked = false;
    const isVisibleFrame = (frame) => {
      try {
        if (frame.getClientRects().length === 0) return false;
        const st = (frame.ownerDocument?.defaultView || window).getComputedStyle(frame);
        return Boolean(st && st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity || '1') > 0);
      } catch { return false; }
    };
    const walk = (doc, depth) => {
      if (!doc || depth >= 2) return null;
      const frames = Array.from(doc.querySelectorAll('iframe,frame')).filter(isVisibleFrame);
      frames.sort((a, b) => Number(Boolean(b.closest?.('.layui-show,.active,.is-active'))) - Number(Boolean(a.closest?.('.layui-show,.active,.is-active'))));
      for (const frame of frames) {
        let inner = null;
        try { inner = frame.contentDocument; } catch { inner = null; }
        if (!inner) { blocked = true; continue; }
        const dom = make(inner);
        const found = dom.find(${JSON.stringify(locator)});
        if (found.length > (${JSON.stringify(locator.nth ?? 0)})) {
          return { matched: true, value: dom.read(${JSON.stringify(locator)}, ${JSON.stringify(what)}, ${JSON.stringify(arg)}) };
        }
        const nested = walk(inner, depth + 1);
        if (nested?.matched) return nested;
      }
      return null;
    };
    const hit = walk(document, 0);
    return hit ? { ...hit, blocked } : { matched: false, value: null, blocked };
  })())`;
}

export class PageProbe {
  rec: Partial<RecordingState>;
  attached: AttachedLocatorPage | null;
  context: ContextSegment[];
  browserSession: string | null;
  useAsync: boolean;

  constructor(
    rec: Partial<RecordingState> | null = null,
    attached: AttachedLocatorPage | null = null,
    { browserSession = null, useAsync = false }: CallTargetOptions = {},
  ) {
    this.rec = rec ?? {};
    this.attached = attached;
    this.context = structuredClone(this.rec.context ?? []);
    this.browserSession = browserSession;
    this.useAsync = Boolean(useAsync);
  }

  _session(): string {
    return this.browserSession || sessionName();
  }

  async _read(locator: LocatorDef, what: string, arg: unknown = null): Promise<unknown> {
    const context = locator.context ?? this.context;
    if (this.attached) return await this.attached.read(locator, what, arg, context);
    const evalJson = async (script: string): Promise<unknown> => {
      const result = (await callBrowser(this._session(), ['eval', '--stdin'], { stdinText: script, timeout: 10 }, { useAsync: this.useAsync }))?.result;
      return typeof result === 'string' ? (JSON.parse(result) as unknown) : null;
    };
    // The whole page as replay reads it: the top document and every accessible frame (CDP fallback for cross-origin OOPIFs).
    if (this.rec.deep && what === 'text' && !context?.length && locator.by === 'css' && /^(body|html)$/i.test(String(locator.value || '').trim())) {
      const res = await evalJson(PAGE_TEXT_JS);
      if (isRecord(res)) {
        if (res.blocked) {
          try {
            const full = await (AttachedPage.open(
              this._session(),
              this.rec,
              (attached) => attached.deepPageText(),
              { useAsync: this.useAsync },
            ) as Promise<string | null>);
            if (typeof full === 'string') return full;
          } catch { /* Degrade gracefully to same-origin text when CDP attach is unavailable. */ }
        }
        return typeof res.text === 'string' ? res.text : '';
      }
      return res;
    }
    if (context?.length && context.every((segment) => segment?.kind === 'frame' || segment?.kind === 'shadow')) {
      const { context: _dropped, ...plain } = locator;
      const res = await evalJson(scopedReadScript(plain, what, arg, context));
      if (res === null) {
        try {
          return await (AttachedPage.open(
            this._session(),
            this.rec,
            (attached) => attached.read(plain, what, arg, context),
            { useAsync: this.useAsync },
          ) as Promise<unknown>);
        } catch {
          return what === 'count' ? 0 : null;
        }
      }
      return res;
    }
    if (context?.length) {
      return await (AttachedPage.open(
        this._session(),
        this.rec,
        (attached) => attached.read(locator, what, arg, context),
        { useAsync: this.useAsync },
      ) as Promise<unknown>);
    }
    const script = `JSON.stringify((${DOM_JS})().read(${JSON.stringify(locator)}, ${JSON.stringify(what)}, ${JSON.stringify(arg)}))`;
    const topRes = await evalJson(script);
    let topMissed = false;
    if (what === 'count') {
      topMissed = Number(topRes || 0) <= (locator.nth ?? 0);
    } else if (topRes === null || topRes === undefined) {
      topMissed = true;
    } else if (topRes === false || topRes === '') {
      const countScript = `JSON.stringify((${DOM_JS})().read(${JSON.stringify(locator)}, "count", null))`;
      const topCount = Number((await evalJson(countScript)) || 0);
      topMissed = topCount <= (locator.nth ?? 0);
    }
    if (topMissed) {
      const childRes = await evalJson(visibleChildFrameReadScript(locator, what, arg));
      if (isRecord(childRes) && childRes.matched) return childRes.value;
    }
    return topRes;
  }

  async count(locator: LocatorDef): Promise<number> {
    return Number((await this._read(locator, 'count')) || 0);
  }

  read(locator: LocatorDef, what: string, arg: unknown = null): Promise<unknown> {
    return this._read(locator, what, arg);
  }

  url(): string | Promise<string> {
    if (this.useAsync && typeof agent.callAsync === 'function') {
      return (agent.callAsync(this._session(), ['get', 'url'], { timeout: 10 }) as Promise<BrowserReply | null>)
        .then((o) => String(browserConfig.fromBrowserLoopbackUrl(o?.url ?? '')));
    }
    return String(browserConfig.fromBrowserLoopbackUrl(((agent.call(this._session(), ['get', 'url']) as BrowserReply | null)?.url) ?? ''));
  }

  title(): string | Promise<string> {
    if (this.useAsync && typeof agent.callAsync === 'function') {
      return (agent.callAsync(this._session(), ['get', 'title'], { timeout: 10 }) as Promise<BrowserReply | null>)
        .then((o) => String(o?.title ?? ''));
    }
    return String(((agent.call(this._session(), ['get', 'title']) as BrowserReply | null)?.title) ?? '');
  }
}
