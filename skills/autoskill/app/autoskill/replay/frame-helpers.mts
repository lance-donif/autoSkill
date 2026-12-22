// Shared pure frame helpers for live Playwright replay and generated standalone scripts.
// Functions serialized via .toString() into codegen.mjs must remain self-contained
// (relying only on sibling helpers in this file and sleepMs).

import { sleepMs } from '../core/async.mts';

interface FrameHostElement {
  getAttribute: (name: string) => string | null;
  getClientRects: () => ArrayLike<unknown>;
}

interface FrameHostHandle {
  evaluate: <R>(fn: (el: FrameHostElement) => R) => Promise<R>;
  dispose: () => Promise<void>;
}

interface FrameHostState {
  shown: boolean;
  named: boolean;
}

interface FrameLike {
  frameElement: () => Promise<FrameHostHandle>;
  url: () => string;
  isDetached: () => boolean;
  waitForLoadState: (state: string, options: { timeout: number }) => Promise<void>;
}

interface FrameWatch {
  busy: Set<FrameLike>;
  settled: Set<FrameLike>;
}

interface FrameCandidate {
  by?: unknown;
  value?: unknown;
  frame_url?: unknown;
}

export function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([promise, late]).finally(() => { if (timer !== null) clearTimeout(timer); });
}

export async function frameHostState(frame: FrameLike): Promise<FrameHostState | null> {
  let host: FrameHostHandle | null = null;
  try {
    host = await frame.frameElement();
    return await host.evaluate((el: FrameHostElement) => {
      const src = (el.getAttribute('src') || '').trim();
      return {
        shown: el.getClientRects().length > 0,
        named: Boolean(src) && !/^(about:|javascript:)/i.test(src) && el.getAttribute('loading') !== 'lazy',
      };
    });
  } catch {
    return null;
  } finally {
    if (host) await host.dispose().catch(() => { /* ignore */ });
  }
}

export async function settleFrame(frame: FrameLike, watch: FrameWatch, budgetMs: number, entered = false): Promise<void> {
  const FRAME_COMMIT_MS = 2000;
  const FRAME_IDLE_MS = 5000;
  const until = performance.now() + budgetMs;
  const left = () => Math.max(1, Math.ceil(until - performance.now()));
  const host = (await within(frameHostState(frame), Math.min(left(), FRAME_COMMIT_MS))) ?? { shown: true, named: false };
  if (!host.shown && !entered) return;
  try {
    const blank = () => !frame.url() || /^about:blank$/i.test(frame.url());
    const commitBy = performance.now() + Math.min(budgetMs, FRAME_COMMIT_MS);
    while (host.named && blank() && !frame.isDetached() && performance.now() < commitBy) {
      await sleepMs(50);
    }
    await frame.waitForLoadState('load', { timeout: left() });
    if (!watch.busy.has(frame)) {
      try {
        await frame.waitForLoadState('networkidle', { timeout: Math.min(left(), FRAME_IDLE_MS) });
      } catch {
        watch.busy.add(frame);
      }
    }
  } catch {
    // Frame did not settle in budget; action reports page state directly.
  }
  if (!frame.isDetached()) watch.settled.add(frame);
}

export function normalizeFramePath(raw: unknown): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    return (new URL(trimmed, 'http://localhost/').pathname || '').replace(/\/+$/, '');
  } catch {
    return (trimmed.split(/[?#]/)[0] ?? '').replace(/\/+$/, '');
  }
}

export function extractFrameIdentity(candidates: ReadonlyArray<FrameCandidate | null | undefined>, explicitFrameUrl = ''): {
  wantedPath: string;
  srcHint: string;
  hasIdentity: boolean;
} {
  let frameUrl = String(explicitFrameUrl || '').trim();
  let srcHint = '';
  let hasIdentity = Boolean(frameUrl);
  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object') continue;
    if (!frameUrl && typeof cand.frame_url === 'string' && cand.frame_url.trim()) {
      frameUrl = cand.frame_url.trim();
      hasIdentity = true;
    }
    const val = String(cand.value || '');
    if (cand.by === 'testid') {
      hasIdentity = true;
      continue;
    }
    if (!srcHint) {
      const match = val.match(/(?:@src|\[src[*^$]?)[\s]*(?:=|,)[\s]*['"]([^'"]+)['"]/i);
      if (match?.[1]) srcHint = match[1].trim();
    }
    if (/(?:iframe|frame)\[[^\]]*(?:@src|@id|@name|@data-testid)|(?:iframe|frame)(?:#|\[(?:src|id|name|data-testid))/i.test(val)) {
      hasIdentity = true;
    }
  }
  const wantedPath = normalizeFramePath(frameUrl || srcHint);
  return { wantedPath, srcHint, hasIdentity: hasIdentity || Boolean(wantedPath) };
}
